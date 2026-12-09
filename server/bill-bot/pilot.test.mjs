import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
test('five-site pilot retrieves only PDF responses and records failures', async () => {
 const dir=await mkdtemp(join(tmpdir(),'mg-pilot-'));
 try {
 const preload=join(dir,'mock.mjs');
 await writeFile(preload,`globalThis.fetch=async (url,options)=>{
 const u=new URL(url);
 if(u.pathname.endsWith('/meter_sites')) return Response.json([{id:u.searchParams.get('site_code').slice(3)}]);
 if(u.pathname.endsWith('/meter_site_accounts')) return Response.json([{reference_no:'12345678901234',disco:'MEPCO'}]);
 if(u.hostname==='provider.example') {
 globalThis.n=(globalThis.n||0)+1;
 return new Response(globalThis.n===3?'not a PDF':'%PDF-1.4 mock');
 }
 throw Error('Unexpected URL');
 };`);
 const script=fileURLToPath(new URL('./pilot.mjs',import.meta.url));
 const code=await new Promise((resolve,reject)=>{
 const child=spawn(process.execPath,['--import',preload,script],{cwd:dir,env:{...process.env,SUPABASE_URL:'https://db.example',SUPABASE_SERVICE_ROLE_KEY:'mock',BILL_PROVIDER_URL:'https://provider.example/bill',BILL_PROVIDER_TOKEN:'mock'},stdio:'ignore'});
 child.on('error',reject);child.on('exit',resolve);
 });
 assert.equal(code,1);
 const results=JSON.parse(await readFile(join(dir,'pilot-output/results.json'),'utf8'));
 assert.equal(results.length,5);
 assert.equal(results.filter(r=>r.status==='retrieved_unverified').length,4);
 assert.equal(results[2].status,'failed');
 assert.equal(results[2].site,'40031');
 } finally {await rm(dir,{recursive:true,force:true});}
});
