let state = { profiles: [], activeProfileId: null, schedules: [], addJobs: [], templates: [], savedLists: [], settings: {}, proxies: [], autoReplies: [], logs: [] };
let uploadedNumbers = [];
let uploadedSenderIds = [];
let campaignFilter = 'all';
let logFilter = 'all';
let logTab = 'message';
let settingsLoaded = false;
let lastProfilesHtml = '';
let lastProxiesHtml = '';
let lastConnectHtml = '';
let refreshTimer = null;
let lastConnectedProfileId = null;
let liveRunId = null;
let uploadedMedia = null; // { mediaId, filename, mimetype, type, size }
let lastSendResults = []; // results of the latest send, for Retry failed / Download failed list
let communityChatIds = []; // Chat IDs exported from selected communities
let communityRows = [];
let liveWasRunning = false; // beep only when a run we watched finishes
let liveNextAt = 0;
let liveNextKind = 'delay';
function isConnected(profile) {
  return Boolean(profile?.connected || profile?.status === 'ready' || profile?.status === 'authenticated' || profile?.socketState === 'CONNECTED');
}
function connectionLabel(profile) {
  if (isConnected(profile)) return 'Connected';
  if (['starting', 'qr', 'pairing_code'].includes(profile?.status)) return 'Connecting';
  return 'Disconnected';
}

function showLicenseOverlay(message = '') {
  const overlay = document.getElementById('licenseOverlay');
  if (overlay) overlay.hidden = false;
  const msg = document.getElementById('licenseLoginMsg');
  if (msg && message) msg.textContent = message;
}
function hideLicenseOverlay() {
  const overlay = document.getElementById('licenseOverlay');
  if (overlay) overlay.hidden = true;
}
async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/license/login')) {
      showLicenseOverlay(data.error || 'License key required');
    }
    throw new Error(data.error || 'Request failed');
  }
  return data;
}
function renderLicenseInfo() {
  const auth = state.auth;
  const text = document.getElementById('licenseInfoText');
  const drawerText = document.getElementById('drawerPlanText');
  if (!auth) return;
  hideLicenseOverlay();
  if (auth.type === 'admin') {
    if (text) text.textContent = 'Admin / Owner access. WhatsApp accounts unlimited.';
    if (drawerText) drawerText.textContent = 'Admin Access';
    return;
  }
  const expiry = auth.expiresAt ? new Date(auth.expiresAt).toLocaleDateString('en-IN') : '—';
  const info = `${auth.usedWhatsAppAccounts} / ${auth.maxWhatsAppAccounts} WhatsApp accounts used. Valid till ${expiry}. Login devices unlimited.`;
  if (text) text.textContent = info;
  if (drawerText) drawerText.textContent = `${auth.usedWhatsAppAccounts}/${auth.maxWhatsAppAccounts} Accounts`;
}
function activeId() { return state.activeProfileId; }
function setAddStatus(message) {
  const el = document.getElementById('addAccountStatus');
  if (el) el.textContent = message || '';
}
function focusAddAccountForm() {
  showPage('accounts');
  const nameInput = document.getElementById('profileName');
  const phoneInput = document.getElementById('profilePhone');
  const target = nameInput && !nameInput.value.trim() ? nameInput : phoneInput;
  setTimeout(() => {
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target?.focus({ preventScroll: true });
  }, 60);
}
async function addAccountFromForm() {
  const nameInput = document.getElementById('profileName');
  const phoneInput = document.getElementById('profilePhone');
  const button = document.getElementById('addProfile');
  const name = nameInput.value.trim();
  const phone = fullProfilePhone();
  if (!name && !phone) {
    setAddStatus('Enter an account name or phone number first.');
    focusAddAccountForm();
    return null;
  }
  button.disabled = true;
  setAddStatus('Adding account...');
  try {
    const profile = await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: name || 'Main WhatsApp', phone }) });
    await refresh();
    setAddStatus('Account added. Now tap QR Connect or Enter Number Code on that account.');
    return profile;
  } catch (error) {
    setAddStatus(`Account could not be added: ${error.message}`);
    throw error;
  } finally {
    button.disabled = false;
  }
}
async function ensureActiveProfile() {
  if (activeId()) return activeId();
  await addAccountFromForm();
  return activeId();
}
function selectedGroups() { return [...document.querySelectorAll('.group-check:checked, .target-check:checked')].map((el) => el.value); }
function payload() {
  return {
    profileId: activeId(),
    message: document.getElementById('message').value,
    groupIds: selectedGroups(),
    numbersText: document.getElementById('numbersText').value,
    numbers: uploadedNumbers,
    senderIdsText: document.getElementById('senderIdsText')?.value || '',
    senderIds: uploadedSenderIds,
    delayMs: Number(document.getElementById('delaySeconds')?.value || 5) * 1000,
    randomDelayMs: Number(document.getElementById('randomDelaySeconds')?.value || 0) * 1000,
    maxRecipients: Number(document.getElementById('maxRecipients').value),
    dryRun: document.getElementById('dryRun').checked,
    variantCount: document.getElementById('useVariants')?.checked ? Number(document.getElementById('variantCount')?.value || 50) : 0,
    mediaId: uploadedMedia ? uploadedMedia.mediaId : null,
    greetingEnabled: document.getElementById('useGreeting')?.checked !== false,
    footerEnabled: document.getElementById('useFooter')?.checked === true,
    // Only reuse the previewed variants when the message has not changed
    // since they were generated; otherwise the server regenerates them.
    variants: (window.generatedVariants && window.generatedVariantsMessage === document.getElementById('message').value) ? window.generatedVariants : null
  };
}
function on(id, evt, fn) { const el = document.getElementById(id); if (el) el.addEventListener(evt, fn); }
function showToast(msg) { const t = document.getElementById('toast'); if (!t) return; t.textContent = msg; t.classList.add('show'); clearTimeout(showToast._t); showToast._t = setTimeout(() => t.classList.remove('show'), 2600); }
/* Any button whose API call fails used to die silently — surface it as a toast so a tap always gets visible feedback. */
window.addEventListener('unhandledrejection', (e) => { const m = e.reason?.message || 'Something went wrong'; showToast(m); });
let drawerPanel = null;
function syncDrawerActive() {
  const currentPage = document.querySelector('.page.active')?.id?.replace('page-', '') || 'dashboard';
  const navPage = currentPage === 'create' ? 'campaigns' : currentPage;
  document.querySelectorAll('.drawer-item').forEach((el) => {
    let active = false;
    if (el.dataset.nav === navPage) {
      if (el.dataset.panel) active = drawerPanel === el.dataset.panel;
      else active = !(navPage === 'settings' && drawerPanel);
    }
    el.classList.toggle('active', active);
  });
}
function closeDrawer() {
  document.getElementById('drawer').classList.remove('open');
  document.getElementById('drawerOverlay')?.classList.remove('open');
}
function openDrawer() {
  document.getElementById('drawer').classList.add('open');
  document.getElementById('drawerOverlay')?.classList.add('open');
}
function formatDrawerPhone(value) {
  const raw = String(value || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (/^91\d{10}$/.test(digits)) return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
  if (/^\d{10}$/.test(digits)) return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  return raw || 'My Account';
}
function renderDrawerUser() {
  const active = state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0];
  const phone = active?.phone || active?.info?.wid?.replace('@c.us', '') || active?.name || 'My Account';
  const nameEl = document.getElementById('drawerUserName');
  if (nameEl) nameEl.textContent = formatDrawerPhone(phone);
  const statusEl = document.getElementById('drawerUserStatus');
  if (statusEl) {
    const connected = Boolean(active) && isConnected(active);
    statusEl.classList.toggle('off', !connected);
    statusEl.innerHTML = `<i class="status-dot"></i>${connected ? 'Connected' : 'Not connected'}`;
  }
}
let infoReturnPage = 'dashboard';
function showInfo(title, html) {
  infoReturnPage = document.querySelector('.page.active')?.id?.replace('page-', '') || 'dashboard';
  document.getElementById('infoTitle').textContent = title;
  document.getElementById('infoBody').innerHTML = html;
  showPage('info');
}
function showPage(page) {
  if (page !== 'settings') drawerPanel = null;
  if (page === 'settings') drawerPanel = document.querySelector('.panel.active')?.id || null;
  document.body.classList.toggle('hide-appbar', page === 'plan' || page === 'upgrade');
  document.querySelectorAll('.page').forEach((el) => el.classList.toggle('active', el.id === `page-${page}`));
  const navPage = page === 'create' ? 'campaigns' : page;
  document.querySelectorAll('.bottom-nav button').forEach((el) => el.classList.toggle('active', el.dataset.nav === navPage));
  /* Top bar stays "WhatsApp Agent / Bulk & Automated Messaging" on every page (per screenshots). */
  closeDrawer();
  syncDrawerActive();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function showPanel(panelId) {
  drawerPanel = panelId;
  document.querySelectorAll('.panel').forEach((el) => el.classList.toggle('active', el.id === panelId));
  syncDrawerActive();
}
function campaignStatus(s) {
  if (s.startAt && new Date(s.startAt) > new Date()) return 'scheduled';
  return s.enabled === false ? 'completed' : 'running';
}
function renderCampaigns() {
  const profileName = (id) => state.profiles.find((p) => p.id === id)?.name || 'Account';
  const schedules = (state.schedules || []).map((s) => ({ kind: 'schedule', id: s.id, name: s.id, account: profileName(s.payload?.profileId), recipients: (s.payload?.groupIds?.length || 0) + (s.payload?.numbers?.length || 0), status: campaignStatus(s), text: s.payload?.message || '', meta: `Every ${s.intervalMinutes} minutes`, progress: s.enabled === false ? 100 : 49 }));
  const jobs = (state.addJobs || []).map((j) => { const invited = (j.results || []).filter((r) => r.status === 'invited').length; return { kind: 'addjob', id: j.id, name: j.id, account: profileName(j.profileId), recipients: j.total || 0, status: !j.remaining?.length ? 'completed' : j.enabled ? 'running' : 'scheduled', text: `Group add: ${j.remaining?.length || 0} of ${j.total || 0} remaining${invited ? ` · ${invited} invites sent` : ''}`, meta: `Every ${j.intervalMinutes} minutes, batch ${j.batchSize}`, progress: j.total ? Math.round(((j.total - (j.remaining?.length || 0)) / j.total) * 100) : 0 }; });
  const all = [...schedules, ...jobs].filter((c) => campaignFilter === 'all' || c.status === campaignFilter);
  const setCamp = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  setCamp('campTotal', schedules.length + jobs.length);
  setCamp('campRunning', [...schedules, ...jobs].filter((c) => c.status === 'running').length);
  setCamp('campScheduled', [...schedules, ...jobs].filter((c) => c.status === 'scheduled').length);
  setCamp('campCompleted', [...schedules, ...jobs].filter((c) => c.status === 'completed').length);
  document.getElementById('campaigns').innerHTML = `<div class="campaign-row head"><span>Campaign Name</span><span>Account</span><span>Recipients</span><span>Status</span><span>Progress</span><span>Actions</span></div>` + (all.map((c) => `<div class="campaign-row"><span><b>${c.name}</b><br><small>${String(c.text).slice(0, 60)}</small></span><span>${c.account}</span><span>${c.recipients}</span><span><span class="badge ${c.status}">${c.status}</span></span><span><span class="progress"><i style="width:${c.progress}%"></i></span>${c.progress}%</span><span>${c.status === 'running' ? `<button onclick="${c.kind === 'schedule' ? `stopSchedule('${c.id}')` : `stopAddJob('${c.id}')`}">Stop</button>` : `<button onclick="${c.kind === 'schedule' ? `startSchedule('${c.id}')` : `startAddJob('${c.id}')`}">Start</button>`} <button class="danger" onclick="${c.kind === 'schedule' ? `deleteSchedule('${c.id}')` : `deleteAddJob('${c.id}')`}">Delete</button></span></div>`).join('') || '<div class="empty-state"><span class="empty-icon"><svg viewBox="0 0 24 24" width="60" height="60" fill="none" stroke="#7c3aed" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.1z"/><path d="M12 2v3M8.5 2.8 9.5 5M15.5 2.8 14.5 5"/></svg></span><h3>No Campaigns Yet</h3><p>Create your first campaign to start sending WhatsApp messages to your contacts</p><button class="btn-purple" onclick="document.getElementById(\'createCampaign\').click()">+ Create New Campaign</button></div>');
  document.getElementById('schedules').innerHTML = (state.schedules || []).map((s) => `<div>${s.id} — every ${s.intervalMinutes} minutes — ${s.enabled === false ? 'OFF' : 'ON'} ${s.enabled === false ? `<button onclick="startSchedule('${s.id}')">Start</button>` : `<button onclick="stopSchedule('${s.id}')">Stop</button>`} <button class="danger" onclick="deleteSchedule('${s.id}')">Delete</button></div>`).join('');
  document.getElementById('addJobs').innerHTML = (state.addJobs || []).map((j) => `<div>${j.id} — ${j.remaining?.length || 0} of ${j.total || 0} remaining — ${j.enabled ? 'ON' : 'OFF'} ${j.enabled ? `<button onclick="stopAddJob('${j.id}')">Stop</button>` : `<button onclick="startAddJob('${j.id}')">Start</button>`} <button class="danger" onclick="deleteAddJob('${j.id}')">Delete</button></div>`).join('');
}
function flatLogs() {
  const out = [];
  for (const log of state.logs || []) {
    if (Array.isArray(log.results)) log.results.forEach((r) => out.push({ at: log.at, type: log.type, profileId: log.profileId, status: r.status, label: r.label, reason: r.reason }));
    else out.push(log);
  }
  return out;
}
function renderLogs() {
  const logs = flatLogs();
  const sent = logs.filter((l) => l.status === 'sent' || l.status === 'added_or_requested').length;
  const failed = logs.filter((l) => l.status === 'failed').length;
  const pending = logs.length - sent - failed;
  document.getElementById('logTotal').textContent = logs.length;
  document.getElementById('logSent').textContent = sent;
  document.getElementById('logFailed').textContent = failed;
  const pendingEl = document.getElementById('logPending');
  if (pendingEl) pendingEl.textContent = pending;
  const range = document.getElementById('logRange')?.value || 'all';
  const since = range === 'today' ? new Date().setHours(0, 0, 0, 0) : range === '7days' ? Date.now() - 7 * 24 * 60 * 60 * 1000 : 0;
  const q = (document.getElementById('logSearch')?.value || '').toLowerCase();
  let filtered = logs.filter((l) => new Date(l.at || 0).getTime() >= since);
  const isQrLog = (l) => String(l.type || '').toLowerCase().includes('qr') || String(l.label || '').toLowerCase().includes('qr');
  filtered = filtered.filter((l) => logFilter === 'all' || (logFilter === 'sent' && (l.status === 'sent' || l.status === 'added_or_requested')) || (logFilter === 'failed' && l.status === 'failed') || (logFilter === 'pending' && !['sent', 'failed', 'added_or_requested'].includes(l.status)) || (logFilter === 'qr' && isQrLog(l)));
  if (q) filtered = filtered.filter((l) => `${l.label || ''} ${l.type || ''} ${l.reason || ''} ${l.at || ''}`.toLowerCase().includes(q));
  if (logTab === 'campaign') filtered = filtered.filter((l) => String(l.type || '').includes('schedule') || String(l.type || '').includes('send'));
  if (logTab === 'account') {
    document.getElementById('logList').innerHTML = (state.profiles || []).map((p) => { const stats = profileStats(p.id); return `<div class="log-card"><b>${p.name}</b><br><small>Sent today ${stats.today} · Total ${stats.total}</small></div>`; }).join('') || '<div class="log-card">No account yet</div>';
    return;
  }
  const badgeFor = (l) => {
    const t = String(l.type || '').toLowerCase();
    const label = String(l.label || l.type || 'Log');
    if (t.includes('qr') || label.toLowerCase().includes('qr')) return { text: 'QR', cls: '' };
    if (l.status === 'failed') return { text: label.slice(0, 2).toUpperCase(), cls: 'red' };
    if (l.status === 'sent' || l.status === 'added_or_requested') return { text: label.slice(0, 2).toUpperCase(), cls: 'blue' };
    if (t.includes('schedule')) return { text: 'SC', cls: 'purple' };
    return { text: label.slice(0, 2).toUpperCase(), cls: 'grey' };
  };
  const pillFor = (l) => {
    if (l.status === 'sent' || l.status === 'added_or_requested') return { text: 'Sent', cls: 'green' };
    if (l.status === 'failed') return { text: 'Failed', cls: 'red' };
    if (['connected', 'ready', 'authenticated'].includes(String(l.status || '').toLowerCase())) return { text: 'Connected', cls: 'green' };
    if (String(l.status || '').toLowerCase().includes('connect')) return { text: 'Connected', cls: 'green' };
    return { text: l.status || l.type || 'Pending', cls: 'amber' };
  };
  // QR events repeat every ~20s while a profile waits to be scanned — collapse
  // them into one row (latest shown, with a count) so they do not flood the
  // list. The QR filter shows every QR event. Raw data in logs.json is untouched.
  const reversed = filtered.slice().reverse();
  let display = reversed;
  if (logFilter !== 'qr') {
    const qrIdx = reversed.findIndex(isQrLog);
    if (qrIdx !== -1) {
      const qrLogs = reversed.filter(isQrLog);
      const latest = qrLogs[0];
      const collapsed = { ...latest, label: 'QR Session', reason: qrLogs.length > 1 ? `${qrLogs.length} QR codes generated \u2014 latest shown` : latest.reason };
      display = reversed.filter((l) => !isQrLog(l));
      const insertAt = reversed.slice(0, qrIdx).filter((l) => !isQrLog(l)).length;
      display.splice(insertAt, 0, collapsed);
    }
  }
  document.getElementById('logList').innerHTML = display.map((l) => { const b = badgeFor(l); const p = pillFor(l); return `<div class="log-row"><span class="log-badge ${b.cls}">${b.text}</span><span class="log-main"><b>${l.label || l.type || 'Log'}</b><small>${String(l.at || '').slice(0, 19)}${l.reason ? ` \u00b7 ${l.reason}` : ''}</small></span><span class="log-pill ${p.cls}"><span class="dot"></span>${p.text}</span></div>`; }).join('') || '<div class="log-card">No logs yet</div>';
}
function renderLists() {
  document.getElementById('savedLists').innerHTML = (state.savedLists || []).map((l) => `<div class="list-card"><b>${l.name}</b><br><small>${l.groupIds?.length || 0} groups, ${l.numbers?.length || 0} numbers</small><div class="row"><button onclick="useSavedList('${l.id}')">Use</button><button class="danger" onclick="deleteSavedList('${l.id}')">Delete</button></div></div>`).join('') || 'No saved lists yet';
  const nums = [...new Set([...uploadedNumbers, ...document.getElementById('numbersText').value.split(/\D+/).filter(Boolean), ...(state.savedLists || []).flatMap((l) => l.numbers || [])])];
  document.getElementById('allContacts').innerHTML = nums.map((n) => `<div class="list-card">${n}</div>`).join('') || 'No contacts yet';
  const tq = (document.getElementById('templateSearch')?.value || '').toLowerCase();
  document.getElementById('templates').innerHTML = (state.templates || []).filter((t) => `${t.name} ${t.message}`.toLowerCase().includes(tq)).map((t) => `<div class="list-card"><b>${t.name}</b><p>${String(t.message).slice(0, 120)}</p><div class="row"><button onclick="useTemplate('${t.id}')">Use</button><button class="danger" onclick="deleteTemplate('${t.id}')">Delete</button></div></div>`).join('') || 'No templates yet';
  document.getElementById('autoReplies').innerHTML = (state.autoReplies || []).map((r) => `<div class="list-card"><b>${r.keyword}</b> → ${r.reply}<br><small>${r.enabled === false ? 'OFF' : 'ON'}</small><div class="row"><button onclick="toggleAutoReply('${r.id}')">${r.enabled === false ? 'Turn ON' : 'Turn OFF'}</button><button class="danger" onclick="deleteAutoReply('${r.id}')">Delete</button></div></div>`).join('') || 'No auto-reply rules yet';
  document.getElementById('recipientSummary').textContent = `${selectedGroups().length} groups/channels selected, ${uploadedNumbers.length} uploaded numbers, ${(uploadedSenderIds || []).length} Chat IDs`;
}
function renderProxies() {
  const box = document.getElementById('proxies');
  if (!box) return;
  const proxies = state.proxies || [];
  const html = proxies.map((p) => {
    const place = [p.country, p.city].filter(Boolean).join(' / ');
    const name = p.label || place || `${p.host}:${p.port}`;
    return `<div class="list-card"><b>${name}</b><br><small>${p.host}:${p.port}${place ? ` · ${place}` : ''}${p.protocol ? ` · ${(p.protocol || '').toUpperCase()}` : ''}${p.sessionType ? ` · ${p.sessionType}` : ''}${p.hasPassword ? ' · password saved' : ' · no password'}${p.enabled === false ? ' · OFF' : ''}</small><div class="row"><button class="danger" onclick="deleteProxy('${p.id}')">Delete</button></div></div>`;
  }).join('') || 'No proxies yet. Add one above — you need the host, port, username and password from your proxy provider.';
  if (html !== lastProxiesHtml) {
    box.innerHTML = html;
    lastProxiesHtml = html;
  }
  const select = document.getElementById('profileProxySelect');
  if (select) {
    const active = state.profiles.find((p) => p.id === state.activeProfileId);
    const current = active?.proxyId || '';
    const options = `<option value="">Random Proxy</option><option value="none">No proxy (VPS IP)</option>` + proxies.map((p) => `<option value="${p.id}" ${p.id === current ? 'selected' : ''}>${p.label || [p.country, p.city].filter(Boolean).join(' / ') || p.host}:${p.port}</option>`).join('');
    if (select.dataset.options !== options) {
      select.innerHTML = options;
      select.dataset.options = options;
    }
    select.value = current;
  }
  renderAcctProxies();
}
async function addProxyFromForm() {
  const status = document.getElementById('proxyStatus');
  try {
    const proxy = await api('/api/proxies', { method: 'POST', body: JSON.stringify({ host: document.getElementById('proxyHost').value.trim(), port: Number(document.getElementById('proxyPort').value), username: document.getElementById('proxyUser').value.trim(), password: document.getElementById('proxyPass').value, country: document.getElementById('proxyCountry').value.trim(), city: document.getElementById('proxyCity').value.trim(), label: document.getElementById('proxyLabel').value.trim() }) });
    if (status) status.textContent = 'Proxy added. Now assign it to an account.';
    await refresh();
    return proxy;
  } catch (error) {
    if (status) status.textContent = `Proxy could not be added: ${error.message}`;
    throw error;
  }
}
async function deleteProxy(id) { await fetch(`/api/proxies/${id}`, { method: 'DELETE' }); refresh(); }
async function assignProxyToActive() {
  const status = document.getElementById('proxyStatus');
  const id = activeId();
  if (!id) { setAddStatus('Add an account first.'); return; }
  const proxyId = document.getElementById('profileProxySelect').value || null;
  await api(`/api/profiles/${id}/proxy`, { method: 'POST', body: JSON.stringify({ proxyId }) });
  setAddStatus(proxyId === 'none' ? 'No proxy set — this account will use your VPS IP.' : proxyId ? 'Proxy assigned. It will apply on the next connect/reconnect.' : 'Proxy cleared — a random enabled proxy will be used.');
  refresh();
}
// --- Proxy add from the Accounts page (same /api/proxies backend) ---
function renderAcctProxies() {
  const box = document.getElementById('acctProxyList');
  if (!box) return;
  const proxies = state.proxies || [];
  const html = proxies.map((p) => {
    const place = [p.country, p.city].filter(Boolean).join(' / ');
    const name = p.label || place || `${p.host}:${p.port}`;
    const meta = [p.protocol ? (p.protocol || '').toUpperCase() : '', p.sessionType || '', place, p.hasPassword ? 'password saved' : 'no password'].filter(Boolean).join(' · ');
    return `<div class="list-card"><b>${name}</b><br><small>${p.host}:${p.port}${meta ? ` · ${meta}` : ''}</small><div class="row"><button type="button" onclick="testProxy('${p.id}', this)">Test</button><button type="button" class="danger" onclick="deleteProxy('${p.id}')">Delete</button></div><span class="proxy-test-result" id="proxy-test-${p.id}"></span></div>`;
  }).join('') || '<p class="muted">No proxies saved yet. Add one above — it comes from a paid proxy provider you bought.</p>';
  if (html !== box.dataset.html) { box.innerHTML = html; box.dataset.html = html; }
}
async function addProxyFromAccountsForm() {
  const status = document.getElementById('acctProxyStatus');
  const payload = {
    host: document.getElementById('acctProxyHost').value.trim(),
    port: Number(document.getElementById('acctProxyPort').value),
    username: document.getElementById('acctProxyUser').value.trim(),
    password: document.getElementById('acctProxyPass').value,
    protocol: document.getElementById('acctProxyProtocol').value,
    sessionType: document.getElementById('acctProxySession').value,
    country: document.getElementById('acctProxyCountry').value.trim(),
    city: document.getElementById('acctProxyCity').value.trim(),
    label: document.getElementById('acctProxyLabel').value.trim()
  };
  try {
    await api('/api/proxies', { method: 'POST', body: JSON.stringify(payload) });
    if (status) status.textContent = 'Proxy saved. Now select it above and tap Assign Proxy to Active Account.';
    ['acctProxyHost', 'acctProxyPort', 'acctProxyUser', 'acctProxyPass', 'acctProxyCountry', 'acctProxyCity', 'acctProxyLabel'].forEach((id) => { document.getElementById(id).value = ''; });
    await refresh();
  } catch (error) {
    if (status) status.textContent = `Proxy could not be saved: ${error.message}`;
  }
}
// Parse one pasted proxy line. Supported formats:
// host:port:username:password | username:password@host:port |
// http(s)://username:password@host:port | host:port
function parseProxyLine(line) {
  const raw = String(line || '').trim();
  if (!raw) return null;
  let protocol = 'http';
  let rest = raw;
  const schemeMatch = rest.match(/^(https?|socks5):\/\/(.+)$/i);
  if (schemeMatch) { protocol = schemeMatch[1].toLowerCase(); rest = schemeMatch[2]; }
  if (rest.includes('@')) {
    const at = rest.lastIndexOf('@');
    const auth = rest.slice(0, at);
    const hostPort = rest.slice(at + 1);
    const colon = auth.indexOf(':');
    if (colon < 0) throw new Error('username:password@host:port expected');
    const host = hostPort.split(':')[0].trim();
    const port = Number(hostPort.split(':')[1]);
    if (!host || !Number.isInteger(port)) throw new Error('bad host:port');
    return { host, port, username: auth.slice(0, colon).trim(), password: auth.slice(colon + 1), protocol, sessionType: 'sticky' };
  }
  const parts = rest.split(':');
  if (parts.length < 2) throw new Error('host:port expected');
  const host = parts[0].trim();
  const port = Number(parts[1]);
  if (!host || !Number.isInteger(port)) throw new Error('bad host:port');
  if (parts.length === 2) return { host, port, username: '', password: '', protocol, sessionType: 'sticky' };
  if (parts.length >= 4) return { host, port, username: parts[2].trim(), password: parts.slice(3).join(':'), protocol, sessionType: 'sticky' };
  throw new Error('use host:port:username:password');
}
async function addProxiesBulk() {
  const status = document.getElementById('acctBulkStatus');
  const lines = document.getElementById('acctProxyBulk').value.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) { if (status) status.textContent = 'Paste at least one proxy line first.'; return; }
  let added = 0;
  const failed = [];
  for (let i = 0; i < lines.length; i += 1) {
    try {
      const payload = parseProxyLine(lines[i]);
      await api('/api/proxies', { method: 'POST', body: JSON.stringify(payload) });
      added += 1;
    } catch (error) {
      failed.push(`Line ${i + 1}: ${error.message}`);
    }
  }
  if (status) status.textContent = `Added ${added} of ${lines.length} proxies.${failed.length ? ` Failed — ${failed.join('; ')}` : ''}`;
  if (added) { document.getElementById('acctProxyBulk').value = ''; await refresh(); }
}
async function testProxy(id, btn) {
  const out = document.getElementById(`proxy-test-${id}`);
  if (btn) btn.disabled = true;
  if (out) out.textContent = 'Testing...';
  try {
    const data = await api(`/api/proxies/${id}/test`, { method: 'POST', body: '{}' });
    if (out) out.textContent = data.ok ? `Works — IP ${data.ip || '?'} (${data.ms} ms)` : `Failed — ${data.error || 'proxy did not respond'}`;
  } catch (error) {
    if (out) out.textContent = `Failed — ${error.message}`;
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function refresh() {
  state = await api('/api/state');
  renderLicenseInfo();
  renderProfiles();
  renderDrawerUser();
  renderProxies();
  const active = state.profiles.find((p) => p.id === state.activeProfileId);
  const connHtml = isConnected(active) ? '<span class="status-dot"></span>Connected' : active && ['starting', 'qr', 'pairing_code'].includes(active.status) ? '<span class="status-dot off"></span>Connecting' : '<span class="status-dot off"></span>Not Connected';
  document.querySelectorAll('.hero-status').forEach((el) => { el.innerHTML = connHtml; });
  if (isConnected(active) && lastConnectedProfileId !== active.id) {
    lastConnectedProfileId = active.id;
    setTimeout(() => {
      document.getElementById('loadTargets')?.click();
      document.getElementById('loadGroups')?.click();
    }, 300);
  }
  if (!isConnected(active)) lastConnectedProfileId = null;
  document.getElementById('status').textContent = JSON.stringify(state, null, 2);
  if (!settingsLoaded && state.settings) {
    if (state.settings.webhookUrl) document.getElementById('webhookUrl').value = state.settings.webhookUrl;
    if (state.settings.speed) document.getElementById('settingSpeed').value = state.settings.speed;
    if (state.settings.retry) document.getElementById('settingRetry').value = state.settings.retry;
    if (state.settings.after) document.getElementById('settingAfter').value = state.settings.after;
    if (state.settings.order) document.getElementById('settingOrder').value = state.settings.order;
    if (state.settings.language) document.getElementById('settingLanguage').value = state.settings.language;
    if (state.settings.theme) document.getElementById('settingTheme').value = state.settings.theme;
    const ab = state.settings.antiBan || {};
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined && v !== null) el.value = v; };
    const setChk = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.checked = Boolean(v); };
    setChk('antiBanEnabled', ab.enabled); setVal('antiBanMinDelay', ab.minDelaySec); setVal('antiBanMaxDelay', ab.maxDelaySec);
    setVal('antiBanBatchSize', ab.batchSize); setVal('antiBanDailyLimit', ab.dailyLimit);
    setVal('antiBanBreakMin', ab.batchBreakMinSec); setVal('antiBanBreakMax', ab.batchBreakMaxSec);
    setChk('antiBanTyping', ab.typingSimulation); setChk('antiBanVariation', ab.messageVariation); setChk('antiBanRotateFp', ab.rotateFingerprintOnReconnect);
    setVal('antiBanRetryAttempts', ab.retryAttempts); setVal('antiBanRetryDelay', ab.retryDelaySec);
    loadOptOuts().catch(() => {});
    settingsLoaded = true;
  }
  renderCampaigns(); renderLogs(); renderLists(); renderDashboard();
  refreshLiveTimer().catch(() => {});
}

// --- Live Send Timer (Dashboard) ---
// Shows the running bulk send's countdown to the next message and lets
// the user change the delay while it runs. The countdown ticks every
// second on the client from the server's next-message time; the server
// is re-polled on each refresh.
function liveCountdownText() {
  if (!liveNextAt) return '—';
  const left = Math.max(0, Math.ceil((liveNextAt - Date.now()) / 1000));
  return `${left}s`;
}
async function refreshLiveTimer() {
  const card = document.getElementById('liveTimerCard');
  if (!card) return;
  let runs = [];
  try { runs = (await api('/api/runs')).runs || []; } catch { return; }
  const running = runs.find((r) => r.status === 'running') || null;
  const last = running || runs[0] || null;
  if (!last) { card.hidden = true; liveRunId = null; liveNextAt = 0; return; }
  card.hidden = false;
  liveRunId = last.id;
  const statusText = last.status === 'running' ? (last.paused ? 'Paused' : 'Running') : last.status === 'done' ? 'Finished' : last.status === 'stopped' ? 'Stopped' : 'Failed';
  document.getElementById('liveTimerStatus').textContent = statusText;
  document.getElementById('liveTimerProgress').textContent = `Sent ${last.sent} of ${last.total}`;
  const countsEl = document.getElementById('liveTimerCounts');
  if (countsEl) { countsEl.hidden = false; countsEl.textContent = `Failed ${last.failed || 0} · Uncertain ${last.uncertain || 0}`; }
  const pauseBtn = document.getElementById('livePauseBtn');
  const resumeBtn = document.getElementById('liveResumeBtn');
  const stopBtn = document.getElementById('liveStopBtn');
  if (pauseBtn) pauseBtn.hidden = last.status !== 'running' || last.paused;
  if (resumeBtn) resumeBtn.hidden = last.status !== 'running' || !last.paused;
  if (stopBtn) stopBtn.hidden = last.status !== 'running';
  // Completion beep: only for a run we actually watched running.
  if (liveWasRunning && last.status !== 'running') {
    liveWasRunning = false;
    if (document.getElementById('liveSound')?.checked !== false) playFinishBeep();
  }
  if (last.status === 'running') liveWasRunning = true;
  if (last.status === 'running' && last.nextInSec !== null && last.nextInSec !== undefined) {
    liveNextAt = Date.now() + last.nextInSec * 1000;
    liveNextKind = last.nextKind || 'delay';
    document.getElementById('liveTimerKind').textContent = liveNextKind === 'break' ? 'Next message in (after batch break)' : 'Next message in';
  } else {
    liveNextAt = 0;
    document.getElementById('liveTimerKind').textContent = last.status === 'done' ? 'Send finished' : 'Send failed';
  }
  document.getElementById('liveTimerCount').textContent = liveCountdownText();
  const minEl = document.getElementById('liveMinDelay');
  const maxEl = document.getElementById('liveMaxDelay');
  if (minEl && document.activeElement !== minEl) minEl.value = last.minDelaySec;
  if (maxEl && document.activeElement !== maxEl) maxEl.value = last.maxDelaySec;
  document.getElementById('liveApplyDelay').disabled = last.status !== 'running';
}
setInterval(() => {
  if (!liveNextAt) return;
  const el = document.getElementById('liveTimerCount');
  if (el) el.textContent = liveCountdownText();
}, 1000);
// Short completion beep (Web Audio, no file needed).
function playFinishBeep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const beep = (at, freq) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      gain.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.35);
      osc.start(ctx.currentTime + at);
      osc.stop(ctx.currentTime + at + 0.4);
    };
    beep(0, 880); beep(0.4, 1174);
  } catch { /* sound is best-effort */ }
}
async function controlLiveRun(action) {
  if (!liveRunId) return;
  try {
    await api(`/api/runs/${liveRunId}/${action}`, { method: 'POST' });
    showToast(action === 'pause' ? 'Send paused — it holds between messages.' : action === 'resume' ? 'Send resumed.' : 'Stopping the send — what was already sent stays sent.');
    await refreshLiveTimer();
  } catch (error) { showToast(`Could not ${action} the send: ${error.message}`); }
}
document.getElementById('livePauseBtn').onclick = () => controlLiveRun('pause');
document.getElementById('liveResumeBtn').onclick = () => controlLiveRun('resume');
document.getElementById('liveStopBtn').onclick = () => controlLiveRun('stop');
document.getElementById('liveApplyDelay').onclick = async () => {
  if (!liveRunId) return;
  const minDelaySec = Number(document.getElementById('liveMinDelay').value);
  const maxDelaySec = Number(document.getElementById('liveMaxDelay').value);
  try {
    await api(`/api/runs/${liveRunId}/delay`, { method: 'POST', body: JSON.stringify({ minDelaySec, maxDelaySec }) });
    showToast('Delay updated — it applies to the messages not sent yet.');
    await refreshLiveTimer();
  } catch (error) { showToast(`Delay could not be updated: ${error.message}`); }
};
function profileStats(profileId) {
  const logs = flatLogs().filter((l) => l.profileId === profileId && (l.status === 'sent' || l.status === 'added_or_requested'));
  const today = new Date().toISOString().slice(0, 10);
  return { today: logs.filter((l) => String(l.at || '').startsWith(today)).length, total: logs.length };
}
function renderDashboard() {
  const profiles = state.profiles || [];
  document.getElementById('accountCount').textContent = profiles.length;
  const waGlyph = '<svg viewBox="0 0 24 24" width="26" height="26"><path fill="#fff" d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5.1-1.3A10 10 0 1 0 12 2z"/><path fill="#25d366" d="M12 5.6a6.4 6.4 0 0 0-5.5 9.6l-.8 2.9 3-.8a6.4 6.4 0 1 0 3.3-11.7zm-2.5 3.1c.2-.5.5-.5.7-.5h.4c.2 0 .4 0 .6.4l.7 1.6c.1.2 0 .4-.1.6l-.4.5c-.1.2-.3.4-.1.7.2.4.9 1.4 1.9 2.3 1.4 1.1 2.2 1.3 2.5 1.2.3-.1.7-.7.9-1 .2-.3.3-.3.6-.2l1.6.8c.3.1.5.2.5.4 0 .2-.2.9-.7 1.3-.5.4-1 .5-1.4.5-.4 0-1.8-.3-3.4-1.6-1.3-1-2.1-2.3-2.4-2.7-.3-.4 0-.6.2-.8l.5-.6c.2-.2.2-.4.3-.6.1-.2 0-.4 0-.6l-.8-1.8z"/></svg>';
  const mailIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#6b7280" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg>';
  const checkIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#22a35a" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.6-4.8"/></svg>';
  const barsIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#2f7df6" stroke-width="2.4" stroke-linecap="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>';
  document.getElementById('accountCards').innerHTML = profiles.map((p) => { const stats = profileStats(p.id); const failedForProfile = flatLogs().filter((l) => l.profileId === p.id && l.status === 'failed').length; const deliveredPct = stats.total + failedForProfile ? Math.round((stats.total / (stats.total + failedForProfile)) * 100) : 0; return `<button class="account-card ${p.id === state.activeProfileId ? 'active' : ''}" onclick="setActive('${p.id}')"><span class="acct-top"><span class="acct-avatar">${waGlyph}</span><span class="acct-name"><b>${p.name}</b><small>${p.info?.wid || p.phone || 'Number not connected'}</small></span><span class="acct-pill ${isConnected(p) ? '' : 'off'}"><span class="dot"></span>${connectionLabel(p)}</span><span class="kebab">⋮</span></span><span class="acct-divider"></span><span class="acct-stats"><span>${mailIcon} Sent: <b>${stats.total}</b></span><span>${checkIcon} Delivered: <b>${stats.total}</b></span><span>${barsIcon} Success: <b>${deliveredPct}%</b></span></span></button>`; }).join('') || '<div class="campaign">No account yet — tap Add WhatsApp Account below.</div>';
  const active = profiles.find((p) => p.id === state.activeProfileId);
  const activeCardEl = document.getElementById('activeAccountCard');
  if (activeCardEl) activeCardEl.innerHTML = active ? `<div class="account-row ${isConnected(active) ? '' : 'off'}"><b>${active.name}</b> <span class="badge ${isConnected(active) ? 'running' : ''}">${connectionLabel(active)}</span><br><small>${active.info?.wid || active.phone || ''}</small></div>` : '<div class="account-row off">Add a WhatsApp account first</div>';
  const range = document.getElementById('overviewRange')?.value || 'today';
  const since = range === '7days' ? Date.now() - 7 * 24 * 60 * 60 * 1000 : new Date().setHours(0, 0, 0, 0);
  const logs = flatLogs().filter((l) => new Date(l.at || 0).getTime() >= since);
  const sent = logs.filter((l) => l.status === 'sent' || l.status === 'added_or_requested').length;
  document.getElementById('statSent').textContent = sent;
  document.getElementById('statDelivered').textContent = sent;
  document.getElementById('statPending').textContent = (state.schedules || []).filter((s) => s.enabled !== false).length + (state.addJobs || []).reduce((n, j) => n + (j.remaining?.length || 0), 0);
  document.getElementById('statFailed').textContent = logs.filter((l) => l.status === 'failed').length;
  const campaigns = [...(state.schedules || []).map((s) => ({ name: s.id, status: campaignStatus(s), meta: `Every ${s.intervalMinutes} minutes` })), ...(state.addJobs || []).map((j) => ({ name: j.id, status: !j.remaining?.length ? 'completed' : j.enabled ? 'running' : 'scheduled', meta: `${j.remaining?.length || 0} remaining` }))];
  document.getElementById('recentCampaigns').innerHTML = campaigns.slice(0, 3).map((c) => `<div class="campaign recent-campaign"><span class="thumb">${String(c.name).slice(0, 2).toUpperCase()}</span><div><span class="badge ${c.status}">${c.status}</span><b>${c.name}</b><br><small>${c.meta}</small><div class="progress"><i style="width:${c.status === 'completed' ? 100 : c.status === 'running' ? 60 : 20}%"></i></div></div></div>`).join('') || '<div class="empty-state"><span class="empty-icon"><svg viewBox="0 0 24 24" width="60" height="60" fill="none" stroke="#7c3aed" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.1z"/><path d="M12 2v3M8.5 2.8 9.5 5M15.5 2.8 14.5 5"/></svg></span><h3>No campaigns yet</h3><p>Create your first campaign to start sending messages</p><button class="btn-purple" onclick="document.getElementById(\'createCampaign\').click()">+ Create Campaign</button></div>';
  const failed = logs.filter((l) => l.status === 'failed').length;
  const pending = (state.schedules || []).filter((s) => s.enabled !== false).length + (state.addJobs || []).reduce((n, j) => n + (j.remaining?.length || 0), 0);
  const total = sent + failed + pending;
  const pct = (n) => total ? ((n / total) * 100).toFixed(1) : '0.0';
  if (document.getElementById('deskSent')) {
    document.getElementById('deskSent').textContent = sent;
    document.getElementById('deskDelivered').textContent = sent;
    document.getElementById('deskPending').textContent = pending;
    document.getElementById('deskFailed').textContent = failed;
    document.getElementById('sidebarUsage').textContent = sent;
    document.getElementById('performanceTotal').textContent = total;
    document.getElementById('deskSentPct').textContent = `${pct(sent)}%`;
    document.getElementById('deskDeliveredPct').textContent = `${pct(sent)}%`;
    document.getElementById('deskPendingPct').textContent = `${pct(pending)}%`;
    document.getElementById('deskFailedPct').textContent = `${pct(failed)}%`;
    document.getElementById('performanceDonut').style.background = total ? `conic-gradient(#22c55e 0 ${pct(sent)}%, #f59e0b ${pct(sent)}% ${Number(pct(sent)) + Number(pct(pending))}%, #ef4444 ${Number(pct(sent)) + Number(pct(pending))}% 100%)` : '#e5edf9';
    document.getElementById('performanceLegend').innerHTML = `<p>Delivered ${sent} (${pct(sent)}%)</p><p>Pending ${pending} (${pct(pending)}%)</p><p>Failed ${failed} (${pct(failed)}%)</p>`;
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const bars = [];
    for (let i = 6; i >= 0; i -= 1) { const d = new Date(); d.setDate(d.getDate() - i); const key = d.toISOString().slice(0, 10); const count = flatLogs().filter((l) => String(l.at || '').startsWith(key)).length; bars.push({ label: days[d.getDay()], count }); }
    const max = Math.max(1, ...bars.map((b) => b.count));
    const points = bars.map((b, i) => `${(i / 6) * 100},${100 - Math.max(4, (b.count / max) * 92)}`).join(' ');
    document.getElementById('activityChart').innerHTML = `<div class="activity-wrap"><div class="activity-y"><span>${max}</span><span>${Math.round(max / 2)}</span><span>0</span></div><svg viewBox="0 0 100 100" preserveAspectRatio="none"><polygon points="0,100 ${points} 100,100" fill="#dbeafe"/><polyline points="${points}" fill="none" stroke="#0b5ed7" stroke-width="2.5"/></svg></div><div class="activity-labels">${bars.map((b) => `<span>${b.label}</span>`).join('')}</div>`;
    document.getElementById('sidebarUsageBar').style.width = `${pct(sent)}%`;
  }
}
function fingerprintLines(p) {
  const fp = p.currentFingerprint;
  if (!fp) return [];
  const parts = String(fp.label || '').split(' · ').filter(Boolean);
  if (parts.length >= 2) {
    const line1 = `Fingerprint: ${parts[0]} · ${parts[1]}`;
    const rest = parts.slice(2);
    const screen = rest.find((x) => /^\d+x\d+$/.test(x));
    const location = rest.find((x) => x.includes('/'));
    const lines = [line1];
    if (screen) lines.push(`Screen: ${screen.replace(/^(\d+)x(\d+)$/, '$1 × $2')}`);
    if (location) lines.push(`Location: ${location}`);
    return lines;
  }
  const viewport = fp.viewport ? `${fp.viewport.width} × ${fp.viewport.height}` : '';
  const line1 = `Fingerprint: ${fp.userAgent?.match(/Chrome\/(\d+)/)?.[1] ? `Chrome ${fp.userAgent.match(/Chrome\/(\d+)/)[1]}` : 'Chrome'} · ${fp.platform === 'Win32' ? 'Windows' : fp.platform === 'MacIntel' ? 'Mac' : 'Linux'}`;
  const lines = [line1];
  if (viewport) lines.push(`Screen: ${viewport}`);
  if (fp.timezone) lines.push(`Location: ${fp.timezone}`);
  return lines;
}
function accountStatusPill(p) {
  if (isConnected(p)) return '<span class="acct-pill on"><span class="dot"></span>Connected</span>';
  if (['starting', 'qr', 'pairing_code', 'authenticated'].includes(p.status)) return '<span class="acct-pill busy"><span class="spinner"></span>Connecting...</span>';
  return '<span class="acct-pill off"><span class="dot"></span>Not Connected</span>';
}
function renderProfiles() {
  const waGlyph = '<svg viewBox="0 0 24 24" width="26" height="26"><path fill="#fff" d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5.1-1.3A10 10 0 1 0 12 2z"/><path fill="#25d366" d="M12 5.6a6.4 6.4 0 0 0-5.5 9.6l-.8 2.9 3-.8a6.4 6.4 0 1 0 3.3-11.7zm-2.5 3.1c.2-.5.5-.5.7-.5h.4c.2 0 .4 0 .6.4l.7 1.6c.1.2 0 .4-.1.6l-.4.5c-.1.2-.3.4-.1.7.2.4.9 1.4 1.9 2.3 1.4 1.1 2.2 1.3 2.5 1.2.3-.1.7-.7.9-1 .2-.3.3-.3.6-.2l1.6.8c.3.1.5.2.5.4 0 .2-.2.9-.7 1.3-.5.4-1 .5-1.4.5-.4 0-1.8-.3-3.4-1.6-1.3-1-2.1-2.3-2.4-2.7-.3-.4 0-.6.2-.8l.5-.6c.2-.2.2-.4.3-.6.1-.2 0-.4 0-.6l-.8-1.8z"/></svg>';
  const sendIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#6b7280" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4 20-7z"/></svg>';
  const fpIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#6b7280" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.41 3.73"/><path d="M12 2a10 10 0 0 0-6.56 17.66"/><path d="M12 6a6 6 0 0 0-3.23 11.1"/><path d="M18.6 9.4A10 10 0 0 1 22 12c0 1.5-.33 2.92-.91 4.2"/><path d="M12 14a2 2 0 0 1 2 2c0 1.5-.1 3-.37 4.4"/></svg>';
  const monIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#6b7280" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>';
  const pinIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#6b7280" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0z"/><circle cx="12" cy="10" r="3"/></svg>';
  const eyeIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#4f2ee8" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const qrIcon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM21 14v.01M14 21v.01M21 21v.01"/></svg>';
  const hashIcon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#4f2ee8" stroke-width="2.4" stroke-linecap="round"><path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/></svg>';
  const logoutIcon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/></svg>';
  const trashIcon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#dc2626" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>';
  const profilesHtml = state.profiles.map((p) => {
    const stats = profileStats(p.id);
    const fpLines = fingerprintLines(p);
    const meta = [`<span class="acct-meta-row">${sendIcon}<span>Messages : <b>${stats.today}</b> Sent Today &nbsp;|&nbsp; <b>${stats.total}</b> Total</span></span>`];
    fpLines.forEach((line) => {
      const icon = line.startsWith('Screen:') ? monIcon : line.startsWith('Location:') ? pinIcon : fpIcon;
      meta.push(`<span class="acct-meta-row">${icon}<span>${line}</span></span>`);
    });
    if (p.currentProxyLabel) meta.push(`<span class="acct-meta-row"><span class="acct-meta-dot">Proxy:</span><span>${p.currentProxyLabel}</span></span>`);
    return `<div class="acct-card ${p.id === state.activeProfileId ? 'active' : ''} ${isConnected(p) ? '' : 'off'}" onclick="setActive('${p.id}')">
      <div class="acct-card-head">
        <span class="acct-top"><span class="acct-avatar">${waGlyph}</span><span class="acct-name"><b>${p.name}</b><small>${p.info?.wid || p.phone || 'Number not connected'}</small></span>${accountStatusPill(p)}</span>
      </div>
      <div class="acct-card-body">
      <div class="acct-card-main">
        <div class="acct-card-info">
          <span class="acct-meta">${meta.join('')}</span>
        </div>
        ${p.qrDataUrl ? `<span class="acct-qr"><img alt="WhatsApp QR code" src="${p.qrDataUrl}"></span>` : ''}
      </div>
      ${p.pairingCode ? `<div class="acct-pairing"><h3>Number code: ${p.pairingCode}</h3><p>No SMS OTP will arrive. Enter this code in WhatsApp &gt; Linked Devices &gt; Link with phone number.</p></div>` : ''}
      ${p.error ? `<div class="acct-error">Error: ${p.error}</div>` : ''}
      <div class="acct-actions-row">
        <button type="button" class="light-btn" onclick="event.stopPropagation();viewProfileById('${p.id}')">${eyeIcon}View</button>
        <button type="button" class="acct-btn-qr" onclick="event.stopPropagation();startProfileById('${p.id}')">${qrIcon}QR Connect</button>
        <button type="button" class="acct-btn-code" onclick="event.stopPropagation();pairingCodeById('${p.id}')">${hashIcon}Enter Number Code</button>
        <button type="button" class="acct-btn-logout" onclick="event.stopPropagation();logoutProfileById('${p.id}')">${logoutIcon}Logout</button>
        <button type="button" class="acct-btn-remove" onclick="event.stopPropagation();removeProfileById('${p.id}')">${trashIcon}Remove</button>
      </div>
      </div>
    </div>`;
  }).join('') || '<div class="campaign">No account yet — add a WhatsApp account above.</div>';
  if (profilesHtml !== lastProfilesHtml) {
    document.getElementById('profiles').innerHTML = profilesHtml;
    lastProfilesHtml = profilesHtml;
  }
  const active = state.profiles.find((p) => p.id === state.activeProfileId);
  const connectHtml = active?.qrDataUrl ? `<div class="qr-wrap"><img class="qr" alt="WhatsApp QR code" src="${active.qrDataUrl}"></div><p class="qr-status">QR is ready. Scan it from WhatsApp &gt; Linked Devices.</p>` : active?.pairingCode ? `<h3>Pairing code: ${active.pairingCode}</h3><p>Enter this code in WhatsApp Linked Devices. This is not an SMS OTP.</p>` : active?.status === 'starting' ? '<p class="qr-status">Connecting, please wait a few seconds...</p>' : active?.status === 'pairing_code' ? '<p class="qr-status">Number code is being generated...</p>' : active?.status === 'authenticated' ? '<p class="qr-status">WhatsApp is connected, loading chats...</p>' : active?.error ? `<p class="qr-status">QR could not be created: ${active.error}</p><button type="button" onclick="document.getElementById('startProfile').click()">Generate QR Again</button>` : '<button type="button" onclick="document.getElementById(\'startProfile\').click()">Generate QR Code</button>';
  if (connectHtml !== lastConnectHtml) {
    document.getElementById('connectBox').innerHTML = connectHtml;
    lastConnectHtml = connectHtml;
  }
  if (document.getElementById('acctTotal')) {
    document.getElementById('acctTotal').textContent = state.profiles.length;
    document.getElementById('acctConnected').textContent = state.profiles.filter((p) => isConnected(p)).length;
    document.getElementById('acctDisconnected').textContent = state.profiles.filter((p) => !isConnected(p)).length;
  }
  if (document.getElementById('autoBotToggle')) document.getElementById('autoBotToggle').textContent = `Bot Active: ${state.settings?.autoReplyEnabled === false ? 'OFF' : 'ON'}`;
}
async function setActive(id, doRefresh = true) { await api('/api/active-profile', { method: 'POST', body: JSON.stringify({ id }) }); if (doRefresh) refresh(); }
async function startProfileById(id) {
  try {
    await setActive(id, false);
    await api(`/api/profiles/${id}/start`, { method: 'POST', body: '{}' });
    showPage('accounts');
    await refresh();
  } catch (error) {
    setAddStatus(`QR could not start: ${error.message}`);
  }
}
async function pairingCodeById(id) {
  try {
    await setActive(id);
    const p = state.profiles.find((x) => x.id === id);
    const phone = p?.phone || fullProfilePhone();
    if (!phone) {
      setAddStatus('Enter the phone number first to get a Number Code.');
      focusAddAccountForm();
      return;
    }
    await api(`/api/profiles/${id}/pairing-code`, { method: 'POST', body: JSON.stringify({ phone }) });
    showPage('accounts');
    await refresh();
  } catch (error) {
    setAddStatus(`Number Code could not be created: ${error.message}`);
  }
}
async function logoutProfileById(id) { await api(`/api/profiles/${id}/logout`, { method: 'POST', body: '{}' }); refresh(); }
async function removeProfileById(id) { await fetch(`/api/profiles/${id}`, { method: 'DELETE' }); refresh(); }
async function stopSchedule(id) { await api(`/api/schedules/${id}/stop`, { method: 'POST', body: '{}' }); refresh(); }
async function startSchedule(id) { await api(`/api/schedules/${id}/start`, { method: 'POST', body: '{}' }); refresh(); }
async function deleteSchedule(id) { await fetch(`/api/schedules/${id}`, { method: 'DELETE' }); refresh(); }
async function stopAddJob(id) { await api(`/api/group-add-jobs/${id}/stop`, { method: 'POST', body: '{}' }); refresh(); }
async function startAddJob(id) { await api(`/api/group-add-jobs/${id}/start`, { method: 'POST', body: '{}' }); refresh(); }
async function deleteAddJob(id) { await fetch(`/api/group-add-jobs/${id}`, { method: 'DELETE' }); refresh(); }
async function useSavedList(id) { const list = state.savedLists.find((l) => l.id === id); if (!list) return; uploadedNumbers = list.numbers || []; document.getElementById('numbersText').value = uploadedNumbers.join('\n'); document.querySelectorAll('.group-check,.target-check').forEach((el) => { el.checked = (list.groupIds || []).includes(el.value); }); showPage('sender'); renderLists(); }
async function deleteSavedList(id) { await fetch(`/api/saved-lists/${id}`, { method: 'DELETE' }); refresh(); }
async function useTemplate(id) { const t = state.templates.find((x) => x.id === id); if (t) { document.getElementById('message').value = t.message; showPage('sender'); } }
async function deleteTemplate(id) { await fetch(`/api/templates/${id}`, { method: 'DELETE' }); refresh(); }
async function toggleAutoReply(id) { await api(`/api/auto-replies/${id}/toggle`, { method: 'POST', body: '{}' }); refresh(); }
async function deleteAutoReply(id) { await fetch(`/api/auto-replies/${id}`, { method: 'DELETE' }); refresh(); }

function currentNavPage() {
  const page = document.querySelector('.page.active')?.id?.replace('page-', '') || 'dashboard';
  return page === 'create' ? 'campaigns' : page;
}
function isNavActive(btn) {
  if (btn.dataset.nav !== currentNavPage()) return false;
  if (btn.closest('.bottom-nav')) return true;
  if (btn.dataset.panel) return drawerPanel === btn.dataset.panel;
  if (btn.dataset.nav === 'settings') return !drawerPanel;
  return true;
}
function handleNavClick(btn) {
  if (isNavActive(btn)) {
    if (btn.dataset.nav === 'dashboard') {
      closeDrawer();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    showPage('dashboard');
    return;
  }
  showPage(btn.dataset.nav);
  if (btn.dataset.panel) showPanel(btn.dataset.panel);
}
document.querySelectorAll('[data-nav]').forEach((btn) => btn.onclick = () => handleNavClick(btn));
document.getElementById('menuBtn').onclick = openDrawer;
document.getElementById('drawerClose').onclick = closeDrawer;
document.getElementById('drawerLogoutBtn').onclick = async () => {
  const active = state.profiles.find((p) => p.id === state.activeProfileId) || state.profiles[0];
  if (!active) { showToast('No account is connected.'); return; }
  if (!confirm(`Log out ${active.name}?`)) return;
  closeDrawer();
  await logoutProfileById(active.id);
  showToast('Logged out.');
};
document.getElementById('drawerOverlay').onclick = closeDrawer;
document.getElementById('drawerPlanBtn').onclick = () => showPage('plan');
document.getElementById('drawerPlanCard').onclick = () => showPage('plan');
document.getElementById('planBack').onclick = () => showPage('dashboard');
document.getElementById('upgradeBack').onclick = () => showPage('plan');
document.getElementById('extendPlanBtn').onclick = () => showPage('upgrade');
document.getElementById('upgradeViewDetails').onclick = () => showPage('plan');
document.getElementById('billingHistoryBtn').onclick = () => { showPage('plan'); showToast('Billing history is not available in this app — it is self-hosted, there is no billing.'); };
let selectedPlanPrice = 2499;
function updatePayButton() {
  const el = document.getElementById('payNowText');
  if (el) el.textContent = `Pay ₹${selectedPlanPrice.toLocaleString('en-IN')} Now`;
}
document.querySelectorAll('.plan-option').forEach((btn) => btn.onclick = () => {
  document.querySelectorAll('.plan-option').forEach((b) => b.classList.remove('selected'));
  btn.classList.add('selected');
  selectedPlanPrice = Number(btn.dataset.price || 2499);
  updatePayButton();
  document.getElementById('payNotice').hidden = true;
});
document.querySelectorAll('.pay-method').forEach((btn) => btn.onclick = () => {
  document.querySelectorAll('.pay-method').forEach((b) => b.classList.remove('selected'));
  btn.classList.add('selected');
});
document.getElementById('payNowBtn').onclick = () => {
  const notice = document.getElementById('payNotice');
  notice.hidden = false;
  notice.scrollIntoView({ behavior: 'smooth', block: 'center' });
  showToast('Payment is not connected in this app yet — contact Devesh bhai to get a plan.');
};
api('/api/version').then((v) => { document.querySelectorAll('.plan-version').forEach((el) => { el.textContent = `v${v.version}`; }); }).catch(() => {});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
document.getElementById('infoBack').onclick = () => showPage(infoReturnPage);
document.getElementById('helpBtn').onclick = () => showInfo('Help & Support', `<p class="muted">Connect WhatsApp, then pick groups or numbers from Contacts, and send a message from Sender or schedule it.</p><div class="list-card"><b>1. Connect</b><p>Scan the QR code on the WhatsApp Sender page or use a Number Code.</p></div><div class="list-card"><b>2. Choose recipients</b><p>Sync groups or upload numbers on the Contacts page.</p></div><div class="list-card"><b>3. Send a message</b><p>Send from Sender or Campaigns; delay and dry run are in Sending Settings.</p></div><div class="list-card"><b>Support</b><p>To report a bug or request a feature, open an issue on the GitHub repo:<br><a href="https://github.com/deveshsarkaar/whatsapp-agent-sender" target="_blank" rel="noopener">github.com/deveshsarkaar/whatsapp-agent-sender</a></p></div>`);
document.getElementById('docsBtn').onclick = () => showInfo('Documentation', `<p class="muted">Main features of the app — details are in the README.</p><div class="list-card"><b>Connect WhatsApp</b><p>QR scan or Number Code (Linked Devices &gt; Link with phone number).</p></div><div class="list-card"><b>Send</b><p>Single message, template message, ya campaign schedule.</p></div><div class="list-card"><b>Group link &amp; slow add</b><p>Paste a group link to check it, then add members gradually with a slow add job; privacy-restricted numbers get an invite link.</p></div><div class="list-card"><b>Residential proxies</b><p>Give each account a different IP/location — Settings &gt; Residential Proxies.</p></div><div class="list-card"><b>Browser fingerprint</b><p>Each profile looks like a different device (user-agent, viewport, timezone).</p></div><div class="list-card"><b>Safety</b><p>Delays and batch limits lower the ban risk, they do not remove it. Only message or add numbers that have agreed.</p></div>`);
document.getElementById('checkUpdatesBtn').onclick = async () => {
  try {
    const v = await api('/api/version');
    showInfo('Check for Updates', `<div class="list-card"><b>Current version</b><p>Version ${v.version}</p></div><div class="list-card"><b>Update available</b><p>${v.updateAvailable ? 'Yes — pull the new code from GitHub and deploy it.' : 'No — this is the latest version.'}</p></div><div class="list-card"><b>Repo</b><p><a href="https://github.com/deveshsarkaar/whatsapp-agent-sender" target="_blank" rel="noopener">github.com/deveshsarkaar/whatsapp-agent-sender</a></p></div>`);
  } catch (error) {
    showInfo('Check for Updates', `<p class="muted">Version check failed: ${error.message}</p>`);
  }
};
document.getElementById('manageAccounts').onclick = () => showPage('accounts');
document.getElementById('addNewAccount').onclick = focusAddAccountForm;
document.getElementById('openAccounts').onclick = () => showPage('accounts');
document.getElementById('openAccountsPanel').onclick = () => showPage('accounts');
document.getElementById('dashSend').onclick = () => showPage('sender');
document.getElementById('dashCampaign').onclick = () => openWizard();
document.getElementById('dashAutoReply').onclick = () => { showPage('settings'); showPanel('autoReplyPanel'); };
document.getElementById('viewAllCampaigns').onclick = () => showPage('campaigns');
document.getElementById('overviewRange').onchange = renderDashboard;
document.getElementById('dashAddAccount').onclick = focusAddAccountForm;
document.getElementById('dashImport').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="all"]').click(); document.getElementById('fileInput').click(); };
document.getElementById('dashBell').onclick = () => showPage('logs');
on('avatarBtn', 'click', () => showPage('accounts'));
on('heroBulk', 'click', () => showPage('sender'));
on('heroAutoReply', 'click', () => { showPage('settings'); showPanel('autoReplyPanel'); });
on('heroCampaigns', 'click', () => showPage('campaigns'));
on('campHeroBulk', 'click', () => showPage('sender'));
on('campHeroSchedule', 'click', () => { showPage('sender'); document.getElementById('scheduleDate').focus(); });
on('campHeroTrack', 'click', () => showPage('logs'));
on('viewAllCampaigns2', 'click', () => { campaignFilter = 'all'; document.querySelectorAll('[data-campaign-filter]').forEach((b) => b.classList.toggle('active', b.dataset.campaignFilter === 'all')); renderCampaigns(); });
on('rowSchedules', 'click', () => { const s = document.getElementById('schedulesSection'); if (s) { s.classList.toggle('open'); if (s.classList.contains('open')) s.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } });
on('rowAddJobs', 'click', () => { const s = document.getElementById('addJobsSection'); if (s) { s.classList.toggle('open'); if (s.classList.contains('open')) s.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } });

/* Country picker (Add Account form): full world list, dropdown opens below the field like WhatsApp, selected country scrolls into view. */
const COUNTRIES = [
  ['AF', 'Afghanistan', '+93'], ['AL', 'Albania', '+355'], ['DZ', 'Algeria', '+213'], ['AS', 'American Samoa', '+1 684'], ['AD', 'Andorra', '+376'],
  ['AO', 'Angola', '+244'], ['AI', 'Anguilla', '+1 264'], ['AG', 'Antigua and Barbuda', '+1 268'], ['AR', 'Argentina', '+54'], ['AM', 'Armenia', '+374'],
  ['AW', 'Aruba', '+297'], ['AU', 'Australia', '+61'], ['AT', 'Austria', '+43'], ['AZ', 'Azerbaijan', '+994'], ['BS', 'Bahamas', '+1 242'],
  ['BH', 'Bahrain', '+973'], ['BD', 'Bangladesh', '+880'], ['BB', 'Barbados', '+1 246'], ['BY', 'Belarus', '+375'], ['BE', 'Belgium', '+32'],
  ['BZ', 'Belize', '+501'], ['BJ', 'Benin', '+229'], ['BM', 'Bermuda', '+1 441'], ['BT', 'Bhutan', '+975'], ['BO', 'Bolivia', '+591'],
  ['BA', 'Bosnia and Herzegovina', '+387'], ['BW', 'Botswana', '+267'], ['BR', 'Brazil', '+55'], ['VG', 'British Virgin Islands', '+1 284'], ['BN', 'Brunei', '+673'],
  ['BG', 'Bulgaria', '+359'], ['BF', 'Burkina Faso', '+226'], ['BI', 'Burundi', '+257'], ['KH', 'Cambodia', '+855'], ['CM', 'Cameroon', '+237'],
  ['CA', 'Canada', '+1'], ['CV', 'Cape Verde', '+238'], ['KY', 'Cayman Islands', '+1 345'], ['CF', 'Central African Republic', '+236'], ['TD', 'Chad', '+235'],
  ['CL', 'Chile', '+56'], ['CN', 'China', '+86'], ['CO', 'Colombia', '+57'], ['KM', 'Comoros', '+269'], ['CD', 'Congo (DRC)', '+243'],
  ['CG', 'Congo (Republic)', '+242'], ['CK', 'Cook Islands', '+682'], ['CR', 'Costa Rica', '+506'], ['CI', 'Côte d’Ivoire', '+225'], ['HR', 'Croatia', '+385'],
  ['CU', 'Cuba', '+53'], ['CW', 'Curaçao', '+599'], ['CY', 'Cyprus', '+357'], ['CZ', 'Czechia', '+420'], ['DK', 'Denmark', '+45'],
  ['DJ', 'Djibouti', '+253'], ['DM', 'Dominica', '+1 767'], ['DO', 'Dominican Republic', '+1 809'], ['EC', 'Ecuador', '+593'], ['EG', 'Egypt', '+20'],
  ['SV', 'El Salvador', '+503'], ['GQ', 'Equatorial Guinea', '+240'], ['ER', 'Eritrea', '+291'], ['EE', 'Estonia', '+372'], ['SZ', 'Eswatini', '+268'],
  ['ET', 'Ethiopia', '+251'], ['FJ', 'Fiji', '+679'], ['FI', 'Finland', '+358'], ['FR', 'France', '+33'], ['GF', 'French Guiana', '+594'],
  ['PF', 'French Polynesia', '+689'], ['GA', 'Gabon', '+241'], ['GM', 'Gambia', '+220'], ['GE', 'Georgia', '+995'], ['DE', 'Germany', '+49'],
  ['GH', 'Ghana', '+233'], ['GI', 'Gibraltar', '+350'], ['GR', 'Greece', '+30'], ['GD', 'Grenada', '+1 473'], ['GP', 'Guadeloupe', '+590'],
  ['GU', 'Guam', '+1 671'], ['GT', 'Guatemala', '+502'], ['GN', 'Guinea', '+224'], ['GW', 'Guinea-Bissau', '+245'], ['GY', 'Guyana', '+592'],
  ['HT', 'Haiti', '+509'], ['HN', 'Honduras', '+504'], ['HK', 'Hong Kong', '+852'], ['HU', 'Hungary', '+36'], ['IS', 'Iceland', '+354'],
  ['IN', 'India', '+91'], ['ID', 'Indonesia', '+62'], ['IR', 'Iran', '+98'], ['IQ', 'Iraq', '+964'], ['IE', 'Ireland', '+353'],
  ['IM', 'Isle of Man', '+44 1624'], ['IL', 'Israel', '+972'], ['IT', 'Italy', '+39'], ['JM', 'Jamaica', '+1 876'], ['JP', 'Japan', '+81'],
  ['JE', 'Jersey', '+44 1534'], ['JO', 'Jordan', '+962'], ['KZ', 'Kazakhstan', '+7'], ['KE', 'Kenya', '+254'], ['KI', 'Kiribati', '+686'],
  ['KW', 'Kuwait', '+965'], ['KG', 'Kyrgyzstan', '+996'], ['LA', 'Laos', '+856'], ['LV', 'Latvia', '+371'], ['LB', 'Lebanon', '+961'],
  ['LS', 'Lesotho', '+266'], ['LR', 'Liberia', '+231'], ['LY', 'Libya', '+218'], ['LI', 'Liechtenstein', '+423'], ['LT', 'Lithuania', '+370'],
  ['LU', 'Luxembourg', '+352'], ['MO', 'Macao', '+853'], ['MG', 'Madagascar', '+261'], ['MW', 'Malawi', '+265'], ['MY', 'Malaysia', '+60'],
  ['MV', 'Maldives', '+960'], ['ML', 'Mali', '+223'], ['MT', 'Malta', '+356'], ['MH', 'Marshall Islands', '+692'], ['MQ', 'Martinique', '+596'],
  ['MR', 'Mauritania', '+222'], ['MU', 'Mauritius', '+230'], ['YT', 'Mayotte', '+262'], ['MX', 'Mexico', '+52'], ['FM', 'Micronesia', '+691'],
  ['MD', 'Moldova', '+373'], ['MC', 'Monaco', '+377'], ['MN', 'Mongolia', '+976'], ['ME', 'Montenegro', '+382'], ['MS', 'Montserrat', '+1 664'],
  ['MA', 'Morocco', '+212'], ['MZ', 'Mozambique', '+258'], ['MM', 'Myanmar', '+95'], ['NA', 'Namibia', '+264'], ['NR', 'Nauru', '+674'],
  ['NP', 'Nepal', '+977'], ['NL', 'Netherlands', '+31'], ['NC', 'New Caledonia', '+687'], ['NZ', 'New Zealand', '+64'], ['NI', 'Nicaragua', '+505'],
  ['NE', 'Niger', '+227'], ['NG', 'Nigeria', '+234'], ['NU', 'Niue', '+683'], ['KP', 'North Korea', '+850'], ['MK', 'North Macedonia', '+389'],
  ['NO', 'Norway', '+47'], ['OM', 'Oman', '+968'], ['PK', 'Pakistan', '+92'], ['PW', 'Palau', '+680'], ['PS', 'Palestine', '+970'],
  ['PA', 'Panama', '+507'], ['PG', 'Papua New Guinea', '+675'], ['PY', 'Paraguay', '+595'], ['PE', 'Peru', '+51'], ['PH', 'Philippines', '+63'],
  ['PL', 'Poland', '+48'], ['PT', 'Portugal', '+351'], ['PR', 'Puerto Rico', '+1 787'], ['QA', 'Qatar', '+974'], ['RE', 'Réunion', '+262'],
  ['RO', 'Romania', '+40'], ['RU', 'Russia', '+7'], ['RW', 'Rwanda', '+250'], ['BL', 'Saint Barthélemy', '+590'], ['KN', 'Saint Kitts and Nevis', '+1 869'],
  ['LC', 'Saint Lucia', '+1 758'], ['MF', 'Saint Martin', '+590'], ['PM', 'Saint Pierre and Miquelon', '+508'], ['VC', 'Saint Vincent and Grenadines', '+1 784'], ['WS', 'Samoa', '+685'],
  ['SM', 'San Marino', '+378'], ['ST', 'São Tomé and Príncipe', '+239'], ['SA', 'Saudi Arabia', '+966'], ['SN', 'Senegal', '+221'], ['RS', 'Serbia', '+381'],
  ['SC', 'Seychelles', '+248'], ['SL', 'Sierra Leone', '+232'], ['SG', 'Singapore', '+65'], ['SX', 'Sint Maarten', '+1 721'], ['SK', 'Slovakia', '+421'],
  ['SI', 'Slovenia', '+386'], ['SB', 'Solomon Islands', '+677'], ['SO', 'Somalia', '+252'], ['ZA', 'South Africa', '+27'], ['KR', 'South Korea', '+82'],
  ['SS', 'South Sudan', '+211'], ['ES', 'Spain', '+34'], ['LK', 'Sri Lanka', '+94'], ['SD', 'Sudan', '+249'], ['SR', 'Suriname', '+597'],
  ['SE', 'Sweden', '+46'], ['CH', 'Switzerland', '+41'], ['SY', 'Syria', '+963'], ['TW', 'Taiwan', '+886'], ['TJ', 'Tajikistan', '+992'],
  ['TZ', 'Tanzania', '+255'], ['TH', 'Thailand', '+66'], ['TL', 'Timor-Leste', '+670'], ['TG', 'Togo', '+228'], ['TK', 'Tokelau', '+690'],
  ['TO', 'Tonga', '+676'], ['TT', 'Trinidad and Tobago', '+1 868'], ['TN', 'Tunisia', '+216'], ['TR', 'Türkiye', '+90'], ['TM', 'Turkmenistan', '+993'],
  ['TC', 'Turks and Caicos Islands', '+1 649'], ['TV', 'Tuvalu', '+688'], ['UG', 'Uganda', '+256'], ['UA', 'Ukraine', '+380'], ['AE', 'United Arab Emirates', '+971'],
  ['GB', 'United Kingdom', '+44'], ['US', 'United States', '+1'], ['UY', 'Uruguay', '+598'], ['UZ', 'Uzbekistan', '+998'], ['VU', 'Vanuatu', '+678'],
  ['VA', 'Vatican City', '+39'], ['VE', 'Venezuela', '+58'], ['VN', 'Vietnam', '+84'], ['WF', 'Wallis and Futuna', '+681'], ['YE', 'Yemen', '+967'],
  ['ZM', 'Zambia', '+260'], ['ZW', 'Zimbabwe', '+263'], ['AX', 'Åland Islands', '+358 18'], ['AQ', 'Antarctica', '+672'], ['IO', 'British Indian Ocean Terr.', '+246'],
  ['CX', 'Christmas Island', '+61 891'], ['CC', 'Cocos (Keeling) Islands', '+61 916'], ['FK', 'Falkland Islands', '+500'], ['HM', 'Heard and McDonald Is.', '+672'], ['NU', 'Niue (Territory)', '+683'],
  ['NF', 'Norfolk Island', '+672 3'], ['PN', 'Pitcairn Islands', '+64'], ['SH', 'Saint Helena', '+290'], ['GS', 'South Georgia', '+500'], ['SJ', 'Svalbard and Jan Mayen', '+47 79'],
  ['UM', 'U.S. Minor Outlying Is.', '+1'], ['VI', 'Virgin Islands (U.S.)', '+1 340'], ['US', 'United States (Other)', '+1'], ['BV', 'Bouvet Island', '+47'], ['TF', 'French Southern Terr.', '+262'],
  ['NC', 'New Caledonia (Other)', '+687'], ['MP', 'Northern Mariana Is.', '+1 670'], ['UM', 'Palmyra Atol', '+1'], ['UM', 'Wake Island', '+1 808'],
];
const flagFor = (iso) => String.fromCodePoint(...[...iso.toUpperCase()].map((c) => 127397 + c.charCodeAt(0)));
const composeDial = (c) => c[3] || c[2].replace(/\s/g, '');
let selectedCountry = COUNTRIES.find((c) => c[0] === 'IN') || COUNTRIES[0];
function fullProfilePhone() {
  const code = (document.getElementById('profileDialCode')?.value || '+91').replace(/[^\d+]/g, '') || '+91';
  const digits = (document.getElementById('profilePhone')?.value || '').replace(/\D/g, '');
  return digits ? `${code}${digits}` : '';
}
function renderCountryOptions(filter = '') {
  const q = filter.trim().toLowerCase();
  const list = COUNTRIES.filter(([iso, name, dial]) => !q || name.toLowerCase().includes(q) || dial.replace(/\s/g, '').includes(q.replace(/\s/g, '')) || iso.toLowerCase().includes(q));
  document.getElementById('countryOptions').innerHTML = list.map(([iso, name, dial]) => `<button type="button" class="country-option${iso === selectedCountry[0] ? ' selected' : ''}" data-iso="${iso}" role="option" aria-selected="${iso === selectedCountry[0]}"><span class="country-flag">${flagFor(iso)}</span><span class="country-name">${name}</span><span class="country-dial">${dial}</span>${iso === selectedCountry[0] ? '<span class="country-check">✓</span>' : ''}</button>`).join('') || '<div class="country-empty">No country found.</div>';
}
function closeCountryPicker() {
  document.getElementById('countryPickerList').hidden = true;
  document.getElementById('countryPickerBtn').setAttribute('aria-expanded', 'false');
}
function openCountryPicker() {
  const search = document.getElementById('countrySearch');
  search.value = '';
  renderCountryOptions('');
  document.getElementById('countryPickerList').hidden = false;
  document.getElementById('countryPickerBtn').setAttribute('aria-expanded', 'true');
  search.focus();
  document.querySelector('.country-option.selected')?.scrollIntoView({ block: 'nearest' });
}
function setCountry(iso) {
  const found = COUNTRIES.find((c) => c[0] === iso);
  if (!found) return;
  selectedCountry = found;
  document.getElementById('countryPickerFlag').textContent = flagFor(found[0]);
  document.getElementById('countryPickerLabel').textContent = `${found[1]} (${found[2]})`;
  document.getElementById('profileDialCode').value = composeDial(found);
  renderCountryOptions(document.getElementById('countrySearch').value);
  closeCountryPicker();
  document.getElementById('profilePhone')?.focus();
}
document.getElementById('countryPickerBtn').onclick = (e) => {
  e.stopPropagation();
  if (document.getElementById('countryPickerList').hidden) openCountryPicker();
  else closeCountryPicker();
};
document.getElementById('countrySearch').addEventListener('input', (e) => renderCountryOptions(e.target.value));
document.getElementById('countrySearch').addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCountryPicker(); });
document.getElementById('countryOptions').addEventListener('click', (e) => {
  const btn = e.target.closest('.country-option');
  if (btn) setCountry(btn.dataset.iso);
});
document.addEventListener('click', (e) => { if (!e.target.closest('.country-picker-wrap')) closeCountryPicker(); });
renderCountryOptions();

document.getElementById('addProfile').onclick = () => addAccountFromForm().catch(() => {});
document.getElementById('startProfile').onclick = async () => {
  try {
    const id = await ensureActiveProfile();
    if (!id) return;
    await api(`/api/profiles/${id}/start`, { method: 'POST', body: '{}' });
    await refresh();
  } catch (error) {
    setAddStatus(`QR could not start: ${error.message}`);
  }
};
document.getElementById('pairingCode').onclick = async () => {
  try {
    const id = await ensureActiveProfile();
    if (!id) return;
    const active = state.profiles.find((p) => p.id === id);
    const phone = fullProfilePhone() || active?.phone;
    if (!phone) {
      setAddStatus('Enter the phone number first to get a Number Code.');
      focusAddAccountForm();
      return;
    }
    await api(`/api/profiles/${id}/pairing-code`, { method: 'POST', body: JSON.stringify({ phone }) });
    await refresh();
  } catch (error) {
    setAddStatus(`Number Code could not be created: ${error.message}`);
  }
};
on('settingsAddAccount', 'click', focusAddAccountForm);
on('settingsLogoutAccount', 'click', () => document.getElementById('logoutProfile')?.click());
on('settingsRemoveAccount', 'click', () => { if (confirm('Active account remove karna hai?')) document.getElementById('removeProfile')?.click(); });
document.getElementById('logoutProfile').onclick = async () => { await api(`/api/profiles/${activeId()}/logout`, { method: 'POST', body: '{}' }); refresh(); };
document.getElementById('removeProfile').onclick = async () => { await fetch(`/api/profiles/${activeId()}`, { method: 'DELETE' }); refresh(); };

document.getElementById('choiceGroup').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="groups"]').click(); document.getElementById('loadTargets').click(); };
document.getElementById('choiceContacts').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="all"]').click(); document.getElementById('numbersText').focus(); };
document.getElementById('choiceUpload').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="all"]').click(); document.getElementById('fileInput').click(); };
document.querySelectorAll('[data-contact-tab]').forEach((btn) => btn.onclick = () => { document.querySelectorAll('[data-contact-tab]').forEach((b) => b.classList.toggle('active', b === btn)); document.querySelectorAll('.contact-tab').forEach((el) => el.classList.toggle('active', el.id === `contact-${btn.dataset.contactTab}`)); });
document.getElementById('syncGroups').onclick = async () => { await document.getElementById('loadTargets').onclick(); await document.getElementById('loadGroups').onclick(); await loadCommunitiesList(); };
on('contactsEmptySync', 'click', () => document.getElementById('syncGroups')?.click());
on('groupSearch', 'input', filterContactGroups);
on('addGroupBtn', 'click', () => { showPage('settings'); showPanel('dataPanel'); showToast('Paste a WhatsApp group link, then tap Check Group Link'); setTimeout(() => document.getElementById('groupLink')?.focus(), 100); });
on('rowYourGroups', 'click', () => {
  const hasGroups = document.querySelectorAll('#targets input[type=checkbox], #groups input[type=checkbox]').length > 0;
  if (!hasGroups) { document.getElementById('syncGroups')?.click(); return; }
  document.getElementById('targets')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});
function updateContactsEmpty() {
  const el = document.getElementById('contactsEmpty');
  if (!el) return;
  const loading = (document.getElementById('targets')?.textContent || '').includes('load ho rahe') || (document.getElementById('groups')?.textContent || '').includes('load ho rahe');
  const count = document.querySelectorAll('#targets input[type=checkbox], #groups input[type=checkbox]').length;
  el.style.display = (!loading && count === 0) ? '' : 'none';
}
function filterContactGroups() {
  const q = (document.getElementById('groupSearch')?.value || '').toLowerCase();
  document.querySelectorAll('#targets .group, #groups .group').forEach((label) => { label.style.display = label.textContent.toLowerCase().includes(q) ? '' : 'none'; });
  updateContactsEmpty();
}
async function loadGroupsList() {
  const box = document.getElementById('groups');
  box.innerHTML = 'Loading groups...';
  updateContactsEmpty();
  try {
    const groups = await api(`/api/groups?profileId=${activeId()}`);
    const q = document.getElementById('groupSearch').value.toLowerCase();
    box.innerHTML = groups.filter((g) => (g.name || '').toLowerCase().includes(q)).map((g) => `<label class="group"><input class="group-check" type="checkbox" value="${g.id}" onchange="renderLists()"> ${g.name || g.id}${g.type === 'community_announcement' ? ' — Community announcement' : g.type === 'community_group' ? ' — Community group' : ''}</label>`).join('') || 'No groups found';
    renderLists();
  } catch (error) {
    box.innerHTML = `Groups could not be loaded: ${error.message}. First check that WhatsApp shows Connected, then tap Sync again.`;
  }
  updateContactsEmpty();
}
async function loadTargetsList() {
  const box = document.getElementById('targets');
  box.innerHTML = 'Loading groups/channels...';
  updateContactsEmpty();
  try {
    const targets = await api(`/api/targets?profileId=${activeId()}&ownOnly=1`);
    const q = document.getElementById('groupSearch').value.toLowerCase();
    box.innerHTML = targets.filter((t) => (t.name || '').toLowerCase().includes(q)).map((t) => `<label class="group"><input class="target-check" type="checkbox" value="${t.id}" ${t.canSend ? '' : 'disabled'} onchange="renderLists()"> ${t.name || t.id} — ${t.type === 'community_announcement' ? 'Community announcement' : t.type === 'community_group' ? 'Community group' : t.type} — ${t.isOwner ? 'owner' : t.isAdmin ? 'admin' : 'admin not confirmed'}${t.canSend ? '' : ' — cannot send'}</label>`).join('') || 'No groups, communities or channels you admin were found';
    renderLists();
  } catch (error) {
    box.innerHTML = `Groups/channels could not be loaded: ${error.message}. First check that WhatsApp shows Connected, then tap Sync again.`;
  }
  updateContactsEmpty();
}
// --- Communities ---
// The connected number's joined communities load automatically (with the
// groups list above): announcement group + subgroups, each selectable,
// plus Select All. Export pulls every member's Chat ID from the selected
// communities — even members whose phone number is not known.
async function loadCommunitiesList() {
  const box = document.getElementById('communities');
  if (!box) return;
  box.innerHTML = 'Loading communities...';
  try {
    const communities = await api(`/api/communities?profileId=${activeId()}`);
    if (!communities.length) { box.innerHTML = 'No communities joined on the connected WhatsApp.'; return; }
    box.innerHTML = communities.map((c) => `<label class="group"><input class="community-check" type="checkbox" value="${c.id}"> ${c.name || c.id} — ${c.subgroups.length} subgroup(s)</label>`).join('');
  } catch (error) {
    box.innerHTML = `Communities could not be loaded: ${error.message}. First check that WhatsApp shows Connected, then tap Refresh Communities.`;
  }
}
document.getElementById('loadCommunities').onclick = loadCommunitiesList;
document.getElementById('communitySelectAll').onchange = (e) => {
  document.querySelectorAll('.community-check').forEach((el) => { el.checked = e.target.checked; });
};
document.getElementById('exportCommunityChatIds').onclick = async () => {
  const selected = [...document.querySelectorAll('.community-check:checked')].map((el) => el.value);
  if (!selected.length) { showToast('Select at least one community first'); return; }
  const preview = document.getElementById('communityExportPreview');
  preview.textContent = 'Fetching members...';
  try {
    const data = await api('/api/communities/members', { method: 'POST', body: JSON.stringify({ communityIds: selected }) });
    communityRows = data.rows || [];
    communityChatIds = communityRows.map((r) => r.chatId);
    const withNames = communityRows.filter((r) => r.name).length;
    const withNumbers = communityRows.filter((r) => r.number).length;
    preview.textContent = `${data.count} Chat IDs found from ${selected.length} communit${selected.length === 1 ? 'y' : 'ies'} (${withNames} with names, ${withNumbers} with numbers)${data.truncated ? ' — list capped at 5,000 rows' : ''}. CSV downloaded — or tap "Send to these Chat IDs".`;
    downloadCsv('whatsapp-community-chat-ids.csv', [['Name', 'Number', 'ChatID', 'Source', 'ParticipantRole'], ...communityRows.map((r) => [r.name, r.number, r.chatId, r.source, r.participantRole])]);
    document.getElementById('sendCommunityChatIds').hidden = !communityChatIds.length;
    renderLists();
  } catch (error) {
    preview.textContent = `Members could not be fetched: ${error.message}`;
  }
};
document.getElementById('sendCommunityChatIds').onclick = () => {
  if (!communityChatIds.length) return;
  uploadedSenderIds = [...new Set([...(uploadedSenderIds || []), ...communityChatIds])];
  document.getElementById('senderIdsText').value = uploadedSenderIds.join('\n');
  document.getElementById('senderIdsPreview').textContent = `${uploadedSenderIds.length} Chat IDs ready to message`;
  showPage('sender');
  renderLists();
  showToast(`${communityChatIds.length} community Chat IDs loaded — write your message and tap Send Now.`);
};

// --- Opt-out list ---
async function loadOptOuts() {
  const box = document.getElementById('optOuts');
  if (!box) return;
  const data = await api('/api/optouts');
  const list = data.optOuts || [];
  box.innerHTML = list.length
    ? list.map((v) => `<div class="list-card"><b>${v}</b> <button class="danger" onclick="removeOptOut('${v}')">Remove</button></div>`).join('')
    : '<p class="muted">Nobody is opted out yet.</p>';
}
window.removeOptOut = async (value) => {
  await api(`/api/optouts/${encodeURIComponent(value)}`, { method: 'DELETE' });
  await loadOptOuts();
};
document.getElementById('addOptOutBtn').onclick = async () => {
  const value = document.getElementById('optOutValue').value.trim();
  if (!value) { showToast('Enter a phone number or a Chat ID first'); return; }
  const data = await api('/api/optouts', { method: 'POST', body: JSON.stringify({ value }) });
  document.getElementById('optOutValue').value = '';
  showToast(data.added ? `${data.value} will never be messaged again.` : `${data.value} is already on the opt-out list.`);
  await loadOptOuts();
};
document.getElementById('loadGroups').onclick = loadGroupsList;
document.getElementById('loadTargets').onclick = async () => { await loadTargetsList(); await loadCommunitiesList(); };
document.getElementById('uploadNumbers').onclick = async () => { const file = document.getElementById('fileInput').files[0]; if (!file) { document.getElementById('numbersPreview').textContent = 'Choose a file first'; return; } const form = new FormData(); form.append('file', file); const res = await fetch('/api/upload-numbers', { method: 'POST', body: form }); const data = await res.json(); uploadedNumbers = data.numbers || []; document.getElementById('numbersPreview').textContent = `${data.count || 0} numbers found`; renderLists(); };
document.getElementById('uploadSenderIds').onclick = async () => { const file = document.getElementById('senderIdsFileInput').files[0]; if (!file) { document.getElementById('senderIdsPreview').textContent = 'Choose a file first'; return; } const form = new FormData(); form.append('file', file); const res = await fetch('/api/upload-chat-ids', { method: 'POST', body: form }); const data = await res.json(); uploadedSenderIds = data.senderIds || []; document.getElementById('senderIdsPreview').textContent = `${data.count || 0} Chat IDs found`; renderLists(); };
document.getElementById('saveListBtn').onclick = async () => { await api('/api/saved-lists', { method: 'POST', body: JSON.stringify({ name: document.getElementById('savedListName').value || 'Saved list', groupIds: selectedGroups(), numbers: uploadedNumbers, numbersText: document.getElementById('numbersText').value }) }); refresh(); };

// --- Media attachment ---
document.getElementById('uploadMediaBtn').onclick = async () => {
  const file = document.getElementById('mediaFileInput').files[0];
  if (!file) { document.getElementById('mediaPreview').textContent = 'Choose an image or a file first'; return; }
  const form = new FormData(); form.append('file', file);
  const res = await fetch('/api/upload-media', { method: 'POST', body: form });
  const data = await res.json();
  if (data.error) { document.getElementById('mediaPreview').textContent = data.error; return; }
  uploadedMedia = data;
  document.getElementById('mediaPreview').textContent = `Attached: ${data.filename} (${data.type}, ${(data.size / 1024).toFixed(0)} KB) — your message is sent as its caption.`;
  document.getElementById('removeMediaBtn').hidden = false;
};
document.getElementById('removeMediaBtn').onclick = () => {
  uploadedMedia = null;
  document.getElementById('mediaFileInput').value = '';
  document.getElementById('mediaPreview').textContent = '';
  document.getElementById('removeMediaBtn').hidden = true;
};

// --- Retry failed / download failed list ---
function failedResults() { return (lastSendResults || []).filter((r) => r.status === 'failed'); }
function updateFailedButtons() {
  const failed = failedResults();
  const retryBtn = document.getElementById('retryFailedBtn');
  const dlBtn = document.getElementById('downloadFailedBtn');
  if (retryBtn) { retryBtn.hidden = !failed.length; retryBtn.textContent = `Retry failed (${failed.length})`; }
  if (dlBtn) dlBtn.hidden = !failed.length;
}
function downloadCsv(filename, rows) {
  const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
document.getElementById('testFirstBtn').onclick = async () => {
  const base = payload();
  const firstGroup = (base.groupIds || [])[0];
  const firstNumber = (base.numbers || [])[0] || (base.numbersText || '').split(/[,\n]+/).map((v) => v.trim()).filter(Boolean)[0];
  const firstChatId = (base.senderIds || [])[0] || (base.senderIdsText || '').split(/[,\n]+/).map((v) => v.trim()).filter(Boolean)[0];
  if (!firstGroup && !firstNumber && !firstChatId) { showToast('Select at least one recipient first'); return; }
  const testPayload = { ...base, groupIds: firstGroup ? [firstGroup] : [], numbers: firstNumber ? [firstNumber] : [], numbersText: '', senderIds: firstChatId ? [firstChatId] : [], senderIdsText: '' };
  const data = await api('/api/send', { method: 'POST', body: JSON.stringify(testPayload) });
  lastSendResults = data.results || [];
  updateFailedButtons();
  const first = (data.results || [])[0];
  showToast(first?.status === 'sent' ? 'Test message sent to the first recipient.' : `Test send: ${first?.status || 'failed'} — ${first?.reason || ''}`);
  refresh();
};
document.getElementById('retryFailedBtn').onclick = async () => {
  const failed = failedResults();
  if (!failed.length) return;
  const base = payload();
  const retryPayload = {
    ...base,
    groupIds: failed.filter((r) => r.type === 'group').map((r) => r.id),
    numbers: failed.filter((r) => r.type === 'number').map((r) => r.id),
    numbersText: '',
    senderIds: failed.filter((r) => r.type === 'lid').map((r) => r.id),
    senderIdsText: ''
  };
  const data = await api('/api/send', { method: 'POST', body: JSON.stringify(retryPayload) });
  lastSendResults = data.results || [];
  updateFailedButtons();
  showToast(`Retried ${failed.length} failed recipient(s).`);
  refresh();
};
document.getElementById('downloadFailedBtn').onclick = () => {
  const failed = failedResults();
  if (!failed.length) return;
  downloadCsv('whatsapp-failed-recipients.csv', [['chatId', 'label', 'status', 'reason'], ...failed.map((r) => [r.chatId || r.id || '', r.label || '', r.status, r.reason || ''])]);
};

document.getElementById('sendNow').onclick = async () => {
  const data = await api('/api/send', { method: 'POST', body: JSON.stringify(payload()) });
  lastSendResults = data.results || [];
  updateFailedButtons();
  document.getElementById('status').textContent = JSON.stringify(data, null, 2);
  showPage('logs'); refresh();
};
document.getElementById('generateVariantsBtn').onclick = async () => {
  const message = document.getElementById('message').value;
  if (!message.trim()) { showToast('Write a message first'); return; }
  const data = await api('/api/variants', { method: 'POST', body: JSON.stringify({ message, count: Number(document.getElementById('variantCount')?.value || 50), greetingEnabled: document.getElementById('useGreeting')?.checked !== false, footerEnabled: document.getElementById('useFooter')?.checked === true }) });
  window.generatedVariants = data.variants || [];
  window.generatedVariantsMessage = message;
  const preview = document.getElementById('variantsPreview');
  if (preview) {
    const shown = (data.variants || []).slice(0, 5).map((v, i) => `<div class="list-card"><b>Variant ${i + 1}</b><p>${v.replace(/</g, '&lt;')}</p></div>`).join('');
    preview.innerHTML = `<p><b>${data.generated} variants generated</b> (asked for ${data.requested}). First few:</p>${shown}${(data.variants || []).length > 5 ? '<p class="muted">…and more. Each person gets a different one when sending.</p>' : ''}`;
  }
  showToast(`${data.generated} variants generated`);
};
document.getElementById('startSchedule').onclick = async () => { const date = document.getElementById('scheduleDate')?.value; const time = document.getElementById('scheduleTime')?.value; const startAt = date && time ? new Date(`${date}T${time}`).toISOString() : null; await api('/api/schedules', { method: 'POST', body: JSON.stringify({ ...payload(), intervalMinutes: Number(document.getElementById('intervalMinutes').value), startAt }) }); showPage('campaigns'); refresh(); };
document.getElementById('createCampaign').onclick = () => openWizard();
document.querySelectorAll('[data-campaign-filter]').forEach((btn) => btn.onclick = () => { campaignFilter = btn.dataset.campaignFilter; document.querySelectorAll('[data-campaign-filter]').forEach((b) => b.classList.toggle('active', b === btn)); renderCampaigns(); });
document.querySelectorAll('[data-log-filter]').forEach((btn) => btn.onclick = () => { logFilter = btn.dataset.logFilter; document.querySelectorAll('[data-log-filter]').forEach((b) => b.classList.toggle('active', b === btn)); renderLogs(); });
document.querySelectorAll('[data-log-tab]').forEach((btn) => btn.onclick = () => { logTab = btn.dataset.logTab; document.querySelectorAll('[data-log-tab]').forEach((b) => b.classList.toggle('active', b === btn)); renderLogs(); });
on('logRange', 'change', renderLogs);
on('logSearch', 'input', renderLogs);
on('logHeroMessage', 'click', () => document.querySelector('[data-log-tab="message"]')?.click());
on('logHeroCampaign', 'click', () => document.querySelector('[data-log-tab="campaign"]')?.click());
on('logHeroAccount', 'click', () => document.querySelector('[data-log-tab="account"]')?.click());
document.getElementById('tabSingle').onclick = () => document.getElementById('message').focus();
document.getElementById('tabTemplate').onclick = () => { showPage('settings'); showPanel('templatesPanel'); };
document.getElementById('tabAi').onclick = () => { showPage('settings'); showPanel('generalPanel'); document.getElementById('commandText').focus(); };
document.getElementById('senderSaveTemplate').onclick = async () => { await api('/api/templates', { method: 'POST', body: JSON.stringify({ name: document.getElementById('templateName').value || 'Template', message: document.getElementById('message').value }) }); refresh(); };
document.getElementById('templateSearch').oninput = renderLists;
document.getElementById('autoBotToggle').onclick = async () => { await api('/api/settings', { method: 'POST', body: JSON.stringify({ autoReplyEnabled: state.settings?.autoReplyEnabled === false }) }); refresh(); };
document.getElementById('autoWelcomeBtn').onclick = async () => { await api('/api/auto-replies', { method: 'POST', body: JSON.stringify({ keyword: 'hi', reply: 'Welcome! How can I help you?' }) }); refresh(); };
document.querySelectorAll('[data-panel]').forEach((btn) => btn.onclick = () => { if (btn.dataset.nav) handleNavClick(btn); else showPanel(btn.dataset.panel); });

document.getElementById('saveTemplateBtn').onclick = async () => { await api('/api/templates', { method: 'POST', body: JSON.stringify({ name: document.getElementById('templateName').value || 'Template', message: document.getElementById('message').value }) }); refresh(); };
document.getElementById('saveSettingsBtn').onclick = async () => { await api('/api/settings', { method: 'POST', body: JSON.stringify({ speed: settingSpeed.value, retry: settingRetry.value, after: settingAfter.value, order: settingOrder.value }) }); refresh(); };
document.getElementById('saveAntiBanBtn').onclick = async () => {
  const num = (id, fallback) => { const v = Number(document.getElementById(id)?.value); return Number.isFinite(v) ? v : fallback; };
  await api('/api/settings', { method: 'POST', body: JSON.stringify({ antiBan: {
    enabled: document.getElementById('antiBanEnabled').checked,
    minDelaySec: num('antiBanMinDelay', 8), maxDelaySec: num('antiBanMaxDelay', 25),
    batchSize: num('antiBanBatchSize', 10), dailyLimit: num('antiBanDailyLimit', 0),
    batchBreakMinSec: num('antiBanBreakMin', 300), batchBreakMaxSec: num('antiBanBreakMax', 900),
    typingSimulation: document.getElementById('antiBanTyping').checked,
    messageVariation: document.getElementById('antiBanVariation').checked,
    retryAttempts: num('antiBanRetryAttempts', 1),
    retryDelaySec: num('antiBanRetryDelay', 4),
    rotateFingerprintOnReconnect: document.getElementById('antiBanRotateFp').checked
  } }) });
  showToast('Anti-ban settings saved');
  refresh();
};
async function viewProfileById(id) {
  const d = await api(`/api/profiles/${id}`);
  const fp = d.currentFingerprint?.label || 'Not generated yet';
  showInfo(`Profile: ${d.name || d.id}`, `<div class="list-card"><b>Status</b><p>${d.status || 'unknown'}${d.isActive ? ' · Active account' : ''}</p></div><div class="list-card"><b>Phone</b><p>${d.info?.wid || d.phone || 'Not connected yet'}</p></div><div class="list-card"><b>Proxy</b><p>${d.currentProxyLabel || 'VPS IP (no proxy)'}</p></div><div class="list-card"><b>Fingerprint</b><p>${fp}</p></div><div class="list-card"><b>Messages</b><p>Sent today: ${d.sentToday ?? 0} · Total: ${d.sentTotal ?? 0}</p></div><div class="list-card"><b>Last seen</b><p>${d.lastSeen || 'Never'}</p></div>`);
}
document.getElementById('saveGeneralBtn').onclick = async () => { await api('/api/settings', { method: 'POST', body: JSON.stringify({ appName: settingAppName.value, language: settingLanguage.value, theme: settingTheme.value, deliveryReports: settingDeliveryReports.checked, autoCleanLogs: settingAutoClean.checked }) }); refresh(); };
document.getElementById('saveAutoReplyBtn').onclick = async () => { await api('/api/auto-replies', { method: 'POST', body: JSON.stringify({ keyword: autoKeyword.value, reply: autoReplyText.value }) }); refresh(); };
document.getElementById('saveWebhookBtn').onclick = async () => { await api('/api/settings', { method: 'POST', body: JSON.stringify({ webhookUrl: webhookUrl.value }) }); document.getElementById('webhookResult').textContent = 'Webhook saved'; refresh(); };
document.getElementById('testWebhookBtn').onclick = async () => { const data = await api('/api/webhook/test', { method: 'POST', body: JSON.stringify({ url: webhookUrl.value }) }); document.getElementById('webhookResult').textContent = JSON.stringify(data, null, 2); };
document.getElementById('addProxyBtn').onclick = () => addProxyFromForm().catch(() => {});
document.getElementById('acctAddProxyToggle').onclick = () => {
  const form = document.getElementById('acctProxyForm');
  const open = form.hidden;
  form.hidden = !open;
  document.getElementById('acctAddProxyToggle').textContent = open ? '− Hide Proxy Form' : '+ Add Proxy';
  if (open) document.getElementById('acctProxyHost').focus();
};
document.getElementById('acctSaveProxy').onclick = () => addProxyFromAccountsForm().catch(() => {});
document.getElementById('acctBulkAddProxy').onclick = () => addProxiesBulk().catch(() => {});
document.getElementById('assignProxyBtn').onclick = () => assignProxyToActive().catch((e) => setAddStatus(`Proxy could not be assigned: ${e.message}`));
document.getElementById('clearLogsBtn').onclick = async () => { await api('/api/data/clear-logs', { method: 'POST', body: '{}' }); refresh(); };
document.getElementById('inspectGroupLink').onclick = async () => { const data = await api('/api/group-link/inspect', { method: 'POST', body: JSON.stringify({ profileId: activeId(), link: document.getElementById('groupLink').value }) }); document.getElementById('groupLinkResult').textContent = JSON.stringify(data, null, 2); if (data.id) document.getElementById('addGroupId').value = data.id; };
document.getElementById('previewSeries').onclick = async () => { const data = await api('/api/contact-series/preview', { method: 'POST', body: JSON.stringify({ from: document.getElementById('seriesFrom').value, to: document.getElementById('seriesTo').value, limit: 20 }) }); document.getElementById('seriesPreview').textContent = `Total ${data.total} numbers. First: ${(data.numbers || []).join(', ')}${data.truncated ? ' ...' : ''}`; };
function updateAddDelayWarning() {
  const delaySeconds = Number(document.getElementById('addDelaySeconds')?.value || 8);
  const batchSeconds = Number(document.getElementById('addBatchDelaySeconds')?.value || 60);
  const el = document.getElementById('addDelayWarning');
  if (!el) return;
  if (delaySeconds < 5) el.textContent = 'Delay cannot be less than 5 seconds — the server enforces a 5 second minimum.';
  else if (delaySeconds < 8) el.textContent = 'Delay between numbers is less than 8 seconds — the risk of the number being banned increases.';
  else if (batchSeconds < 30) el.textContent = 'Pause after each batch is less than 30 seconds — the risk of the number being banned increases.';
  else el.textContent = '';
}
document.getElementById('addDelaySeconds').oninput = updateAddDelayWarning;
document.getElementById('addBatchDelaySeconds').oninput = updateAddDelayWarning;
updateAddDelayWarning();
document.getElementById('startAddJob').onclick = async () => { await api('/api/group-add-jobs', { method: 'POST', body: JSON.stringify({ profileId: activeId(), groupId: document.getElementById('addGroupId').value, numbers: uploadedNumbers, numbersText: document.getElementById('numbersText').value, seriesFrom: document.getElementById('seriesFrom').value, seriesTo: document.getElementById('seriesTo').value, batchSize: Number(document.getElementById('addBatchSize').value), intervalMinutes: Number(document.getElementById('addIntervalMinutes').value), delayMs: Number(document.getElementById('addDelaySeconds').value || 8) * 1000, batchDelayMs: Number(document.getElementById('addBatchDelaySeconds').value || 60) * 1000, inviteOnFail: document.getElementById('inviteOnFail').checked, consentConfirmed: document.getElementById('consentConfirmed').checked }) }); showPage('campaigns'); refresh(); };
document.getElementById('parseCommand').onclick = async () => { const data = await api('/api/command', { method: 'POST', body: JSON.stringify({ text: document.getElementById('commandText').value }) }); document.getElementById('commandResult').textContent = JSON.stringify(data, null, 2); if (data.message) document.getElementById('message').value = data.message; if (data.intervalMinutes) document.getElementById('intervalMinutes').value = data.intervalMinutes; if (data.numbers?.length) document.getElementById('numbersText').value = data.numbers.join('\n'); showPage('sender'); };

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); installPrompt = event; });
async function triggerInstallPrompt() {
  if (!installPrompt) { showToast('Install is not offered by this browser right now — use Add to Home Screen from the browser menu.'); return; }
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
}
document.querySelectorAll('.download-app-btn').forEach((btn) => { btn.onclick = () => {
  showInfo('Download App', `<p class="muted">There is no APK file for this app yet. Install it on your phone as a web app instead — it works the same way, with its own home-screen icon.</p><div class="list-card"><b>Install now</b><p><button type="button" id="installAppBtn" class="btn-purple">Install App</button></p><p class="muted">If your browser offers an install dialog it will open. Otherwise use the steps below.</p></div><div class="list-card"><b>Android (Chrome)</b><p>Tap the browser menu (⋮) → “Add to Home screen” or “Install app”.</p></div><div class="list-card"><b>iPhone (Safari)</b><p>Tap Share → “Add to Home Screen”.</p></div><div class="list-card"><b>Desktop (Chrome/Edge)</b><p>Click the install icon in the address bar, or menu → “Install WhatsApp Agent Sender”.</p></div><div class="list-card"><b>Note</b><p>Your WhatsApp accounts and settings stay on this server — installing only adds a shortcut, nothing is reinstalled.</p></div>`);
  const ib = document.getElementById('installAppBtn');
  if (ib) ib.onclick = () => triggerInstallPrompt().catch(() => {});
}; });

/* ---------- Create Campaign wizard (steps 1-4) ---------- */
let wizardStep = 1;
let wizardGroupsLoaded = false;
function openWizard() { setWizardStep(1); showPage('create'); }
function setWizardStep(n) {
  wizardStep = n;
  document.querySelectorAll('.wiz-step').forEach((el) => {
    const s = Number(el.dataset.step);
    el.classList.toggle('active', s === n);
    el.classList.toggle('done', s < n);
  });
  document.querySelectorAll('.wiz-panel').forEach((el) => el.classList.toggle('active', Number(el.dataset.panel) === n));
  if (n === 2 && !wizardGroupsLoaded) loadWizardGroups();
  if (n === 4) renderWizardReview();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function wizVal(id) { const el = document.getElementById(id); return el ? el.value : ''; }
function wizInsertAtCursor(textarea, text) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  textarea.value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  textarea.selectionStart = textarea.selectionEnd = start + text.length;
  textarea.focus();
  updateCampCharCount();
}
function wizWrapSelection(textarea, before, after) {
  const start = textarea.selectionStart ?? 0;
  const end = textarea.selectionEnd ?? 0;
  const sel = textarea.value.slice(start, end) || 'text';
  textarea.value = textarea.value.slice(0, start) + before + sel + after + textarea.value.slice(end);
  textarea.selectionStart = start + before.length;
  textarea.selectionEnd = start + before.length + sel.length;
  textarea.focus();
  updateCampCharCount();
}
function updateCampCharCount() { const m = document.getElementById('campMessage'); const c = document.getElementById('campCharCount'); if (m && c) c.textContent = `${m.value.length} / 5000`; }
function syncWizardToSender() {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('message', wizVal('campMessage'));
  set('delaySeconds', wizVal('campDelay'));
  set('randomDelaySeconds', wizVal('campRandomDelay'));
  set('maxRecipients', wizVal('campMaxRecipients'));
  const dry = document.getElementById('campDryRun'); const dry2 = document.getElementById('dryRun');
  if (dry && dry2) dry2.checked = dry.checked;
  const wn = document.getElementById('wizNumbers'); const nt = document.getElementById('numbersText');
  if (wn && nt) nt.value = wn.value;
}
async function loadWizardGroups() {
  const box = document.getElementById('wizGroups');
  if (!box) return;
  box.innerHTML = 'Loading groups...';
  try {
    const targets = await api(`/api/targets?profileId=${activeId()}&ownOnly=1`);
    box.innerHTML = targets.map((t) => `<label class="group"><input class="group-check" type="checkbox" value="${t.id}" ${t.canSend ? '' : 'disabled'} onchange="renderLists()"> ${t.name || t.id} — ${t.isOwner ? 'owner' : t.isAdmin ? 'admin' : 'admin not confirmed'}${t.canSend ? '' : ' — cannot send'}</label>`).join('') || 'No groups, communities or channels you admin were found';
    wizardGroupsLoaded = true;
    renderLists();
  } catch (error) {
    box.innerHTML = `Groups could not be loaded: ${error.message}. First check that WhatsApp shows Connected.`;
  }
}
function renderWizardReview() {
  const name = wizVal('campName') || '(no name given)';
  const msg = wizVal('campMessage') || '(message khaali hai)';
  const recips = selectedGroups().length + (wizVal('wizNumbers').split(/\D+/).filter(Boolean).length) + uploadedNumbers.length;
  const date = wizVal('wizDate'); const time = wizVal('wizTime'); const interval = wizVal('wizInterval') || '120';
  const sched = date && time ? `${date} ${time}, every ${interval} minutes` : `From now, every ${interval} minutes`;
  const el = document.getElementById('wizReview');
  if (el) el.innerHTML = `<div class="list-card"><b>${name}</b><br><small>${wizVal('campDesc') || 'No description'}</small></div><div class="list-card"><b>Message</b><p>${msg}</p></div><div class="list-card"><b>Recipients:</b> ${recips} selected<br><b>Schedule:</b> ${sched}<br><b>Delay:</b> ${wizVal('campDelay')}s + random ${wizVal('campRandomDelay')}s · Max ${wizVal('campMaxRecipients')} · Dry run: ${document.getElementById('campDryRun')?.checked ? 'ON' : 'OFF'}</div>`;
}
function wizardInit() {
  on('createBack', 'click', () => showPage('campaigns'));
  on('campMessage', 'input', updateCampCharCount);
  on('wizVarSelect', 'change', (e) => { const v = e.target.value; if (!v) return; const m = document.getElementById('campMessage'); if (m) wizInsertAtCursor(m, v); e.target.value = ''; });
  document.querySelectorAll('[data-fmt]').forEach((btn) => btn.onclick = () => {
    const m = document.getElementById('campMessage'); if (!m) return;
    const f = btn.dataset.fmt;
    if (f === 'bold') wizWrapSelection(m, '*', '*');
    else if (f === 'italic') wizWrapSelection(m, '_', '_');
    else if (f === 'strike') wizWrapSelection(m, '~', '~');
    else if (f === 'list') wizInsertAtCursor(m, '\n• ');
    else if (f === 'link') wizInsertAtCursor(m, 'https://');
    else if (f === 'emoji') wizInsertAtCursor(m, '😊');
  });
  on('campAddFiles', 'click', () => document.getElementById('campMediaInput')?.click());
  on('campMediaInput', 'change', (e) => {
    const files = [...(e.target.files || [])];
    const list = document.getElementById('campMediaList');
    if (list) list.textContent = files.length ? files.map((f) => `${f.name} (${Math.round(f.size / 1024)} KB)`).join(', ') : '';
    const note = document.getElementById('campMediaNote');
    if (note && files.length) note.textContent = 'Note: the current send API only sends text — media will not be sent with this campaign.';
  });
  on('campNext1', 'click', () => {
    if (!wizVal('campName').trim()) { showToast('Enter a campaign name'); document.getElementById('campName')?.focus(); return; }
    if (!wizVal('campMessage').trim()) { showToast('Write a message'); document.getElementById('campMessage')?.focus(); return; }
    syncWizardToSender();
    setWizardStep(2);
  });
  on('wizBack1', 'click', () => setWizardStep(1));
  on('campNext2', 'click', () => { syncWizardToSender(); setWizardStep(3); });
  on('wizBack2', 'click', () => setWizardStep(2));
  on('campNext3', 'click', () => { syncWizardToSender(); setWizardStep(4); });
  on('wizBack3', 'click', () => setWizardStep(3));
  on('campCreate', 'click', async () => {
    try {
      syncWizardToSender();
      const date = wizVal('wizDate'); const time = wizVal('wizTime');
      const startAt = date && time ? new Date(`${date}T${time}`).toISOString() : null;
      await api('/api/schedules', { method: 'POST', body: JSON.stringify({ ...payload(), name: wizVal('campName'), description: wizVal('campDesc'), intervalMinutes: Number(wizVal('wizInterval') || 120), startAt }) });
      showToast('Campaign created');
      showPage('campaigns');
      refresh();
    } catch (error) { showToast(`Campaign could not be created: ${error.message}`); }
  });
  updateCampCharCount();
}
wizardInit();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
document.getElementById('refresh').onclick = refresh;
document.getElementById('licenseLoginBtn')?.addEventListener('click', async () => {
  const input = document.getElementById('licenseKeyInput');
  const msg = document.getElementById('licenseLoginMsg');
  try {
    await api('/api/license/login', { method: 'POST', body: JSON.stringify({ key: input.value.trim() }) });
    input.value = '';
    if (msg) msg.textContent = '';
    hideLicenseOverlay();
    settingsLoaded = false;
    await refresh();
    showToast('License login successful.');
  } catch (error) {
    if (msg) msg.textContent = error.message;
  }
});
document.getElementById('licenseKeyInput')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') document.getElementById('licenseLoginBtn')?.click();
});
document.getElementById('licenseLogoutBtn')?.addEventListener('click', async () => {
  await api('/api/license/logout', { method: 'POST', body: '{}' }).catch(() => {});
  showLicenseOverlay('Logged out. Enter your license key to login again.');
});
async function refreshLoop() {
  try { await refresh(); } catch {}
  const needsFastPoll = (state.profiles || []).some((p) => ['starting', 'qr', 'pairing_code', 'authenticated'].includes(p.status));
  refreshTimer = setTimeout(refreshLoop, needsFastPoll ? 500 : 5000);
}
refreshLoop();
