// MeterGuard — read a meter photo or a scanned DISCO bill page with Google Gemini.
// The Gemini API key stays here (Supabase secret GEMINI_API_KEY); the browser never sees it.
// Only signed-in MeterGuard users can call this (Supabase verifies the user's JWT before it runs).
//
// POST { kind: 'meter' | 'bill', image: <base64, no data: prefix>, mime?: 'image/jpeg' | 'image/png' }
// 200  { ok: true, model, data: {...} }          — fields as in the schemas below (null when not legible)
// 4xx/5xx { ok: false, error, code }              — the app then falls back to its own reader

const KEY = Deno.env.get('GEMINI_API_KEY') ?? '';
const MODEL = Deno.env.get('GEMINI_MODEL') || 'gemini-3.5-flash-lite';
const MAX_B64 = 6_000_000; // ~4.5 MB image

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const N = (type: string, description: string) => ({ type, nullable: true, description });

const METER_PROMPT = `You read photos of Pakistani electricity meters taken by field staff for a utility-bill audit.
Read ONLY what is visible. Never guess or complete digits you cannot see; use null instead.
1) The meter's LCD display: the main number exactly as shown, digits and decimal point only (e.g. "475263.02").
   Many displays also show a small index/register code beside or above the number (often 4 = total, 5 = peak, 6 = off-peak) — return it if visible.
2) The field-camera watermark (usually blue text on the photo): staff name, date (printed dd-mm-yyyy), time (hh:mm, convert to 24 h),
   a 13–15 digit reference number, and latitude/longitude.
Return dates as YYYY-MM-DD and times as HH:MM.`;

const METER_SCHEMA = {
  type: 'OBJECT',
  properties: {
    display_value: N('STRING', 'LCD number exactly as shown, digits and at most one decimal point'),
    register_code: N('INTEGER', 'small register/index code on the display, e.g. 4, 5 or 6'),
    display_legible: { type: 'BOOLEAN', description: 'true only if every digit of the display value is clearly readable' },
    stamp_name: N('STRING', 'name in the watermark'),
    stamp_date: N('STRING', 'watermark date as YYYY-MM-DD'),
    stamp_time: N('STRING', 'watermark time as HH:MM (24 h)'),
    stamp_reference: N('STRING', 'reference number in the watermark, digits only'),
    lat: N('NUMBER', 'latitude from the watermark'),
    lng: N('NUMBER', 'longitude from the watermark'),
  },
  required: ['display_legible'],
};

const BILL_PROMPT = `You read scanned Pakistani DISCO electricity bills (LESCO, GEPCO, FESCO, IESCO, MEPCO, PESCO and others) for a utility-bill audit.
Read ONLY what is printed. Never guess; use null for anything not legible.
- reference: the 14-digit consumer reference number (digits only, remove spaces).
- consumer_id: the customer / consumer ID if printed separately.
- bill_month: the billing month as YYYY-MM. reading_date and issue_date as YYYY-MM-DD.
- mf: the multiplying factor (M.F.).
- Meter readings table: previous and present readings. Time-of-use meters have separate PEAK and OFF-PEAK rows; single-register meters have one row (use the *_total fields).
  Also return the units printed for each row (units_peak, units_offpeak) and the total units billed this month (units_billed).
- meter_number and meter_status if printed.
- If a meter-reader photo with a watermark is printed on the bill, return its date (YYYY-MM-DD) and time (HH:MM, 24 h).
- history: the bill's 12-month history table, each month as YYYY-MM with its units (kWh).`;

const BILL_SCHEMA = {
  type: 'OBJECT',
  properties: {
    reference: N('STRING', '14-digit reference, digits only'),
    consumer_id: N('STRING', 'customer / consumer ID'),
    bill_month: N('STRING', 'YYYY-MM'),
    reading_date: N('STRING', 'YYYY-MM-DD'),
    issue_date: N('STRING', 'YYYY-MM-DD'),
    mf: N('NUMBER', 'multiplying factor'),
    units_billed: N('NUMBER', 'total units (kWh) billed this month'),
    previous_total: N('NUMBER', 'previous reading, single-register meter'),
    present_total: N('NUMBER', 'present reading, single-register meter'),
    previous_peak: N('NUMBER', 'previous peak reading'),
    present_peak: N('NUMBER', 'present peak reading'),
    units_peak: N('NUMBER', 'peak units printed'),
    previous_offpeak: N('NUMBER', 'previous off-peak reading'),
    present_offpeak: N('NUMBER', 'present off-peak reading'),
    units_offpeak: N('NUMBER', 'off-peak units printed'),
    meter_number: N('STRING', 'meter number'),
    meter_status: N('STRING', 'meter status'),
    photo_date: N('STRING', 'meter photo watermark date YYYY-MM-DD'),
    photo_time: N('STRING', 'meter photo watermark time HH:MM'),
    history: { type: 'ARRAY', nullable: true, items: { type: 'OBJECT', properties: { month: N('STRING', 'YYYY-MM'), kwh: N('NUMBER', 'units') } } },
  },
};

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only', code: 'method' }, 405);
  if (!KEY) return json({ ok: false, error: 'Gemini is not set up: add the GEMINI_API_KEY secret in Supabase.', code: 'no_key' }, 503);

  let body: { kind?: string; image?: string; mime?: string };
  try { body = await req.json(); } catch { return json({ ok: false, error: 'Invalid JSON', code: 'bad_request' }, 400); }
  const kind = body.kind === 'bill' ? 'bill' : body.kind === 'meter' ? 'meter' : null;
  const image = (body.image ?? '').replace(/^data:[^,]+,/, '');
  const mime = body.mime === 'image/png' ? 'image/png' : 'image/jpeg';
  if (!kind || !image) return json({ ok: false, error: 'kind and image are required', code: 'bad_request' }, 400);
  if (image.length > MAX_B64) return json({ ok: false, error: 'Image too large', code: 'too_large' }, 413);

  const payload = {
    contents: [{ role: 'user', parts: [{ text: kind === 'bill' ? BILL_PROMPT : METER_PROMPT }, { inline_data: { mime_type: mime, data: image } }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: kind === 'bill' ? BILL_SCHEMA : METER_SCHEMA },
  };

  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY }, body: JSON.stringify(payload),
    });
    if (r.status === 429) return json({ ok: false, error: 'Gemini quota reached — using the built-in reader.', code: 'quota' }, 429);
    if (!r.ok) { const t = (await r.text()).slice(0, 300); return json({ ok: false, error: `Gemini error ${r.status}: ${t}`, code: 'upstream' }, 502); }
    const out = await r.json();
    const text = out?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? '').join('') ?? '';
    let data: unknown;
    try { data = JSON.parse(text); } catch { return json({ ok: false, error: 'Gemini returned no readable result', code: 'parse' }, 502); }
    return json({ ok: true, model: MODEL, data });
  } catch (e) {
    return json({ ok: false, error: `Gemini request failed: ${e instanceof Error ? e.message : String(e)}`, code: 'network' }, 502);
  }
});
