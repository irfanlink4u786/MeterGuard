// Drop-in replacement for the parts of @supabase/supabase-js that MeterGuard uses,
// talking to the MeterGuard Cloudflare Worker API instead of Supabase.
// Same call shapes: client.from(t).select().eq().order().range(), client.storage.from(b).upload(),
// client.auth.signInWithPassword(), client.functions.invoke(), etc.

type Json = Record<string, unknown>;
export interface MgError { message: string; code?: string; details?: string | null; hint?: string | null }
export interface MgUser { id: string; email: string; username?: string; app_metadata: Json & { mg_role?: string; must_change_password?: boolean; regions?: string[] }; user_metadata: Json; aud?: string; role?: string }
export interface MgSession { access_token: string; refresh_token: string; token_type: string; expires_in: number; expires_at: number; user: MgUser }
type AuthEvent = 'INITIAL_SESSION' | 'SIGNED_IN' | 'SIGNED_OUT' | 'TOKEN_REFRESHED' | 'USER_UPDATED';
type Result<T> = { data: T | any; error: MgError | null; count?: number | null; status?: number };

const STORAGE_KEY = 'meterguard-session';
const store = {
  get(): MgSession | null { try { const s = localStorage.getItem(STORAGE_KEY); return s ? JSON.parse(s) : null; } catch { return null; } },
  set(s: MgSession | null) { try { s ? localStorage.setItem(STORAGE_KEY, JSON.stringify(s)) : localStorage.removeItem(STORAGE_KEY); } catch { /* private mode */ } },
};

class Api {
  session: MgSession | null = store.get();
  private listeners = new Set<(e: AuthEvent, s: MgSession | null) => void>();
  private refreshing: Promise<MgSession | null> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(public base: string) {
    this.schedule();
    try {
      // Keep several open tabs on the same session.
      window.addEventListener('storage', e => { if (e.key === STORAGE_KEY) { this.session = store.get(); this.emit(this.session ? 'TOKEN_REFRESHED' : 'SIGNED_OUT'); this.schedule(); } });
      // Phones suspend timers; check the token whenever the app comes back to the foreground.
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void this.validSession(); });
    } catch { /* non-browser */ }
  }

  on(fn: (e: AuthEvent, s: MgSession | null) => void) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(e: AuthEvent) { for (const fn of this.listeners) { try { fn(e, this.session); } catch (err) { console.error(err); } } }

  setSession(s: MgSession | null, event: AuthEvent) { this.session = s; store.set(s); this.schedule(); this.emit(event); }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.session) return;
    const ms = Math.max(5_000, (this.session.expires_at - 300) * 1000 - Date.now()); // 5 minutes before expiry
    this.timer = setTimeout(() => void this.refresh(), Math.min(ms, 2 ** 31 - 1));
  }

  async refresh(): Promise<MgSession | null> {
    if (!this.session) return null;
    if (this.refreshing) return this.refreshing;
    const token = this.session.refresh_token;
    this.refreshing = (async () => {
      try {
        const r = await fetch(this.base + '/api/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: token }) });
        if (r.status === 401) { this.setSession(null, 'SIGNED_OUT'); return null; }
        if (!r.ok) { this.timer = setTimeout(() => void this.refresh(), 30_000); return this.session; } // server hiccup: keep session, retry
        const { session } = await r.json();
        this.setSession(session, 'TOKEN_REFRESHED');
        return session;
      } catch {
        this.timer = setTimeout(() => void this.refresh(), 30_000); // offline in the field: retry later, do not sign out
        return this.session;
      } finally { this.refreshing = null; }
    })();
    return this.refreshing;
  }

  async validSession() {
    if (this.session && this.session.expires_at - 60 < Date.now() / 1000) await this.refresh();
    return this.session;
  }

  /** JSON request with the access token; refreshes once and retries on 401. */
  async request(path: string, init: RequestInit = {}, retried = false): Promise<{ status: number; body: any }> {
    const s = await this.validSession();
    const headers = new Headers(init.headers);
    if (s) headers.set('Authorization', `Bearer ${s.access_token}`);
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    let r: Response;
    try { r = await fetch(this.base + path, { ...init, headers }); }
    catch (e) { return { status: 0, body: { error: { message: 'Network error: check your internet connection and try again.', code: 'NETWORK' } } }; }
    if (r.status === 401 && s && !retried) { if (await this.refresh()) return this.request(path, init, true); }
    let body: any = null;
    try { body = r.headers.get('Content-Type')?.includes('json') ? await r.json() : await r.text(); } catch { /* empty */ }
    return { status: r.status, body };
  }
}

const toError = (body: any, status: number): MgError => {
  const e = body?.error;
  return { message: typeof e === 'string' ? e : e?.message ?? `Request failed (${status})`, code: e?.code, details: null, hint: null };
};

// ---------------- query builder ----------------
class Query<T = any> implements PromiseLike<Result<T>> {
  private body: Json = { filters: [] as unknown[] };
  private mode: 'many' | 'single' | 'maybe' = 'many';
  constructor(private api: Api, private table: string) {}

  select(columns = '*', opts?: { count?: string; head?: boolean }) {
    if (this.body.op && this.body.op !== 'select') this.body.returning = true;
    else this.body.op = 'select';
    this.body.select = columns.replace(/\s+/g, '');
    if (opts?.count) this.body.count = true;
    return this;
  }
  insert(values: unknown) { Object.assign(this.body, { op: 'insert', values }); return this; }
  upsert(values: unknown, opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}) { Object.assign(this.body, { op: 'upsert', values, ...opts }); return this; }
  update(values: unknown) { Object.assign(this.body, { op: 'update', values }); return this; }
  delete() { this.body.op = 'delete'; return this; }

  private f(col: string, op: string, value: unknown) { (this.body.filters as unknown[]).push([col, op, value]); return this; }
  eq(c: string, v: unknown) { return this.f(c, 'eq', v); }
  neq(c: string, v: unknown) { return this.f(c, 'neq', v); }
  gt(c: string, v: unknown) { return this.f(c, 'gt', v); }
  gte(c: string, v: unknown) { return this.f(c, 'gte', v); }
  lt(c: string, v: unknown) { return this.f(c, 'lt', v); }
  lte(c: string, v: unknown) { return this.f(c, 'lte', v); }
  like(c: string, v: string) { return this.f(c, 'like', v); }
  ilike(c: string, v: string) { return this.f(c, 'ilike', v); }
  is(c: string, v: unknown) { return this.f(c, 'is', v); }
  in(c: string, v: unknown[]) { return this.f(c, 'in', v); }
  not(c: string, op: string, v: unknown) { if (op === 'is' && v === null) return this.f(c, 'not.is', null); return this.f(c, op === 'eq' ? 'neq' : 'not.' + op, v); }
  match(obj: Json) { for (const [k, v] of Object.entries(obj)) this.f(k, 'eq', v); return this; }
  filter(c: string, op: string, v: unknown) { return this.f(c, op, v); }
  order(col: string, opts: { ascending?: boolean; nullsFirst?: boolean } = {}) {
    ((this.body.order ??= []) as unknown[]).push([col, opts.ascending ?? true, opts.nullsFirst]); return this;
  }
  limit(n: number) { this.body.limit = n; return this; }
  range(from: number, to: number) { this.body.offset = from; this.body.limit = to - from + 1; return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }

  async execute(): Promise<Result<T>> {
    this.body.op ??= 'select';
    const { status, body } = await this.api.request('/api/rest/' + encodeURIComponent(this.table), { method: 'POST', body: JSON.stringify(this.body) });
    if (status < 200 || status >= 300) return { data: null, error: toError(body, status), count: null, status };
    let data = body.data as any[];
    if (this.body.op !== 'select' && !this.body.returning) data = null as any;
    if (this.mode !== 'many' && data) {
      if (data.length > 1 || (this.mode === 'single' && data.length === 0)) {
        return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' }, count: null, status: 406 };
      }
      return { data: data[0] ?? null, error: null, count: body.count, status };
    }
    return { data, error: null, count: body.count, status };
  }
  then<A = Result<T>, B = never>(ok?: ((v: Result<T>) => A | PromiseLike<A>) | null, fail?: ((e: any) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return this.execute().then(ok, fail);
  }
}

// ---------------- storage ----------------
class Bucket {
  constructor(private api: Api, private bucket: string) {}
  async upload(path: string, file: Blob | ArrayBuffer, opts: { contentType?: string; upsert?: boolean } = {}) {
    const type = opts.contentType || (file instanceof Blob ? file.type : '') || 'application/octet-stream';
    const { status, body } = await this.api.request(`/api/storage/${this.bucket}/upload?path=${encodeURIComponent(path)}`, {
      method: 'POST', body: file as BodyInit, headers: { 'Content-Type': type, 'x-upsert': String(!!opts.upsert) },
    });
    return status === 200 ? { data: body, error: null } : { data: null, error: toError(body, status) };
  }
  async createSignedUrl(path: string, expiresIn: number) {
    const { status, body } = await this.api.request(`/api/storage/${this.bucket}/sign`, { method: 'POST', body: JSON.stringify({ path, expiresIn }) });
    return status === 200 && body.signedUrl ? { data: { signedUrl: body.signedUrl as string }, error: null } : { data: null, error: toError(body, status) };
  }
  async createSignedUrls(paths: string[], expiresIn: number) {
    const { status, body } = await this.api.request(`/api/storage/${this.bucket}/sign`, { method: 'POST', body: JSON.stringify({ paths, expiresIn }) });
    return status === 200 ? { data: body as { path: string; signedUrl: string | null; error: string | null }[], error: null } : { data: null, error: toError(body, status) };
  }
  async remove(paths: string[]) {
    const { status, body } = await this.api.request(`/api/storage/${this.bucket}/remove`, { method: 'POST', body: JSON.stringify({ paths }) });
    return status === 200 ? { data: body, error: null } : { data: null, error: toError(body, status) };
  }
}

// ---------------- client ----------------
export function createClient(apiBase = '') {
  const api = new Api(apiBase.replace(/\/$/, ''));
  const userResult = (s: MgSession | null) => ({ data: { session: s, user: s?.user ?? null }, error: null });

  const auth = {
    async signInWithPassword({ email, username, password }: { email?: string; username?: string; password: string }) {
      const { status, body } = await api.request('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: username ?? email, password }) });
      if (status !== 200) return { data: { session: null, user: null }, error: toError(body, status) };
      api.setSession(body.session, 'SIGNED_IN');
      return userResult(body.session);
    },
    async signOut() {
      if (api.session) await api.request('/api/auth/logout', { method: 'POST' });
      api.setSession(null, 'SIGNED_OUT');
      return { error: null };
    },
    async getSession() { return { data: { session: await api.validSession() }, error: null }; },
    async refreshSession() {
      const s = await api.refresh();
      return s ? userResult(s) : { data: { session: null, user: null }, error: { message: 'Session expired. Please sign in again.' } as MgError };
    },
    async getUser() {
      const { status, body } = await api.request('/api/auth/user');
      if (status !== 200) return { data: { user: null }, error: toError(body, status) };
      if (api.session) { api.session = { ...api.session, user: body.user }; store.set(api.session); }
      return { data: { user: body.user as MgUser }, error: null };
    },
    async updateUser(attrs: { password?: string }) {
      const { status, body } = await api.request('/api/auth/password', { method: 'POST', body: JSON.stringify(attrs) });
      if (status !== 200) return { data: { user: null }, error: toError(body, status) };
      const s = await api.refresh();
      api.emit('USER_UPDATED');
      return { data: { user: s?.user ?? null }, error: null };
    },
    onAuthStateChange(fn: (event: AuthEvent, session: MgSession | null) => void) {
      const off = api.on(fn);
      queueMicrotask(() => fn('INITIAL_SESSION', api.session));
      return { data: { subscription: { unsubscribe: () => { off(); } } } };
    },
  };

  return {
    from: <T = any>(table: string) => new Query<T>(api, table),
    storage: { from: (bucket: string) => new Bucket(api, bucket) },
    functions: {
      async invoke(name: string, opts: { body?: unknown } = {}) {
        const { status, body } = await api.request(`/api/functions/${name}`, { method: 'POST', body: JSON.stringify(opts.body ?? {}) });
        return status >= 200 && status < 300 ? { data: body, error: null } : { data: null, error: toError(body, status) };
      },
    },
    auth,
    /** Calls a MeterGuard API endpoint directly (analysis, criteria decisions). Returns { data, error }. */
    async http<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<{ data: T | null; error: MgError | null }> {
      const { status, body } = await api.request(path, { method: init.method ?? (init.body === undefined ? 'GET' : 'POST'), body: init.body === undefined ? undefined : JSON.stringify(init.body) });
      return status >= 200 && status < 300 ? { data: (body?.data ?? body) as T, error: null } : { data: null, error: toError(body, status) };
    },
  };
}

export type MeterGuardClient = ReturnType<typeof createClient>;
