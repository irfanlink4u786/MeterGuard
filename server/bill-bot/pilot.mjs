// Provider adapter must be an authorized HTTPS billing endpoint returning a PDF.
import { mkdir, writeFile } from 'node:fs/promises';
const sites = ['4055','40030','40031','40106','40110'];
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BILL_PROVIDER_URL, BILL_PROVIDER_TOKEN } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !BILL_PROVIDER_URL || !BILL_PROVIDER_TOKEN) throw new Error('Missing server configuration');
const provider = new URL(BILL_PROVIDER_URL);
if (provider.protocol !== 'https:') throw new Error('HTTPS provider required');
const headers = {apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:'Bearer '+SUPABASE_SERVICE_ROLE_KEY};
async function read(table, params) {
 const r=await fetch(new URL('/rest/v1/'+table+'?'+new URLSearchParams(params),SUPABASE_URL),{headers,signal:AbortSignal.timeout(30000)});
 if(!r.ok) throw new Error('Database read failed: '+r.status);
 return r.json();
}
await mkdir('pilot-output',{recursive:true,mode:0o700});
const results=[];
for(const code of sites){
 try{
 const rows=await read('meter_sites',{select:'id,site_code',sub_region:'eq.Central-3',site_code:'eq.'+code});
 if(rows.length!==1) throw new Error('Site not uniquely identified');
 const accounts=await read('meter_site_accounts',{select:'reference_no,disco',site_id:'eq.'+rows[0].id});
 if(accounts.length!==1 || !/^\d{14}$/.test(accounts[0].reference_no)||accounts[0].disco?.toUpperCase()!=='MEPCO') throw new Error('Invalid account');
 const r=await fetch(provider,{method:'POST',redirect:'error',headers:{Authorization:'Bearer '+BILL_PROVIDER_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({disco:'MEPCO',reference_no:accounts[0].reference_no}),signal:AbortSignal.timeout(60000)});
 if(!r.ok) throw new Error('Provider HTTP '+r.status);
 const bytes=Buffer.from(await r.arrayBuffer());
 if(bytes.length>20*1024*1024 || bytes.subarray(0,5).toString()!=='%PDF-') throw new Error('Invalid PDF response');
 await writeFile('pilot-output/'+code+'.pdf',bytes,{mode:0o600});
 results.push({site:code,status:'retrieved_unverified'});
 }catch(e){results.push({site:code,status:'failed',reason:e.message});}
 await writeFile('pilot-output/results.json',JSON.stringify(results,null,2),{mode:0o600});
}
console.log(results.map(({site,status})=>({site,status})));
if(results.some(r=>r.status==='failed')) process.exitCode=1;
