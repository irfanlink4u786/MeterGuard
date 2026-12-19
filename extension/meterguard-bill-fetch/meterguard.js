// Bridge between the MeterGuard page and the add-on.
const VERSION = chrome.runtime.getManifest().version;
const hello = () => window.postMessage({ source: 'mg-ext', type: 'ready', version: VERSION }, location.origin);
window.addEventListener('message', e => {
  if (e.source !== window || !e.data || e.data.source !== 'mg-app') return;
  if (e.data.type === 'ping') hello();
  if (e.data.type === 'fetch') chrome.runtime.sendMessage({ type: 'mg-fetch', job: e.data.job });
  // CAPTCHA Desk: open / solve / reload / show / close a site's bill tab.
  if (/^desk-(open|solve|reload|show|close)$/.test(e.data.type)) chrome.runtime.sendMessage({ ...e.data, type: 'mg-' + e.data.type, source: undefined });
});
chrome.runtime.onMessage.addListener(msg => { window.postMessage({ source: 'mg-ext', ...msg }, location.origin); });
hello();
document.addEventListener('DOMContentLoaded', hello);
