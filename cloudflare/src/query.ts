// Safe translation of the Supabase/PostgREST-style requests sent by the web app into D1 SQL.
// Every table, column and operator is checked against src/tables.ts; values are always bound.
import { TABLES, type ColType, type TableDef, type Op } from './tables';

export class ApiError extends Error {
  constructor(public status: number, message: string, public code = 'request_error') { super(message); }
}

export interface Caller { id: string; role: 'admin' | 'rm' | 'field' | 'viewer'; regions: string[]; name?: string; mobile?: string | null; designation?: string | null }
export const isAdmin = (c: Caller) => c.role === 'admin';
export const allRegions = (c: Caller) => isAdmin(c) || c.regions.includes('*');
/** 'Central-1' | 'C-1' | 'c1' -> '1'; 'SB' -> 'sb'. Must match regionKey() in scripts/gen-schema.ts. */
export const regionKey = (r: string) => { const k = r.toLowerCase().trim().replace(/central/g, '').replace(/[\s-]/g, ''); return /^c\d/.test(k) ? k.slice(1) : k; };
export const regionKeys = (c: Caller) => JSON.stringify(c.regions.map(regionKey));

type Filter = [col: string, op: string, value: unknown];
export interface QueryBody {
  op?: 'select' | Op;
  select?: string;
  filters?: Filter[];
  order?: [col: string, ascending?: boolean, nullsFirst?: boolean][];
  limit?: number;
  offset?: number;
  values?: Record<string, unknown> | Record<string, unknown>[];
  onConflict?: string;
  ignoreDuplicates?: boolean;
  returning?: boolean;
  count?: boolean;
}

const MAX_ROWS = 10000;
const FILTER_OPS: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'LIKE', ilike: 'LIKE' };
const ident = (s: string) => `"${s}"`;

export function table(name: string): TableDef {
  const t = TABLES[name];
  if (!t || t.hidden) throw new ApiError(404, `Unknown table ${name}`, 'PGRST205');
  return t;
}

function col(t: TableDef, name: string, tableName: string) {
  if (!(name in t.cols)) throw new ApiError(400, `Column ${name} does not exist on ${tableName}`, '42703');
  return t.cols[name];
}

/** Converts a JSON value from the client into the stored SQLite representation. */
export function toDb(type: ColType, v: unknown): unknown {
  if (v === null || v === undefined) return null;
  switch (type) {
    case 'b': return v === true || v === 'true' || v === 1 || v === '1' ? 1 : 0;
    case 'n': case 'i': {
      if (v === '') return null;
      const n = Number(v); if (!Number.isFinite(n)) throw new ApiError(400, `Invalid number: ${String(v)}`, '22P02');
      return type === 'i' ? Math.trunc(n) : n;
    }
    case 'j': return typeof v === 'string' ? v : JSON.stringify(v);
    case 'ts': {
      const d = new Date(String(v));
      if (Number.isNaN(d.getTime())) throw new ApiError(400, `Invalid timestamp: ${String(v)}`, '22007');
      return d.toISOString();
    }
    case 'd': {
      const s = String(v);
      if (!/^\d{4}-\d{2}-\d{2}/.test(s)) throw new ApiError(400, `Invalid date: ${s}`, '22007');
      return s.slice(0, 10);
    }
    default: return String(v);
  }
}

/** Converts a stored SQLite row back into the JSON shape the app received from Supabase. */
export function fromDb(t: TableDef, row: Record<string, unknown>) {
  for (const k of Object.keys(row)) {
    const type = t.cols[k], v = row[k];
    if (v === null || v === undefined) continue;
    if (type === 'b') row[k] = v === 1 || v === true;
    else if (type === 'j' && typeof v === 'string') { try { row[k] = JSON.parse(v); } catch { /* keep text */ } }
  }
  return row;
}

/** SQL predicate limiting rows to the caller's sub-regions (replaces the RLS region guard). */
function scopeSql(t: TableDef, c: Caller, alias = ''): { sql: string; params: unknown[] } | null {
  if (!t.scope || allRegions(c)) return null;
  if (!c.regions.length) return { sql: '0', params: [] };
  const column = alias + ident(t.scope.col), key = t.scope.kind === 'siteCode' ? 'site_code' : 'site_uuid';
  return { sql: `${column} IN (SELECT ${key} FROM site_scope WHERE region_key IN (SELECT value FROM json_each(?)))`, params: [regionKeys(c)] };
}

function parseSelect(t: TableDef, name: string, sel?: string) {
  const s = (sel ?? '*').trim();
  if (s === '*' || s === '') return Object.keys(t.cols);
  return s.split(',').map(x => x.trim()).filter(Boolean).map(x => { col(t, x, name); return x; });
}

function whereSql(t: TableDef, name: string, filters: Filter[] = []) {
  const parts: string[] = [], params: unknown[] = [];
  for (const [c, op, v] of filters) {
    const type = col(t, c, name), column = ident(c);
    if (op === 'in') {
      if (!Array.isArray(v)) throw new ApiError(400, 'in filter requires a list');
      parts.push(`${column} IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(v.map(x => toDb(type, x))));
    } else if (op === 'is') {
      if (v === null || v === 'null') parts.push(`${column} IS NULL`);
      else if (v === true || v === 'true') parts.push(`${column} = 1`);
      else if (v === false || v === 'false') parts.push(`${column} = 0`);
      else throw new ApiError(400, 'is filter accepts null, true or false');
    } else if (op === 'not.is') {
      parts.push(`${column} IS NOT NULL`);
    } else if (FILTER_OPS[op]) {
      if (v === null) { parts.push(op === 'neq' ? `${column} IS NOT NULL` : `${column} IS NULL`); continue; }
      // SQLite LIKE is case-insensitive for ASCII, matching PostgreSQL ilike; good enough for site codes and names.
      parts.push(`${column} ${FILTER_OPS[op]} ?`);
      params.push(op === 'like' || op === 'ilike' ? String(v).replace(/\*/g, '%') : toDb(type, v));
    } else throw new ApiError(400, `Unsupported filter operator ${op}`);
  }
  return { parts, params };
}

export async function runSelect(db: D1Database, name: string, body: QueryBody, caller: Caller) {
  const t = table(name);
  if (t.read === 'admin' && !isAdmin(caller)) throw new ApiError(403, 'Administrator access required', '42501');
  const cols = parseSelect(t, name, body.select);
  const { parts, params } = whereSql(t, name, body.filters);
  const scope = scopeSql(t, caller);
  if (scope) { parts.push(scope.sql); params.push(...scope.params); }
  let sql = `SELECT ${cols.map(ident).join(', ')} FROM ${ident(name)}`;
  if (parts.length) sql += ` WHERE ${parts.join(' AND ')}`;
  const order = (body.order ?? []).map(([c, asc = true, nullsFirst]) => {
    col(t, c, name);
    return `${ident(c)} ${asc ? 'ASC' : 'DESC'} NULLS ${nullsFirst ?? !asc ? 'FIRST' : 'LAST'}`;
  });
  if (order.length) sql += ` ORDER BY ${order.join(', ')}`;
  const limit = Math.min(Math.max(0, Math.trunc(body.limit ?? MAX_ROWS)), MAX_ROWS);
  const offset = Math.max(0, Math.trunc(body.offset ?? 0));
  sql += ` LIMIT ${limit} OFFSET ${offset}`;
  const res = await db.prepare(sql).bind(...params).all<Record<string, unknown>>();
  const rows = (res.results ?? []).map(r => fromDb(t, r));
  let count: number | undefined;
  if (body.count) {
    let csql = `SELECT count(*) AS n FROM ${ident(name)}`;
    if (parts.length) csql += ` WHERE ${parts.join(' AND ')}`;
    count = (await db.prepare(csql).bind(...params).first<{ n: number }>())?.n ?? 0;
  }
  return { rows, count };
}

/** Site codes or uuids referenced by rows must fall inside the caller's regions. */
async function assertRowsInScope(db: D1Database, t: TableDef, rows: Record<string, unknown>[], caller: Caller) {
  if (!t.scope || allRegions(caller)) return;
  const ids = [...new Set(rows.map(r => r[t.scope!.col]).filter(v => v !== null && v !== undefined).map(String))];
  if (!ids.length) return;
  const key = t.scope.kind === 'siteCode' ? 'site_code' : 'site_uuid';
  const sql = `SELECT count(DISTINCT ${key}) AS n FROM site_scope WHERE ${key} IN (SELECT value FROM json_each(?1)) AND region_key IN (SELECT value FROM json_each(?2))`;
  const n = (await db.prepare(sql).bind(JSON.stringify(ids), regionKeys(caller)).first<{ n: number }>())?.n ?? 0;
  if (n < ids.length) throw new ApiError(403, 'Site is outside your assigned sub-region', '42501');
}

function prepareRow(t: TableDef, name: string, row: Record<string, unknown>, caller: Caller, forInsert: boolean) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = toDb(col(t, k, name), v);
  if (forInsert) {
    for (const [k, d] of Object.entries(t.defaults ?? {})) {
      if (out[k] !== undefined) continue;
      if (d === 'uuid') out[k] = crypto.randomUUID();
      else if (d === 'uid') out[k] = caller.id;
    }
  }
  if (forInsert) tableHooks[name]?.(out, caller);
  if (t.own && !isAdmin(caller)) {
    if (forInsert || t.own in out) {
      if (out[t.own] !== undefined && out[t.own] !== caller.id) throw new ApiError(403, `${t.own} must be your own user id`, '42501');
      if (forInsert) out[t.own] = caller.id;
    }
  }
  if ('updated_at' in t.cols && !forInsert && out.updated_at === undefined) out.updated_at = new Date().toISOString();
  return out;
}

/** Table-specific rules applied to every inserted row. */
const tableHooks: Record<string, (row: Record<string, unknown>, c: Caller) => void> = {
  meter_readings(row, c) {
    // Accountability: the submitter is the signed-in person unless a shared login supplied names.
    row.submitter_name ??= c.name ?? null;
    row.submitter_mobile ??= c.mobile ?? null;
    row.submitter_designation ??= c.designation ?? null;
    if (!isAdmin(c) && typeof row.reading_at === 'string') {
      const t = Date.parse(row.reading_at), now = Date.now();
      if (t > now + 5 * 60_000) throw new ApiError(400, 'Reading time cannot be in the future', '22007');
      if (t < now - 72 * 3_600_000) throw new ApiError(400, 'Readings older than 72 hours must be entered by an administrator', '22007');
    }
  },
  criteria_revisions(row, c) {
    row.requested_by_name ??= c.name ?? null;
    if (!isAdmin(c)) { row.status = 'Pending'; row.approved_kwh = row.decided_by = row.decided_by_name = row.decided_at = row.decision_note = null; }
  },
};

function checkWrite(t: TableDef, name: string, op: Op, caller: Caller) {
  if (t.view) throw new ApiError(405, `${name} is read-only`, '42809');
  if (t.immutable && (op === 'update' || op === 'delete' || op === 'upsert')) throw new ApiError(403, 'Submitted meter readings are immutable', '42501');
  const allowed = isAdmin(caller) ? true : (t.write ?? []).includes(op);
  if (!allowed) throw new ApiError(403, `You do not have permission to ${op} ${name}`, '42501');
  if (caller.role === 'viewer') throw new ApiError(403, 'Read-only account', '42501');
}

export async function runWrite(db: D1Database, name: string, body: QueryBody, caller: Caller) {
  const t = table(name), op = body.op as Op;
  checkWrite(t, name, op, caller);
  const returnCols = parseSelect(t, name, body.select);
  const ret = body.returning ? ` RETURNING ${returnCols.map(ident).join(', ')}` : '';

  if (op === 'insert' || op === 'upsert') {
    const input = Array.isArray(body.values) ? body.values : body.values ? [body.values] : [];
    if (!input.length) return { rows: [] };
    if (input.length > 2000) throw new ApiError(413, 'Send at most 2,000 rows per request');
    const rows = input.map(r => prepareRow(t, name, r, caller, true));
    await assertRowsInScope(db, t, rows, caller);
    const conflict = (body.onConflict ?? t.pk.join(',')).split(',').map(s => s.trim());
    conflict.forEach(c => col(t, c, name));
    const stmts = rows.map(r => {
      const keys = Object.keys(r);
      let sql = `INSERT INTO ${ident(name)} (${keys.map(ident).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
      if (op === 'upsert') {
        // Never rewrite the primary key of an existing row when matching on another unique key (e.g. meter_sites.site_code).
        const samePk = conflict.length === t.pk.length && conflict.every(c => t.pk.includes(c));
        const upd = keys.filter(k => !conflict.includes(k) && (samePk || !t.pk.includes(k)) && k !== 'created_at' && k !== 'created_by');
        sql += body.ignoreDuplicates || !upd.length
          ? ` ON CONFLICT (${conflict.map(ident).join(', ')}) DO NOTHING`
          : ` ON CONFLICT (${conflict.map(ident).join(', ')}) DO UPDATE SET ${upd.map(k => `${ident(k)} = excluded.${ident(k)}`).join(', ')}`;
      }
      return db.prepare(sql + ret).bind(...keys.map(k => r[k]));
    });
    const results = await db.batch<Record<string, unknown>>(stmts); // atomic: all rows or none
    return { rows: body.returning ? results.flatMap(r => r.results ?? []).map(r => fromDb(t, r)) : [] };
  }

  // update / delete
  const { parts, params } = whereSql(t, name, body.filters);
  if (!parts.length) throw new ApiError(400, `${op} requires at least one filter`, '21000');
  const scope = scopeSql(t, caller);
  if (scope) { parts.push(scope.sql); params.push(...scope.params); }
  if (t.own && !isAdmin(caller)) { parts.push(`${ident(t.own)} = ?`); params.push(caller.id); }
  if (op === 'delete') {
    const res = await db.prepare(`DELETE FROM ${ident(name)} WHERE ${parts.join(' AND ')}${ret}`).bind(...params).all<Record<string, unknown>>();
    return { rows: (res.results ?? []).map(r => fromDb(t, r)) };
  }
  const values = prepareRow(t, name, (Array.isArray(body.values) ? body.values[0] : body.values) ?? {}, caller, false);
  if (t.scope && values[t.scope.col] !== undefined) await assertRowsInScope(db, t, [values], caller);
  const keys = Object.keys(values);
  if (!keys.length) throw new ApiError(400, 'Nothing to update');
  const res = await db.prepare(`UPDATE ${ident(name)} SET ${keys.map(k => `${ident(k)} = ?`).join(', ')} WHERE ${parts.join(' AND ')}${ret}`)
    .bind(...keys.map(k => values[k]), ...params).all<Record<string, unknown>>();
  return { rows: (res.results ?? []).map(r => fromDb(t, r)) };
}

/** Maps SQLite constraint errors onto the PostgreSQL codes and wording the app already handles. */
export function dbError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/lower than previous/i.test(msg)) return new ApiError(400, 'Meter reading lower than previous: meter replacement or rollover requires administrative review', 'P0001');
  if (/immutable/i.test(msg)) return new ApiError(400, 'Submitted meter readings are immutable', 'P0001');
  if (/UNIQUE constraint failed/i.test(msg)) return new ApiError(409, 'duplicate key value violates unique constraint', '23505');
  if (/CHECK constraint failed/i.test(msg)) return new ApiError(400, 'new row violates check constraint', '23514');
  if (/NOT NULL constraint failed: \w+\.(\w+)/i.test(msg)) return new ApiError(400, `null value in column "${msg.match(/NOT NULL constraint failed: \w+\.(\w+)/i)![1]}" violates not-null constraint`, '23502');
  console.error('D1 error', msg);
  return new ApiError(500, 'Database error', 'XX000');
}
