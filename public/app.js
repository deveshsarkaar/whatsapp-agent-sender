let state = { profiles: [], activeProfileId: null, schedules: [], addJobs: [], templates: [], savedLists: [], settings: {}, proxies: [], autoReplies: [], logs: [] };
let uploadedNumbers = [];
let campaignFilter = 'all';
let logFilter = 'all';
let logTab = 'message';
let settingsLoaded = false;
let lastProfilesHtml = '';
let lastProxiesHtml = '';
let lastConnectHtml = '';
let refreshTimer = null;
let lastConnectedProfileId = null;
function isConnected(profile) {
  return Boolean(profile?.connected || profile?.status === 'ready' || profile?.status === 'authenticated' || profile?.socketState === 'CONNECTED');
}
function connectionLabel(profile) {
  if (isConnected(profile)) return 'Connected';
  if (['starting', 'qr', 'pairing_code'].includes(profile?.status)) return 'Connecting';
  return 'Disconnected';
}

async function api(path, options = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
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
  const phone = phoneInput.value.trim();
  if (!name && !phone) {
    setAddStatus('Pehle account name ya phone number likho.');
    focusAddAccountForm();
    return null;
  }
  button.disabled = true;
  setAddStatus('Account add ho raha hai...');
  try {
    const profile = await api('/api/profiles', { method: 'POST', body: JSON.stringify({ name: name || 'Main WhatsApp', phone }) });
    await refresh();
    setAddStatus('Account add ho gaya. Ab us account par QR Connect ya Number Code bhejo dabao.');
    return profile;
  } catch (error) {
    setAddStatus(`Account add nahi hua: ${error.message}`);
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
    delayMs: Number(document.getElementById('delaySeconds')?.value || 5) * 1000,
    randomDelayMs: Number(document.getElementById('randomDelaySeconds')?.value || 0) * 1000,
    maxRecipients: Number(document.getElementById('maxRecipients').value),
    dryRun: document.getElementById('dryRun').checked
  };
}
function showPage(page) {
  document.querySelectorAll('.page').forEach((el) => el.classList.toggle('active', el.id === `page-${page}`));
  document.querySelectorAll('.bottom-nav button').forEach((el) => el.classList.toggle('active', el.dataset.nav === page));
  const titles = { dashboard: ['WhatsApp Agent Sender', 'Multi-Account WhatsApp Marketing Platform'], accounts: ['WhatsApp Accounts', 'Add, manage and switch between multiple WhatsApp numbers'], sender: ['WhatsApp Agent Sender', 'Send bulk & automated WhatsApp messages using your own number'], campaigns: ['Campaigns', 'Create, manage and track your WhatsApp campaigns'], contacts: ['Contacts', 'Manage your groups, contacts and audience lists'], logs: ['Logs', 'View message history, delivery status and reports'], settings: ['Settings', 'Configure your WhatsApp sender and preferences'] };
  document.getElementById('pageTitle').textContent = titles[page][0];
  document.getElementById('pageSub').textContent = titles[page][1];
  document.getElementById('drawer').classList.remove('open');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
function showPanel(panelId) {
  document.querySelectorAll('.panel').forEach((el) => el.classList.toggle('active', el.id === panelId));
}
function campaignStatus(s) {
  if (s.startAt && new Date(s.startAt) > new Date()) return 'scheduled';
  return s.enabled === false ? 'completed' : 'running';
}
function renderCampaigns() {
  const profileName = (id) => state.profiles.find((p) => p.id === id)?.name || 'Account';
  const schedules = (state.schedules || []).map((s) => ({ kind: 'schedule', id: s.id, name: s.id, account: profileName(s.payload?.profileId), recipients: (s.payload?.groupIds?.length || 0) + (s.payload?.numbers?.length || 0), status: campaignStatus(s), text: s.payload?.message || '', meta: `Har ${s.intervalMinutes} minute`, progress: s.enabled === false ? 100 : 49 }));
  const jobs = (state.addJobs || []).map((j) => { const invited = (j.results || []).filter((r) => r.status === 'invited').length; return { kind: 'addjob', id: j.id, name: j.id, account: profileName(j.profileId), recipients: j.total || 0, status: !j.remaining?.length ? 'completed' : j.enabled ? 'running' : 'scheduled', text: `Group add: bache ${j.remaining?.length || 0}/${j.total || 0}${invited ? ` · invite bheje ${invited}` : ''}`, meta: `Har ${j.intervalMinutes} minute batch ${j.batchSize}`, progress: j.total ? Math.round(((j.total - (j.remaining?.length || 0)) / j.total) * 100) : 0 }; });
  const all = [...schedules, ...jobs].filter((c) => campaignFilter === 'all' || c.status === campaignFilter);
  document.getElementById('campaigns').innerHTML = `<div class="campaign-row head"><span>Campaign Name</span><span>Account</span><span>Recipients</span><span>Status</span><span>Progress</span><span>Actions</span></div>` + (all.map((c) => `<div class="campaign-row"><span><b>${c.name}</b><br><small>${String(c.text).slice(0, 60)}</small></span><span>${c.account}</span><span>${c.recipients}</span><span><span class="badge ${c.status}">${c.status}</span></span><span><span class="progress"><i style="width:${c.progress}%"></i></span>${c.progress}%</span><span>${c.status === 'running' ? `<button onclick="${c.kind === 'schedule' ? `stopSchedule('${c.id}')` : `stopAddJob('${c.id}')`}">Stop</button>` : `<button onclick="${c.kind === 'schedule' ? `startSchedule('${c.id}')` : `startAddJob('${c.id}')`}">Start</button>`} <button class="danger" onclick="${c.kind === 'schedule' ? `deleteSchedule('${c.id}')` : `deleteAddJob('${c.id}')`}">Delete</button></span></div>`).join('') || '<div class="campaign">Campaign nahi hai. Create New Campaign dabao.</div>');
  document.getElementById('schedules').innerHTML = (state.schedules || []).map((s) => `<div>${s.id} — har ${s.intervalMinutes} minute — ${s.enabled === false ? 'OFF' : 'ON'} ${s.enabled === false ? `<button onclick="startSchedule('${s.id}')">Start</button>` : `<button onclick="stopSchedule('${s.id}')">Stop</button>`} <button class="danger" onclick="deleteSchedule('${s.id}')">Delete</button></div>`).join('');
  document.getElementById('addJobs').innerHTML = (state.addJobs || []).map((j) => `<div>${j.id} — bache ${j.remaining?.length || 0}/${j.total || 0} — ${j.enabled ? 'ON' : 'OFF'} ${j.enabled ? `<button onclick="stopAddJob('${j.id}')">Stop</button>` : `<button onclick="startAddJob('${j.id}')">Start</button>`} <button class="danger" onclick="deleteAddJob('${j.id}')">Delete</button></div>`).join('');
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
  document.getElementById('logTotal').textContent = logs.length;
  document.getElementById('logSent').textContent = sent;
  document.getElementById('logFailed').textContent = failed;
  let filtered = logs.filter((l) => logFilter === 'all' || (logFilter === 'sent' && (l.status === 'sent' || l.status === 'added_or_requested')) || (logFilter === 'failed' && l.status === 'failed') || (logFilter === 'pending' && !['sent', 'failed', 'added_or_requested'].includes(l.status)));
  if (logTab === 'campaign') filtered = filtered.filter((l) => String(l.type || '').includes('schedule') || String(l.type || '').includes('send'));
  if (logTab === 'account') {
    document.getElementById('logList').innerHTML = (state.profiles || []).map((p) => { const stats = profileStats(p.id); return `<div class="log-card"><b>${p.name}</b><br><small>Sent today ${stats.today} · Total ${stats.total}</small></div>`; }).join('') || '<div class="log-card">Account nahi hai</div>';
    return;
  }
  document.getElementById('logList').innerHTML = filtered.slice().reverse().map((l) => `<div class="log-card"><span class="badge ${l.status === 'failed' ? 'failed' : 'running'}">${l.status || l.type || 'pending'}</span><b>${l.label || l.type || 'Log'}</b><br><small>${l.at || ''} ${l.reason || ''}</small></div>`).join('') || '<div class="log-card">Log nahi hai</div>';
}
function renderLists() {
  document.getElementById('savedLists').innerHTML = (state.savedLists || []).map((l) => `<div class="list-card"><b>${l.name}</b><br><small>${l.groupIds?.length || 0} groups, ${l.numbers?.length || 0} numbers</small><div class="row"><button onclick="useSavedList('${l.id}')">Use karo</button><button class="danger" onclick="deleteSavedList('${l.id}')">Delete</button></div></div>`).join('') || 'Saved list nahi hai';
  const nums = [...new Set([...uploadedNumbers, ...document.getElementById('numbersText').value.split(/\D+/).filter(Boolean), ...(state.savedLists || []).flatMap((l) => l.numbers || [])])];
  document.getElementById('allContacts').innerHTML = nums.map((n) => `<div class="list-card">${n}</div>`).join('') || 'Contacts nahi hain';
  const tq = (document.getElementById('templateSearch')?.value || '').toLowerCase();
  document.getElementById('templates').innerHTML = (state.templates || []).filter((t) => `${t.name} ${t.message}`.toLowerCase().includes(tq)).map((t) => `<div class="list-card"><b>${t.name}</b><p>${String(t.message).slice(0, 120)}</p><div class="row"><button onclick="useTemplate('${t.id}')">Use karo</button><button class="danger" onclick="deleteTemplate('${t.id}')">Delete</button></div></div>`).join('') || 'Template nahi hai';
  document.getElementById('autoReplies').innerHTML = (state.autoReplies || []).map((r) => `<div class="list-card"><b>${r.keyword}</b> → ${r.reply}<br><small>${r.enabled === false ? 'OFF' : 'ON'}</small><div class="row"><button onclick="toggleAutoReply('${r.id}')">${r.enabled === false ? 'ON karo' : 'OFF karo'}</button><button class="danger" onclick="deleteAutoReply('${r.id}')">Delete</button></div></div>`).join('') || 'Auto reply rule nahi hai';
  document.getElementById('recipientSummary').textContent = `${selectedGroups().length} groups/channels selected, ${uploadedNumbers.length} uploaded numbers`;
}
function renderProxies() {
  const box = document.getElementById('proxies');
  if (!box) return;
  const proxies = state.proxies || [];
  const html = proxies.map((p) => {
    const place = [p.country, p.city].filter(Boolean).join(' / ');
    const name = p.label || place || `${p.host}:${p.port}`;
    return `<div class="list-card"><b>${name}</b><br><small>${p.host}:${p.port}${place ? ` · ${place}` : ''}${p.hasPassword ? ' · password saved' : ' · no password'}${p.enabled === false ? ' · OFF' : ''}</small><div class="row"><button class="danger" onclick="deleteProxy('${p.id}')">Delete</button></div></div>`;
  }).join('') || 'Proxy nahi hai. Upar se add karo — proxy provider se khareeda hua host/port/username/password chahiye.';
  if (html !== lastProxiesHtml) {
    box.innerHTML = html;
    lastProxiesHtml = html;
  }
  const select = document.getElementById('profileProxySelect');
  if (select) {
    const active = state.profiles.find((p) => p.id === state.activeProfileId);
    const current = active?.proxyId || '';
    const options = `<option value="">Random proxy (koi bhi enabled)</option>` + proxies.map((p) => `<option value="${p.id}" ${p.id === current ? 'selected' : ''}>${p.label || [p.country, p.city].filter(Boolean).join(' / ') || p.host}:${p.port}</option>`).join('');
    if (select.dataset.options !== options) {
      select.innerHTML = options;
      select.dataset.options = options;
    }
    select.value = current;
  }
}
async function addProxyFromForm() {
  const status = document.getElementById('proxyStatus');
  try {
    const proxy = await api('/api/proxies', { method: 'POST', body: JSON.stringify({ host: document.getElementById('proxyHost').value.trim(), port: Number(document.getElementById('proxyPort').value), username: document.getElementById('proxyUser').value.trim(), password: document.getElementById('proxyPass').value, country: document.getElementById('proxyCountry').value.trim(), city: document.getElementById('proxyCity').value.trim(), label: document.getElementById('proxyLabel').value.trim() }) });
    if (status) status.textContent = 'Proxy add ho gaya. Ab account ko assign karo.';
    await refresh();
    return proxy;
  } catch (error) {
    if (status) status.textContent = `Proxy add nahi hua: ${error.message}`;
    throw error;
  }
}
async function deleteProxy(id) { await fetch(`/api/proxies/${id}`, { method: 'DELETE' }); refresh(); }
async function assignProxyToActive() {
  const status = document.getElementById('proxyStatus');
  const id = activeId();
  if (!id) { setAddStatus('Pehle account add karo.'); return; }
  const proxyId = document.getElementById('profileProxySelect').value || null;
  await api(`/api/profiles/${id}/proxy`, { method: 'POST', body: JSON.stringify({ proxyId }) });
  setAddStatus(proxyId ? 'Proxy assign ho gaya. Agli baar connect/reconnect par lagega.' : 'Proxy hat gaya — ab random enabled proxy use hoga.');
  refresh();
}
async function refresh() {
  state = await api('/api/state');
  renderProfiles();
  renderProxies();
  const active = state.profiles.find((p) => p.id === state.activeProfileId);
  document.getElementById('connectionPill').textContent = isConnected(active) ? '● Connected' : active && ['starting', 'qr', 'pairing_code'].includes(active.status) ? '● Connecting' : '● Not Connected';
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
    settingsLoaded = true;
  }
  renderCampaigns(); renderLogs(); renderLists(); renderDashboard();
}
function profileStats(profileId) {
  const logs = flatLogs().filter((l) => l.profileId === profileId && (l.status === 'sent' || l.status === 'added_or_requested'));
  const today = new Date().toISOString().slice(0, 10);
  return { today: logs.filter((l) => String(l.at || '').startsWith(today)).length, total: logs.length };
}
function renderDashboard() {
  const profiles = state.profiles || [];
  document.getElementById('accountCount').textContent = profiles.filter((p) => isConnected(p)).length;
  document.getElementById('accountCards').innerHTML = profiles.map((p) => { const stats = profileStats(p.id); const failedForProfile = flatLogs().filter((l) => l.profileId === p.id && l.status === 'failed').length; const deliveredPct = stats.total + failedForProfile ? Math.round((stats.total / (stats.total + failedForProfile)) * 100) : 0; return `<button class="account-card ${p.id === state.activeProfileId ? 'active' : ''}" onclick="setActive('${p.id}')"><span class="acct-top"><b>${p.name}</b><span class="kebab">⋮</span></span><span class="acct-status ${isConnected(p) ? 'on' : ''}">● ${connectionLabel(p)}</span><small class="acct-phone">${p.info?.wid || p.phone || 'Number connect nahi'}</small><span class="acct-stats"><small>➤ ${stats.total}<br>Sent</small><small>✓ ${deliveredPct}%<br>Delivered</small></span></button>`; }).join('') + `<button class="account-card add-acct" onclick="showPage('accounts')"><b>+ Add Account</b><small>Naya WhatsApp jodo</small></button>`;
  const active = profiles.find((p) => p.id === state.activeProfileId);
  document.getElementById('activeAccountCard').innerHTML = active ? `<div class="account-row ${isConnected(active) ? '' : 'off'}"><b>${active.name}</b> <span class="badge ${isConnected(active) ? 'running' : ''}">${connectionLabel(active)}</span><br><small>${active.info?.wid || active.phone || ''}</small></div>` : '<div class="account-row off">Pehle WhatsApp account add karo</div>';
  const range = document.getElementById('overviewRange')?.value || 'today';
  const since = range === '7days' ? Date.now() - 7 * 24 * 60 * 60 * 1000 : new Date().setHours(0, 0, 0, 0);
  const logs = flatLogs().filter((l) => new Date(l.at || 0).getTime() >= since);
  const sent = logs.filter((l) => l.status === 'sent' || l.status === 'added_or_requested').length;
  document.getElementById('statSent').textContent = sent;
  document.getElementById('statDelivered').textContent = sent;
  document.getElementById('statPending').textContent = (state.schedules || []).filter((s) => s.enabled !== false).length + (state.addJobs || []).reduce((n, j) => n + (j.remaining?.length || 0), 0);
  document.getElementById('statFailed').textContent = logs.filter((l) => l.status === 'failed').length;
  const campaigns = [...(state.schedules || []).map((s) => ({ name: s.id, status: campaignStatus(s), meta: `Har ${s.intervalMinutes} minute` })), ...(state.addJobs || []).map((j) => ({ name: j.id, status: !j.remaining?.length ? 'completed' : j.enabled ? 'running' : 'scheduled', meta: `Bache ${j.remaining?.length || 0}` }))];
  document.getElementById('recentCampaigns').innerHTML = campaigns.slice(0, 3).map((c) => `<div class="campaign recent-campaign"><span class="thumb">${String(c.name).slice(0, 2).toUpperCase()}</span><div><span class="badge ${c.status}">${c.status}</span><b>${c.name}</b><br><small>${c.meta}</small><div class="progress"><i style="width:${c.status === 'completed' ? 100 : c.status === 'running' ? 60 : 20}%"></i></div></div></div>`).join('') || '<div class="campaign">Campaign nahi hai</div>';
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
function renderProfiles() {
  const profilesHtml = state.profiles.map((p) => { const stats = profileStats(p.id); return `<div class="account-row ${isConnected(p) ? '' : 'off'}"><label><input type="radio" name="profile" value="${p.id}" ${p.id === state.activeProfileId ? 'checked' : ''} onchange="setActive('${p.id}')"> <b>${p.name}</b></label> <span class="badge ${isConnected(p) ? 'running' : ''}">${connectionLabel(p)}</span><div>${p.info?.wid || p.phone || 'Number connect nahi'}</div><small>Sent Today: ${stats.today} | Total: ${stats.total}</small>${p.currentProxyLabel ? `<small>Proxy: ${p.currentProxyLabel}</small>` : ''}${p.currentFingerprint?.label ? `<small>Fingerprint: ${p.currentFingerprint.label}</small>` : ''}${p.qrDataUrl ? `<div class="qr-wrap"><img class="qr" alt="WhatsApp QR code" src="${p.qrDataUrl}"></div><p class="qr-status">QR ko WhatsApp ke Linked Devices se scan karo. Agar ye app usi phone par hai, to dusre device se scan karo ya Number Code use karo.</p>` : ''}${p.status === 'starting' ? '<p class="qr-status">Connect ho raha hai, kuch second ruko...</p>' : ''}${p.status === 'pairing_code' && !p.pairingCode ? '<p class="qr-status">Number code ban raha hai...</p>' : ''}${p.status === 'authenticated' ? '<p class="qr-status">WhatsApp connected hai, chats load ho rahe hain...</p>' : ''}${p.pairingCode ? `<h3>Number code: ${p.pairingCode}</h3><p>SMS OTP nahi aayega. Isi number ke WhatsApp me Linked Devices > Link with phone number me ye code dalo.</p>` : ''}${p.error ? `<div>Error: ${p.error}</div>` : ''}<div class="row"><button type="button" onclick="startProfileById('${p.id}')">QR Connect</button><button type="button" onclick="pairingCodeById('${p.id}')">Number Code bhejo</button><button type="button" class="secondary" onclick="logoutProfileById('${p.id}')">Logout</button><button type="button" class="danger" onclick="removeProfileById('${p.id}')">Remove</button></div></div>`; }).join('') || 'No account yet';
  if (profilesHtml !== lastProfilesHtml) {
    document.getElementById('profiles').innerHTML = profilesHtml;
    lastProfilesHtml = profilesHtml;
  }
  const active = state.profiles.find((p) => p.id === state.activeProfileId);
  const connectHtml = active?.qrDataUrl ? `<div class="qr-wrap"><img class="qr" alt="WhatsApp QR code" src="${active.qrDataUrl}"></div><p class="qr-status">QR ready hai. WhatsApp > Linked Devices se scan karo.</p>` : active?.pairingCode ? `<h3>Pairing code: ${active.pairingCode}</h3><p>WhatsApp Linked Devices me ye code dalo. Ye SMS OTP nahi hai.</p>` : active?.status === 'starting' ? '<p class="qr-status">Connect ho raha hai, kuch second ruko...</p>' : active?.status === 'pairing_code' ? '<p class="qr-status">Number code ban raha hai...</p>' : active?.status === 'authenticated' ? '<p class="qr-status">WhatsApp connected hai, chats load ho rahe hain...</p>' : active?.error ? `<p class="qr-status">QR nahi bana: ${active.error}</p><button type="button" onclick="document.getElementById('startProfile').click()">Dobara QR banao</button>` : '<button type="button" onclick="document.getElementById(\'startProfile\').click()">Generate QR Code</button>';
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
async function setActive(id) { await api('/api/active-profile', { method: 'POST', body: JSON.stringify({ id }) }); refresh(); }
async function startProfileById(id) {
  try {
    await setActive(id);
    await api(`/api/profiles/${id}/start`, { method: 'POST', body: '{}' });
    showPage('accounts');
    await refresh();
  } catch (error) {
    setAddStatus(`QR start nahi hua: ${error.message}`);
  }
}
async function pairingCodeById(id) {
  try {
    await setActive(id);
    const p = state.profiles.find((x) => x.id === id);
    const phone = p?.phone || document.getElementById('profilePhone').value.trim();
    if (!phone) {
      setAddStatus('Number Code ke liye pehle phone number likho.');
      focusAddAccountForm();
      return;
    }
    await api(`/api/profiles/${id}/pairing-code`, { method: 'POST', body: JSON.stringify({ phone }) });
    showPage('accounts');
    await refresh();
  } catch (error) {
    setAddStatus(`Number Code nahi bana: ${error.message}`);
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

document.querySelectorAll('[data-nav]').forEach((btn) => btn.onclick = () => { showPage(btn.dataset.nav); if (btn.dataset.panel) showPanel(btn.dataset.panel); });
document.getElementById('menuBtn').onclick = () => document.getElementById('drawer').classList.add('open');
document.getElementById('drawerClose').onclick = () => document.getElementById('drawer').classList.remove('open');
document.getElementById('helpBtn').onclick = () => { document.getElementById('drawerResult').textContent = 'Help: pehle WhatsApp connect karo, phir Contacts se group/number chuno, Sender se message bhejo ya schedule lagao.'; };
document.getElementById('docsBtn').onclick = () => { document.getElementById('drawerResult').textContent = 'Documentation: README me setup, connect, send, schedule, group link aur slow add ke steps hain.'; };
document.getElementById('checkUpdatesBtn').onclick = async () => { const v = await api('/api/version'); document.getElementById('drawerResult').textContent = `Version ${v.version}. Update available: ${v.updateAvailable ? 'haan' : 'nahi'}`; };
document.getElementById('drawerLogout').onclick = async () => { if (activeId()) await api(`/api/profiles/${activeId()}/logout`, { method: 'POST', body: '{}' }); refresh(); };
document.getElementById('manageAccounts').onclick = () => showPage('accounts');
document.getElementById('addNewAccount').onclick = focusAddAccountForm;
document.getElementById('openAccounts').onclick = () => showPage('accounts');
document.getElementById('openAccountsPanel').onclick = () => showPage('accounts');
document.getElementById('dashSend').onclick = () => showPage('sender');
document.getElementById('dashCampaign').onclick = () => { showPage('sender'); document.getElementById('message').focus(); };
document.getElementById('dashAutoReply').onclick = () => { showPage('settings'); showPanel('autoReplyPanel'); };
document.getElementById('dashSettings').onclick = () => showPage('settings');
document.getElementById('viewAllCampaigns').onclick = () => showPage('campaigns');
document.getElementById('overviewRange').onchange = renderDashboard;
document.getElementById('dashAddAccount').onclick = focusAddAccountForm;
document.getElementById('dashImport').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="all"]').click(); document.getElementById('fileInput').click(); };
document.getElementById('quickAddContacts').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="all"]').click(); document.getElementById('numbersText').focus(); };
document.getElementById('quickUseTemplate').onclick = () => { showPage('settings'); showPanel('templatesPanel'); };
document.getElementById('quickSchedule').onclick = () => { showPage('sender'); document.getElementById('scheduleDate').focus(); };
document.getElementById('quickReports').onclick = () => showPage('logs');
document.getElementById('dashBell').onclick = () => showPage('logs');
document.getElementById('sidebarReports').onclick = () => showPage('logs');

document.getElementById('addProfile').onclick = () => addAccountFromForm().catch(() => {});
document.getElementById('startProfile').onclick = async () => {
  try {
    const id = await ensureActiveProfile();
    if (!id) return;
    await api(`/api/profiles/${id}/start`, { method: 'POST', body: '{}' });
    await refresh();
  } catch (error) {
    setAddStatus(`QR start nahi hua: ${error.message}`);
  }
};
document.getElementById('pairingCode').onclick = async () => {
  try {
    const id = await ensureActiveProfile();
    if (!id) return;
    const active = state.profiles.find((p) => p.id === id);
    const phone = document.getElementById('profilePhone').value.trim() || active?.phone;
    if (!phone) {
      setAddStatus('Number Code ke liye pehle phone number likho.');
      focusAddAccountForm();
      return;
    }
    await api(`/api/profiles/${id}/pairing-code`, { method: 'POST', body: JSON.stringify({ phone }) });
    await refresh();
  } catch (error) {
    setAddStatus(`Number Code nahi bana: ${error.message}`);
  }
};
document.getElementById('logoutProfile').onclick = async () => { await api(`/api/profiles/${activeId()}/logout`, { method: 'POST', body: '{}' }); refresh(); };
document.getElementById('removeProfile').onclick = async () => { await fetch(`/api/profiles/${activeId()}`, { method: 'DELETE' }); refresh(); };

document.getElementById('choiceGroup').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="groups"]').click(); document.getElementById('loadTargets').click(); };
document.getElementById('choiceContacts').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="all"]').click(); document.getElementById('numbersText').focus(); };
document.getElementById('choiceUpload').onclick = () => { showPage('contacts'); document.querySelector('[data-contact-tab="all"]').click(); document.getElementById('fileInput').click(); };
document.querySelectorAll('[data-contact-tab]').forEach((btn) => btn.onclick = () => { document.querySelectorAll('[data-contact-tab]').forEach((b) => b.classList.toggle('active', b === btn)); document.querySelectorAll('.contact-tab').forEach((el) => el.classList.toggle('active', el.id === `contact-${btn.dataset.contactTab}`)); });
document.getElementById('syncGroups').onclick = async () => { await document.getElementById('loadTargets').onclick(); await document.getElementById('loadGroups').onclick(); };
async function loadGroupsList() {
  const box = document.getElementById('groups');
  box.innerHTML = 'Groups load ho rahe hain...';
  try {
    const groups = await api(`/api/groups?profileId=${activeId()}`);
    const q = document.getElementById('groupSearch').value.toLowerCase();
    box.innerHTML = groups.filter((g) => (g.name || '').toLowerCase().includes(q)).map((g) => `<label class="group"><input class="group-check" type="checkbox" value="${g.id}" onchange="renderLists()"> ${g.name || g.id}${g.type === 'community_announcement' ? ' — Community announcement' : g.type === 'community_group' ? ' — Community group' : ''}</label>`).join('') || 'Groups nahi mile';
    renderLists();
  } catch (error) {
    box.innerHTML = `Groups load nahi hue: ${error.message}. Pehle WhatsApp Connected status check karo, phir dobara Sync dabao.`;
  }
}
async function loadTargetsList() {
  const box = document.getElementById('targets');
  box.innerHTML = 'Groups/channels load ho rahe hain...';
  try {
    const targets = await api(`/api/targets?profileId=${activeId()}&ownOnly=1`);
    const q = document.getElementById('groupSearch').value.toLowerCase();
    box.innerHTML = targets.filter((t) => (t.name || '').toLowerCase().includes(q)).map((t) => `<label class="group"><input class="target-check" type="checkbox" value="${t.id}" ${t.canSend ? '' : 'disabled'} onchange="renderLists()"> ${t.name || t.id} — ${t.type === 'community_announcement' ? 'Community announcement' : t.type === 'community_group' ? 'Community group' : t.type} — ${t.isOwner ? 'owner' : t.isAdmin ? 'admin' : 'admin confirm nahi'}${t.canSend ? '' : ' — send nahi hoga'}</label>`).join('') || 'Admin wale group/community/channel nahi mile';
    renderLists();
  } catch (error) {
    box.innerHTML = `Groups/channels load nahi hue: ${error.message}. Pehle WhatsApp Connected status check karo, phir dobara Sync dabao.`;
  }
}
document.getElementById('loadGroups').onclick = loadGroupsList;
document.getElementById('loadTargets').onclick = loadTargetsList;
document.getElementById('uploadNumbers').onclick = async () => { const file = document.getElementById('fileInput').files[0]; if (!file) { document.getElementById('numbersPreview').textContent = 'Pehle file chuno'; return; } const form = new FormData(); form.append('file', file); const res = await fetch('/api/upload-numbers', { method: 'POST', body: form }); const data = await res.json(); uploadedNumbers = data.numbers || []; document.getElementById('numbersPreview').textContent = `${data.count || 0} numbers mile`; renderLists(); };
document.getElementById('saveListBtn').onclick = async () => { await api('/api/saved-lists', { method: 'POST', body: JSON.stringify({ name: document.getElementById('savedListName').value || 'Saved list', groupIds: selectedGroups(), numbers: uploadedNumbers, numbersText: document.getElementById('numbersText').value }) }); refresh(); };

document.getElementById('sendNow').onclick = async () => { const data = await api('/api/send', { method: 'POST', body: JSON.stringify(payload()) }); document.getElementById('status').textContent = JSON.stringify(data, null, 2); showPage('logs'); refresh(); };
document.getElementById('startSchedule').onclick = async () => { const date = document.getElementById('scheduleDate')?.value; const time = document.getElementById('scheduleTime')?.value; const startAt = date && time ? new Date(`${date}T${time}`).toISOString() : null; await api('/api/schedules', { method: 'POST', body: JSON.stringify({ ...payload(), intervalMinutes: Number(document.getElementById('intervalMinutes').value), startAt }) }); showPage('campaigns'); refresh(); };
document.getElementById('createCampaign').onclick = () => { showPage('sender'); document.getElementById('message').focus(); };
document.querySelectorAll('[data-campaign-filter]').forEach((btn) => btn.onclick = () => { campaignFilter = btn.dataset.campaignFilter; document.querySelectorAll('[data-campaign-filter]').forEach((b) => b.classList.toggle('active', b === btn)); renderCampaigns(); });
document.querySelectorAll('[data-log-filter]').forEach((btn) => btn.onclick = () => { logFilter = btn.dataset.logFilter; document.querySelectorAll('[data-log-filter]').forEach((b) => b.classList.toggle('active', b === btn)); renderLogs(); });
document.querySelectorAll('[data-log-tab]').forEach((btn) => btn.onclick = () => { logTab = btn.dataset.logTab; document.querySelectorAll('[data-log-tab]').forEach((b) => b.classList.toggle('active', b === btn)); renderLogs(); });
document.getElementById('tabSingle').onclick = () => document.getElementById('message').focus();
document.getElementById('tabTemplate').onclick = () => { showPage('settings'); showPanel('templatesPanel'); };
document.getElementById('tabAi').onclick = () => { showPage('settings'); showPanel('generalPanel'); document.getElementById('commandText').focus(); };
document.getElementById('senderSaveTemplate').onclick = async () => { await api('/api/templates', { method: 'POST', body: JSON.stringify({ name: document.getElementById('templateName').value || 'Template', message: document.getElementById('message').value }) }); refresh(); };
document.getElementById('templateSearch').oninput = renderLists;
document.getElementById('autoBotToggle').onclick = async () => { await api('/api/settings', { method: 'POST', body: JSON.stringify({ autoReplyEnabled: state.settings?.autoReplyEnabled === false }) }); refresh(); };
document.getElementById('autoWelcomeBtn').onclick = async () => { await api('/api/auto-replies', { method: 'POST', body: JSON.stringify({ keyword: 'hi', reply: 'Welcome! Kaise madad kar sakte hain?' }) }); refresh(); };
document.querySelectorAll('[data-panel]').forEach((btn) => btn.onclick = () => showPanel(btn.dataset.panel));

document.getElementById('saveTemplateBtn').onclick = async () => { await api('/api/templates', { method: 'POST', body: JSON.stringify({ name: document.getElementById('templateName').value || 'Template', message: document.getElementById('message').value }) }); refresh(); };
document.getElementById('saveSettingsBtn').onclick = async () => { await api('/api/settings', { method: 'POST', body: JSON.stringify({ speed: settingSpeed.value, retry: settingRetry.value, after: settingAfter.value, order: settingOrder.value }) }); refresh(); };
document.getElementById('saveGeneralBtn').onclick = async () => { await api('/api/settings', { method: 'POST', body: JSON.stringify({ appName: settingAppName.value, language: settingLanguage.value, theme: settingTheme.value, deliveryReports: settingDeliveryReports.checked, autoCleanLogs: settingAutoClean.checked }) }); refresh(); };
document.getElementById('saveAutoReplyBtn').onclick = async () => { await api('/api/auto-replies', { method: 'POST', body: JSON.stringify({ keyword: autoKeyword.value, reply: autoReplyText.value }) }); refresh(); };
document.getElementById('saveWebhookBtn').onclick = async () => { await api('/api/settings', { method: 'POST', body: JSON.stringify({ webhookUrl: webhookUrl.value }) }); document.getElementById('webhookResult').textContent = 'Webhook save ho gaya'; refresh(); };
document.getElementById('testWebhookBtn').onclick = async () => { const data = await api('/api/webhook/test', { method: 'POST', body: JSON.stringify({ url: webhookUrl.value }) }); document.getElementById('webhookResult').textContent = JSON.stringify(data, null, 2); };
document.getElementById('addProxyBtn').onclick = () => addProxyFromForm().catch(() => {});
document.getElementById('assignProxyBtn').onclick = () => assignProxyToActive().catch((e) => setAddStatus(`Proxy assign nahi hua: ${e.message}`));
document.getElementById('clearLogsBtn').onclick = async () => { await api('/api/data/clear-logs', { method: 'POST', body: '{}' }); refresh(); };
document.getElementById('inspectGroupLink').onclick = async () => { const data = await api('/api/group-link/inspect', { method: 'POST', body: JSON.stringify({ profileId: activeId(), link: document.getElementById('groupLink').value }) }); document.getElementById('groupLinkResult').textContent = JSON.stringify(data, null, 2); if (data.id) document.getElementById('addGroupId').value = data.id; };
document.getElementById('previewSeries').onclick = async () => { const data = await api('/api/contact-series/preview', { method: 'POST', body: JSON.stringify({ from: document.getElementById('seriesFrom').value, to: document.getElementById('seriesTo').value, limit: 20 }) }); document.getElementById('seriesPreview').textContent = `Total ${data.total} numbers. Pehle: ${(data.numbers || []).join(', ')}${data.truncated ? ' ...' : ''}`; };
function updateAddDelayWarning() {
  const delaySeconds = Number(document.getElementById('addDelaySeconds')?.value || 8);
  const batchSeconds = Number(document.getElementById('addBatchDelaySeconds')?.value || 60);
  const el = document.getElementById('addDelayWarning');
  if (!el) return;
  if (delaySeconds < 5) el.textContent = 'Delay 5 second se kam nahi ho sakta — server 5 second minimum lagayega.';
  else if (delaySeconds < 8) el.textContent = 'Har number ke beech delay 8 second se kam hai — number ban hone ka risk badhega.';
  else if (batchSeconds < 30) el.textContent = 'Batch ke baad ka pause 30 second se kam hai — number ban hone ka risk badhega.';
  else el.textContent = '';
}
document.getElementById('addDelaySeconds').oninput = updateAddDelayWarning;
document.getElementById('addBatchDelaySeconds').oninput = updateAddDelayWarning;
updateAddDelayWarning();
document.getElementById('startAddJob').onclick = async () => { await api('/api/group-add-jobs', { method: 'POST', body: JSON.stringify({ profileId: activeId(), groupId: document.getElementById('addGroupId').value, numbers: uploadedNumbers, numbersText: document.getElementById('numbersText').value, seriesFrom: document.getElementById('seriesFrom').value, seriesTo: document.getElementById('seriesTo').value, batchSize: Number(document.getElementById('addBatchSize').value), intervalMinutes: Number(document.getElementById('addIntervalMinutes').value), delayMs: Number(document.getElementById('addDelaySeconds').value || 8) * 1000, batchDelayMs: Number(document.getElementById('addBatchDelaySeconds').value || 60) * 1000, inviteOnFail: document.getElementById('inviteOnFail').checked, consentConfirmed: document.getElementById('consentConfirmed').checked }) }); showPage('campaigns'); refresh(); };
document.getElementById('parseCommand').onclick = async () => { const data = await api('/api/command', { method: 'POST', body: JSON.stringify({ text: document.getElementById('commandText').value }) }); document.getElementById('commandResult').textContent = JSON.stringify(data, null, 2); if (data.message) document.getElementById('message').value = data.message; if (data.intervalMinutes) document.getElementById('intervalMinutes').value = data.intervalMinutes; if (data.numbers?.length) document.getElementById('numbersText').value = data.numbers.join('\n'); showPage('sender'); };

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); installPrompt = event; });
document.getElementById('downloadApp').onclick = async () => { if (installPrompt) { installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; return; } alert('App install ke liye browser menu me “Install app” ya “Add to Home screen” dabao. Website HTTPS/localhost par khuli ho to app phone me install ho jayega.'); };
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
document.getElementById('refresh').onclick = refresh;
async function refreshLoop() {
  try { await refresh(); } catch {}
  const needsFastPoll = (state.profiles || []).some((p) => ['starting', 'qr', 'pairing_code', 'authenticated'].includes(p.status));
  refreshTimer = setTimeout(refreshLoop, needsFastPoll ? 2000 : 5000);
}
refreshLoop();
