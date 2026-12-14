// Waiter tool: log in, fill table + bill, scan the CBE receipt QR; verification starts by itself.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const etb = (c) => (c == null ? '?' : (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ETB');
  const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Addis_Ababa' }) : '');
  let me = null;
  let captured = null; // { receiptUrl } or { image }
  let stream = null;
  let busy = false;

  // Session is an HttpOnly cookie: nothing secret is kept in the page or in storage.
  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'Content-Type': 'application/json' } });
    } catch {
      throw new Error('No connection. Check the internet and try again.');
    }
    const data = await res.json().catch(() => ({ error: 'Unexpected server reply.' }));
    if (res.status === 401 && path !== '/api/login') { setMe(null); throw new Error('Please log in again.'); }
    if (!res.ok) { const e = new Error(data.error || 'Server error.'); e.data = data; e.status = res.status; throw e; }
    return data;
  }

  function setMe(m) {
    me = m;
    $('loginView').hidden = !!me;
    $('appView').hidden = !me;
    $('logout').hidden = !me;
    $('who').textContent = me ? me.name : '';
    if (!me) stopScan();
    else loadToday();
  }

  $('logout').onclick = async () => {
    try { await api('/api/logout', { method: 'POST', body: '{}' }); } catch { /* signed out anyway */ }
    setMe(null);
  };

  $('name').value = localStorage.getItem('zembaWaiterName') || '';
  $('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    $('loginErr').textContent = '';
    try {
      const data = await api('/api/login', { method: 'POST', body: JSON.stringify({ name: $('name').value, password: $('pw').value }) });
      localStorage.setItem('zembaWaiterName', data.name); // the name only, never the password
      $('pw').value = '';
      setMe({ name: data.name });
      fetch('/api/me', { credentials: 'same-origin' }).then((r) => r.json()).then((m) => { $('testBanner').hidden = !m.timeLimitOff; }).catch(() => {});
    } catch (err) { $('loginErr').textContent = err.message; }
  };

  // ---- Capture: live QR scan, or photo fallback. ----
  function status(text) {
    $('got').style.display = text ? 'block' : 'none';
    $('got').innerHTML = text || '';
  }

  // Table and bill must be filled before scanning, so the scan is the last step.
  function detailsReady() {
    $('payErr').textContent = '';
    return $('payForm').reportValidity();
  }

  function stopScan() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    $('scanBox').style.display = 'none';
    $('snapBtn').hidden = true;
  }

  // Customer shows the transaction details or the receipt page (no QR): capture the frame and let
  // the server read the Receipt ID / link from it. The receipt is still fetched from CBE, never trusted from the picture.
  // Look hard for a QR in the picture first: a QR goes straight to CBE in about a second,
  // while reading a photo with AI at links.et can take close to a minute.
  function findQr(canvas) {
    const tries = [[1, 0, 0, 1], [0.6, 0.2, 0.2, 1], [0.6, 0.2, 0.2, 2]]; // whole picture, centre crop, centre crop enlarged
    for (const [frac, fx, fy, zoom] of tries) {
      const sw = Math.round(canvas.width * frac), sh = Math.round(canvas.height * frac);
      const c = document.createElement('canvas');
      c.width = Math.min(1600, sw * zoom); c.height = Math.round(sh * c.width / sw);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(canvas, Math.round(canvas.width * fx), Math.round(canvas.height * fy), sw, sh, 0, 0, c.width, c.height);
      const code = jsQR(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height, { inversionAttempts: 'attemptBoth' });
      if (code && code.data) return code.data;
    }
    return null;
  }

  function sendImage(canvas) {
    const qr = findQr(canvas);
    if (qr) return onQr(qr);
    // Smaller upload, still sharp enough to read a Receipt ID.
    const scale = Math.min(1, 1280 / Math.max(canvas.width, canvas.height));
    const out = document.createElement('canvas');
    out.width = Math.round(canvas.width * scale); out.height = Math.round(canvas.height * scale);
    out.getContext('2d').drawImage(canvas, 0, 0, out.width, out.height);
    verify({ image: out.toDataURL('image/jpeg', 0.82) });
  }

  $('snapBtn').onclick = () => {
    const video = $('video');
    if (!stream || video.readyState < 2) return;
    const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    stopScan();
    if (navigator.vibrate) navigator.vibrate(80);
    sendImage(canvas);
  };

  async function startScan() {
    if (busy || !detailsReady()) return;
    captured = null; status(''); $('retryBtn').hidden = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch {
      $('payErr').textContent = 'Camera blocked. Allow camera access, or take a photo instead.';
      return;
    }
    const video = $('video');
    video.srcObject = stream;
    await video.play();
    $('scanBox').style.display = 'block';
    $('snapBtn').hidden = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const tick = () => {
      if (!stream) return;
      if (video.readyState >= 2) {
        const w = Math.min(video.videoWidth, 800), h = Math.round(video.videoHeight * w / video.videoWidth);
        canvas.width = w; canvas.height = h;
        ctx.drawImage(video, 0, 0, w, h);
        const code = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
        if (code && code.data) return onQr(code.data);
      }
      setTimeout(tick, 150);
    };
    tick();
  }
  $('scanBtn').onclick = startScan;
  $('payForm').onsubmit = (e) => { e.preventDefault(); startScan(); };

  function onQr(text) {
    stopScan();
    if (navigator.vibrate) navigator.vibrate(80);
    if (!/^https:\/\/(mbreciept|apps|mb)\.cbe\.com\.et\//i.test(text)) {
      $('payErr').textContent = 'That QR is not a CBE receipt. Only CBE payments are accepted.';
      return;
    }
    verify({ receiptUrl: text });
  }

  $('photoBtn').onclick = () => { if (!busy && detailsReady()) $('photo').click(); };
  $('photo').onchange = async () => {
    const file = $('photo').files[0];
    $('photo').value = '';
    if (!file) return;
    stopScan();
    let img;
    try { img = await createImageBitmap(file); } catch { $('payErr').textContent = 'Could not open that photo.'; return; }
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale); canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    sendImage(canvas);
  };

  $('retryBtn').onclick = () => { if (captured) verify(captured); };

  // ---- Verify ----
  async function verify(c) {
    if (busy) return;
    busy = true; captured = c;
    $('retryBtn').hidden = true;
    $('scanBtn').disabled = true;
    status(c.image ? '<b>No QR found, reading the screen…</b> This can take up to a minute. Tip: a QR is much faster.' : '<b>Receipt found.</b> Checking with CBE…');
    const box = $('result');
    box.style.display = 'none';
    try {
      const data = await api('/api/verify', { method: 'POST', body: JSON.stringify({ ...c, table: $('table').value, bill: $('bill').value }) });
      const p = data.payment || {};
      if (data.ok) {
        box.className = 'result ok';
        box.innerHTML = `<h2>Verified ✓</h2><div><b>${etb(p.amount_cents)}</b> from ${esc(p.payer_name)}<br>Table ${esc(p.table_no)} · paid ${clock(p.paid_at)} · ${esc(p.reference)}${data.tipCents > 0 ? `<br>Includes ${etb(data.tipCents)} over the bill` : ''}</div>`;
        $('table').value = ''; $('bill').value = '';
      } else {
        box.className = 'result bad';
        box.innerHTML = `<h2>Not accepted ✕</h2><ul>${(data.reasons || []).map((r) => `<li>${esc(r.message)}</li>`).join('')}</ul>`;
      }
      captured = null;
      status('');
      loadToday();
    } catch (err) {
      box.className = 'result warn';
      box.innerHTML = `<h2>Could not check</h2><div>${esc(err.message)}</div>`;
      status('');
      // Network or service trouble: keep the scan so the waiter can retry without rescanning.
      // A bad request (wrong table/bill, not a CBE QR) needs a fix, not a retry.
      if (!err.status || err.status >= 500 || err.status === 429) $('retryBtn').hidden = false;
      else captured = null;
    } finally {
      busy = false;
      $('scanBtn').disabled = false;
      box.style.display = 'block';
      box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  // ---- My payments today ----
  async function loadToday() {
    try {
      const d = await api('/api/today');
      $('daySub').textContent = `${d.verifiedCount} verified · ${etb(d.myTotalCents)}` + (d.rejectedCount ? ` · ${d.rejectedCount} not accepted` : '');
      $('payments').innerHTML = d.payments.length ? d.payments.map((p) => {
        const reasons = (p.reasons || []).join(' ');
        return `<div class="pay ${p.status === 'verified' ? '' : 'rej'}"><div>Table ${esc(p.table_no)} · ${clock(p.created_at)}<small>${esc(p.payer_name || '')}${p.reference ? ' · ' + esc(p.reference) : ''}${reasons ? '<br>' + esc(reasons) : ''}</small></div><div class="amt">${etb(p.amount_cents)}</div></div>`;
      }).join('') : '<div class="pay rej">No payments yet.</div>';
    } catch (err) {
      $('payments').innerHTML = `<div class="err">${esc(err.message)}</div>`;
    }
  }

  // Already logged in? (The cookie decides.)
  fetch('/api/me', { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => { $('testBanner').hidden = !(m && m.timeLimitOff); setMe(m && m.name ? { name: m.name } : null); })
    .catch(() => setMe(null));
})();
