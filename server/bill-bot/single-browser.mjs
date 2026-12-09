// Run on an authorized operator workstation with Playwright installed.
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
const {SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY}=process.env;
if(!SUPABASE_URL||!SUPABASE_SERVICE_ROLE_KEY) throw Error('Missing database configuration');
const headers={apikey:SUPABASE_SERVICE_ROLE_KEY,Authorization:'Bearer '+SUPABASE_SERVICE_ROLE_KEY};
async function read(table,params){
 const r=await fetch(new URL('/rest/v1/'+table+'?'+new URLSearchParams(params),SUPABASE_URL),{headers,signal:AbortSignal.timeout(30000)});
 if(!r.ok) throw Error('Database HTTP '+r.status);
 return r.json();
}
const sites=await read('meter_sites',{select:'id',site_code:'eq.4055',sub_region:'eq.Central-3'});
if(sites.length!==1) throw Error('Site not unique');
const accounts=await read('meter_site_accounts',{select:'reference_no,disco',site_id:'eq.'+sites[0].id});
if(accounts.length!==1||!/^\d{14}$/.test(accounts[0].reference_no)||accounts[0].disco?.toUpperCase()!=='MEPCO') throw Error('Invalid account');
const browser=await chromium.launch({headless:false});
const rl=createInterface({input:process.stdin,output:process.stdout});
try{
 const page=await browser.newPage();
 await page.goto('https://bill.pitc.com.pk/mepcobill',{waitUntil:'domcontentloaded',timeout:60000});
 const field=page.locator('input[name="ReferenceNo"],input[name="referenceNo"],input[id="ReferenceNo"]').first();
 if(await field.count()) await field.fill(accounts[0].reference_no);
 else console.log('Reference field not recognized; enter the registered reference in the browser.');
 await rl.question('Complete provider verification in the browser and open the bill. Press Enter when the bill is visible: ');
 const billPage=page.context().pages().at(-1);
 await billPage.waitForLoadState('domcontentloaded',{timeout:60000});
 const body=await billPage.locator('body').innerText();
 if(!body.replace(/\s/g,'').includes(accounts[0].reference_no)||!/units|kwh/i.test(body)) throw Error('Bill content or reference not verified');
 await mkdir('pilot-output',{recursive:true,mode:0o700});
 await billPage.pdf({path:'pilot-output/4055.pdf',format:'A4',printBackground:true});
 console.log('Site 4055 PDF generated; extraction and upload not yet verified.');
}finally{rl.close();await browser.close();}
