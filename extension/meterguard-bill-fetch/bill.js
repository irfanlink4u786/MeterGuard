// Runs on the DISCO bill pages. Does nothing unless MeterGuard opened this tab for a site.
// It fills the site's reference number and puts the cursor in the CAPTCHA box; the CAPTCHA is typed by the user.
// When the bill itself is on screen it asks the add-on to save it as PDF for MeterGuard.
(async () => {
  const { job } = await chrome.runtime.sendMessage({ type: 'mg-job?' }).catch(() => ({ job: null }));
  if (!job) return;

  const visible = el => !!el && el.offsetParent !== null && !el.disabled;
  const status = (s, text) => chrome.runtime.sendMessage({ type: 'mg-page-status', status: s, text }).catch(() => {});

  function banner(text, tone) {
    let b = document.getElementById('mg-fetch-banner');
    if (!b) {
      b = document.createElement('div'); b.id = 'mg-fetch-banner';
      b.style.cssText = 'position:fixed;z-index:2147483647;left:50%;top:10px;transform:translateX(-50%);max-width:92vw;padding:10px 16px;border-radius:10px;font:600 14px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.25);color:#fff';
      document.documentElement.appendChild(b);
    }
    b.style.background = tone === 'warn' ? '#b45309' : tone === 'ok' ? '#15803d' : '#164d43';
    b.textContent = 'MeterGuard · site ' + job.site + ' — ' + text;
  }
  // The banner must not appear in the saved PDF.
  const style = document.createElement('style'); style.textContent = '@media print{#mg-fetch-banner{display:none!important}}';
  document.documentElement.appendChild(style);

  const captchaBox = () => [...document.querySelectorAll('input[type=text],input:not([type])')].find(i => visible(i) && /captcha|code|verif/i.test(i.name + ' ' + i.id + ' ' + (i.placeholder || '')));
  const text = () => (document.body ? document.body.innerText : '').toUpperCase();
  const digits = s => (s || '').replace(/\D/g, '');

  const isBill = () => {
    const t = text();
    return /REFERENCE\s*NO/.test(t) && /(UNITS\s*CONSUMED|PRESENT\s*READING|PREVIOUS\s*READING|METER\s*NO|BILL\s*MONTH)/.test(t) && /(PAYABLE|DUE\s*DATE|BILL\s*MONTH)/.test(t);
  };
  const billShown = isBill();

  // 1. PITC search form: fill the reference, choose U/R, focus the CAPTCHA.
  const search = document.getElementById('searchTextBox');
  if (!billShown && visible(search) && job.ref) {
    const r = document.getElementById('rbSearchByList_0'); if (r) r.checked = true;
    search.value = job.ref;
    const ru = document.getElementById('ruCodeTextBox'); if (ru) ru.value = (job.ru || 'U').toUpperCase() === 'R' ? 'R' : '';
    const cap = document.getElementById('captchaInput');
    if (/INVALID|NOT FOUND|NO RECORD/.test(text()) && sessionStorage.getItem('mg-tried') === job.ref) {
      banner('the DISCO says this reference was not found or the code was wrong. Retype the code, or close this tab to skip.', 'warn');
      status('retry', 'DISCO page reports an invalid code or reference — retype the CAPTCHA or close the tab to skip.');
    } else banner('reference ' + job.ref + ' filled. Type the CAPTCHA code and press Enter.');
    sessionStorage.setItem('mg-tried', job.ref);
    if (cap) { cap.focus(); cap.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('btnSearch')?.click(); } }); }
    status('captcha', 'Waiting for you to type the CAPTCHA on the bill page.');
    return;
  }

  // 2. A page still asking for a code (LESCO CAPTCHA page): focus it and wait for the user.
  const cap = captchaBox();
  if (!billShown && cap) {
    cap.focus();
    banner('type the CAPTCHA code shown on this page and continue.');
    status('captcha', 'Waiting for you to type the CAPTCHA on the bill page.');
    return;
  }

  // 3. LESCO customer menu after the CAPTCHA: open the bill once.
  if (!billShown) {
    const links = [...document.querySelectorAll('a,input[type=submit],input[type=button],button')].filter(visible);
    const go = links.find(l => /(view|print|duplicate|web)\W*(\w+\W*)?bill/i.test(l.innerText || l.value || ''));
    const key = 'mg-clicked:' + location.pathname;
    if (go && !sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, '1');
      banner('opening the bill…');
      go.removeAttribute('target');
      go.click();
      return;
    }
    if (/INVALID|NOT FOUND|NO RECORD|WRONG/.test(text())) {
      banner('the DISCO page reports an error. Go back and retype the code, or close this tab to skip.', 'warn');
      status('retry', 'The DISCO page reports an error (wrong code or account not found).');
    }
    return;
  }

  // 4. The bill is on screen: check it is this site's account, wait for images, then save it.
  const t = digits(text());
  const mine = (job.ref && t.includes(digits(job.ref))) || (job.consumer && t.includes(digits(job.consumer)));
  if (!mine) banner('this bill does not show the site\'s reference / customer ID — it is still sent to MeterGuard for review.', 'warn');
  else banner('bill found — saving it to MeterGuard…', 'ok');
  await new Promise(r => document.readyState === 'complete' ? r() : addEventListener('load', r, { once: true }));
  await Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; setTimeout(r, 4000); })));
  await new Promise(r => setTimeout(r, 700));
  chrome.runtime.sendMessage({ type: 'mg-bill-ready', url: location.href, mine: !!mine });
})();
