// Admin site: totals, breakdowns, every scan with its receipt, staff access, activity.
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const etb = (c) => (c == null ? '–' : (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ETB');
  const n = (x) => Number(x || 0).toLocaleString('en-US');
  const TZ = 'Africa/Addis_Ababa';
  const when = (iso) => (iso ? new Date(iso).toLocaleString('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }) : '');
  const REASONS = {
    duplicate: 'Receipt already used', too_old: 'Older than the time limit', wrong_receiver: 'Paid to someone else', amount_short: 'Paid less than the bill',
    not_completed: 'Payment not completed', not_cbe: 'Not a CBE or Telebirr receipt', not_found: 'Bank could not confirm it', telebirr_off: 'Telebirr not set up', no_time: 'No payment time', no_amount: 'No amount',
    no_reference: 'No FT reference', future_time: 'Payment time in the future', unknown: 'Other',
  };
  const METHODS = { cbe: 'CBE', telebirr: 'Telebirr' };
  const PAGE = 50;
  let today = null;
  let offset = 0;
  let total = 0;
  let tab = 'payments';

  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'Content-Type': 'application/json' } });
    } catch {
      throw new Error('No connection. Check the internet and try again.');
    }
    const data = await res.json().catch(() => ({ error: 'Unexpected server reply.' }));
    if (res.status === 401 && path !== '/api/admin/login') { signedOut(); throw new Error('Please log in again.'); }
    if (!res.ok) throw new Error(data.error || 'Server error.');
    return data;
  }

  // ---- Settings ----
  function showSettings(s) {
    const src = (admin) => admin ? '<span class="muted">(set here)</span>' : '<span class="muted">(default)</span>';
    $('settings').innerHTML = `<p>Paid to: <b>${esc(s.receiverName)}</b> ${src(s.fromAdmin && s.fromAdmin.name)}</p>`
      + `<p>Account: <b>${s.receiverAccount ? esc(s.receiverAccount) : 'ending ' + esc(s.receiverAccountLast4)}</b> ${src(s.fromAdmin && s.fromAdmin.account)}</p>`
      + `<p>Telebirr: ${s.telebirrName ? `<b>${esc(s.telebirrName)}</b>` : '<b class="warnText">not accepted</b> (no account name set)'}</p>`
      + `<p>Time limit: ${s.maxAgeMinutes > 0 ? `<b>${esc(s.maxAgeMinutes)} minutes</b> between payment and scan` : '<b class="warnText">OFF (test mode)</b>'} ${src(s.fromAdmin && s.fromAdmin.maxAge)}</p>`
      + `<p>Days start at ${esc(s.dayStartHour)}:00 Addis time.</p>`;
    $('recvName').value = s.receiverName || '';
    $('recvAcct').value = s.receiverAccount || '';
    $('recvAge').value = s.maxAgeMinutes;
    $('tbName').value = s.telebirrName || '';
    $('testBanner').hidden = s.maxAgeMinutes > 0;
  }
  $('recvForm').onsubmit = async (e) => {
    e.preventDefault();
    const msg = $('recvMsg');
    msg.className = 'err'; msg.textContent = '';
    const body = { name: $('recvName').value, account: $('recvAcct').value, maxAgeMinutes: $('recvAge').value };
    try {
      const r = await api('/api/admin/receiver', { method: 'POST', body: JSON.stringify(body) });
      const me = await api('/api/admin/me');
      showSettings(me.settings);
      msg.className = r.warning ? 'err' : 'ok-msg';
      msg.textContent = r.warning ? `Saved, but check: ${r.warning}` : 'Saved. New scans use this account now.';
    } catch (err) { msg.textContent = err.message; }
  };

  $('tbForm').onsubmit = async (e) => {
    e.preventDefault();
    const msg = $('tbMsg');
    msg.className = 'err'; msg.textContent = '';
    try {
      const r = await api('/api/admin/telebirr', { method: 'POST', body: JSON.stringify({ name: $('tbName').value }) });
      showSettings((await api('/api/admin/me')).settings);
      msg.className = r.warning ? 'err' : 'ok-msg';
      msg.textContent = r.warning ? `Saved, but check: ${r.warning}` : ($('tbName').value.trim() ? 'Saved. Telebirr receipts are accepted now.' : 'Saved. Telebirr is turned off.');
    } catch (err) { msg.textContent = err.message; }
  };

  // ---- Login ----
  function signedOut() {
    $('loginView').hidden = false; $('appView').hidden = true; $('logout').hidden = true;
  }
  async function signedIn() {
    const me = await api('/api/admin/me');
    today = me.today;
    showSettings(me.settings);
    $('loginView').hidden = true; $('appView').hidden = false; $('logout').hidden = false;
    preset('today');
  }
  $('loginForm').onsubmit = async (e) => {
    e.preventDefault();
    $('loginErr').textContent = '';
    try {
      await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: $('pw').value }) });
      $('pw').value = '';
      await signedIn();
    } catch (err) { $('loginErr').textContent = err.message; }
  };
  $('logout').onclick = async () => {
    try { await api('/api/admin/logout', { method: 'POST', body: '{}' }); } catch { /* signed out anyway */ }
    signedOut();
  };

  // ---- Range ----
  const addDays = (day, k) => new Date(Date.parse(day + 'T00:00:00Z') + k * 86400000).toISOString().slice(0, 10);
  function preset(p) {
    let from = today, to = today;
    if (p === 'yesterday') from = to = addDays(today, -1);
    if (p === '7') from = addDays(today, -6);
    if (p === '30') from = addDays(today, -29);
    if (p === 'month') from = today.slice(0, 8) + '01';
    $('from').value = from; $('to').value = to;
    document.querySelectorAll('#presets button').forEach((b) => b.classList.toggle('on', b.dataset.p === p));
    refresh();
  }
  $('presets').onclick = (e) => { if (e.target.dataset.p) preset(e.target.dataset.p); };
  $('from').onchange = $('to').onchange = () => {
    if ($('from').value > $('to').value) $('to').value = $('from').value;
    document.querySelectorAll('#presets button').forEach((b) => b.classList.remove('on'));
    refresh();
  };
  const rangeQs = () => `from=${$('from').value}&to=${$('to').value}`;

  function refresh() { offset = 0; loadSummary(); loadPayments(); }

  // ---- Summary + breakdowns ----
  function table(rows, cols) {
    if (!rows.length) return '<p class="muted">Nothing in this period.</p>';
    return `<div class="tablewrap"><table class="grid"><thead><tr>${cols.map((c) => `<th class="${c.r ? 'r' : ''}">${c.h}</th>`).join('')}</tr></thead><tbody>${rows
      .map((row) => `<tr>${cols.map((c) => `<td class="${c.r ? 'r' : ''}">${c.f(row)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  const money = [
    { h: 'Revenue', r: 1, f: (x) => etb(x.total_cents) },
    { h: 'Verified', r: 1, f: (x) => n(x.verified) },
    { h: 'Not accepted', r: 1, f: (x) => n(x.rejected) },
    { h: 'Duplicates', r: 1, f: (x) => n(x.duplicates) },
  ];

  async function loadSummary() {
    try {
      const s = await api('/api/admin/summary?' + rangeQs());
      const t = s.totals;
      $('tTotal').textContent = etb(t.total_cents);
      $('tRange').textContent = s.range.from === s.range.to ? s.range.from : `${s.range.from} to ${s.range.to}`;
      $('tVerified').textContent = n(t.verified);
      $('tOver').textContent = etb(((s.byMethod || []).find((m) => m.method === 'telebirr') || {}).total_cents || 0);
      $('tRejected').textContent = n(t.rejected);
      $('tDup').textContent = n(t.duplicates);
      $('bMethod').innerHTML = table(s.byMethod || [], [{ h: 'Method', f: (x) => esc(METHODS[x.method] || x.method) }, ...money]);
      $('bDay').innerHTML = table(s.byDay, [{ h: 'Day', f: (x) => esc(x.day) }, ...money]);
      $('bWaiter').innerHTML = table(s.byWaiter, [{ h: 'Waiter', f: (x) => esc(x.waiter) }, ...money]);
      $('bTable').innerHTML = table(s.byTable, [{ h: 'Table', f: (x) => esc(x.table_no) }, ...money]);
      $('bHour').innerHTML = table(s.byHour, [{ h: 'Hour', f: (x) => `${String(x.hour).padStart(2, '0')}:00` }, ...money]);
      $('bReason').innerHTML = table(s.byReason, [{ h: 'Reason', f: (x) => esc(REASONS[x.code] || x.code || 'Other') }, { h: 'Scans', r: 1, f: (x) => n(x.count) }]);
      fillSelect($('fWaiter'), 'All waiters', s.byWaiter.map((x) => x.waiter));
      fillSelect($('fTable'), 'All tables', s.byTable.map((x) => x.table_no).filter(Boolean).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })));
    } catch (err) {
      $('tTotal').textContent = '–';
      $('tRange').textContent = err.message;
    }
  }

  function fillSelect(sel, label, values) {
    const keep = sel.value;
    sel.innerHTML = `<option value="">${label}</option>` + values.map((v) => `<option>${esc(v)}</option>`).join('');
    if (values.includes(keep)) sel.value = keep;
  }

  // ---- Payments ----
  function filterQs() {
    const p = new URLSearchParams({ from: $('from').value, to: $('to').value });
    if ($('fStatus').value) p.set('status', $('fStatus').value);
    if ($('fWaiter').value) p.set('waiter', $('fWaiter').value);
    if ($('fTable').value) p.set('table', $('fTable').value);
    if ($('fQ').value.trim()) p.set('q', $('fQ').value.trim());
    return p;
  }
  function badge(p) {
    if (p.status === 'verified') return '<span class="badge ok">Verified</span>';
    if (p.reason_code === 'duplicate') return '<span class="badge dup">Duplicate</span>';
    return '<span class="badge bad">Not accepted</span>';
  }
  async function loadPayments() {
    const p = filterQs();
    p.set('limit', PAGE); p.set('offset', offset);
    try {
      const d = await api('/api/admin/payments?' + p);
      total = d.total;
      $('payRows').innerHTML = d.payments.length ? d.payments.map((x) => {
        let why = '';
        try { why = x.reasons ? JSON.parse(x.reasons).map((r) => r.message).join(' ') : ''; } catch { why = ''; }
        return `<tr class="click ${x.status === 'verified' ? '' : 'rej'}" data-id="${x.id}"><td>${when(x.created_at)}</td><td>${badge(x)}${why ? `<span class="why">${esc(why)}</span>` : ''}</td><td>${esc(x.waiter_name || '–')}</td><td>${esc(x.table_no)}</td><td class="r">${etb(x.amount_cents)}</td><td>${esc(x.payer_name || '')}</td><td>${esc(x.reference || '')} <span class="muted">${esc(METHODS[x.method] || '')}</span></td></tr>`;
      }).join('') : '<tr><td colspan="7" class="muted">No scans match.</td></tr>';
      $('pageInfo').textContent = total ? `${offset + 1}–${Math.min(offset + PAGE, total)} of ${n(total)}` : '';
      $('prev').hidden = offset === 0;
      $('next').hidden = offset + PAGE >= total;
    } catch (err) {
      $('payRows').innerHTML = `<tr><td colspan="7" class="err">${esc(err.message)}</td></tr>`;
    }
  }
  ['fStatus', 'fWaiter', 'fTable'].forEach((id) => { $(id).onchange = () => { offset = 0; loadPayments(); }; });
  let qTimer;
  $('fQ').oninput = () => { clearTimeout(qTimer); qTimer = setTimeout(() => { offset = 0; loadPayments(); }, 300); };
  $('prev').onclick = () => { offset = Math.max(0, offset - PAGE); loadPayments(); };
  $('next').onclick = () => { offset += PAGE; loadPayments(); };
  $('exportBtn').onclick = () => { location.href = '/api/admin/export.csv?' + filterQs(); };

  $('payRows').onclick = async (e) => {
    const tr = e.target.closest('tr[data-id]');
    if (!tr) return;
    try {
      const { payment: p, receipt } = await api('/api/admin/payments/' + tr.dataset.id);
      let reasons = [];
      try { reasons = p.reasons ? JSON.parse(p.reasons) : []; } catch { reasons = []; }
      const row = (k, v) => (v == null || v === '' ? '' : `<dt>${k}</dt><dd>${v}</dd>`);
      const link = p.receipt_url && /^https:\/\/([a-z.]*cbe\.com\.et|transactioninfo\.ethiotelecom\.et)\//i.test(p.receipt_url)
        ? `<a href="${esc(p.receipt_url)}" target="_blank" rel="noopener noreferrer">Open ${p.method === 'telebirr' ? 'Telebirr' : 'CBE'} receipt</a><br><small class="muted">${esc(p.receipt_url)}</small>` : null;
      const extra = receipt ? Object.entries(receipt).filter(([, v]) => v != null && typeof v !== 'object').map(([k, v]) => row(esc(k), esc(v))).join('') : '';
      $('dTitle').textContent = `${p.status === 'verified' ? 'Verified' : 'Not accepted'} · Table ${p.table_no}`;
      $('dBody').innerHTML = `<dl class="kv">
        ${row('Scanned', esc(when(p.created_at)))}${row('Waiter', esc(p.waiter_name))}${row('Table', esc(p.table_no))}
        ${p.bill_cents == null ? '' : row('Bill', etb(p.bill_cents))}${row('Received', etb(p.amount_cents))}
        ${reasons.length ? row('Why not accepted', reasons.map((r) => esc(r.message)).join('<br>')) : ''}
        ${row('Method', esc(METHODS[p.method] || p.method))}${row('Reference', esc(p.reference))}${row('Payer', esc(p.payer_name))}${row('Payer account', esc(p.payer_account))}
        ${row('Paid to', esc(p.receiver_name))}${row('Receiver account', esc(p.receiver_account))}${row('Bank time', esc(when(p.paid_at)))}
        ${row('Receipt', link)}${row('Note', esc(p.note))}${row('Phone IP', esc(p.client_ip))}
      </dl>${extra ? `<h2 class="mt">Everything the bank returned</h2><dl class="kv">${extra}</dl>` : ''}`;
      $('detail').showModal();
    } catch (err) { alert(err.message); }
  };

  // ---- Tabs ----
  $('tabs').onclick = (e) => {
    const t = e.target.dataset.tab;
    if (!t) return;
    tab = t;
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    document.querySelectorAll('.tab').forEach((s) => { s.hidden = s.id !== 'tab-' + t; });
    if (t === 'access') loadSessions();
    if (t === 'activity') loadActivity();
  };

  // ---- Staff access ----
  async function loadSessions() {
    try {
      const { sessions } = await api('/api/admin/sessions');
      $('sessions').innerHTML = sessions.length ? sessions.map((s) => `<div class="sess"><div><b>${s.role === 'admin' ? 'Admin' : esc(s.waiter_name)}</b><small>Since ${when(s.created_at)} · last seen ${when(s.last_seen_at)} · ${esc(s.client_ip)}</small><small>${esc((s.user_agent || '').slice(0, 80))}</small></div><button class="link" data-revoke="${esc(s.id)}">Sign out</button></div>`).join('') : '<p class="muted">Nobody is signed in.</p>';
    } catch (err) { $('sessions').innerHTML = `<div class="err">${esc(err.message)}</div>`; }
  }
  $('sessions').onclick = async (e) => {
    const id = e.target.dataset.revoke;
    if (!id) return;
    try {
      const r = await api('/api/admin/sessions/revoke', { method: 'POST', body: JSON.stringify({ id }) });
      if (r.self) return signedOut();
      loadSessions();
    } catch (err) { alert(err.message); }
  };
  $('revokeAll').onclick = async () => {
    if (!confirm('Sign out every waiter phone now?')) return;
    try { const r = await api('/api/admin/sessions/revoke', { method: 'POST', body: JSON.stringify({ all: 'waiter' }) }); loadSessions(); alert(`${r.revoked} waiter session(s) signed out.`); } catch (err) { alert(err.message); }
  };
  $('pwForm').onsubmit = async (e) => {
    e.preventDefault();
    const msg = $('pwMsg');
    msg.className = 'err'; msg.textContent = '';
    try {
      const r = await api('/api/admin/waiter-password', { method: 'POST', body: JSON.stringify({ password: $('newPw').value }) });
      $('newPw').value = '';
      msg.className = 'ok-msg'; msg.textContent = `Changed. ${r.revoked} waiter session(s) signed out.`;
      loadSessions();
    } catch (err) { msg.textContent = err.message; }
  };

  // ---- Activity ----
  const ACTIONS = { login: 'Logged in', login_failed: 'Wrong password', logout: 'Logged out', export: 'Downloaded CSV', revoke_session: 'Signed out a device', revoke_all_waiters: 'Signed out all waiters', waiter_password_changed: 'Changed waiter password', verify_service_error: 'Receipt check failed (service problem)', receiver_changed: 'Changed receiving account', telebirr_changed: 'Changed Telebirr account', database_reset: 'Database reset' };
  async function loadActivity() {
    try {
      const { activity } = await api('/api/admin/activity');
      $('actRows').innerHTML = activity.length ? activity.map((a) => `<tr><td>${when(a.created_at)}</td><td>${esc(a.actor.replace(/^waiter:/, ''))}${a.actor.startsWith('waiter:') ? ' <span class="muted">(waiter)</span>' : ''}</td><td>${esc(ACTIONS[a.action] || a.action)}</td><td>${esc(a.detail || '')}</td><td>${esc(a.client_ip || '')}</td></tr>`).join('') : '<tr><td colspan="5" class="muted">Nothing yet.</td></tr>';
    } catch (err) { $('actRows').innerHTML = `<tr><td colspan="5" class="err">${esc(err.message)}</td></tr>`; }
  }

  // Already logged in? (The cookie decides.)
  fetch('/api/admin/me', { credentials: 'same-origin' }).then((r) => (r.ok ? signedIn() : signedOut())).catch(signedOut);
})();
