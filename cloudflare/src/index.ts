// MeterGuard API on Cloudflare Workers + D1 + R2.
// Routes (all JSON unless noted):
//   POST /api/auth/login            {username|email, password}
//   POST /api/auth/refresh          {refresh_token}
//   POST /api/auth/logout
//   GET  /api/auth/user
//   POST /api/auth/password         {password}
//   POST /api/rest/:table           QueryBody (select / insert / upsert / update / delete)
//   POST /api/storage/:bucket/upload?path=...      raw file body
//   POST /api/storage/:bucket/sign  {path, expiresIn}
//   POST /api/storage/:bucket/remove {paths}
//   GET  /api/storage/:bucket/object?path=&exp=&sig=   (signed, no auth header needed)
//   POST /api/functions/meter-rm-management   user administration (same actions as the Supabase edge function)
//   POST /api/setup/bootstrap       one-time first admin, guarded by SETUP_TOKEN
//   GET  /api/health
// Anything else is served from the built web app (Workers static assets).
import { hashPassword, verifyPassword, signJwt, verifyJwt, randomToken, sha256, hmac, hmacVerify } from './auth';
import { ApiError, runSelect, runWrite, dbError, isAdmin, allRegions, regionKeys, type Caller, type QueryBody } from './query';
import { BUCKETS } from './tables';
import { siteAnalysis, siteDetail, decideRevision, billingTrend, billVsRms, billVsRmsSite } from './analysis';

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS?: Fetcher;
  JWT_SECRET: string;
  SETUP_TOKEN?: string;
  ALLOWED_ORIGINS?: string;      // comma separated; same-origin requests are always allowed
  ACCESS_TOKEN_HOURS?: string;   // default 12
  REFRESH_TOKEN_DAYS?: string;   // default 30
}

type Role = Caller['role'];
interface UserRow { id: string; username: string; email: string | null; full_name: string; designation: string | null; mobile: string | null; role: Role; password_hash: string; must_change_password: number; active: number; failed_logins: number; locked_until: string | null }

const RM_ACCOUNTS: Record<string, { name: string; regions: string[] }> = {
  c1rm: { name: 'Ahmad Manzur', regions: ['Central-1', 'Central-6'] },
  c2rm: { name: 'Ayaz Cheema', regions: ['Central-2'] },
  c3rm: { name: 'Ali Rizvi', regions: ['Central-3'] },
  c4rm: { name: 'Nauman Mughal', regions: ['Central-4'] },
  c5rm: { name: 'Hashim Habib', regions: ['Central-5'] },
  sbrm: { name: 'Muhammad Usman', regions: ['SB'] },
};
const BANNED_PASSWORDS = ['zong1357', 'password', '12345678', 'meterguard'];

// ---------------- helpers ----------------
function cors(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get('Origin');
  if (!origin) return {};
  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const same = origin === new URL(req.url).origin;
  if (!same && !allowed.includes(origin) && !allowed.includes('*')) return {};
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization, content-type, x-upsert, apikey, x-client-info', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
}
const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });
const errJson = (e: ApiError, extra: Record<string, string> = {}) => json({ error: { message: e.message, code: e.code } }, e.status, extra);

async function body<T>(req: Request): Promise<T> {
  try { return await req.json() as T; } catch { throw new ApiError(400, 'Invalid JSON body'); }
}

async function loadCaller(env: Env, userId: string): Promise<{ user: UserRow; caller: Caller } | null> {
  const [u, r] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM app_users WHERE id = ? AND active = 1').bind(userId),
    env.DB.prepare('SELECT sub_region FROM user_regions WHERE user_id = ?').bind(userId),
  ]);
  const user = (u.results as unknown as UserRow[])[0];
  if (!user) return null;
  return { user, caller: { id: user.id, role: user.role, name: user.full_name, mobile: user.mobile, designation: user.designation, regions: (r.results as { sub_region: string }[]).map(x => x.sub_region) } };
}

async function authenticate(req: Request, env: Env) {
  const token = req.headers.get('Authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) throw new ApiError(401, 'Sign in required', 'PGRST301');
  const claims = await verifyJwt(env.JWT_SECRET, token);
  if (!claims) throw new ApiError(401, 'Session expired. Please sign in again.', 'PGRST303');
  const loaded = await loadCaller(env, claims.sub);
  if (!loaded) throw new ApiError(401, 'Account is inactive', 'PGRST301');
  return { ...loaded, sid: claims.sid };
}

/** User object shaped like a Supabase Auth user so existing UI checks keep working. */
function publicUser(u: UserRow, regions: string[]) {
  return {
    id: u.id, email: u.email ?? `${u.username}@meterguard.invalid`, username: u.username, aud: 'authenticated', role: 'authenticated',
    app_metadata: { mg_role: u.role, must_change_password: u.must_change_password === 1, regions, provider: 'meterguard' },
    user_metadata: { full_name: u.full_name, designation: u.designation, mobile: u.mobile },
  };
}

async function issueSession(env: Env, user: UserRow, regions: string[], req: Request, sessionId?: string) {
  const hours = Number(env.ACCESS_TOKEN_HOURS ?? 12), days = Number(env.REFRESH_TOKEN_DAYS ?? 30);
  const sid = sessionId ?? crypto.randomUUID();
  const refresh = `${sid}.${randomToken()}`;
  const nowS = Math.floor(Date.now() / 1000), exp = nowS + hours * 3600;
  const expires = new Date(Date.now() + days * 86400_000).toISOString();
  if (sessionId) {
    await env.DB.prepare("UPDATE sessions SET refresh_hash = ?, last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), expires_at = ? WHERE id = ?").bind(await sha256(refresh), expires, sid).run();
  } else {
    await env.DB.prepare('INSERT INTO sessions (id, user_id, refresh_hash, expires_at, user_agent) VALUES (?, ?, ?, ?, ?)')
      .bind(sid, user.id, await sha256(refresh), expires, (req.headers.get('User-Agent') ?? '').slice(0, 200)).run();
  }
  const access = await signJwt(env.JWT_SECRET, { sub: user.id, sid, role: user.role, iat: nowS, exp });
  return { access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: exp - nowS, expires_at: exp, user: publicUser(user, regions) };
}

const audit = (env: Env, userId: string | null, action: string, target?: string, detail?: unknown) =>
  env.DB.prepare('INSERT INTO audit_log (user_id, action, target, detail) VALUES (?, ?, ?, ?)').bind(userId, action, target ?? null, detail === undefined ? null : JSON.stringify(detail)).run();

function validatePassword(p: unknown) {
  if (typeof p !== 'string' || p.length < 8) throw new ApiError(400, 'Choose a password of at least 8 characters');
  if (p.length > 128) throw new ApiError(400, 'Password is too long');
  if (BANNED_PASSWORDS.includes(p.toLowerCase())) throw new ApiError(400, 'Choose a different, less common password');
  return p;
}

// ---------------- auth routes ----------------
async function login(req: Request, env: Env) {
  const b = await body<{ username?: string; email?: string; password?: string }>(req);
  const ident = String(b.username ?? b.email ?? '').trim().toLowerCase();
  if (!ident || !b.password) throw new ApiError(400, 'Enter your username and password', 'invalid_credentials');
  const handle = ident.endsWith('@meterguard.invalid') ? ident.split('@')[0] : ident;
  const user = await env.DB.prepare('SELECT * FROM app_users WHERE username = ?1 OR email = ?2 ORDER BY username = ?1 DESC LIMIT 1').bind(handle, ident).first<UserRow>();
  const bad = new ApiError(400, 'Invalid login credentials', 'invalid_credentials');
  if (!user || !user.active) throw bad;
  if (user.locked_until && user.locked_until > new Date().toISOString()) throw new ApiError(429, 'Too many failed attempts. Try again in 15 minutes.', 'over_request_rate_limit');
  const { ok, upgrade } = await verifyPassword(b.password, user.password_hash);
  if (!ok) {
    const fails = user.failed_logins + 1;
    await env.DB.prepare('UPDATE app_users SET failed_logins = ?, locked_until = ? WHERE id = ?')
      .bind(fails >= 8 ? 0 : fails, fails >= 8 ? new Date(Date.now() + 15 * 60_000).toISOString() : null, user.id).run();
    if (fails >= 8) await audit(env, user.id, 'login_locked');
    throw bad;
  }
  const newHash = upgrade ? await hashPassword(b.password) : null;
  await env.DB.prepare("UPDATE app_users SET failed_logins = 0, locked_until = NULL, last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), password_hash = coalesce(?, password_hash) WHERE id = ?").bind(newHash, user.id).run();
  const regions = (await env.DB.prepare('SELECT sub_region FROM user_regions WHERE user_id = ?').bind(user.id).all<{ sub_region: string }>()).results.map(r => r.sub_region);
  return json({ session: await issueSession(env, user, regions, req) });
}

async function refresh(req: Request, env: Env) {
  const { refresh_token } = await body<{ refresh_token?: string }>(req);
  const sid = String(refresh_token ?? '').split('.')[0];
  const s = sid ? await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(sid).first<{ user_id: string; refresh_hash: string; expires_at: string }>() : null;
  if (!s || s.expires_at < new Date().toISOString() || s.refresh_hash !== await sha256(String(refresh_token))) {
    throw new ApiError(401, 'Session expired. Please sign in again.', 'refresh_token_not_found');
  }
  const loaded = await loadCaller(env, s.user_id);
  if (!loaded) throw new ApiError(401, 'Account is inactive', 'user_banned');
  return json({ session: await issueSession(env, loaded.user, loaded.caller.regions, req, sid) });
}

async function changePassword(req: Request, env: Env) {
  const { user } = await authenticate(req, env);
  const { password, current_password } = await body<{ password?: string; current_password?: string }>(req);
  const p = validatePassword(password);
  if (!user.must_change_password) {
    if (!current_password || !(await verifyPassword(current_password, user.password_hash)).ok) throw new ApiError(400, 'Current password is incorrect');
  }
  if ((await verifyPassword(p, user.password_hash)).ok) throw new ApiError(400, 'New password must differ from the current one');
  await env.DB.prepare("UPDATE app_users SET password_hash = ?, must_change_password = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").bind(await hashPassword(p), user.id).run();
  await audit(env, user.id, 'password_changed');
  return json({ success: true });
}

// ---------------- user administration ----------------
async function upsertUser(env: Env, u: { username: string; full_name: string; role: Role; regions: string[]; password: string; email?: string | null; designation?: string | null; mobile?: string | null }) {
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO app_users (id, username, email, full_name, designation, mobile, role, password_hash, must_change_password) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)')
      .bind(id, u.username, u.email ?? null, u.full_name, u.designation ?? null, u.mobile ?? null, u.role, await hashPassword(u.password)),
    ...u.regions.map(r => env.DB.prepare('INSERT INTO user_regions (user_id, sub_region) VALUES (?, ?)').bind(id, r)),
  ]);
  return id;
}

async function management(req: Request, env: Env) {
  const { user, caller } = await authenticate(req, env);
  const b = await body<Record<string, unknown>>(req);
  const action = String(b.action ?? '');
  if (action === 'change-own-password') {
    const p = validatePassword(b.password);
    await env.DB.prepare("UPDATE app_users SET password_hash = ?, must_change_password = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").bind(await hashPassword(p), user.id).run();
    await audit(env, user.id, 'password_changed');
    return json({ success: true });
  }
  if (!isAdmin(caller)) throw new ApiError(403, 'Administrator required');
  const all = (await env.DB.prepare("SELECT u.id, u.username, u.full_name, u.designation, u.mobile, u.role, u.active, u.must_change_password, u.last_login_at, (SELECT group_concat(sub_region, ', ') FROM user_regions r WHERE r.user_id = u.id) AS regions FROM app_users u ORDER BY u.role, u.username").all<Record<string, unknown>>()).results;
  const find = (n: string) => all.find(x => x.username === n.toLowerCase());

  switch (action) {
    case 'list-rm-users':
      return json({ accounts: Object.keys(RM_ACCOUNTS).map(username => ({ username, exists: !!find(username) })) });
    case 'list-users':
      return json({ users: all });
    case 'create-rm-users': {
      const password = validatePassword(b.password), results = [];
      for (const [username, m] of Object.entries(RM_ACCOUNTS)) {
        if (find(username)) { results.push({ username, status: 'already exists; unchanged' }); continue; }
        await upsertUser(env, { username, full_name: m.name, role: 'rm', regions: m.regions, password, email: `${username}@meterguard.invalid`, designation: 'RM' });
        results.push({ username, status: 'created; password change required at first login' });
      }
      await audit(env, user.id, 'create_rm_users', undefined, results);
      return json({ results });
    }
    case 'create-user': {
      const username = String(b.username ?? '').trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw new ApiError(400, 'Username: 3-40 letters, digits, dot, dash or underscore');
      if (find(username)) throw new ApiError(409, 'Username already exists');
      const role = String(b.role ?? 'field') as Role;
      if (!['admin', 'rm', 'field', 'viewer'].includes(role)) throw new ApiError(400, 'Invalid role');
      const regions = Array.isArray(b.regions) ? b.regions.map(String) : [];
      if (role !== 'admin' && !regions.length) throw new ApiError(400, "Assign at least one sub-region (or '*' for all)");
      const id = await upsertUser(env, { username, full_name: String(b.full_name ?? username), role, regions, password: validatePassword(b.password), designation: b.designation ? String(b.designation) : null, mobile: b.mobile ? String(b.mobile) : null });
      await audit(env, user.id, 'create_user', username, { role, regions });
      return json({ results: [{ username, id, status: 'created; password change required at first login' }] });
    }
    case 'reset-password': {
      const target = find(String(b.username ?? ''));
      if (!target) throw new ApiError(404, 'Account not found');
      await env.DB.batch([
        env.DB.prepare("UPDATE app_users SET password_hash = ?, must_change_password = 1, failed_logins = 0, locked_until = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").bind(await hashPassword(validatePassword(b.password)), target.id),
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id),
      ]);
      await audit(env, user.id, 'reset_password', String(target.username));
      return json({ results: [{ username: target.username, status: 'reset' }] });
    }
    case 'set-active': {
      const target = find(String(b.username ?? ''));
      if (!target) throw new ApiError(404, 'Account not found');
      if (target.id === user.id) throw new ApiError(400, 'You cannot deactivate your own account');
      await env.DB.batch([
        env.DB.prepare('UPDATE app_users SET active = ? WHERE id = ?').bind(b.active ? 1 : 0, target.id),
        ...(b.active ? [] : [env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id)]),
      ]);
      await audit(env, user.id, 'set_active', String(target.username), { active: !!b.active });
      return json({ results: [{ username: target.username, status: b.active ? 'active' : 'deactivated' }] });
    }
    case 'update-user': {
      const target = find(String(b.username ?? ''));
      if (!target) throw new ApiError(404, 'Account not found');
      const role = b.role === undefined ? target.role : String(b.role);
      if (!['admin', 'rm', 'field', 'viewer'].includes(String(role))) throw new ApiError(400, 'Invalid role');
      if (target.id === user.id && role !== 'admin') throw new ApiError(400, 'You cannot remove your own administrator role');
      await env.DB.prepare("UPDATE app_users SET full_name = coalesce(?, full_name), designation = ?, mobile = ?, role = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
        .bind(b.full_name ? String(b.full_name) : null, b.designation === undefined ? target.designation ?? null : (b.designation ? String(b.designation) : null), b.mobile === undefined ? target.mobile ?? null : (b.mobile ? String(b.mobile) : null), role, target.id).run();
      await audit(env, user.id, 'update_user', String(target.username), { role, designation: b.designation, mobile: b.mobile });
      return json({ results: [{ username: target.username, status: 'updated' }] });
    }
    case 'set-regions': {
      const target = find(String(b.username ?? ''));
      if (!target) throw new ApiError(404, 'Account not found');
      const regions = Array.isArray(b.regions) ? b.regions.map(String) : [];
      await env.DB.batch([
        env.DB.prepare('DELETE FROM user_regions WHERE user_id = ?').bind(target.id),
        ...regions.map(r => env.DB.prepare('INSERT INTO user_regions (user_id, sub_region) VALUES (?, ?)').bind(target.id, r)),
      ]);
      await audit(env, user.id, 'set_regions', String(target.username), regions);
      return json({ results: [{ username: target.username, regions }] });
    }
    default: throw new ApiError(400, 'Unknown action');
  }
}

async function bootstrap(req: Request, env: Env) {
  if (!env.SETUP_TOKEN || req.headers.get('X-Setup-Token') !== env.SETUP_TOKEN) throw new ApiError(403, 'Setup token required');
  const existing = await env.DB.prepare("SELECT count(*) AS n FROM app_users WHERE role = 'admin'").first<{ n: number }>();
  if (existing && existing.n > 0) throw new ApiError(409, 'An administrator already exists');
  const b = await body<{ username?: string; password?: string; full_name?: string; email?: string }>(req);
  const id = await upsertUser(env, { username: String(b.username ?? 'admin').toLowerCase(), full_name: b.full_name ?? 'Administrator', role: 'admin', regions: [], password: validatePassword(b.password), email: b.email ?? null });
  return json({ id, status: 'administrator created' });
}

// ---------------- storage (R2) ----------------
function cleanPath(p: unknown) {
  const s = String(p ?? '').replace(/^\/+/, '');
  if (!s || s.length > 400 || s.split('/').some(seg => !seg || seg === '.' || seg === '..') || /[\\\u0000-\u001f]/.test(s)) throw new ApiError(400, 'Invalid file path');
  return s;
}

/** Same ownership model as the Supabase storage policies, expressed by the first path segment. */
async function canAccessObject(env: Env, bucket: string, path: string, caller: Caller) {
  if (allRegions(caller)) return true;
  const [first, second] = path.split('/');
  const keys = regionKeys(caller);
  const inScope = async (where: string, v: string) =>
    !!(await env.DB.prepare(`SELECT 1 FROM site_scope WHERE ${where} AND region_key IN (SELECT value FROM json_each(?2)) LIMIT 1`).bind(v, keys).first());
  if (bucket === 'meter-evidence') return inScope('site_code = ?1', first);
  if (bucket === 'meter-bills') return inScope('(site_uuid = ?1 OR site_code = ?1)', first);
  if (bucket === 'mg-investigation-evidence') return first === caller.id || inScope('site_code = ?1', second ?? '');
  return false;
}

async function storage(req: Request, env: Env, url: URL, bucket: string, action: string, h: Record<string, string>) {
  const spec = BUCKETS[bucket];
  if (!spec) throw new ApiError(404, 'Bucket not found');

  if (action === 'object' && req.method === 'GET') {
    const path = cleanPath(url.searchParams.get('path')), exp = Number(url.searchParams.get('exp')), sig = url.searchParams.get('sig') ?? '';
    if (!(exp > Date.now() / 1000) || !(await hmacVerify(env.JWT_SECRET, 'url', `${bucket}/${path}:${exp}`, sig))) throw new ApiError(403, 'Link expired or invalid');
    const obj = await env.FILES.get(`${bucket}/${path}`);
    if (!obj) throw new ApiError(404, 'Object not found');
    return new Response(obj.body, { headers: { ...h, 'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream', 'Cache-Control': 'private, max-age=300', ETag: obj.httpEtag, 'X-Content-Type-Options': 'nosniff' } });
  }

  const { caller } = await authenticate(req, env);

  if (action === 'upload') {
    if (caller.role === 'viewer') throw new ApiError(403, 'Read-only account');
    const path = cleanPath(url.searchParams.get('path'));
    const type = (req.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    if (!spec.mime.includes(type)) throw new ApiError(415, `File type ${type || 'unknown'} is not allowed here`);
    const size = Number(req.headers.get('Content-Length') ?? 0);
    if (size > spec.maxBytes) throw new ApiError(413, `File is larger than ${spec.maxBytes / 1048576} MB`);
    if (bucket === 'mg-investigation-evidence' && path.split('/')[0] !== caller.id && !isAdmin(caller)) throw new ApiError(403, 'Upload into your own folder');
    else if (!(await canAccessObject(env, bucket, path, caller))) throw new ApiError(403, 'Site is outside your assigned sub-region');
    const upsert = req.headers.get('x-upsert') === 'true' && isAdmin(caller);
    const data = await req.arrayBuffer();
    if (data.byteLength > spec.maxBytes) throw new ApiError(413, `File is larger than ${spec.maxBytes / 1048576} MB`);
    const key = `${bucket}/${path}`;
    if (!upsert && await env.FILES.head(key)) throw new ApiError(409, 'The resource already exists', 'Duplicate'); // evidence is never overwritten
    const put = await env.FILES.put(key, data, {
      httpMetadata: { contentType: type },
      customMetadata: { uploadedBy: caller.id, uploadedAt: new Date().toISOString() },
    });
    return json({ path, fullPath: key, id: put.version }, 200, h);
  }

  if (action === 'sign') {
    const b = await body<{ path?: string; paths?: string[]; expiresIn?: number }>(req);
    const expiresIn = Math.min(Math.max(30, Number(b.expiresIn ?? 300)), 3600);
    const paths = b.paths ?? [b.path];
    const out = [];
    for (const p of paths) {
      const path = cleanPath(p);
      if (!(await canAccessObject(env, bucket, path, caller))) { out.push({ path, error: 'Not authorised', signedUrl: null }); continue; }
      const exp = Math.floor(Date.now() / 1000) + expiresIn;
      const sig = await hmac(env.JWT_SECRET, 'url', `${bucket}/${path}:${exp}`);
      out.push({ path, error: null, signedUrl: `${url.origin}/api/storage/${bucket}/object?path=${encodeURIComponent(path)}&exp=${exp}&sig=${sig}` });
    }
    return json(b.paths ? out : { signedUrl: out[0].signedUrl, error: out[0].error }, out[0]?.error && !b.paths ? 403 : 200, h);
  }

  if (action === 'remove') {
    // Field users may only roll back their own uploads from the last 30 minutes (e.g. a failed submission).
    const { paths } = await body<{ paths?: string[] }>(req);
    const removed = [];
    for (const p of paths ?? []) {
      const key = `${bucket}/${cleanPath(p)}`, head = await env.FILES.head(key);
      if (!head) continue;
      const own = head.customMetadata?.uploadedBy === caller.id && Date.now() - Date.parse(head.customMetadata?.uploadedAt ?? '') < 30 * 60_000;
      if (!isAdmin(caller) && !own) throw new ApiError(403, 'Submitted evidence cannot be deleted');
      await env.FILES.delete(key); removed.push({ name: p });
    }
    return json(removed, 200, h);
  }
  throw new ApiError(404, 'Unknown storage action');
}

// ---------------- signing secret ----------------
// Uses the JWT_SECRET secret when set; otherwise generates one on first start and keeps it in D1,
// so a fresh deployment works without any manual secret. Rotating it signs everyone out.
let cachedSecret: string | null = null;
async function signingSecret(env: Env): Promise<string> {
  if (env.JWT_SECRET && env.JWT_SECRET.length >= 32) return env.JWT_SECRET;
  if (cachedSecret) return cachedSecret;
  await env.DB.prepare("INSERT OR IGNORE INTO app_config (key, value) VALUES ('jwt_secret', ?)").bind(randomToken(48)).run();
  const row = await env.DB.prepare("SELECT value FROM app_config WHERE key = 'jwt_secret'").first<{ value: string }>();
  if (!row?.value) throw new Error('no secret');
  return (cachedSecret = row.value);
}

// ---------------- router ----------------
async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url), h = cors(req, env);
  if (!url.pathname.startsWith('/api/')) {
    return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
  }
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  try { env.JWT_SECRET = await signingSecret(env); }
  catch { return errJson(new ApiError(503, 'Database not ready: apply the migrations (wrangler d1 migrations apply)'), h); }
  const p = url.pathname.replace(/\/+$/, '');
  try {
    let res: Response;
    if (p === '/api/health') res = json({ ok: true, db: !!(await env.DB.prepare('SELECT 1 AS ok').first()), time: new Date().toISOString() });
    else if (p === '/api/auth/login' && req.method === 'POST') res = await login(req, env);
    else if (p === '/api/auth/refresh' && req.method === 'POST') res = await refresh(req, env);
    else if (p === '/api/auth/logout' && req.method === 'POST') {
      try { const { sid } = await authenticate(req, env); await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sid).run(); } catch { /* already signed out */ }
      res = json({ success: true });
    }
    else if (p === '/api/auth/user') { const { user, caller } = await authenticate(req, env); res = json({ user: publicUser(user, caller.regions) }); }
    else if (p === '/api/auth/password' && req.method === 'POST') res = await changePassword(req, env);
    else if (p === '/api/functions/meter-rm-management' && req.method === 'POST') res = await management(req, env);
    else if (p === '/api/setup/bootstrap' && req.method === 'POST') res = await bootstrap(req, env);
    else if (p === '/api/analysis/sites' && req.method === 'GET') {
      const { caller } = await authenticate(req, env);
      res = json({ data: await siteAnalysis(env.DB, caller), generated_at: new Date().toISOString() });
    }
    else if (p === '/api/analysis/bill-vs-rms' && req.method === 'GET') {
      const { caller } = await authenticate(req, env);
      res = json({ data: await billVsRms(env.DB, caller) });
    }
    else if (p.startsWith('/api/analysis/bill-vs-rms/') && req.method === 'GET') {
      const { caller } = await authenticate(req, env);
      res = json({ data: await billVsRmsSite(env.DB, caller, decodeURIComponent(p.slice('/api/analysis/bill-vs-rms/'.length))) });
    }
    else if (p === '/api/analysis/billing-trend' && req.method === 'GET') {
      const { caller } = await authenticate(req, env);
      res = json({ data: await billingTrend(env.DB, caller) });
    }
    else if (p.startsWith('/api/analysis/site/') && req.method === 'GET') {
      const { caller } = await authenticate(req, env);
      res = json({ data: await siteDetail(env.DB, caller, decodeURIComponent(p.slice('/api/analysis/site/'.length))) });
    }
    else if (/^\/api\/criteria\/[^/]+\/decide$/.test(p) && req.method === 'POST') {
      const { caller } = await authenticate(req, env);
      res = json({ data: await decideRevision(env.DB, caller, p.split('/')[3], await body(req)) });
    }
    else if (p.startsWith('/api/rest/') && req.method === 'POST') {
      const name = decodeURIComponent(p.slice('/api/rest/'.length));
      const { caller } = await authenticate(req, env);
      const q = await body<QueryBody>(req);
      const out = !q.op || q.op === 'select' ? await runSelect(env.DB, name, q, caller) : await runWrite(env.DB, name, q, caller);
      res = json({ data: out.rows, count: 'count' in out ? out.count ?? null : null });
    }
    else if (p.startsWith('/api/storage/')) {
      const [, , , bucket, action] = p.split('/');
      return await storage(req, env, url, bucket, action, h);
    }
    else throw new ApiError(404, 'Not found');
    for (const [k, v] of Object.entries(h)) res.headers.set(k, v);
    return res;
  } catch (e) {
    return errJson(e instanceof ApiError ? e : dbError(e), h);
  }
}

export default {
  fetch: handle,
  // Daily housekeeping: drop expired sessions and old audit rows.
  async scheduled(_event: ScheduledController, env: Env) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(new Date().toISOString()),
      env.DB.prepare("DELETE FROM audit_log WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-365 days')"),
    ]);
  },
} satisfies ExportedHandler<Env>;
