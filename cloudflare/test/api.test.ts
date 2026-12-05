// End-to-end test of the MeterGuard Worker API through the same client the web app uses.
// Needs: `npx wrangler dev --local` running with sample data loaded, and SETUP_TOKEN in .dev.vars.
//   MG_API=http://127.0.0.1:8787 node --experimental-strip-types test/api.test.ts
import { createClient } from '../../meterguardClient.ts';

const API = process.env.MG_API ?? 'http://127.0.0.1:8787';
const SETUP = process.env.SETUP_TOKEN ?? 'local-setup-token';
let pass = 0, fail = 0;
const ok = (name: string, cond: unknown, extra?: unknown) => {
  if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗', name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300)); }
};
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

// Each client is an independent "device" (the shim keeps one session per instance when localStorage is absent).
const client = () => createClient(API);
async function signIn(username: string, password: string) {
  const c = client();
  const r = await c.auth.signInWithPassword({ email: username, password });
  return { c, r };
}
const ADMIN_PW = 'Admin#Test2026', TEMP = 'Temp#Pass2026';

console.log('\n1. Bootstrap and accounts');
let r = await post('/api/setup/bootstrap', { username: 'admin', password: ADMIN_PW, email: 'admin@example.test' }, { 'X-Setup-Token': SETUP });
ok('bootstrap creates first admin', r.status === 200, await r.text());
r = await post('/api/setup/bootstrap', { username: 'admin2', password: ADMIN_PW }, { 'X-Setup-Token': SETUP });
ok('second bootstrap refused', r.status === 409);
r = await post('/api/setup/bootstrap', { username: 'x', password: ADMIN_PW }, { 'X-Setup-Token': 'wrong' });
ok('bootstrap needs setup token', r.status === 403);

const { c: admin, r: adminLogin } = await signIn('admin', ADMIN_PW);
ok('admin login', !adminLogin.error && adminLogin.data.session, adminLogin.error);
// bootstrap admins must change password: do it, then continue with the new one
const ch = await admin.functions.invoke('meter-rm-management', { body: { action: 'change-own-password', password: ADMIN_PW + '!' } });
ok('admin changes own password', !ch.error, ch.error);
const admin2 = (await signIn('admin', ADMIN_PW + '!')).c;
const adminUser = await admin2.auth.getUser();
ok('admin role exposed as app_metadata.mg_role', adminUser.data.user?.app_metadata.mg_role === 'admin', adminUser.data.user);

const rms = await admin2.functions.invoke('meter-rm-management', { body: { action: 'create-rm-users', password: TEMP } });
ok('create-rm-users creates 6 RM accounts incl. sbrm', rms.data?.results?.filter((x: any) => x.status.startsWith('created')).length === 6, rms);
const list = await admin2.functions.invoke('meter-rm-management', { body: { action: 'list-rm-users' } });
ok('list-rm-users shows all present', list.data?.accounts?.every((a: any) => a.exists), list.data);
for (const [username, role, regions] of [['field-c6', 'field', ['Central-6']], ['field-all', 'field', ['*']], ['viewer1', 'viewer', ['*']]] as const) {
  const res = await admin2.functions.invoke('meter-rm-management', { body: { action: 'create-user', username, full_name: username, role, regions, password: TEMP } });
  ok(`create ${role} ${username}`, !res.error, res.error);
}
const weak = await admin2.functions.invoke('meter-rm-management', { body: { action: 'create-user', username: 'weakpw', role: 'field', regions: ['*'], password: 'zong1357' } });
ok('common password rejected', !!weak.error);

console.log('\n2. First login password change (RM)');
let { c: c1, r: c1Login } = await signIn('c1rm', TEMP);
ok('c1rm login with username', !c1Login.error, c1Login.error);
ok('must_change_password flagged', c1Login.data.session?.user.app_metadata.must_change_password === true);
const c1b = await signIn('c1rm@meterguard.invalid', TEMP);
ok('legacy email form c1rm@meterguard.invalid also works', !c1b.r.error);
const short = await c1.functions.invoke('meter-rm-management', { body: { action: 'change-own-password', password: 'short' } });
ok('8-character minimum enforced', !!short.error);
const changed = await c1.functions.invoke('meter-rm-management', { body: { action: 'change-own-password', password: 'Ahmad#2026' } });
ok('RM changes own password', !changed.error, changed.error);
const refreshed = await c1.auth.refreshSession();
ok('refreshSession clears must_change_password', refreshed.data.session?.user.app_metadata.must_change_password === false, refreshed);
const blocked = await c1.functions.invoke('meter-rm-management', { body: { action: 'list-users' } });
ok('RM cannot use admin actions', !!blocked.error);

const login = async (u: string) => { const { c, r } = await signIn(u, TEMP); if (r.error) throw new Error(u + ': ' + r.error.message); return c; };
const c2 = await login('c2rm'), f6 = await login('field-c6'), fall = await login('field-all'), viewer = await login('viewer1');

console.log('\n3. Regional scope (replaces RLS)');
const count = async (c: any, table: string) => (await c.from(table).select('*', { count: 'exact' }).limit(1)).count;
const totalMaster = await count(admin2, 'mg_site_master');
ok('admin sees all 1,860 site-master rows', totalMaster === 1860, totalMaster);
const c1Master = await count(c1, 'mg_site_master');
ok('c1rm (C-1 + C-6) sees all 1,860 site-master rows written as C-1/C-6', c1Master === 1860, c1Master);
ok('c1rm sees 1,014 monitored sites', await count(c1, 'meter_sites') === 1014);
ok('c2rm sees no C-1/C-6 sites', await count(c2, 'mg_site_master') === 0 && await count(c2, 'meter_sites') === 0);
const f6Master = await count(f6, 'mg_site_master');
const c6Codes = new Set(((await admin2.from('meter_sites').select('site_code').eq('sub_region', 'Central-6')).data as any[]).map(x => x.site_code));
const f6Codes = ((await f6.from('mg_site_master').select('site_id,sub_region')).data as any[]);
ok('field-c6 sees only Central-6 sites (C-6 in site master, unless meter_sites says otherwise)', f6Master! >= 650 && f6Codes.every(x => c6Codes.has(x.site_id) || x.sub_region === 'C-6'), f6Master);
ok("field-all ('*') sees everything", await count(fall, 'meter_sites') === 1014);
const f6Readings = (await f6.from('meter_readings').select('site_id')).data as any[];
const c6Ids = new Set(((await admin2.from('meter_sites').select('id,sub_region').eq('sub_region', 'Central-6')).data as any[]).map(x => x.id));
ok('field-c6 readings all belong to Central-6 sites', f6Readings.length > 0 && f6Readings.every(x => c6Ids.has(x.site_id)), f6Readings.length);

console.log('\n4. Query builder parity with supabase-js');
let pages: any[] = [];
for (let off = 0; ; off += 1000) {
  const { data, error } = await admin2.from('mg_master_billing_consumption').select('site_id,billing_month,billed_kwh').order('site_id').order('billing_month').range(off, off + 999);
  if (error) { ok('pagination', false, error); break; }
  pages.push(...data); if (data.length < 1000) break;
}
const billingCount = await count(admin2, 'mg_master_billing_consumption');
ok(`range() pagination returns all ${billingCount} billing rows`, pages.length === billingCount && billingCount! > 2000, [pages.length, billingCount]);
ok('numbers come back as numbers', typeof pages[0].billed_kwh === 'number');
const months = new Set(pages.map(x => x.billing_month));
ok('dates come back as YYYY-MM-DD', [...months].every(m => /^\d{4}-\d{2}-01$/.test(m)), [...months]);
const inQ = await admin2.from('mg_master_billing_consumption').select('site_id').in('billing_month', ['2026-08-01']).limit(5000);
const gteQ = await admin2.from('mg_master_billing_consumption').select('site_id').gte('billing_month', '2026-08-01').lte('billing_month', '2026-08-31').limit(5000);
ok('in() and gte()/lte() agree', inQ.data.length === gteQ.data.length && inQ.data.length > 0, [inQ.data.length, gteQ.data.length]);
const desc = await admin2.from('meter_readings').select('reading_at').order('reading_at', { ascending: false }).limit(3);
ok('order desc + limit', desc.data.length === 3 && desc.data[0].reading_at >= desc.data[1].reading_at);
const single = await admin2.from('meter_sites').select('id,site_code,monitoring_assigned').eq('site_code', pages[0].site_id).maybeSingle();
ok('maybeSingle returns object; booleans are booleans', single.data === null || typeof single.data.monitoring_assigned === 'boolean', single);
const none = await admin2.from('meter_sites').select('id').eq('site_code', 'NO-SUCH').single();
ok('single() with no row -> PGRST116', none.error?.code === 'PGRST116');
const maybeNone = await admin2.from('meter_sites').select('id').eq('site_code', 'NO-SUCH').maybeSingle();
ok('maybeSingle() with no row -> null, no error', maybeNone.data === null && !maybeNone.error);
const view = await admin2.from('mg_c6_canonical_cases').select('category').limit(2000);
const cats = new Set((view.data as any[]).map(x => x.category));
ok('mg_c6_canonical_cases view categorises cases', view.data.length === 351 && cats.size >= 3, [...cats]);
const badCol = await admin2.from('meter_sites').select('id,"x" FROM app_users --');
ok('unknown/injected column rejected', badCol.error?.code === '42703', badCol.error);
const badTable = await admin2.from('app_users').select('*');
ok('internal tables not exposed', !!badTable.error);
const hidden = await admin2.from('cp_billing_history_backup_20261027').select('*');
ok('archive tables not exposed', !!hidden.error);

console.log('\n5. Meter readings: scope, immutability, validation');
const c6Site = ((await admin2.from('meter_sites').select('id,site_code').eq('sub_region', 'Central-6').order('site_code').limit(400)).data as any[])
  .find(s => !f6Readings.some(x => x.site_id === s.id))!;
const c1Site = ((await admin2.from('meter_sites').select('id,site_code').eq('sub_region', 'Central-1').limit(1)).data as any[])[0];
const base = { peak: 1000, off_peak: 3000, total_register: 4000, photo_path: 'p.jpg', connection_status: 'unknown' };
const iso = (h: number) => new Date(Date.now() - (60 - h) * 3600_000).toISOString(); // within the 72-hour field window
let ins = await f6.from('meter_readings').insert({ ...base, site_id: c6Site.id, reading_at: iso(0) }).select('id,created_by').single();
const me = (await f6.auth.getUser()).data.user!;
ok('field user submits reading for own region', !ins.error && ins.data.created_by === me.id, ins.error);
const readingId = ins.data?.id;
ins = await f6.from('meter_readings').insert({ ...base, site_id: c1Site.id, reading_at: iso(0) });
ok('reading for another region refused (403)', ins.error?.code === '42501', ins.error);
ins = await f6.from('meter_readings').insert({ ...base, site_id: c6Site.id, reading_at: iso(5), created_by: (await admin2.auth.getUser()).data.user!.id });
ok('cannot submit as someone else', ins.error?.code === '42501', ins.error);
ins = await f6.from('meter_readings').insert({ ...base, peak: 900, site_id: c6Site.id, reading_at: iso(10) });
ok('reading lower than previous refused', /lower than previous/.test(ins.error?.message ?? ''), ins.error);
const upd = await admin2.from('meter_readings').update({ notes: 'edit' }).eq('id', readingId);
ok('readings immutable even for admin (update)', /immutable/i.test(upd.error?.message ?? ''), upd.error);
const del = await admin2.from('meter_readings').delete().eq('id', readingId);
ok('readings immutable even for admin (delete)', /immutable/i.test(del.error?.message ?? ''), del.error);
const vw = await viewer.from('meter_readings').insert({ ...base, site_id: c6Site.id, reading_at: iso(20) });
ok('viewer is read-only', !!vw.error);
const badStatus = await f6.from('meter_readings').insert({ ...base, connection_status: 'bogus', site_id: c6Site.id, reading_at: iso(30) });
ok('check constraint enforced', badStatus.error?.code === '23514', badStatus.error);

console.log('\n6. Billing cycle forecast (R0 bill baseline -> R1 -> R2) and analysis API');
const withReadings = new Set(((await admin2.from('meter_readings').select('site_id')).data as any[]).map(x => x.site_id));
const site2 = ((await admin2.from('meter_sites').select('id,site_code').eq('sub_region', 'Central-6').order('site_code', { ascending: false }).limit(400)).data as any[]).find(x => !withReadings.has(x.id))!;
const H = 3600_000, now0 = Date.now();
const at = (hoursAgo: number) => new Date(now0 - hoursAgo * H).toISOString();
const r0 = at(144), next = new Date(now0 + 24 * 24 * H).toISOString();
const cyc = await f6.from('meter_billing_cycles').insert({
  site_id: site2.id, billing_month: new Date(now0).toISOString().slice(0, 8) + '01', reading_date: r0, issuance_date: r0.slice(0, 10),
  next_reading_date: next, baseline_total: 50000, last_billed_kwh: 9000, hq_kwh: 3420,
}).select('id,reading_date').single();
ok('field user creates bill baseline (R0)', !cyc.error, cyc.error);
const pk = await f6.from('meter_billing_cycles').insert({ site_id: site2.id, billing_month: '2026-11-01', reading_date: '2026-11-25T00:00:00+05:00', next_reading_date: '2026-12-25T00:00:00+05:00', baseline_total: 1 }).select('reading_date').single();
ok('+05:00 times stored as UTC', pk.data?.reading_date === '2026-11-24T19:00:00.000Z', pk);
const dup = await f6.from('meter_billing_cycles').insert({ site_id: site2.id, billing_month: '2026-11-01', reading_date: '2026-11-25T00:00:00+05:00', next_reading_date: '2026-12-25T00:00:00+05:00', baseline_total: 1 });
ok('duplicate cycle for site+month refused (23505)', dup.error?.code === '23505', dup.error);
// 4 kWh/h throughout: R1 50 h ago (94 h after R0), R2 26 h ago.
const rr1 = await f6.from('meter_readings').insert({ ...base, site_id: site2.id, total_register: 50376, reading_at: at(50) });
const rr2 = await f6.from('meter_readings').insert({ ...base, peak: 1001, off_peak: 3001, site_id: site2.id, total_register: 50472, reading_at: at(26) });
ok('R1 and R2 readings saved', !rr1.error && !rr2.error, [rr1.error, rr2.error]);
const old = await f6.from('meter_readings').insert({ ...base, peak: 1002, off_peak: 3002, site_id: site2.id, total_register: 50500, reading_at: at(100) });
ok('field users cannot back-date beyond 72 h', /72 hours/.test(old.error?.message ?? ''), old.error);
const future = await f6.from('meter_readings').insert({ ...base, peak: 1002, off_peak: 3002, site_id: site2.id, total_register: 50500, reading_at: new Date(now0 + 3 * H).toISOString() });
ok('future reading times refused', /future/.test(future.error?.message ?? ''), future.error);
const fc = (await f6.from('meter_cycle_forecast').select('r1_total,r2_total,actual_kwh_per_hour,projected_kwh').eq('site_id', site2.id).order('billing_month', { ascending: false }).limit(1).single()).data;
ok('forecast view picks R1/R2 and 4 kWh/h', fc?.r1_total === 50376 && fc?.r2_total === 50472 && Math.abs((fc?.actual_kwh_per_hour ?? 0) - 4) < 1e-6, fc);
const det = await f6.http(`/api/analysis/site/${site2.site_code}`);
const sv = det.data?.site;
ok('analysis: actual 4.00 kWh/h from R0 to latest', sv && Math.abs(sv.actualPerHour - 4) < 1e-6, sv);
const expected = 472 + 4 * (Date.parse(next) - Date.parse(at(26))) / H;
ok('analysis: projected = 472 + 4 × hours to next bill', sv && Math.abs(sv.projectedKwh - expected) < 0.5, [sv?.projectedKwh, expected]);
ok('analysis: 4 kWh/h is within HQ 3,420 → NORMAL (no RMS)', sv?.verdict === 'NORMAL', sv?.verdict);
const subm = det.data?.readings?.[0];
ok('submitter name and designation stamped from the account', subm?.submitter_name === 'field-c6', subm);
const list6 = await f6.http('/api/analysis/sites');
ok('analysis list limited to field-c6 scope', Array.isArray(list6.data) && list6.data.every((x: any) => x.sub_region === 'Central-6'), list6.error);
const c2a = await c2.http(`/api/analysis/site/${site2.site_code}`);
ok('other region cannot open site analysis', !!c2a.error);
const trend = await admin2.http('/api/analysis/billing-trend');
ok('billing trend returns up to 13 months', Array.isArray(trend.data) && trend.data.length > 0 && trend.data.length <= 13, trend);
const c2fc = await c2.from('meter_cycle_forecast').select('id').eq('site_id', site2.id);
ok('forecast hidden from other regions', c2fc.data.length === 0);

console.log('\n6b. Criteria revision approval');
const rq = await f6.from('criteria_revisions').insert({ site_code: site2.site_code, current_kwh: 3420, proposed_kwh: 4300, reason: 'TDD 5G', l1_kw: 2, l2_kw: 2, l3_kw: 1.9, status: 'Approved', approved_kwh: 99999 }).select('*').single();
ok('field user submits a request; status forced to Pending', !rq.error && rq.data.status === 'Pending' && rq.data.approved_kwh === null && rq.data.requested_by_name === 'field-c6', rq);
const notAdmin = await c1.http(`/api/criteria/${rq.data?.id}/decide`, { body: { approve: true } });
ok('only admin can approve', !!notAdmin.error);
const appr = await admin2.http(`/api/criteria/${rq.data?.id}/decide`, { body: { approve: true, approved_kwh: 4200, note: 'TDD 5G verified' } });
ok('admin approves at 4,200 kWh', appr.data?.status === 'Approved' && appr.data?.approved_kwh === 4200, appr);
const lockedRow = (await admin2.from('mg_master_hq_locked_criteria').select('locked_kwh').eq('site_id', site2.site_code).maybeSingle()).data;
ok('approval locks the new HQ criteria', lockedRow?.locked_kwh === 4200, lockedRow);
const again = await admin2.http(`/api/criteria/${rq.data?.id}/decide`, { body: { approve: true } });
ok('a decided request cannot be decided again', !!again.error);

console.log('\n6c. Upsert keeps primary keys');
const before = (await admin2.from('meter_sites').select('id,site_code').eq('site_code', site2.site_code).single()).data;
const ups = await admin2.from('meter_sites').upsert([{ site_code: site2.site_code, sub_region: 'Central-6', site_name: 'Renamed' }], { onConflict: 'site_code' });
const after = (await admin2.from('meter_sites').select('id,site_name').eq('site_code', site2.site_code).single()).data;
ok('upsert on site_code updates fields but keeps the site uuid', !ups.error && after?.id === before?.id && after?.site_name === 'Renamed', [ups.error, before, after]);
const newSite = await admin2.from('meter_sites').upsert([{ site_code: 'TEST-C2-1', sub_region: 'Central-2', monitoring_assigned: true }], { onConflict: 'site_code' });
ok('new Central-2 site added by upload', !newSite.error, newSite.error);
ok('c2rm now sees the new Central-2 site', (await count(c2, 'meter_sites')) === 1);

console.log('\n7. Evidence storage (R2)');
const jpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], { type: 'image/jpeg' });
const path = `${c6Site.site_code}/2026-12-01_test/total.jpg`;
let up = await f6.storage.from('meter-evidence').upload(path, jpeg, { upsert: false, contentType: 'image/jpeg' });
ok('upload evidence photo for own-region site', !up.error, up.error);
up = await f6.storage.from('meter-evidence').upload(path, jpeg, { upsert: false, contentType: 'image/jpeg' });
ok('evidence cannot be overwritten', !!up.error);
up = await f6.storage.from('meter-evidence').upload(`${c1Site.site_code}/x/total.jpg`, jpeg, { contentType: 'image/jpeg' });
ok('upload for another region refused', !!up.error);
up = await f6.storage.from('meter-evidence').upload(`${c6Site.site_code}/x/a.pdf`, new Blob(['%PDF'], { type: 'application/pdf' }), { contentType: 'application/pdf' });
ok('wrong file type refused', !!up.error);
up = await f6.storage.from('meter-evidence').upload(`../etc/passwd`, jpeg, { contentType: 'image/jpeg' });
ok('path traversal refused', !!up.error);
const signed = await c1.storage.from('meter-evidence').createSignedUrl(path, 90);
ok('RM of the region gets a signed URL', !!signed.data?.signedUrl, signed.error);
const img = await fetch(signed.data!.signedUrl);
ok('signed URL serves the photo bytes', img.status === 200 && (await img.arrayBuffer()).byteLength === 8 && img.headers.get('content-type') === 'image/jpeg');
const tampered = await fetch(signed.data!.signedUrl.replace(/sig=./, 'sig=A'));
ok('tampered signature refused', tampered.status === 403);
const c2sign = await c2.storage.from('meter-evidence').createSignedUrl(path, 90);
ok('other-region RM cannot sign', !!c2sign.error);
const pdfPath = `${site2.id}/bill.pdf`;
up = await f6.storage.from('meter-bills').upload(pdfPath, new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), { contentType: 'application/pdf' });
ok('bill PDF upload under site uuid', !up.error, up.error);
ok('bill PDF signed for RM', !!(await c1.storage.from('meter-bills').createSignedUrl(pdfPath, 90)).data?.signedUrl);
const rm1 = await f6.storage.from('meter-evidence').remove([path]);
ok('uploader can roll back own fresh upload', !rm1.error, rm1.error);
await f6.storage.from('meter-evidence').upload(path, jpeg, { contentType: 'image/jpeg' });
const rm2 = await c1.storage.from('meter-evidence').remove([path]);
ok("others cannot delete someone's evidence", !!rm2.error);

console.log('\n8. Admin data uploads and case register');
const repl = await admin2.from('mg_meter_replacements').upsert([{ site_id: c6Site.site_code, sub_region: 'Central-6', replaced_at: '2026-11-15', status: 'replaced' }], { onConflict: 'site_id' });
ok('admin upserts meter replacements', !repl.error, repl.error);
const repl2 = await admin2.from('mg_meter_replacements').upsert([{ site_id: c6Site.site_code, sub_region: 'Central-6', status: 'meter_ok', note: 'checked' }], { onConflict: 'site_id' });
const replRow = (await admin2.from('mg_meter_replacements').select('status,note').eq('site_id', c6Site.site_code).single()).data;
ok('upsert updates existing row', !repl2.error && replRow?.status === 'meter_ok', replRow);
const replNo = await c1.from('mg_meter_replacements').upsert([{ site_id: c6Site.site_code, sub_region: 'Central-6', status: 'replaced' }]);
ok('non-admin cannot upload replacements', replNo.error?.code === '42501');
const caseIns = await c1.from('mg_case_action_register').insert({ site_id: c6Site.site_code, grid: 'G1', case_type: 'CP theft', owner_name: 'GTL', status: 'Open' }).select('*').single();
ok('RM opens a case', !caseIns.error && caseIns.data.consumption_normalized === false, caseIns.error);
const closeBad = await c1.from('mg_case_action_register').update({ status: 'Closed - Bill Verified' }).eq('id', caseIns.data?.id).select('*').single();
ok('cannot close without bill settlement evidence', closeBad.error?.code === '23514', closeBad.error);
const closeOk = await c1.from('mg_case_action_register').update({ status: 'Closed - Bill Verified', consumption_normalized: true, bill_settled: true, bill_settlement_reference: 'LESCO adj 123', evidence_reference: 'photos' }).eq('id', caseIns.data?.id).select('status,updated_at').single();
ok('closes with evidence; updated_at moves', !closeOk.error && closeOk.data.updated_at > caseIns.data.updated_at, closeOk);

console.log('\n9. Sessions');
const raw = await post('/api/auth/login', { username: 'field-all', password: TEMP });
const s1 = (await raw.json()).session;
const rot = await post('/api/auth/refresh', { refresh_token: s1.refresh_token });
ok('refresh issues new tokens', rot.status === 200);
const reuse = await post('/api/auth/refresh', { refresh_token: s1.refresh_token });
ok('old refresh token cannot be reused', reuse.status === 401);
const noAuth = await post('/api/rest/meter_sites', { op: 'select', limit: 1 });
ok('API requires sign-in', noAuth.status === 401);
await admin2.functions.invoke('meter-rm-management', { body: { action: 'set-active', username: 'viewer1', active: false } });
const dead = await viewer.from('meter_sites').select('id').limit(1);
ok('deactivated account loses access immediately', !!dead.error, dead);
for (let i = 0; i < 8; i++) await post('/api/auth/login', { username: 'field-all', password: 'wrong-password' });
const locked = await post('/api/auth/login', { username: 'field-all', password: TEMP });
ok('8 wrong passwords lock the account for 15 minutes', locked.status === 429);
const out = await c2.auth.signOut();
ok('sign out', !out.error && !(await c2.auth.getSession()).data.session);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
