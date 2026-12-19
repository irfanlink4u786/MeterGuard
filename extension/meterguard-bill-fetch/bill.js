// Runs on the DISCO bill pages. Does nothing unless MeterGuard opened this tab for a site.
// It fills the site's reference number and puts the cursor in the CAPTCHA box; the CAPTCHA is typed by the user.
// When the bill itself is on screen it asks the add-on to save it as PDF for MeterGuard.
(async () => {

  // Bill pages not opened from MeterGuard (or where the automatic save did not start): a button saves the bill.
  function saveButton(siteLabel) {
    if (document.getElementById('mg-save-btn')) return;
    const b = document.createElement('button'); b.id = 'mg-save-btn';
    b.textContent = '⚡ Save this bill to MeterGuard';
    b.style.cssText = 'position:fixed;z-index:2147483647;right:18px;bottom:18px;padding:12px 18px;border:0;border-radius:12px;background:#164d43;color:#fff;font:700 15px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.3);cursor:pointer';
    b.onclick = async () => {
      b.disabled = true; b.textContent = 'Saving to MeterGuard…';
      const r = await chrome.runtime.sendMessage({ type: 'mg-save-manual', url: location.href }).catch(e => ({ ok: false, error: String(e) }));
      b.textContent = r && r.ok ? '✓ Sent to MeterGuard — see Fetch Latest Bills' : '✗ ' + ((r && r.error) || 'Could not send') ;
      b.style.background = r && r.ok ? '#15803d' : '#b91c1c';
      if (!(r && r.ok)) setTimeout(() => { b.disabled = false; b.textContent = '⚡ Save this bill to MeterGuard'; b.style.background = '#164d43'; }, 5000);
    };
    document.documentElement.appendChild(b);
    const st = document.createElement('style'); st.textContent = '@media print{#mg-save-btn{display:none!important}}'; document.documentElement.appendChild(st);
  }
  async function manualOnly() {
    const capBox = () => [...document.querySelectorAll('input[type=text],input:not([type])')].some(i => i.offsetParent !== null && /captcha|code|verif/i.test(i.name + ' ' + i.id + ' ' + (i.placeholder || '')));
    const byPage = () => !capBox() && !document.getElementById('searchTextBox') && (/\/bill\w*\.aspx/i.test(location.pathname) && !/menu|login|default/i.test(location.pathname) || [...document.querySelectorAll('a,input,button')].some(l => /print\s*bill/i.test(l.innerText || l.value || '')));
    for (let i = 0; i < 12; i++) {
      if (byPage()) { saveButton(); return; }
      const t = [document.body ? document.body.innerText : '', ...[...document.querySelectorAll('iframe,frame')].map(f => { try { return f.contentDocument.body.innerText; } catch { return ''; } })].join('\n').toUpperCase();
      if (/REFERENCE\s*NO/.test(t) && /(UNITS\s*CONSUMED|PRESENT|METER\s*NO|BILL\s*MONTH)/.test(t) && /(PAYABLE|DUE\s*DATE|BILL\s*MONTH)/.test(t)) { saveButton(); return; }
      await new Promise(r => setTimeout(r, 500));
    }
  }
  const reply = await chrome.runtime.sendMessage({ type: 'mg-job?' }).catch(() => null);
  const job = reply && reply.job;
  if (!job) { manualOnly(); return; }
  if (job.priming) return; // the add-on is only collecting this tab's own DISCO session cookie
  // LESCO must receive the reference POST from its own page, preserving the session that issued its CAPTCHA.
  if (job.lescoPost && /bill\.lesco\.gov\.pk/.test(location.host) && !sessionStorage.getItem('mg-posted:' + job.site)) {
    const batch = document.querySelector('[name=txtBatchNo]'), cust = document.querySelector('[name=txtCustID]');
    if (batch || cust) {
      sessionStorage.setItem('mg-posted:' + job.site, '1');
      const ref = job.ref || '';
      if (job.consumer && cust) {
        cust.value = job.consumer;
        const b = cust.form && cust.form.querySelector('[name=btnViewMenu]');
        if (b) b.click(); else if (cust.form) cust.form.submit();
      } else if (batch && batch.form) {
        const f = batch.form, el = n => f.querySelector('[name=' + n + ']');
        batch.value = ref.slice(0, 2);
        if (el('txtSubDiv')) el('txtSubDiv').value = ref.slice(2, 7);
        if (el('txtRefNo')) el('txtRefNo').value = ref.slice(7);
        if (el('cmbRU')) el('cmbRU').value = (job.ru || 'U').toUpperCase() === 'R' ? 'R' : 'U';
        const b = f.querySelector('[name=btnViewMenu]');
        if (b) b.click(); else f.submit();
      }
      return;
    }
  }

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


  // CAPTCHA Desk: send the CAPTCHA picture to MeterGuard and wait for the code the operator types there.
  // The code is always typed by a person; this only carries the picture and the typed code between the two tabs.
  function findCaptchaImage(cap) {
    const shown = [...document.images].filter(i => i.offsetParent !== null && i.width > 20 && i.height > 10);
    let img = shown.find(i => /captcha|codeimage/i.test(i.src + ' ' + i.id + ' ' + i.alt + ' ' + i.className));
    if (!img && cap) {
      const r = cap.getBoundingClientRect();
      img = shown.map(i => { const q = i.getBoundingClientRect(); return { i, d: Math.hypot(q.left - r.left, q.top - r.top) }; }).sort((a, b) => a.d - b.d)[0]?.i;
    }
    return img || null;
  }
  async function imageData(img) {
    // Only forward fully loaded CAPTCHA images. Keep human verification intact.
    if (!img.complete || !img.naturalWidth || !img.naturalHeight) {
      await new Promise(resolve => {
        let timer;
        const done = () => { clearTimeout(timer); img.removeEventListener('load', done); img.removeEventListener('error', done); resolve(); };
        img.addEventListener('load', done); img.addEventListener('error', done);
        timer = setTimeout(done, 6000);
      });
    }
    if (!img.complete || img.naturalWidth < 20 || img.naturalHeight < 10) return null;
    try {
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext('2d').drawImage(img, 0, 0); return c.toDataURL('image/png');
    } catch { return null; }
  }
  async function deskCaptcha(cap, submit) {
    const key = 'mg-desk-attempt:' + job.site;
    const fresh = sessionStorage.getItem('mg-desk-fresh') === '1';
    sessionStorage.removeItem('mg-desk-fresh');
    const attempt = Number(sessionStorage.getItem(key) || 0) + (fresh ? 0 : 1);
    sessionStorage.setItem(key, String(attempt));
    const errText = (text().match(/[^\n]*(INVALID|INCORRECT|WRONG|NOT FOUND|NO RECORD)[^\n]*/) || [])[0];
    let generation = 0;
    const send = async () => {
      const mine = ++generation;
      const img = findCaptchaImage(cap);
      const image = img ? await imageData(img) : null;
      if (mine !== generation) return;
      chrome.runtime.sendMessage({ type: 'mg-captcha', image, attempt,
        note: image ? (attempt > 1 && errText ? errText.trim().slice(0, 140) : null)
          : 'CAPTCHA image unavailable. Open this bill tab to verify the image, or refresh it.' }).catch(() => {});
    };
    chrome.runtime.onMessage.addListener(m => {
      if (m.type === 'mg-solve' && m.code) { cap.value = String(m.code).trim(); cap.dispatchEvent(new Event('input', { bubbles: true })); banner('code received — opening the bill…'); submit(); }
      if (m.type === 'mg-new-captcha') {
        const img = findCaptchaImage(cap), btn = document.getElementById('refreshCaptcha');
        ++generation;
        if (btn && img) { btn.click(); setTimeout(send, 500); }
        else if (img && /^https?:/.test(img.src)) { const u = new URL(img.src); u.searchParams.set('mgr', String(Date.now())); img.src = u.href; setTimeout(send, 500); }
        else { sessionStorage.setItem('mg-desk-fresh', '1'); location.reload(); }
      }
    });
    if (job.isolated && attempt === 1) {
      await new Promise(r => setTimeout(r, 600));
      const img = findCaptchaImage(cap), btn = document.getElementById('refreshCaptcha');
      if (btn && img) btn.click();
      else if (img && /^https?:/.test(img.src)) { const u = new URL(img.src); u.searchParams.set('mgr', String(Date.now())); img.src = u.href; }
      await new Promise(r => setTimeout(r, 500));
    }
    await send();
  }
  const submitNear = cap => () => {
    const f = cap.form;
    const b = f && [...f.querySelectorAll('input[type=submit],button[type=submit],input[type=image],button:not([type])')].find(visible);
    if (b) b.click(); else if (f) f.requestSubmit ? f.requestSubmit() : f.submit();
    else cap.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  };
  const captchaBox = () => [...document.querySelectorAll('input[type=text],input:not([type])')].find(i => visible(i) && /captcha|code|verif/i.test(i.name + ' ' + i.id + ' ' + (i.placeholder || '')));
  // The bill can sit in a frame of the page (LESCO): read the frames too.
  const frames = () => [...document.querySelectorAll('iframe,frame')].map(f => { try { return { f, doc: f.contentDocument }; } catch { return { f, doc: null }; } });
  const ownText = () => (document.body ? document.body.innerText : '').toUpperCase();
  const text = () => [ownText(), ...frames().map(x => x.doc && x.doc.body ? x.doc.body.innerText.toUpperCase() : '')].join('\n');
  const digits = s => (s || '').replace(/\D/g, '');

  const billPage = () => /\/bill\w*\.aspx/i.test(location.pathname) && !/menu|login|default/i.test(location.pathname)
    || [...document.querySelectorAll('a,input,button')].some(l => /print\s*bill/i.test(l.innerText || l.value || ''));
  const isBill = (t = text()) => {
    return /REFERENCE\s*NO/.test(t) && /(UNITS\s*CONSUMED|PRESENT\s*READING|PREVIOUS\s*READING|METER\s*NO|BILL\s*MONTH)/.test(t) && /(PAYABLE|DUE\s*DATE|BILL\s*MONTH)/.test(t);
  };
  // The bill may still be loading: give it a few seconds before deciding what page this is.
  let billShown = isBill() || (billPage() && !captchaBox() && !document.getElementById('searchTextBox'));
  for (let i = 0; !billShown && i < 12 && !document.getElementById('searchTextBox'); i++) { await new Promise(r => setTimeout(r, 500)); billShown = isBill() || (billPage() && !captchaBox()); }
  // Bill only inside a frame: open the frame as the page itself, so the whole bill prints to PDF.
  if (billShown && isBill() && !isBill(ownText())) {
    const fr = frames().find(x => x.doc && x.doc.body && isBill(x.doc.body.innerText.toUpperCase()));
    const src = fr && fr.f.src;
    if (src && /^https?:/.test(src) && sessionStorage.getItem('mg-frame') !== src) {
      sessionStorage.setItem('mg-frame', src);
      banner('opening the bill…');
      location.href = src;
      return;
    }
  }

  // 1. PITC search form: fill the reference, choose U/R, focus the CAPTCHA.
  const search = document.getElementById('searchTextBox');
  if (!billShown && visible(search) && job.ref) {
    const r = document.getElementById('rbSearchByList_0'); if (r) r.checked = true;
    search.value = job.ref;
    const ru = document.getElementById('ruCodeTextBox'), isR = (job.ru || 'U').toUpperCase() === 'R';
    if (ru) ru.value = ru.tagName === 'SELECT' ? (isR ? 'R' : 'U') : (isR ? 'R' : '');
    const cap = document.getElementById('captchaInput');
    if (/INVALID|NOT FOUND|NO RECORD/.test(text()) && sessionStorage.getItem('mg-tried') === job.ref) {
      banner('the DISCO says this reference was not found or the code was wrong. Retype the code, or close this tab to skip.', 'warn');
      status('retry', 'DISCO page reports an invalid code or reference — retype the CAPTCHA or close the tab to skip.');
    } else banner('reference ' + job.ref + ' filled. Type the CAPTCHA code and press Enter.');
    sessionStorage.setItem('mg-tried', job.ref);
    if (cap) { cap.focus(); cap.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('btnSearch')?.click(); } }); }
    if (job.desk && cap) { await deskCaptcha(cap, () => document.getElementById('btnSearch')?.click()); return; }
    status('captcha', 'Waiting for you to type the CAPTCHA on the bill page.');
    return;
  }

  // 2. A page still asking for a code (LESCO CAPTCHA page): focus it and wait for the user.
  const cap = captchaBox();
  if (!billShown && cap) {
    cap.focus();
    if (job.desk) { banner('CAPTCHA sent to MeterGuard — type it there.'); await deskCaptcha(cap, submitNear(cap)); return; }
    banner('type the CAPTCHA code shown on this page and continue.');
    status('captcha', 'Waiting for you to type the CAPTCHA on the bill page.');
    return;
  }

  // 3. LESCO customer menu after the CAPTCHA: open the bill once.
  if (!billShown) {
    const links = [...document.querySelectorAll('a,input[type=submit],input[type=button],button')].filter(visible);
    const go = links.find(l => { const t = l.innerText || l.value || ''; return !/print/i.test(t) && /(view|duplicate|web|current)\W*(\w+\W*)?bill/i.test(t); });
    const key = 'mg-clicked:' + location.pathname;
    if (go && !sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, '1');
      banner('opening the bill…');
      go.removeAttribute('target');
      go.click();
      return;
    }
    // The DISCO does not know this reference / customer ID: retyping the code cannot help.
    if (/INVALID REFERENCE|INVALID CUSTOMER|REFERENCE NUMBER OR CUSTOMER ID|NO RECORD FOUND|RECORD NOT FOUND/i.test(text())) {
      banner('the DISCO says this reference number / customer ID is invalid. Correct it in MeterGuard.', 'warn');
      status('badref', 'DISCO: invalid reference number or customer ID — correct it under Missing Reference / account.');
      return;
    }
    if (/INVALID|NOT FOUND|NO RECORD|WRONG/.test(text())) {
      banner('the DISCO page reports an error. Go back and retype the code, or close this tab to skip.', 'warn');
      status('retry', 'The DISCO page reports an error (wrong code or account not found).');
    }
    return;
  }

  // 4. The bill is on screen: check it is this site's account, wait for images, then save it.
  // CAPTCHA Desk: the code was accepted, so the next site's CAPTCHA can load now (the DISCO keeps one CAPTCHA per session).
  if (job.desk) status('accepted', 'Code accepted — saving the bill…');
  const t = digits(text());
  const mine = (job.ref && t.includes(digits(job.ref))) || (job.consumer && t.includes(digits(job.consumer)));
  if (!mine) banner('this bill does not show the site\'s reference / customer ID — it is still sent to MeterGuard for review.', 'warn');
  else banner('bill found — saving it to MeterGuard…', 'ok');
  await new Promise(r => document.readyState === 'complete' ? r() : addEventListener('load', r, { once: true }));
  await Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; setTimeout(r, 4000); })));
  await new Promise(r => setTimeout(r, 700));
  chrome.runtime.sendMessage({ type: 'mg-bill-ready', url: location.href, mine: !!mine });
  setTimeout(() => saveButton(), 6000);
})();
