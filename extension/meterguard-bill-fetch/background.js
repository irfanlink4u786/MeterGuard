// MeterGuard Bill Fetch — background worker.
// MeterGuard asks for a site's bill; this opens the DISCO page in a new tab and remembers which site that tab is for.
// When the bill is on screen (after the user typed the CAPTCHA), the page is printed to PDF and handed to MeterGuard.
const PITC = { FESCO: 'fescobill', MEPCO: 'mepcobill', GEPCO: 'gepcobill', IESCO: 'iescobill', PESCO: 'pescobill', HESCO: 'hescobill', SEPCO: 'sepcobill', QESCO: 'qescobill', TESCO: 'tescobill', LESCO: 'lescobill' };

async function getJobs() { return (await chrome.storage.session.get('jobs')).jobs || {}; }
async function setJob(tabId, job) { const jobs = await getJobs(); if (job) jobs[tabId] = job; else delete jobs[tabId]; await chrome.storage.session.set({ jobs }); }

async function toApp(job, msg) {
  try { await chrome.tabs.sendMessage(job.appTab, { ...msg, site: job.site }); } catch (e) { /* MeterGuard tab closed */ }
}

async function openJob(job) {
  const disco = (job.disco || '').toUpperCase();
  let url;
  if (disco === 'LESCO' && job.lescoMenu !== false) url = chrome.runtime.getURL('lesco.html') + '#' + encodeURIComponent(JSON.stringify(job));
  else if (PITC[disco]) url = 'https://bill.pitc.com.pk/' + PITC[disco];
  else return toApp(job, { type: 'mg-bill-error', error: 'No web bill page known for ' + (job.disco || 'this DISCO') });
  // CAPTCHA Desk: the bill page loads in a background tab; its CAPTCHA is shown and typed in MeterGuard.
  const tab = await chrome.tabs.create({ url, active: !job.desk });
  await setJob(tab.id, job);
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
      if (msg.type === 'mg-desk-close') { all[id].silent = true; await chrome.storage.session.set({ jobs: all }); await chrome.tabs.remove(tabId).catch(() => {}); }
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
    if (msg.type === 'mg-captcha') { await toApp(job, { type: 'mg-captcha', image: msg.image, attempt: msg.attempt, note: msg.note }); reply({ ok: true }); return; }
    if (msg.type === 'mg-page-status') { await toApp(job, { type: 'mg-bill-status', status: msg.status, text: msg.text }); reply({ ok: true }); return; }
    reply({ ok: false });
  })();
  return true;
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const jobs = await getJobs(), job = jobs[tabId];
  if (job) { await setJob(tabId, null); if (!job.silent) toApp(job, { type: 'mg-bill-status', status: 'closed', text: 'Bill tab closed before the bill was saved.' }); }
});

// A bill that the DISCO page opens in a new window belongs to the same site.
chrome.tabs.onCreated.addListener(async tab => {
  if (tab.openerTabId == null) return;
  const jobs = await getJobs(), job = jobs[tab.openerTabId];
  if (job) { await setJob(tab.id, job); await setJob(tab.openerTabId, null); }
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
