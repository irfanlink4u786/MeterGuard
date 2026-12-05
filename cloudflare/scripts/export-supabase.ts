// Exports every MeterGuard table and user account from Supabase into SQL files for D1.
//
//   SUPABASE_DB_URL="postgresql://postgres.<ref>:<db-password>@aws-0-ap-south-1.pooler.supabase.com:5432/postgres" \
//   node --experimental-strip-types scripts/export-supabase.ts
//
// Then:  npx wrangler d1 execute meterguard --remote --file=export/data.sql
//
// Nothing is written back to Supabase. Password hashes are copied (bcrypt) so everyone keeps their
// current password; the Worker upgrades each hash to PBKDF2 on that user's first successful login.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { TABLES, type ColType } from '../src/tables.ts';

const url = process.env.SUPABASE_DB_URL;
if (!url) { console.error('Set SUPABASE_DB_URL (Supabase → Project Settings → Database → Connection string, session pooler).'); process.exit(1); }

pg.types.setTypeParser(1082, v => v);            // date stays 'YYYY-MM-DD' (no timezone shift)
const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await client.connect();

const q = (s: unknown) => s === null || s === undefined ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`;
function lit(type: ColType, v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  switch (type) {
    case 'b': return v ? '1' : '0';
    case 'n': case 'i': { const n = Number(v); return Number.isFinite(n) ? String(n) : 'NULL'; }
    case 'ts': return q(new Date(v as string).toISOString());
    case 'j': return q(typeof v === 'string' ? v : JSON.stringify(v));
    case 'd': return q(String(v).slice(0, 10));
    default: return q(v);
  }
}

mkdirSync(new URL('../export/', import.meta.url), { recursive: true });
const schema = readFileSync(new URL('../migrations/0001_schema.sql', import.meta.url), 'utf8');
const validateTrigger = schema.match(/CREATE TRIGGER IF NOT EXISTS meter_readings_validate[\s\S]*?END;/)![0];
const out: string[] = ['-- MeterGuard data export from Supabase, ' + new Date().toISOString(),
  'DROP TRIGGER IF EXISTS meter_readings_validate;'];
const summary: Record<string, number> = {};

for (const [name, t] of Object.entries(TABLES)) {
  if (t.view || t.newTable) continue;
  const cols = Object.keys(t.cols).filter(c => !t.newCols?.includes(c));
  const order = name === 'meter_readings' ? 'reading_at, id' : t.pk.join(', ');
  const { rows } = await client.query(`SELECT ${cols.map(c => `"${c}"`).join(', ')} FROM public."${name}" ORDER BY ${order}`);
  summary[name] = rows.length;
  out.push(`DELETE FROM ${name};`);
  for (let i = 0; i < rows.length; i += 50) {
    const values = rows.slice(i, i + 50).map(r => `(${cols.map(c => lit(t.cols[c], r[c])).join(', ')})`);
    out.push(`INSERT INTO ${name} (${cols.join(', ')}) VALUES\n${values.join(',\n')};`);
  }
}
out.push(validateTrigger);

// ---- users ----
const users = (await client.query(`
  SELECT u.id, u.email, u.encrypted_password, u.raw_app_meta_data AS app, p.full_name, p.role AS profile_role, coalesce(p.active, true) AS active,
         coalesce((SELECT json_agg(r.sub_region) FROM public.meter_rm_regions r WHERE r.user_id = u.id), '[]') AS regions
  FROM auth.users u LEFT JOIN public.meter_profiles p ON p.user_id = u.id
  WHERE u.encrypted_password IS NOT NULL AND u.deleted_at IS NULL`)).rows;
const userSql: string[] = ['DELETE FROM sessions;', 'DELETE FROM user_regions;', 'DELETE FROM app_users;'];
const accounts: string[] = [];
const addUser = (id: string, username: string, email: string | null, name: string, role: string, hash: string, mustChange: boolean, active: boolean, regions: string[]) => {
  const designation = role === 'rm' ? 'RM' : role === 'admin' ? 'Administrator' : null;
  userSql.push(`INSERT INTO app_users (id, username, email, full_name, designation, role, password_hash, must_change_password, active) VALUES (${q(id)}, ${q(username)}, ${q(email)}, ${q(name)}, ${q(designation)}, ${q(role)}, ${q(hash)}, ${mustChange ? 1 : 0}, ${active ? 1 : 0});`);
  for (const r of regions) userSql.push(`INSERT INTO user_regions (user_id, sub_region) VALUES (${q(id)}, ${q(r)});`);
  accounts.push(`${username.padEnd(10)} ${role.padEnd(6)} ${regions.join(', ') || '(all)'}${active ? '' : '  [inactive]'}`);
};
for (const u of users) {
  const email = String(u.email).toLowerCase();
  const rm = email.match(/^([a-z0-9]+rm)@meterguard\.invalid$/);
  if (rm) {
    addUser(u.id, rm[1], email, u.full_name ?? rm[1], 'rm', u.encrypted_password, u.app?.must_change_password === true, u.active, u.regions);
  } else if (u.app?.mg_role === 'admin') {
    // The administrator account was also being used as the shared field login ("meter").
    // Split it: 'admin' keeps administrator rights, 'meter' becomes a field-only login with the same password.
    addUser(u.id, 'admin', email, 'Administrator', 'admin', u.encrypted_password, false, true, []);
    addUser(crypto.randomUUID(), 'meter', null, 'Shared Field Login', 'field', u.encrypted_password, false, true, ['*']);
  } else {
    addUser(u.id, email.split('@')[0].replace(/[^a-z0-9._-]/g, ''), email, u.full_name ?? email, 'field', u.encrypted_password, false, u.active, u.regions.length ? u.regions : []);
  }
}
await client.end();

writeFileSync(new URL('../export/data.sql', import.meta.url), out.join('\n') + '\n');
writeFileSync(new URL('../export/users.sql', import.meta.url), userSql.join('\n') + '\n');
console.log('Rows exported:'); for (const [k, v] of Object.entries(summary)) console.log(`  ${k.padEnd(46)} ${v}`);
console.log('\nAccounts (export/users.sql — contains password hashes, do not commit or share):');
accounts.forEach(a => console.log('  ' + a));
