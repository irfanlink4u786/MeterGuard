import { useEffect, useMemo, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Database, Download, Search, Upload, FileSpreadsheet } from 'lucide-react';
import { readTable } from './CorporateImport';

type Kind = 'latest' | 'high' | 'reasons' | 'hq' | 'rms';
type Col = { key: string; label: string; num?: boolean; d?: number };
const MASTERS: Record<Kind, { title: string; view: string; note: string; cols: Col[]; filter: string; order: string }> = {
  latest: {
    title: 'Latest Bills master', view: 'mg_master_latest_bills', filter: 'visit_status', order: 'visit1_required_by',
    note: "Each site's latest DISCO bill and reading dates, and the two field visits required in the current reading cycle: 1st visit by the DISCO reading date + 3 days, 2nd visit by the next reading date − 2 days.",
    cols: [{ key: 'site_id', label: 'Site' }, { key: 'grid', label: 'Grid' }, { key: 'team_leader', label: 'Team Lead' }, { key: 'latest_bill_month', label: 'Latest bill' },
      { key: 'latest_billed_kwh', label: 'Billed kWh', num: true }, { key: 'disco_reading_date', label: 'Last DISCO reading' }, { key: 'disco_total_register', label: 'DISCO register', num: true },
      { key: 'current_cycle_reading_date', label: 'Cycle reading date' }, { key: 'visit1_required_by', label: '1st visit required by' }, { key: 'visit1_at', label: '1st visit done' },
      { key: 'visit2_required_by', label: '2nd visit required by' }, { key: 'visit2_at', label: '2nd visit done' }, { key: 'next_reading_date', label: 'Next DISCO reading' }, { key: 'visit_status', label: 'Status' }],
  },
  high: {
    title: 'High Bills master', view: 'mg_master_high_bills', filter: 'bill_month', order: 'excess_kwh',
    note: 'Unique high-billing sites over the last 13 months (criteria + 10%). All shows the latest high-billing occurrence per site; monthly filters show unique sites in that month.',
    cols: [{ key: 'site_id', label: 'Site' }, { key: 'grid', label: 'Grid' }, { key: 'team_leader', label: 'Team Lead' }, { key: 'bill_month', label: 'Bill month' },
      { key: 'billed_kwh', label: 'Billed kWh', num: true }, { key: 'last_month_kwh', label: 'Last month kWh', num: true }, { key: 'criteria_kwh', label: 'Criteria kWh', num: true },
      { key: 'criteria_basis', label: 'Criteria basis' }, { key: 'excess_kwh', label: 'Excess kWh', num: true }, { key: 'times_criteria', label: '× criteria', num: true, d: 2 },
      { key: 'hq_site_category', label: 'HQ category' }, { key: 'rca_category', label: 'RCA category' }, { key: 'rca_reason', label: 'RCA reason' }],
  },
  reasons: {
    title: 'Previous Reasons master', view: 'mg_master_high_bill_reasons', filter: 'standard_reason', order: 'reason_month',
    note: 'Unique sites with historical RCA. Each site is classified once by its latest RCA; category counts reconcile with All. Historical records remain preserved.',
    cols: [{ key: 'site_id', label: 'Site' }, { key: 'grid', label: 'Grid' }, { key: 'team_leader', label: 'Team Lead' }, { key: 'reason_month', label: 'Month' }, { key: 'source', label: 'Source' },
      { key: 'original_reason', label: 'Reason as recorded' }, { key: 'standard_reason', label: 'Standard reason' }, { key: 'category', label: 'Category' },
      { key: 'reasons_on_record', label: 'Reasons on record', num: true }, { key: 'latest_reason', label: 'Latest reason' }, { key: 'remarks', label: 'Remarks' }],
  },
  hq: {
    title: 'HQ Criteria Units master', view: 'mg_master_hq_criteria', filter: 'applied_basis', order: 'site_id',
    note: 'Latest available billed kWh vs HQ locked criteria (no +10% tolerance). Missing criteria or bills are shown separately. Existing applied criteria remain unchanged.',
    cols: [{ key: 'site_id', label: 'Site' }, { key: 'grid', label: 'Grid' }, { key: 'team_leader', label: 'Team Lead' }, { key: 'hq_locked_kwh', label: 'HQ locked kWh', num: true },
      { key: 'latest_bill_month', label: 'Latest bill' }, { key: 'latest_billed_kwh', label: 'Billed kWh', num: true }, { key: 'hq_excess', label: 'Excess kWh', num: true }, { key: 'hq_variance', label: 'Variance %', num: true, d: 2 }, { key: 'hq_status', label: 'HQ Locked status' }, { key: 'hq_limit_kwh', label: 'HQ limit kWh', num: true }, { key: 'hq_final_kwh', label: 'HQ final kWh', num: true }, { key: 'hq_final_month', label: 'HQ final month' },
      { key: 'rms_monthly_kwh', label: 'RMS kWh', num: true }, { key: 'applied_criteria_kwh', label: 'Applied criteria kWh', num: true }, { key: 'applied_basis', label: 'Applied basis' },
      { key: 'hq_site_category', label: 'HQ category' }],
  },
  rms: {
    title: 'RMS Evaluation master', view: 'mg_master_rms_evaluation', filter: 'rms_status', order: 'excess_vs_rms_kwh',
    note: "Each site's RMS consumption (monthly RMS, or RMS hourly load × 720 h) against its latest DISCO bill. Comparison uses actual monthly RMS without +10% tolerance. Missing RMS or bills are shown separately.",
    cols: [{ key: 'site_id', label: 'Site' }, { key: 'grid', label: 'Grid' }, { key: 'team_leader', label: 'Team Lead' }, { key: 'rms_hourly_kwh', label: 'RMS kWh/h', num: true, d: 2 },
      { key: 'rms_monthly_kwh', label: 'RMS kWh/month', num: true }, { key: 'rms_source', label: 'RMS source' }, { key: 'latest_bill_month', label: 'Latest bill' },
      { key: 'latest_billed_kwh', label: 'Billed kWh', num: true }, { key: 'excess_vs_rms_kwh', label: 'Billed − RMS', num: true }, { key: 'billed_to_rms_ratio', label: '× RMS', num: true, d: 2 }, { key: 'rms_variance', label: 'Variance %', num: true, d: 2 },
      { key: 'rms_status', label: 'Status' }],
  },
};
type Row = Record<string, string | number | null>;
const fmt = (c: Col, v: unknown) => v == null || v === '' ? '—' : c.num ? Number(v).toLocaleString('en-PK', { maximumFractionDigits: c.d ?? 0 })
  : /month$/.test(c.key) && typeof v === 'string' ? new Date(v.slice(0, 7) + '-01T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })
  : /(_at|_by|_date)$/.test(c.key) && typeof v === 'string' ? new Date(v.length <= 10 ? v + 'T12:00:00+05:00' : v).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'Asia/Karachi' }) : String(v);

export default function Masters({ client, region, centralUpload = false }: { client: SupabaseClient; region: string; centralUpload?: boolean }) {
  const [kind, setKind] = useState<Kind>('latest');
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [pick, setPick] = useState('');
  const [q, setQ] = useState('');
  const m = MASTERS[kind];
  const [reload, setReload] = useState(0);
  const [imp, setImp] = useState<{ kind: 'ok' | 'warn' | 'err' | 'info'; text: string } | null>(null);

  /** Template: the region's sites with their current applied criterion, and blank columns for the new value. */
  async function criteriaTemplate() {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Criteria');
    ws.columns = [{ header: 'Site ID', key: 's', width: 12 }, { header: 'Current criteria kWh', key: 'c', width: 20 }, { header: 'Basis', key: 'b', width: 14 },
      { header: 'New criteria kWh', key: 'n', width: 18 }, { header: 'Effective month (yyyy-mm)', key: 'm', width: 24 }, { header: 'Reason', key: 'r', width: 36 }];
    for (const r of rows) ws.addRow({ s: r.site_id, c: r.applied_criteria_kwh == null ? null : Math.round(Number(r.applied_criteria_kwh)), b: r.applied_basis });
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }; ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF164D43' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }]; ws.getColumn(1).font = { bold: true };
    const blob = new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `HQ_Criteria_Import_${region.replace('Central-', 'C')}.xlsx`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  /** Import: rows with a New criteria kWh become the site's HQ locked criterion (top priority) — every change is logged. */
  async function importCriteria(file: File) {
    setImp({ kind: 'info', text: 'Reading ' + file.name + '…' });
    try {
      const raw = await readTable(file);
      const key = (r: Record<string, unknown>, re: RegExp) => { const k = Object.keys(r).find(x => re.test(x.toLowerCase())); return k ? String(r[k] ?? '').trim() : ''; };
      const list = raw.map(r => ({ site_id: key(r, /^site/), kwh: key(r, /^new/) || key(r, /criteria/), month: (key(r, /month/).match(/^\d{4}-\d{2}/)?.[0] ?? '') ? key(r, /month/).slice(0, 7) + '-01' : '', reason: key(r, /reason/) }))
        .filter(r => r.site_id && r.kwh && Number(r.kwh) > 0 && rows.some(x => String(x.site_id) === r.site_id && Math.round(Number(x.applied_criteria_kwh ?? -1)) !== Math.round(Number(r.kwh))));
      if (!list.length) { setImp({ kind: 'warn', text: 'No changed criteria found. Fill "New criteria kWh" for the sites to change.' }); return; }
      if (!confirm(`Update the criterion for ${list.length} site(s) in ${region}? It becomes the HQ locked value used for high-bill checks and the reading form.`)) { setImp(null); return; }
      const who = localStorage.getItem('mg_name') ?? sessionStorage.getItem('mg_name') ?? null;
      const { data, error } = await client.rpc('mg_import_criteria', { rows: list, by_name: who });
      if (error) throw error;
      const res = (data ?? []) as { result: string }[];
      const ok = res.filter(r => r.result === 'updated').length;
      setImp({ kind: ok ? 'ok' : 'warn', text: `${ok} site criteria updated${res.length - ok ? `, ${res.length - ok} skipped (not in ${region} or missing values)` : ''}. Old and new values are logged.` });
      setReload(x => x + 1);
    } catch (e) { setImp({ kind: 'err', text: 'Import failed: ' + (e instanceof Error ? e.message : String(e)) }); }
  }

  const [rmsProgress,setRmsProgress]=useState(0);
  async function importRms(file: File) {
    setRmsProgress(2);
    setImp({kind:'info',text:'Reading '+file.name+'…'});
    try {
      await new Promise(resolve=>setTimeout(resolve,50));
      const raw=await readTable(file);
      setRmsProgress(10);setImp({kind:'info',text:'Validating '+raw.length+' Excel rows and account permissions…'});
      const headers=new Set(Object.keys(raw[0]??{}).map(k=>k.trim().toLowerCase()));
      const missing=['site_id','sub-region','sharing status','kwh','per hour'].filter(k=>!headers.has(k));
      if(missing.length)throw Error('Missing final RMS format columns: '+missing.join(', '));
      const allAccess=await client.rpc('meter_can_upload_central_rms');
      if(allAccess.error)throw Error(allAccess.error.message);
      if(allAccess.data!==true)throw Error('This account is not authorized for Central RMS upload.');
      const [keys,assigned]=await Promise.all([client.rpc('meter_my_region_keys'),client.rpc('meter_my_assigned_codes')]);
      if(keys.error||assigned.error)throw Error(keys.error?.message??assigned.error?.message);
      const regionKeys=new Set<string>((keys.data??[]).map((x:string)=>x.toLowerCase().replace(/[^a-z0-9]/g,'')));
      const assignedCodes=new Set<string>(assigned.data??[]);
      const regions=['Central-1','Central-2','Central-3','Central-4','Central-5','Central-6'];
      const canWrite=(id:string,sr:string)=>allAccess.data===true||assignedCodes.has(id)||regionKeys.has(sr.toLowerCase().replace(/[^a-z0-9]/g,''))||regionKeys.has(sr.toLowerCase().replace('central-','c'));
      const scope=new Map<string,string>();
      for(const sr of regions){
        setImp({kind:'info',text:'Checking CMPAK site scope: '+sr});setRmsProgress(15+regions.indexOf(sr)*3);
        for(let offset=0;;offset+=1000){
          const res=await client.from('mg_site_db').select('site_id,sub_region').eq('sub_region',sr).order('site_id').range(offset,offset+999);
          if(res.error)throw res.error;
          for(const row of res.data??[])scope.set(String(row.site_id),String(row.sub_region));
          if((res.data??[]).length<1000)break;
        }
      }
      const map=new Map<string,{site_id:string,hourly:number,monthly:number}>();
      let skipped=0;
      for(const r of raw){
        const get=(name:string)=>{const k=Object.keys(r).find(k=>k.trim().toLowerCase()===name.toLowerCase());return k? r[k]:undefined;};
        const id=String(get('SITE_ID')??'').trim(), sub=String(get('Sub-Region')??'').trim().replace(/^c(?:entral)?[\s-]*([1-6])$/i,'Central-$1');
        if(String(get('Sharing Status')??'').trim().toLowerCase()!=='self sites'){skipped++;continue;}
        const h=Number(get('Per Hour')), m=Number(get('KWH'));
        if(scope.get(id)!==sub||!canWrite(id,sub)||!Number.isFinite(h)||!Number.isFinite(m)||h<=0||m<=0){skipped++;continue;}
        const old=map.get(id);if(old&&(old.hourly!==h||old.monthly!==m))throw Error('Conflicting duplicate Site ID '+id);
        map.set(id,{site_id:id,hourly:h,monthly:m});
      }
      const list=[...map.values()];
      if(!list.length)throw Error('No valid sites within your RMS write permissions. Use an authorized RM or admin account; verify Excel headers SITE_ID, Sub-Region, Sharing Status, KWH, Per Hour.');
      const summary=regions.map(sr=>sr+': '+list.filter(r=>scope.get(r.site_id)===sr).length).join('\n');
      if(!confirm('Import RMS working — '+list.length+' sites\n'+summary+'\n'+skipped+' rows skipped. Existing values for missing or invalid sites will be retained.')){setImp(null);return;}
      let done=0;
      for(let i=0;i<list.length;i+=100){
        setRmsProgress(35+Math.floor(64*done/list.length));setImp({kind:'info',text:'Saving RMS: '+done+' / '+list.length+' sites · '+skipped+' skipped'});
        const batch=list.slice(i,i+100), now=new Date().toISOString();
        const a=await client.from('meter_rms_criteria').upsert(batch.map(r=>({site_code:r.site_id,hourly_kwh:r.hourly,updated_at:now})),{onConflict:'site_code'});
        if(a.error)throw Error('Hourly import stopped after '+done+' complete sites: '+a.error.message);
        const b=await client.from('mg_master_rms_consumption').upsert(batch.map(r=>({site_id:r.site_id,rms_kwh:r.monthly,source:'RMS Working Excel',updated_at:now})),{onConflict:'site_id'});
        if(b.error)throw Error('Monthly import stopped after '+done+' complete sites; latest hourly batch may already be saved: '+b.error.message);
        done+=batch.length;
      }
      setRmsProgress(100);setImp({kind:'ok',text:done+' RMS sites updated; '+skipped+' rows skipped.'});setReload(x=>x+1);
    }catch(e){setImp({kind:'err',text:'RMS import: '+(e instanceof Error?e.message:String(e))});setReload(x=>x+1);}
  }

  useEffect(() => {
    let live = true; setBusy(true); setErr(''); setRows([]); setPick(''); setQ('');
    (async () => {
      const all: Row[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client.from(m.view).select(m.cols.map(c => c.key).filter(k=>(kind!=='rms'||k!=='rms_variance')&&(kind!=='hq'||!['latest_bill_month','latest_billed_kwh','hq_excess','hq_variance','hq_status'].includes(k))).concat(m.filter).filter((v, i, a) => a.indexOf(v) === i).join(',')).eq('sub_region', region).order(m.order, { ascending: ['site_id', 'visit1_required_by'].includes(m.order), nullsFirst: false }).range(from, from + 999);
        if (error) { if (live) setErr(error.message); break; }
        all.push(...((data ?? []) as unknown as Row[])); if (!data || data.length < 1000) break;
      }
      if(kind==='rms'){for(const r of all){const rms=Number(r.rms_monthly_kwh), bill=r.latest_billed_kwh; r.rms_status=!(rms>0)?'No RMS data':bill==null?'No bill':Number(bill)>rms?'Above RMS':'Within RMS';r.rms_variance=rms>0&&bill!=null?(Number(bill)-rms)/rms*100:null;}}
      if(kind==='hq'){
        const bills=new Map<string,Row>();
        for(let offset=0;;offset+=1000){
          const res=await client.from('mg_billing_by_site').select('site_id,billing_month,billed_kwh').eq('sub_region',region).not('billed_kwh','is',null).order('billing_month',{ascending:false}).order('site_id').range(offset,offset+999);
          if(res.error){if(live){setErr(res.error.message);setBusy(false);}return;}
          for(const b of res.data??[])if(!bills.has(String(b.site_id)))bills.set(String(b.site_id),b);
          if((res.data??[]).length<1000)break;
        }
        for(const r of all){const b=bills.get(String(r.site_id)), locked=Number(r.hq_locked_kwh), actual=b?.billed_kwh;
          r.latest_bill_month=b?.billing_month??null;r.latest_billed_kwh=actual??null;
          r.hq_status=!(locked>0)?'HQ Locked missing':actual==null?'No bill':Number(actual)>locked?'Above HQ Locked':'Within HQ Locked';
          r.hq_excess=locked>0&&actual!=null?Math.max(0,Number(actual)-locked):null;
          r.hq_variance=locked>0&&actual!=null?(Number(actual)-locked)/locked*100:null;
        }
      }
      if (live) { setRows(all); setBusy(false); if (kind === 'high') setPick(String(all.map(r => r.bill_month).sort().pop() ?? '')); }
    })();
    return () => { live = false; };
  }, [client, region, kind, m, reload]);

  const uniqueHigh = (list: Row[]) => {
    const bySite = new Map<string, Row>();
    for (const r of list) {
      const id = String(r.site_id);
      const old = bySite.get(id);
      if (!old || String(r.bill_month) > String(old.bill_month) || (String(r.bill_month) === String(old.bill_month) && Number(r.excess_kwh) > Number(old.excess_kwh))) bySite.set(id,r);
    }
    return [...bySite.values()].sort((a,b)=>Number(b.excess_kwh)-Number(a.excess_kwh));
  };
  const uniqueReasons = (list: Row[]) => {
    const bySite=new Map<string,Row>();
    for(const r of list){const id=String(r.site_id);const old=bySite.get(id);if(!old||(String(r.reason_month??'')>String(old.reason_month??'')||(String(r.reason_month??'')===String(old.reason_month??'')&&String(r.standard_reason??'')===String(r.latest_reason??'')&&String(old.standard_reason??'')!==String(old.latest_reason??''))))bySite.set(id,r);}
    return [...bySite.values()].sort((a,b)=>String(b.reason_month??'').localeCompare(String(a.reason_month??''))||String(a.site_id).localeCompare(String(b.site_id)));
  };
  const allCount = (kind === 'high'||kind==='reasons') ? new Set(rows.map(r=>String(r.site_id))).size : rows.length;
  const options = useMemo(() => { const c = new Map<string, number>(); const seen = new Set<string>(); for (const r of (kind==='reasons'?uniqueReasons(rows):rows)) { const k = String(r[kind==='hq'?'hq_status':m.filter] ?? '—'); const id = JSON.stringify([k,String(r.site_id)]); if((kind==='high'||kind==='reasons') && seen.has(id)) continue; seen.add(id); c.set(k, (c.get(k) ?? 0) + 1); } return [...c].sort((a, b) => kind === 'high' ? b[0].localeCompare(a[0]) : b[1] - a[1]); }, [rows, m, kind]);
  const visitValue = (r: Row,key: string) => {
    const v=r[key];
    if(kind!=='latest'||!['visit1_at','visit2_at'].includes(key)||v)return v;
    const due=r[key==='visit1_at'?'visit1_required_by':'visit2_required_by'];
    if(!due)return null;
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Karachi',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
    const part=(k:string)=>today.find(p=>p.type===k)?.value;
    return String(due).slice(0,10)<[part('year'),part('month'),part('day')].join('-')?'Not Done':'Pending';
  };
  const visitState=(r:Row,key:string)=>{const v=visitValue(r,key);return v==='Not Done'?'Not Done':v==='Pending'?'Upcoming':v?'Done':'Unscheduled';};
  const shown = useMemo(() => { const filtered = (kind==='reasons'?uniqueReasons(rows):rows).filter(r => (!pick || (kind==='latest'&&pick.startsWith('visit:')?visitState(r,pick.split(':')[1])===pick.split(':')[2]:pick==='RMS available'?Number(r.rms_monthly_kwh)>0:pick==='HQ Locked available'?Number(r.hq_locked_kwh)>0:String(r[kind==='hq'?'hq_status':m.filter] ?? '—') === pick)) && (!q || String(r.site_id).includes(q.trim()) || String(r.grid ?? '').toLowerCase().includes(q.trim().toLowerCase()))); return kind === 'high' ? uniqueHigh(filtered) : kind==='reasons'?uniqueReasons(filtered): kind==='hq'?filtered.sort((a,b)=>Number(b.hq_excess??0)-Number(a.hq_excess??0)):filtered; }, [rows, pick, q, m, kind]);

  const heat = (r: Row, key: string) => {
    if(kind==='latest'&&['visit1_at','visit2_at'].includes(key)){const v=visitValue(r,key);return v==='Not Done'?{backgroundColor:'#FECACA',color:'#991B1B',fontWeight:700}:v==='Pending'?{backgroundColor:'#FEF9C3',color:'#854D0E',fontWeight:700}:v?{backgroundColor:'#DCFCE7',color:'#166534',fontWeight:700}:undefined;}
    if(kind!=='hq'&&kind!=='rms')return undefined;
    const keys=kind==='hq'?['latest_billed_kwh','hq_excess','hq_variance','hq_status']:['latest_billed_kwh','excess_vs_rms_kwh','billed_to_rms_ratio','rms_variance','rms_status'];
    if(!keys.includes(key))return undefined;
    const v=r[kind==='hq'?'hq_variance':'rms_variance'];
    if(v==null||!Number.isFinite(Number(v)))return {backgroundColor:'#F1F5F9',color:'#475569',fontWeight:600};
    const n=Number(v);
    const [backgroundColor,color]=n<=0?['#DCFCE7','#166534']:n<=10?['#FEF9C3','#854D0E']:n<=25?['#FFEDD5','#9A3412']:n<=50?['#FECACA','#B91C1C']:['#991B1B','#FFFFFF'];
    return {backgroundColor,color,fontWeight:700};
  };
  async function exportXlsx() {
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet(m.title.slice(0, 31));
    ws.columns = [{ header: 'Sub-Region', key: '_sr', width: 12 }, ...m.cols.map(c => ({ header: c.label, key: c.key, width: Math.max(12, c.label.length + 3) }))];
    for (const r of shown) ws.addRow({ _sr: region, ...Object.fromEntries(m.cols.map(c => [c.key, visitValue(r,c.key) == null ? null : c.num ? Number(r[c.key]) : /month$/.test(c.key) ? String(r[c.key]).slice(0, 7) : visitValue(r,c.key)])) });
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF164D43' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.eachRow((row, i) => { if (i > 1) {row.alignment = { horizontal: 'center' };const r=shown[i-2];if(r)m.cols.forEach((c,j)=>{const h=heat(r,c.key);if(h){const cell=row.getCell(j+2);cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF'+h.backgroundColor.slice(1)}};cell.font={bold:true,color:{argb:'FF'+h.color.slice(1)}};}});} });
    ws.getColumn(2).font = { bold: true };
    const blob = new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${m.title.replace(/\s+/g, '_')}_${region.replace('Central-', 'C')}${pick ? '_' + pick.slice(0, 7) : ''}.xlsx`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  if(centralUpload)return <section style={{padding:16,margin:'12px 0',background:'#fff',borderRadius:12}}><label className="photo-btn" style={{display:'inline-flex',alignItems:'center',gap:8,cursor:'pointer'}}><Upload size={16}/> Upload RMS Working — All Central<input type="file" accept=".xlsx,.csv" hidden disabled={imp?.kind==='info'} onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void importRms(f);}}/></label>{imp&&<div className={'mg-bill-note '+imp.kind}>{imp.text}{imp.kind==='info'&&<div><progress max={100} value={rmsProgress} style={{width:'90%'}}/> {rmsProgress}%</div>}</div>}</section>;
  return <section className="mg-reading-panel mg-masters">
    <div className="mg-section-title"><Database size={20} /> Masters — {region}</div>
    <div className="hb-subtabs">{(Object.keys(MASTERS) as Kind[]).map(k => <button key={k} type="button" className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{MASTERS[k].title}</button>)}</div>
    <p className="hb-note">{m.note}</p>
    <div className="mg-due-chips">
      <button type="button" className={'mg-due-chip all' + (!pick ? ' on' : '')} onClick={() => setPick('')}><b>{allCount.toLocaleString()}</b>{kind === 'high' ? 'All unique sites' : 'All'}</button>
      {kind==='rms'&&<button type="button" className={'mg-due-chip'+(pick==='RMS available'?' on':'')} onClick={()=>setPick('RMS available')}><b>{rows.filter(r=>Number(r.rms_monthly_kwh)>0).length}</b>RMS available</button>}
      {kind==='hq'&&<button type="button" className={'mg-due-chip'+(pick==='HQ Locked available'?' on':'')} onClick={()=>setPick('HQ Locked available')}><b>{rows.filter(r=>Number(r.hq_locked_kwh)>0).length}</b>HQ Locked available</button>}
      {kind!=='latest'&&options.filter(([k])=>kind!=='reasons'||k!=='Multiple-month bill').slice(0, kind==='reasons'?options.length:kind === 'high' ? 13 : 8).map(([k, n]) => <button key={k} type="button" style={kind==='reasons'?{backgroundColor:({'As per meter reading':'#DCFCE7','Excessive units charged':'#FEE2E2','Network expansion / load':'#DBEAFE','Estimated billing':'#FEF3C7','Meter faulty':'#FFEDD5','CP theft by owner':'#FCE7F3','Multiple-month bill':'#EDE9FE'} as Record<string,string>)[k]??'#E2E8F0',color:'#172F35',borderColor:pick===k?'#145D50':'#CBD5E1',fontWeight:600}:kind==='hq'||kind==='rms'?{color:['Above HQ Locked','Above RMS'].includes(k)?'#b42318':['Within HQ Locked','Within RMS'].includes(k)?'#087443':undefined}:undefined} className={'mg-due-chip' + (pick === k ? ' on' : '')} onClick={() => setPick(pick === k ? '' : k)}><b>{n.toLocaleString()}</b>{kind === 'high' ? fmt({ key: 'bill_month', label: '' }, k) : k}</button>)}
    </div>
    {kind==='latest'&&<div style={{display:'flex',flexWrap:'wrap',gap:20,margin:'12px 0'}}>{['visit1_at','visit2_at'].map((key,i)=>{const scheduled=rows.filter(r=>visitState(r,key)!=='Unscheduled').length;const done=rows.filter(r=>visitState(r,key)==='Done').length;const overdue=rows.filter(r=>visitState(r,key)==='Not Done').length;return <section key={key} style={{flex:'1 1 320px'}}><strong>{i===0?'First':'Second'} visit compliance · {scheduled} scheduled</strong><div style={{fontSize:12,margin:'4px 0'}}>Due visit completion: {done+overdue? (100*done/(done+overdue)).toFixed(1)+'%':'—'}</div><div className="mg-due-chips">{[['Done','#DCFCE7','#166534'],['Not Done','#FEE2E2','#991B1B'],['Upcoming','#FEF3C7','#92400E']].map(([status,bg,fg])=>{const p='visit:'+key+':'+status;return <button key={p} type="button" className={'mg-due-chip'+(pick===p?' on':'')} style={{backgroundColor:bg,color:fg,borderColor:pick===p?fg:undefined}} onClick={()=>setPick(pick===p?'':p)}><b>{rows.filter(r=>visitState(r,key)===status).length}</b>{status}</button>})}</div></section>})}</div>}
    {(kind==='hq'||kind==='rms')&&<div style={{display:'flex',flexWrap:'wrap',gap:6,margin:'8px 0 12px',alignItems:'center',fontSize:12}}><strong>Variance heatmap:</strong>{[['≤ 0%','#DCFCE7','#166534'],['>0–10%','#FEF9C3','#854D0E'],['>10–25%','#FFEDD5','#9A3412'],['>25–50%','#FECACA','#B91C1C'],['>50%','#991B1B','#FFFFFF'],['Missing','#F1F5F9','#475569']].map(([label,bg,fg])=><span key={label} style={{backgroundColor:bg,color:fg,padding:'4px 8px',borderRadius:4,fontWeight:700}}>{label}</span>)}</div>}
    <div className="mg-due-tools">
      <label className="mg-masters-search"><Search size={15} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="Site ID or grid" /></label>
      
      {kind === 'hq' && <>
        <button type="button" className="photo-btn" disabled={!rows.length} onClick={() => void criteriaTemplate()}><FileSpreadsheet size={16} /> Criteria template</button>
        <label className="photo-btn" style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}><Upload size={16} /> Import criteria
          <input type="file" accept=".xlsx,.csv" hidden onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importCriteria(f); }} /></label>
      </>}
      <button type="button" className="primary" disabled={!shown.length} onClick={() => void exportXlsx()}><Download size={16} /> Export Excel ({shown.length.toLocaleString()})</button>
    </div>
    {imp && <div className={'mg-bill-note ' + imp.kind} onClick={() => {if(imp.kind!=='info')setImp(null)}}>{imp.text}{kind==='rms'&&imp.kind==='info'&&<div style={{marginTop:8,display:'flex',alignItems:'center',gap:10}}><progress max={100} value={rmsProgress} style={{flex:1,height:16}}/><strong>{rmsProgress}%</strong></div>}</div>}
    {err && <div className="mg-bill-note err">{err}</div>}
    <div className="table-wrap"><table className="mg-bill-table"><thead><tr>{m.cols.map(c => <th key={c.key}>{c.label}</th>)}</tr></thead>
      <tbody>{busy ? <tr><td colSpan={m.cols.length} className="mg-bill-empty-row">Loading…</td></tr>
        : shown.slice(0, 500).map((r, i) => <tr key={String(r.site_id) + String(r.bill_month ?? '') + i}>{m.cols.map(c => <td key={c.key} style={heat(r,c.key)} className={((c.key==='hq_status'&&r[c.key]==='Above HQ Locked') || (c.key==='hq_excess'&&Number(r[c.key])>0) || c.key === 'excess_kwh' || (c.key === 'rms_status' && r[c.key] === 'Above RMS') || (c.key === 'excess_vs_rms_kwh' && Number(r[c.key]) > 0) || (c.key === 'visit_status' && /overdue/.test(String(r[c.key])))) ? 'bad' : (c.key === 'visit_status' && /done/.test(String(r[c.key]))) ? 'ok' : ''}>{c.key === 'site_id' ? <b>{fmt(c, r[c.key])}</b> : ['visit1_at','visit2_at'].includes(c.key)&&!r[c.key]?String(visitValue(r,c.key)??'—'):fmt(c, r[c.key])}</td>)}</tr>)}
        {!busy && !shown.length && <tr><td colSpan={m.cols.length} className="mg-bill-empty-row">No rows.</td></tr>}</tbody></table></div>
    {shown.length > 500 && <small>Showing 500 of {shown.length.toLocaleString()} — the Excel export has all rows.</small>}
  </section>;
}
