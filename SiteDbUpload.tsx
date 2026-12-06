import { useEffect, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readTable } from './CorporateImport';

/** Admin upload of the Site DB workbook: grid and team leader for every site in all sub-regions. */
export default function SiteDbUpload({ client, admin }: { client: SupabaseClient; admin: boolean }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [stats, setStats] = useState<{ n: number; at: string } | null>(null);

  const refresh = async () => {
    const { count } = await client.from('mg_site_db').select('site_id', { count: 'exact', head: true });
    const { data } = await client.from('mg_site_db').select('updated_at').order('updated_at', { ascending: false }).limit(1);
    setStats({ n: count ?? 0, at: data?.[0]?.updated_at ?? '' });
  };
  useEffect(() => { void refresh(); }, [client]);

  async function upload(file: File) {
    setBusy(true); setNote('Reading ' + file.name + '…');
    try {
      const rows = await readTable(file);
      const key = (r: Record<string, string>, ...names: string[]) => {
        const k = Object.keys(r).find(h => names.includes(h.toLowerCase().replace(/[^a-z]/g, '')));
        return k ? String(r[k] ?? '').trim() : '';
      };
      const seen = new Set<string>();
      const recs = rows.map(r => ({
        site_id: key(r, 'siteid', 'site', 'sitecode').replace(/\.0$/, ''),
        sub_region: key(r, 'subregion') || null,
        grid: key(r, 'grid').toUpperCase() || null,
        team_leader: key(r, 'teamleader', 'teamlead', 'tl') || null,
        updated_at: new Date().toISOString(),
      })).filter(x => /^\d{3,6}$/.test(x.site_id) && !seen.has(x.site_id) && seen.add(x.site_id));
      if (!recs.length) throw Error('No rows found. The sheet needs SITE_ID, Sub-Region, Grid and Team Leader columns.');
      for (let i = 0; i < recs.length; i += 500) {
        setNote(`Saving ${Math.min(i + 500, recs.length)} of ${recs.length} sites…`);
        const { error } = await client.from('mg_site_db').upsert(recs.slice(i, i + 500), { onConflict: 'site_id' });
        if (error) throw error;
      }
      const by = new Map<string, number>(); for (const r of recs) by.set(r.sub_region ?? '—', (by.get(r.sub_region ?? '—') ?? 0) + 1);
      setNote(`${recs.length} sites saved: ` + [...by].sort().map(([k, v]) => `${k} ${v}`).join(' · '));
      await refresh();
    } catch (e) { setNote('Upload failed: ' + (e instanceof Error ? e.message : String(e))); } finally { setBusy(false); }
  }

  return <section style={{ background: '#fff', border: '1px solid #dce5ed', borderRadius: 16, padding: 20, marginBottom: 18, color: '#173c45' }}>
    <h3 style={{ margin: '0 0 8px' }}>Site DB Upload</h3>
    <p style={{ margin: '0 0 12px', fontSize: 13 }}>Site_DB.xlsx: grid and team leader for every site. The Energy &amp; Billing Overview of each sub-region uses it for grid-wise views and accountability.</p>
    <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ fontSize: 13 }}>{stats ? `${stats.n.toLocaleString('en-PK')} sites loaded${stats.at ? ' · last upload ' + new Date(stats.at).toLocaleString('en-PK') : ''}` : '…'}</span>
      {admin ? <label style={{ padding: '9px 14px', borderRadius: 8, background: '#0e5c70', color: 'white', cursor: busy ? 'wait' : 'pointer' }}>{busy ? 'Uploading…' : 'Upload Site DB (.xlsx / .csv)'}
        <input type="file" accept=".xlsx,.csv" disabled={busy} style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ''; }} /></label>
        : <span style={{ fontSize: 12 }}>Admin upload permission required</span>}
    </div>
    {note && <p role="status" style={{ margin: '12px 0 0', fontSize: 13 }}>{note}</p>}
  </section>;
}
