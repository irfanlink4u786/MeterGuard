import { useMemo } from 'react';
import { db, loadSites, must, type Me } from '../lib/api';
import { dt, nf, useAsync } from '../lib/util';
import { DataTable, ErrorBox, Kpi, Loading, Tone, VerdictBadge } from '../components/ui';

interface R { id: string; site_id: string; reading_at: string; total_register: number | null; cp_theft_observed: boolean | null; connection_status: string; gps_lat: number | null }

export default function MyVisits({ me, go }: { me: Me; go: (to: string) => void }) {
  const visits = useAsync(() => must(db.from('meter_readings').select('id,site_id,reading_at,total_register,cp_theft_observed,connection_status,gps_lat')
    .eq('created_by', me.id).order('reading_at', { ascending: false }).limit(500)) as Promise<R[]>, [me.id]);
  const sites = useAsync(() => loadSites(), []);
  const byId = useMemo(() => new Map((sites.data ?? []).map(s => [s.id, s])), [sites.data]);
  if (visits.loading && !visits.data) return <Loading />;
  if (visits.error) return <ErrorBox error={visits.error} retry={visits.reload} />;
  const list = visits.data ?? [];
  const since = (d: number) => list.filter(v => Date.now() - Date.parse(v.reading_at) < d * 86400_000).length;
  const shared = me.username === 'meter';
  return (
    <>
      {shared && <div className="callout t-warn">This is the shared field login, so this list includes readings by everyone using it. Ask the administrator for your own login.</div>}
      <div className="kpis">
        <Kpi color="green" label="Readings today" value={nf(since(1))} />
        <Kpi color="blue" label="Last 7 days" value={nf(since(7))} />
        <Kpi color="teal" label="Last 30 days" value={nf(since(30))} />
        <Kpi color="red" label="CP theft reported" value={nf(list.filter(v => v.cp_theft_observed).length)} />
      </div>
      <div className="card">
        <DataTable rows={list} onRow={v => byId.get(v.site_id) && go('site/' + byId.get(v.site_id)!.site_code)} empty="No readings yet. Start with Take Meter Reading." cols={[
          { key: 'reading_at', label: 'Date (PKT)', render: v => dt(v.reading_at) },
          { key: 'site', label: 'Site', value: v => byId.get(v.site_id)?.site_code ?? '—' },
          { key: 'total_register', label: 'Total', num: true, render: v => nf(v.total_register, 1) },
          { key: 'cp', label: 'CP theft', render: v => v.cp_theft_observed ? <Tone tone="bad">Yes</Tone> : <Tone tone="ok">No</Tone> },
          { key: 'gps', label: 'GPS', hideSm: true, render: v => v.gps_lat ? <Tone tone="ok">Yes</Tone> : <Tone tone="muted">No</Tone> },
          { key: 'v', label: 'Site verdict now', render: v => byId.get(v.site_id) ? <VerdictBadge v={byId.get(v.site_id)!.verdict} /> : '—' },
        ]} />
      </div>
    </>
  );
}
