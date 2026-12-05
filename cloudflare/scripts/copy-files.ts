// Copies every evidence photo and bill PDF from Supabase Storage into Cloudflare R2 through the new API.
// Safe to re-run: each file is written again with identical content.
//
//   SUPABASE_URL=https://jwgtnlfyaoxtadgtuxpi.supabase.co \
//   SUPABASE_SERVICE_ROLE_KEY=...            (Supabase → Project Settings → API keys → secret key)
//   MG_API=https://meterguard.<your-subdomain>.workers.dev \
//   MG_ADMIN_USER=admin  MG_ADMIN_PASSWORD=... \
//   node --experimental-strip-types scripts/copy-files.ts
const env = (k: string) => { const v = process.env[k]; if (!v) { console.error(`Set ${k}`); process.exit(1); } return v; };
const SB = env('SUPABASE_URL').replace(/\/$/, ''), KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const API = env('MG_API').replace(/\/$/, '');
const sbHeaders = { Authorization: `Bearer ${KEY}`, apikey: KEY };
const BUCKETS = ['meter-evidence', 'meter-bills', 'mg-investigation-evidence'];

const login = await fetch(`${API}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: env('MG_ADMIN_USER'), password: env('MG_ADMIN_PASSWORD') }) });
if (!login.ok) { console.error('Admin login to the new API failed:', await login.text()); process.exit(1); }
const token: string = (await login.json()).session.access_token;

async function list(bucket: string, prefix = ''): Promise<{ path: string; size: number; type: string }[]> {
  const files: { path: string; size: number; type: string }[] = [];
  for (let offset = 0; ; offset += 1000) {
    const r = await fetch(`${SB}/storage/v1/object/list/${bucket}`, { method: 'POST', headers: { ...sbHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } }) });
    if (!r.ok) throw new Error(`list ${bucket}/${prefix}: ${r.status} ${await r.text()}`);
    const items: { name: string; id: string | null; metadata?: { size?: number; mimetype?: string } }[] = await r.json();
    for (const it of items) {
      const path = prefix ? `${prefix}/${it.name}` : it.name;
      if (it.id === null) files.push(...await list(bucket, path));                     // folder
      else files.push({ path, size: it.metadata?.size ?? 0, type: it.metadata?.mimetype ?? 'application/octet-stream' });
    }
    if (items.length < 1000) break;
  }
  return files;
}

let copied = 0, failed = 0;
for (const bucket of BUCKETS) {
  const files = await list(bucket);
  console.log(`${bucket}: ${files.length} files`);
  let i = 0;
  const worker = async () => {
    while (i < files.length) {
      const f = files[i++];
      try {
        const dl = await fetch(`${SB}/storage/v1/object/${bucket}/${f.path.split('/').map(encodeURIComponent).join('/')}`, { headers: sbHeaders });
        if (!dl.ok) throw new Error(`download ${dl.status}`);
        const data = await dl.arrayBuffer();
        const up = await fetch(`${API}/api/storage/${bucket}/upload?path=${encodeURIComponent(f.path)}`, {
          method: 'POST', body: data,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': dl.headers.get('Content-Type') ?? f.type, 'x-upsert': 'true' },
        });
        if (!up.ok) throw new Error(`upload ${up.status} ${await up.text()}`);
        copied++;
        if (copied % 50 === 0) console.log(`  ${copied} copied`);
      } catch (e) { failed++; console.error(`  FAILED ${bucket}/${f.path}: ${(e as Error).message}`); }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
}
console.log(`Done. Copied ${copied}, failed ${failed}. Re-run to retry failures.`);
