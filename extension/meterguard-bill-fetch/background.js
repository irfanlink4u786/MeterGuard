// MeterGuard Bill Fetch — background worker.
// MeterGuard asks for a site's bill; this opens the DISCO page in a new tab and remembers which site that tab is for.
// When the bill is on screen (after the user typed the CAPTCHA), the page is printed to PDF and handed to MeterGuard.
const PITC = { FESCO: 'fescobill', MEPCO: 'mepcobill', GEPCO: 'gepcobill', IESCO: 'iescobill', PESCO: 'pescobill', HESCO: 'hescobill', SEPCO: 'sepcobill', QESCO: 'qescobill', TESCO: 'tescobill', LESCO: 'lescobill' };

async function getJobs() { return (await chrome.storage.session.get('jobs')).jobs || {}; }
// Several bill tabs open at once: every change to the tab→site list is made one at a time, otherwise two tabs
// updating it together overwrite each other (a tab then loses its own-session mark or stays "priming").
let jobChain = Promise.resolve();
function updateJobs(fn) { const p = jobChain.then(async () => { const jobs = await getJobs(); fn(jobs); await chrome.storage.session.set({ jobs }); }); jobChain = p.catch(() => {}); return p; }
function setJob(tabId, job) { return updateJobs(jobs => { if (job) jobs[tabId] = job; else delete jobs[tabId]; }); }

// ── Separate DISCO session per bill tab (CAPTCHA Desk) ─────────────────────────────────────────────
// A DISCO website keeps one CAPTCHA per browser session, so two bill pages open at once cancel each other.
// Each desk tab therefore gets its own cookie jar, exactly as if every bill were opened in a different browser:
// the tab's requests to the DISCO carry only that tab's cookies (a session rule per tab), and cookies the DISCO
// sets for that tab are kept for it alone. Every CAPTCHA is still read and typed by the operator.
const DISCO_HOSTS = ['bill.pitc.com.pk', 'bill.lesco.gov.pk'];
const DISCO_URLS = ['https://bill.pitc.com.pk/*', 'https://bill.lesco.gov.pk/*', 'https://bill.lesco.gov.pk:36269/*', 'https://bill.lesco.gov.pk:36260/*'];
const LESCO_PRIME = 'https://bill.lesco.gov.pk:36269/Modules/CustomerBillN/CustomerMenu.asp';
async function waitSession(tabId) {
  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 200));
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return;
    const jar = (await getJars())[tabId] || {};
    if (t.status === 'complete' && Object.keys(jar).some(k => /sess/i.test(k))) { await jarChain; await new Promise(r => setTimeout(r, 250)); primed[tabId] = 'yes'; return; }
  }
  primed[tabId] = 'timeout';
}
async function getJars() { return (await chrome.storage.session.get('jars')).jars || {}; }
let jarChain = Promise.resolve();
let lastJarError = '';
const primed = {};
const jarTask = fn => (jarChain = jarChain.then(fn).catch(e => { lastJarError = String(e && e.message || e).slice(0, 120); }));
async function applyJar(tabId, jar) {
  const value = Object.entries(jar || {}).map(([k, v]) => k + '=' + v).join('; ');
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [tabId],
    addRules: [{ id: tabId, priority: 1, condition: { tabIds: [tabId], requestDomains: DISCO_HOSTS },
      action: { type: 'modifyHeaders', requestHeaders: [value ? { header: 'cookie', operation: 'set', value } : { header: 'cookie', operation: 'remove' }] } }]
  });
}
function isolateTab(tabId, jar = {}) {
  return jarTask(async () => { const jars = await getJars(); jars[tabId] = jar; await chrome.storage.session.set({ jars }); await applyJar(tabId, jar); });
}
function releaseTab(tabId) {
  return jarTask(async () => { const jars = await getJars(); if (!(tabId in jars)) return; delete jars[tabId]; await chrome.storage.session.set({ jars }); await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId] }); });
}
chrome.webRequest.onHeadersReceived.addListener(d => {
  if (d.tabId < 0) return;
  const sets = (d.responseHeaders || []).filter(h => h.name.toLowerCase() === 'set-cookie').map(h => h.value || '');
  if (!sets.length) return;
  jarTask(async () => {
    const jars = await getJars(); if (!(d.tabId in jars)) return;
    const jar = jars[d.tabId];
    for (const line of sets.flatMap(v => v.split('\n'))) {
      const first = line.split(';')[0], i = first.indexOf('=');
      if (i < 1) continue;
      const name = first.slice(0, i).trim(), value = first.slice(i + 1).trim();
      const expired = /expires=([^;]+)/i.test(line) && Date.parse(line.match(/expires=([^;]+)/i)[1]) < Date.now();
      if (!value || expired || /max-age=0/i.test(line)) { delete jar[name]; continue; }
      // Classic ASP names its session cookie ASPSESSIONIDxxxx: keep only the newest one.
      if (/^ASPSESSIONID/i.test(name)) for (const k of Object.keys(jar)) if (/^ASPSESSIONID/i.test(k)) delete jar[k];
      jar[name] = value;
    }
    await chrome.storage.session.set({ jars }); await applyJar(d.tabId, jar);
  });
}, { urls: DISCO_URLS }, ['responseHeaders', 'extraHeaders']);

async function toApp(job, msg) {
  try { await chrome.tabs.sendMessage(job.appTab, { ...msg, site: job.site }); } catch (e) { /* MeterGuard tab closed */ }
}

async function openJob(job) {
  const disco = (job.disco || '').toUpperCase();
  let url;
  if (disco === 'LESCO' && job.lescoMenu !== false) url = chrome.runtime.getURL('lesco.html') + '#' + encodeURIComponent(JSON.stringify(job));
  else if (PITC[disco]) url = 'https://bill.pitc.com.pk/' + PITC[disco];
  else return toApp(job, { type: 'mg-bill-error', error: 'No web bill page known for ' + (job.disco || 'this DISCO') });
  // CAPTCHA Desk: the bill page loads in a background tab with its own DISCO session; its CAPTCHA is shown and typed in MeterGuard.
  let tab;
  // Separate sessions per tab did not work with LESCO (one valid CAPTCHA per browser), so desk tabs use the
  // normal browser session and MeterGuard shows one CAPTCHA per DISCO website at a time. Only a job that
  // explicitly asks for isolation (none at present) gets its own session.
  if (job.desk && !job.isolate) {
    tab = await chrome.tabs.create({ url, active: false });
    await setJob(tab.id, job);
  } else if (job.desk) {
    tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    await setJob(tab.id, { ...job, isolated: true });
    await isolateTab(tab.id);
    // Prime the tab's own session first: load the DISCO page once and wait until its session cookie is in the
    // tab's rule. Only then load the real page, so the page and its CAPTCHA picture share one session.
    await setJob(tab.id, { ...job, isolated: true, priming: true });
    await chrome.tabs.update(tab.id, { url: disco === 'LESCO' ? LESCO_PRIME : url });
    await waitSession(tab.id);
    if (disco === 'LESCO') {
      // Submit the reference from LESCO's own search page so the challenge and form share its session.
      await setJob(tab.id, { ...job, isolated: true, lescoPost: true });
      await chrome.tabs.update(tab.id, { url: LESCO_PRIME });
    } else {
      await setJob(tab.id, { ...job, isolated: true });
      await chrome.tabs.update(tab.id, { url });
    }
  } else {
    tab = await chrome.tabs.create({ url, active: true });
    await setJob(tab.id, job);
  }
  toApp(job, { type: 'mg-bill-status', status: 'opened', text: job.desk ? 'Bill page loading…' : 'Bill page opened — type the CAPTCHA there.' });
}

async function capture(tabId, job, pageUrl) {
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
    const res = await chrome.debugger.sendCommand(target, 'Page.printToPDF', { printBackground: true, preferCSSPageSize: true, paperWidth: 8.27, paperHeight: 11.69, marginTop: 0.2, marginBottom: 0.2, marginLeft: 0.2, marginRight: 0.2 });
    await chrome.debugger.detach(target).catch(() => {});
    await toApp(job, { type: 'mg-bill', pdf: res.data, url: pageUrl });
    await setJob(tabId, null);
    if (job.closeTab !== false) setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), 400);
    if (!job.desk) chrome.tabs.update(job.appTab, { active: true }).catch(() => {});
  } catch (e) {
    await chrome.debugger.detach(target).catch(() => {});
    toApp(job, { type: 'mg-bill-error', error: 'Could not save the bill as PDF: ' + (e && e.message || e) });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    if (msg.type === 'mg-fetch') { await openJob({ ...msg.job, appTab: sender.tab.id }); reply({ ok: true }); return; }
    // CAPTCHA Desk commands from MeterGuard, addressed by site code.
    if (/^mg-desk-/.test(msg.type)) {
      if (msg.type === 'mg-desk-open') { await openJob({ ...msg.job, desk: true, appTab: sender.tab.id }); reply({ ok: true }); return; }
      const all = await getJobs();
      const id = Object.keys(all).find(k => all[k].site === msg.site);
      if (!id) { reply({ ok: false }); return; }
      const tabId = Number(id);
      if (msg.type === 'mg-desk-solve') await chrome.tabs.sendMessage(tabId, { type: 'mg-solve', code: msg.code }).catch(() => {});
      if (msg.type === 'mg-desk-reload') await chrome.tabs.sendMessage(tabId, { type: 'mg-new-captcha' }).catch(() => chrome.tabs.reload(tabId));
      if (msg.type === 'mg-desk-show') await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      if (msg.type === 'mg-desk-close') { await updateJobs(jobs => { if (jobs[id]) jobs[id].silent = true; }); await chrome.tabs.remove(tabId).catch(() => {}); }
      reply({ ok: true }); return;
    }
    if (msg.type === 'mg-save-manual') {
      const tabs = await chrome.tabs.query({ url: ['https://meterguard-51oi-three.vercel.app/*', 'https://*.vercel.app/*', 'http://localhost/*'] });
      const app = tabs.find(t => /meterguard/i.test(t.url || '')) || tabs[0];
      if (!app) { reply({ ok: false, error: 'Open MeterGuard → Fetch Latest Bills (Web) in another tab first, then press again.' }); return; }
      reply({ ok: true });
      await capture(sender.tab.id, { appTab: app.id, site: null, closeTab: false }, msg.url);
      return;
    }
    const jobs = await getJobs(), job = sender.tab && jobs[sender.tab.id];
    if (msg.type === 'mg-job?') { reply({ job: job || null }); return; }
    if (!job) { reply({ ok: false }); return; }
    if (msg.type === 'mg-bill-ready') { reply({ ok: true }); await capture(sender.tab.id, job, msg.url); return; }
    if (msg.type === 'mg-captcha') {
      // Diagnostics shown on the CAPTCHA card: this tab's own cookies, its session rule and any error.
      let diag = '';
      try {
        const tabId = sender.tab.id, jar = (await getJars())[tabId];
        const rule = (await chrome.declarativeNetRequest.getSessionRules()).find(r => r.id === tabId);
        const h = rule && rule.action.requestHeaders && rule.action.requestHeaders[0];
        diag = 'v' + chrome.runtime.getManifest().version + ' · primed ' + (primed[tabId] || '-') + ' · cookies ' + (jar ? (Object.keys(jar).join(',') || 'none') : 'no jar')
          + ' · rule ' + (h ? h.operation + (h.value ? '(' + h.value.length + ')' : '') : 'none') + (lastJarError ? ' · err ' + lastJarError : '');
      } catch (e) { diag = 'diag error ' + (e && e.message || e); }
      await toApp(job, { type: 'mg-captcha', image: msg.image, attempt: msg.attempt, note: msg.note, diag }); reply({ ok: true }); return;
    }
    if (msg.type === 'mg-page-status') { await toApp(job, { type: 'mg-bill-status', status: msg.status, text: msg.text }); reply({ ok: true }); return; }
    reply({ ok: false });
  })();
  return true;
});

chrome.tabs.onRemoved.addListener(async tabId => {
  releaseTab(tabId);
  const jobs = await getJobs(), job = jobs[tabId];
  if (job) { await setJob(tabId, null); if (!job.silent) toApp(job, { type: 'mg-bill-status', status: 'closed', text: 'Bill tab closed before the bill was saved.' }); }
});

// A bill that the DISCO page opens in a new window belongs to the same site.
chrome.tabs.onCreated.addListener(async tab => {
  if (tab.openerTabId == null) return;
  const jobs = await getJobs(), job = jobs[tab.openerTabId];
  if (job) {
    if (job.isolated) { const jars = await getJars(); await isolateTab(tab.id, { ...(jars[tab.openerTabId] || {}) }); }
    await setJob(tab.id, job); await setJob(tab.openerTabId, null);
  }
});

// Toolbar button: saves the bill on the current tab, however it was opened.
async function appTab() {
  const tabs = await chrome.tabs.query({ url: ['https://meterguard-51oi-three.vercel.app/*', 'https://*.vercel.app/*', 'http://localhost/*'] });
  return tabs.find(t => /meterguard/i.test(t.url || '')) || tabs[0] || null;
}
async function badge(tabId, text, color, title) {
  await chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (title) await chrome.action.setTitle({ tabId, title }).catch(() => {});
}
chrome.action.onClicked.addListener(async tab => {
  if (!/^https:\/\/bill\.(pitc\.com\.pk|lesco\.gov\.pk)/.test(tab.url || '')) { await badge(tab.id, '?', '#b45309', 'Open a DISCO web bill first, then click to save it to MeterGuard.'); return; }
  const app = await appTab();
  if (!app) { await badge(tab.id, '!', '#b91c1c', 'Open MeterGuard → Fetch Latest Bills (Web) in another tab, then click again.'); return; }
  await badge(tab.id, '…', '#164d43', 'Saving to MeterGuard…');
  const jobs = await getJobs(), job = jobs[tab.id];
  await capture(tab.id, job ? job : { appTab: app.id, site: null, closeTab: false }, tab.url);
  await badge(tab.id, '✓', '#15803d', 'Sent to MeterGuard — see Fetch Latest Bills (Web).');
});
