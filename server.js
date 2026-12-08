const express = require('express');
const multer = require('multer');
const path = require('path');
const { WhatsAppManager } = require('./src/whatsappManager');
const { sendToRecipients } = require('./src/sender');
const { extractPhonesFromText, extractPhonesFromWorkbookBuffer, extractPhonesFromCsvText, normalizeSenderId, extractSenderIdsFromText, extractSenderIdsFromWorkbookBuffer, extractSenderIdsFromCsvText } = require('./src/phone');
const { parseCommand } = require('./src/commandParser');
const { validateProxyInput, sanitizeProxy, sanitizeProxies } = require('./src/proxies');
const { inspectGroupLink, generateNumberSeries, addParticipantsBatch, listTargets, normalizeAddDelays, listCommunities, getCommunityMembers } = require('./src/groupTools');
const { saveMedia, mediaToMessageMedia } = require('./src/media');
const { listOptOuts, addOptOut, removeOptOut } = require('./src/optouts');
const { readJson, writeJson, appendLog } = require('./src/store');
const { getAntiBan, normalizeAntiBan } = require('./src/antiBan');
const { generateVariants } = require('./src/variants');

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const manager = new WhatsAppManager();
const timers = new Map();
const addTimers = new Map();
// Live bulk-send runs, for the Live Delay Timer: each running send
// registers here with its progress and next-message countdown, so the
// user can watch the timer and change the delay mid-run. Finished runs
// are kept briefly (latest 5) for the dashboard to show the last result.
const liveRuns = new Map();

function publicRun(run) {
  const nextInSec = run.status === 'running' && run.nextAt
    ? Math.max(0, Math.ceil((run.nextAt - Date.now()) / 1000))
    : null;
  return {
    id: run.id, kind: run.kind, profileId: run.profileId, status: run.status,
    sent: run.sent, failed: run.failed || 0, uncertain: run.uncertain || 0,
    total: run.total, nextInSec, nextKind: run.nextKind,
    paused: Boolean(run.paused),
    minDelaySec: run.minDelaySec, maxDelaySec: run.maxDelaySec,
    startedAt: run.startedAt, finishedAt: run.finishedAt
  };
}

function pruneLiveRuns() {
  const done = [...liveRuns.values()].filter((r) => r.status !== 'running')
    .sort((a, b) => new Date(b.finishedAt || 0) - new Date(a.finishedAt || 0));
  for (const run of done.slice(5)) liveRuns.delete(run.id);
}

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (/\.(html|js|css|webmanifest)$/.test(filePath) || filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

function activeProfileId(req) {
  return req.body?.profileId || req.query?.profileId || manager.profiles().activeProfileId;
}

// Settings as sent to the UI: proxy passwords are stripped, so a state
// dump / Raw Status view never leaks them.
function publicSettings() {
  const settings = readJson('settings.json', {});
  return { ...settings, antiBan: getAntiBan(settings), proxies: sanitizeProxies(settings.proxies) };
}

// Messages sent today by one profile, from the log (used for the
// anti-ban daily limit; 0 = unlimited, so this is only a counter).
function sentTodayCount(profileId) {
  const today = new Date().toISOString().slice(0, 10);
  return readJson('logs.json', []).filter((l) => l.type === 'send' && l.status === 'sent' && l.profileId === profileId && String(l.at || '').slice(0, 10) === today).length;
}

function readProxies() {
  const settings = readJson('settings.json', {});
  return Array.isArray(settings.proxies) ? settings.proxies : [];
}

function writeProxies(proxies) {
  const settings = readJson('settings.json', {});
  settings.proxies = proxies;
  writeJson('settings.json', settings);
  return proxies;
}

async function runSend({ profileId, message, groupIds = [], numbers = [], senderIds = [], dryRun = false, delayMs = 0, randomDelayMs = 0, maxRecipients = 0, antiBan: antiBanOverride, variants = null, variantCount = 0, mediaId = null, greetingEnabled = true, footerEnabled = false }) {
  if (!profileId) throw new Error('Profile required');
  if (!message) throw new Error('Message required');
  const recipients = [
    ...groupIds.map((id) => ({ type: 'group', id, label: id })),
    ...numbers.map((number) => ({ type: 'number', id: number, label: number })),
    // Chat IDs (@lid) go through the exact same send pipeline as
    // numbers — variants, anti-ban delays, batch breaks, typing
    // simulation, daily limit and the Live Delay Timer all apply.
    ...senderIds.map((id) => ({ type: 'lid', id, label: id }))
  ];
  if (!recipients.length) throw new Error('No recipients selected');
  const antiBan = antiBanOverride ? normalizeAntiBan(antiBanOverride) : getAntiBan(readJson('settings.json', {}));
  // Bulk variants: generate N different wordings server-side when asked
  // (variantCount > 0) and no explicit variant list was supplied.
  const variantList = Array.isArray(variants) && variants.length
    ? variants
    : (Number(variantCount) > 0 ? generateVariants(message, variantCount, { greeting: greetingEnabled !== false, footer: footerEnabled === true }).variants : null);
  // Media attachment: the message text is sent as its caption.
  const messageMedia = mediaId ? mediaToMessageMedia(mediaId) : null;
  if (mediaId && !messageMedia) throw new Error('Attached file is no longer available — attach it again');
  const media = messageMedia ? { messageMedia } : null;
  // Opt-out list: these people are never messaged, in any run.
  const optOuts = listOptOuts();
  const client = dryRun ? manager.getClient(profileId) : await manager.ensureReady(profileId);
  // Live Delay Timer: register this run so the dashboard can show the
  // countdown and the user can change the delay while it is running.
  // The delay is re-read before every message (see src/sender.js), so a
  // mid-run change applies to the messages not sent yet.
  const run = {
    id: `run-${Date.now()}-${Math.floor(Math.random() * 10000)}`, kind: 'send', profileId,
    status: 'running', sent: 0, failed: 0, uncertain: 0, total: recipients.length, nextAt: null, nextKind: null,
    minDelaySec: antiBan.minDelaySec, maxDelaySec: antiBan.maxDelaySec,
    delayOverride: null, paused: false, stopRequested: false,
    startedAt: new Date().toISOString(), finishedAt: null
  };
  liveRuns.set(run.id, run);
  pruneLiveRuns();
  const readAntiBan = () => run.delayOverride || getAntiBan(readJson('settings.json', {}));
  const control = { isPaused: () => run.paused, isStopped: () => run.stopRequested };
  const onTick = (tick) => {
    run.sent = tick.sentCount;
    run.nextAt = tick.nextAt;
    run.nextKind = tick.kind;
    const current = readAntiBan();
    run.minDelaySec = current.minDelaySec;
    run.maxDelaySec = current.maxDelaySec;
  };
  const onResult = (result) => {
    // 'sent' is already counted by onTick (sentCount is absolute);
    // only failed/uncertain are counted here so nothing is double-counted.
    if (result.status === 'failed') run.failed += 1;
    if (result.status === 'uncertain') run.uncertain += 1;
  };
  try {
    const results = await sendToRecipients({ client, profileId, recipients, message, dryRun, delayMs, randomDelayMs, maxRecipients, antiBan, sentToday: sentTodayCount(profileId), variants: variantList, readAntiBan, onTick, control, optOuts, media, onResult });
    // sendToRecipients returns normally on stop too (results so far).
    run.status = run.stopRequested ? 'stopped' : 'done';
    run.finishedAt = new Date().toISOString();
    run.nextAt = null;
    return { results, runId: run.id };
  } catch (error) {
    run.status = 'failed';
    run.finishedAt = new Date().toISOString();
    run.nextAt = null;
    throw error;
  }
}

function startSchedule(schedule) {
  stopSchedule(schedule.id);
  if (schedule.enabled === false) return;
  const minutes = Number(schedule.intervalMinutes);
  if (!minutes || minutes < 1) return;
  const startDelay = schedule.startAt ? Math.max(0, new Date(schedule.startAt).getTime() - Date.now()) : 0;
  const begin = () => {
  const timer = setInterval(async () => {
    try {
      const { results } = await runSend(schedule.payload);
      appendLog({ type: 'schedule_run', scheduleId: schedule.id, results });
    } catch (error) {
      appendLog({ type: 'schedule_error', scheduleId: schedule.id, reason: error.message });
    }
  }, minutes * 60 * 1000);
  timers.set(schedule.id, timer);
  };
  if (startDelay > 0) timers.set(schedule.id, setTimeout(begin, startDelay)); else begin();
}

function stopSchedule(id) {
  if (timers.has(id)) {
    clearInterval(timers.get(id));
    clearTimeout(timers.get(id));
    timers.delete(id);
  }
}

function saveAddJob(job) {
  const jobs = readJson('add-jobs.json', []);
  const index = jobs.findIndex((j) => j.id === job.id);
  if (index >= 0) jobs[index] = job; else jobs.push(job);
  writeJson('add-jobs.json', jobs);
}

async function runAddBatch(job) {
  if (!job.enabled || !job.remaining?.length) return;
  const batch = job.remaining.slice(0, job.batchSize);
  try {
    const { group, results } = await addParticipantsBatch(manager, job.profileId, job.groupId, batch, { delayMs: job.delayMs, batchDelayMs: job.batchDelayMs, inviteOnFail: job.inviteOnFail !== false, antiBan: getAntiBan(readJson('settings.json', {})) });
    const processed = new Set(results.map((r) => r.number));
    job.remaining = job.remaining.filter((number) => !processed.has(number));
    job.results = [...(job.results || []), ...results].slice(-500);
    job.lastBatchSummary = {
      added: results.filter((r) => r.status === 'added').length,
      invited: results.filter((r) => r.status === 'invited').length,
      failed: results.filter((r) => r.status === 'failed').length,
      skipped: results.filter((r) => r.status === 'skipped').length
    };
    job.group = group;
    job.lastRunAt = new Date().toISOString();
    job.updatedAt = job.lastRunAt;
    if (!job.remaining.length) job.enabled = false;
    saveAddJob(job);
    appendLog({ type: 'group_add_batch', jobId: job.id, groupId: job.groupId, results });
    if (!job.enabled) stopAddJob(job.id);
  } catch (error) {
    job.lastError = error.message;
    job.updatedAt = new Date().toISOString();
    if (/admin|owner|not ready|auth|disconnect/i.test(error.message)) job.enabled = false;
    saveAddJob(job);
    appendLog({ type: 'group_add_error', jobId: job.id, groupId: job.groupId, reason: error.message });
    if (!job.enabled) stopAddJob(job.id);
  }
}

function startAddJob(job) {
  stopAddJob(job.id);
  if (!job.enabled) return;
  const minutes = Math.max(5, Number(job.intervalMinutes) || 30);
  const timer = setInterval(() => runAddBatch(job), minutes * 60 * 1000);
  addTimers.set(job.id, timer);
}

function stopAddJob(id) {
  if (addTimers.has(id)) {
    clearInterval(addTimers.get(id));
    addTimers.delete(id);
  }
}

app.get('/api/state', async (req, res) => {
  await manager.syncAllStates().catch(() => {});
  res.json({
    ...manager.publicState(),
    schedules: readJson('schedules.json', []),
    addJobs: readJson('add-jobs.json', []),
    templates: readJson('templates.json', []),
    savedLists: readJson('saved-lists.json', []),
    settings: publicSettings(),
    proxies: sanitizeProxies(readProxies()),
    autoReplies: readJson('auto-replies.json', []),
    logs: readJson('logs.json', []).slice(-200)
  });
});

app.get('/api/version', (req, res) => {
  res.json({ name: 'whatsapp-agent-sender', version: require('./package.json').version, updateAvailable: false });
});

// Machine-readable API spec for AI agents: an agent that is given
// access to this app can read this file (or docs/agent-guide.md) and
// operate the whole API from its own sandbox, with no human help.
app.get('/api/openapi.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'docs', 'openapi.json'));
});

app.post('/api/templates', (req, res) => {
  const templates = readJson('templates.json', []);
  const template = { id: `template-${Date.now()}`, name: req.body.name || 'Template', message: req.body.message || '', createdAt: new Date().toISOString() };
  if (!template.message) return res.status(400).json({ error: 'Enter a template message' });
  templates.push(template); writeJson('templates.json', templates); res.json(template);
});
app.delete('/api/templates/:id', (req, res) => {
  writeJson('templates.json', readJson('templates.json', []).filter((t) => t.id !== req.params.id)); res.json({ ok: true });
});

app.post('/api/saved-lists', (req, res) => {
  const lists = readJson('saved-lists.json', []);
  const list = { id: `list-${Date.now()}`, name: req.body.name || 'Saved list', groupIds: req.body.groupIds || [], numbers: [...new Set([...(req.body.numbers || []), ...extractPhonesFromText(req.body.numbersText || '')])], createdAt: new Date().toISOString() };
  lists.push(list); writeJson('saved-lists.json', lists); res.json(list);
});
app.delete('/api/saved-lists/:id', (req, res) => {
  writeJson('saved-lists.json', readJson('saved-lists.json', []).filter((l) => l.id !== req.params.id)); res.json({ ok: true });
});

app.post('/api/settings', (req, res) => {
  // Proxies are managed only via /api/proxies: a settings save carrying
  // the sanitised (password-stripped) proxy list must never overwrite
  // the stored passwords.
  const { proxies: _ignored, ...body } = req.body || {};
  if (body.antiBan) body.antiBan = normalizeAntiBan(body.antiBan);
  const settings = { ...readJson('settings.json', {}), ...body, updatedAt: new Date().toISOString() };
  writeJson('settings.json', settings); res.json(settings);
});

// --- Residential proxies (paid third-party service, not included) ---
// Passwords are stored in data/settings.json and never returned: every
// response goes through sanitizeProxy(). A proxy only takes effect on
// the next profile start / reconnect.
app.get('/api/proxies', (req, res) => {
  res.json(sanitizeProxies(readProxies()));
});

app.post('/api/proxies', (req, res) => {
  try {
    const proxy = validateProxyInput(req.body || {});
    const proxies = readProxies();
    proxies.push(proxy);
    writeProxies(proxies);
    res.json(sanitizeProxy(proxy));
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.delete('/api/proxies/:id', (req, res) => {
  const proxies = readProxies().filter((p) => p.id !== req.params.id);
  writeProxies(proxies);
  // Profiles that pointed at the deleted proxy fall back to random.
  const data = manager.profiles();
  let changed = false;
  for (const profile of data.profiles || []) {
    if (profile.proxyId === req.params.id) { profile.proxyId = null; changed = true; }
  }
  if (changed) manager.saveProfiles(data);
  res.json({ ok: true });
});

app.post('/api/proxies/:id/test', async (req, res) => {
  // Real connection check: fetch the public IP through this proxy and
  // report the IP the internet sees. The proxy URL (with password) is
  // built in memory only — never logged and never returned.
  const proxy = readProxies().find((p) => p.id === req.params.id);
  if (!proxy) return res.status(404).json({ error: 'Proxy not found' });
  let ProxyAgent;
  try {
    ({ ProxyAgent } = require('proxy-agent'));
  } catch {
    return res.status(501).json({ error: 'Proxy test is not available on this server' });
  }
  const scheme = proxy.protocol === 'socks5' ? 'socks5' : proxy.protocol === 'https' ? 'https' : 'http';
  const auth = proxy.username && proxy.password ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@` : '';
  const proxyUrl = `${scheme}://${auth}${proxy.host}:${proxy.port}`;
  const started = Date.now();
  try {
    const response = await fetch('http://api.ipify.org?format=json', { dispatcher: new ProxyAgent(proxyUrl), signal: AbortSignal.timeout(15000) });
    if (!response.ok) return res.json({ ok: false, error: `Test server replied HTTP ${response.status}` });
    const data = await response.json();
    res.json({ ok: true, ip: data.ip || null, ms: Date.now() - started });
  } catch (error) {
    res.json({ ok: false, error: 'Proxy connection failed (host/port/auth or network)' });
  }
});

app.post('/api/profiles/:id/proxy', (req, res) => {
  try {
    const profile = manager.setProfileProxy(req.params.id, req.body.proxyId || null);
    res.json(profile);
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/auto-replies', (req, res) => {
  const rules = readJson('auto-replies.json', []);
  const rule = { id: `auto-${Date.now()}`, keyword: req.body.keyword || '', reply: req.body.reply || '', enabled: req.body.enabled !== false };
  if (!rule.keyword || !rule.reply) return res.status(400).json({ error: 'Enter a keyword and a reply' });
  rules.push(rule); writeJson('auto-replies.json', rules); res.json(rule);
});
app.post('/api/auto-replies/:id/toggle', (req, res) => {
  const rules = readJson('auto-replies.json', []); const rule = rules.find((r) => r.id === req.params.id);
  if (!rule) return res.status(404).json({ error: 'Rule not found' });
  rule.enabled = !rule.enabled; writeJson('auto-replies.json', rules); res.json(rule);
});
app.delete('/api/auto-replies/:id', (req, res) => {
  writeJson('auto-replies.json', readJson('auto-replies.json', []).filter((r) => r.id !== req.params.id)); res.json({ ok: true });
});

app.post('/api/webhook/test', async (req, res) => {
  try {
    const url = new URL(req.body.url || readJson('settings.json', {}).webhookUrl || '');
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Webhook URL must start with http:// or https://');
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'test', at: new Date().toISOString(), source: 'whatsapp-agent-sender' }) });
    res.json({ ok: response.ok, status: response.status });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.get('/api/export/logs.csv', (req, res) => {
  const logs = readJson('logs.json', []);
  const rows = [['at', 'type', 'profileId', 'label', 'chatId', 'status', 'reason'], ...logs.map((l) => [l.at || '', l.type || '', l.profileId || '', l.label || '', l.chatId || '', l.status || '', l.reason || ''])];
  const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', 'attachment; filename="whatsapp-logs.csv"'); res.send(csv);
});
app.post('/api/data/clear-logs', (req, res) => { writeJson('logs.json', []); res.json({ ok: true }); });
app.delete('/api/group-add-jobs/:id', (req, res) => {
  stopAddJob(req.params.id); writeJson('add-jobs.json', readJson('add-jobs.json', []).filter((j) => j.id !== req.params.id)); res.json({ ok: true });
});

app.post('/api/profiles', (req, res) => {
  // No limit on the number of WhatsApp accounts/profiles.
  const profile = manager.createProfile(req.body.name, req.body.phone);
  res.json(profile);
});

// Full detail for one profile (Accounts page "View" button): status,
// phone, proxy, fingerprint, sent-today/total counts, last seen.
app.get('/api/profiles/:id', (req, res) => {
  const data = manager.profiles();
  const profile = (data.profiles || []).find((p) => p.id === req.params.id);
  if (!profile) return res.status(404).json({ error: 'Profile not found' });
  const state = manager.getProfileState ? manager.getProfileState(req.params.id) : {};
  const logs = readJson('logs.json', []);
  const sentTotal = logs.filter((l) => l.type === 'send' && l.status === 'sent' && l.profileId === req.params.id).length;
  res.json({ ...profile, ...state, sentToday: sentTodayCount(req.params.id), sentTotal, isActive: data.activeProfileId === req.params.id });
});

app.post('/api/active-profile', (req, res) => {
  try { res.json(manager.setActiveProfile(req.body.id)); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/profiles/:id/start', async (req, res) => {
  try { res.json(await manager.startProfile(req.params.id)); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/profiles/:id/pairing-code', async (req, res) => {
  try { res.json({ code: await manager.requestPairingCode(req.params.id, req.body.phone) }); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/profiles/:id/logout', async (req, res) => {
  await manager.logoutProfile(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/profiles/:id', async (req, res) => {
  res.json(await manager.removeProfile(req.params.id));
});

app.get('/api/groups', async (req, res) => {
  try { res.json(await manager.listGroups(activeProfileId(req))); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.get('/api/targets', async (req, res) => {
  try { res.json(await listTargets(manager, activeProfileId(req), { ownOnly: req.query.ownOnly === '1' })); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/upload-numbers', upload.single('file'), (req, res) => {
  try {
    if (!req.file) throw new Error('File required');
    const name = req.file.originalname.toLowerCase();
    const numbers = name.endsWith('.csv')
      ? extractPhonesFromCsvText(req.file.buffer.toString('utf8'))
      : extractPhonesFromWorkbookBuffer(req.file.buffer);
    res.json({ count: numbers.length, numbers });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/variants', (req, res) => {
  // Preview the bulk variants before sending: { message, count } ->
  // { variants, requested, generated }.
  const { message, count, greetingEnabled, footerEnabled } = req.body || {};
  if (!String(message || '').trim()) return res.status(400).json({ error: 'Enter a message first' });
  res.json(generateVariants(message, count, { greeting: greetingEnabled !== false, footer: footerEnabled === true }));
});

app.post('/api/upload-chat-ids', upload.single('file'), (req, res) => {
  // Upload an Excel / CSV / text file of WhatsApp Chat IDs (@lid).
  // Only explicit ...@lid values are read; plain numbers in the file
  // are ignored here (use Upload file for numbers instead).
  try {
    if (!req.file) throw new Error('File required');
    const name = req.file.originalname.toLowerCase();
    const senderIds = name.endsWith('.csv') || name.endsWith('.txt')
      ? extractSenderIdsFromCsvText(req.file.buffer.toString('utf8'))
      : extractSenderIdsFromWorkbookBuffer(req.file.buffer);
    res.json({ count: senderIds.length, senderIds });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/send', async (req, res) => {
  try {
    const numbers = [...new Set([...(req.body.numbers || []), ...extractPhonesFromText(req.body.numbersText || '')])];
    // Chat IDs come from the uploaded list, the Chat IDs box, or
    // pasted @lid values inside the numbers box.
    const senderIds = [...new Set([
      ...(req.body.senderIds || []),
      ...extractSenderIdsFromText(req.body.senderIdsText || ''),
      ...extractSenderIdsFromText(req.body.numbersText || '')
    ])].map(normalizeSenderId).filter(Boolean);
    const { results, runId } = await runSend({
      profileId: activeProfileId(req),
      message: req.body.message,
      groupIds: req.body.groupIds || [],
      numbers,
      senderIds,
      dryRun: Boolean(req.body.dryRun),
      delayMs: req.body.delayMs,
      randomDelayMs: req.body.randomDelayMs,
      maxRecipients: req.body.maxRecipients,
      antiBan: req.body.antiBan,
      variants: req.body.variants,
      variantCount: req.body.variantCount,
      mediaId: req.body.mediaId || null,
      greetingEnabled: req.body.greetingEnabled !== false,
      footerEnabled: req.body.footerEnabled === true
    });
    res.json({ results, runId });
  } catch (error) { res.status(400).json({ error: error.message }); }
});


// --- Communities ---
// The connected number's joined communities, auto-fetched from its own
// chats: announcement group + subgroups, selectable one by one or all.
app.get('/api/communities', async (req, res) => {
  try { res.json(await listCommunities(manager, activeProfileId(req))); } catch (error) { res.status(400).json({ error: error.message }); }
});

// Member Chat IDs of the selected communities, in the same columns as
// the extension's export: Name, Number, ChatID, Source, ParticipantRole.
// A member's number stays empty unless WhatsApp exposes a real phone
// number for them — a Chat ID's digits are never treated as a number.
app.post('/api/communities/members', async (req, res) => {
  try { res.json(await getCommunityMembers(manager, activeProfileId(req), req.body.communityIds || [])); } catch (error) { res.status(400).json({ error: error.message }); }
});

// --- Media attachments ---
app.post('/api/upload-media', upload.single('file'), (req, res) => {
  try {
    if (!req.file) throw new Error('Choose an image or a file first');
    res.json(saveMedia(req.file.buffer, req.file.originalname, req.file.mimetype));
  } catch (error) { res.status(400).json({ error: error.message }); }
});

// --- Opt-out list ---
app.get('/api/optouts', (req, res) => { res.json({ optOuts: listOptOuts() }); });
app.post('/api/optouts', (req, res) => {
  try { res.json(addOptOut(req.body.value)); } catch (error) { res.status(400).json({ error: error.message }); }
});
app.delete('/api/optouts/:value', (req, res) => {
  try { res.json(removeOptOut(decodeURIComponent(req.params.value))); } catch (error) { res.status(400).json({ error: error.message }); }
});

// --- Live Delay Timer ---
// Watch a running bulk send (countdown to the next message) and change
// its delay while it runs. The change applies to the messages not sent
// yet — never to a message already sending — and it is also saved to
// Settings, so the next send keeps the new delay.
app.get('/api/runs', (req, res) => {
  res.json({ runs: [...liveRuns.values()].map(publicRun) });
});

app.post('/api/runs/:id/delay', (req, res) => {
  const run = liveRuns.get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Send run not found' });
  if (run.status !== 'running') return res.status(400).json({ error: 'This send has already finished — change the delay in Settings for the next send' });
  const base = run.delayOverride || getAntiBan(readJson('settings.json', {}));
  const merged = normalizeAntiBan({
    ...base,
    minDelaySec: req.body.minDelaySec !== undefined ? req.body.minDelaySec : base.minDelaySec,
    maxDelaySec: req.body.maxDelaySec !== undefined ? req.body.maxDelaySec : base.maxDelaySec
  });
  run.delayOverride = merged;
  run.minDelaySec = merged.minDelaySec;
  run.maxDelaySec = merged.maxDelaySec;
  const settings = readJson('settings.json', {});
  settings.antiBan = merged;
  writeJson('settings.json', settings);
  res.json(publicRun(run));
});

// Pause / resume / stop a running send. A stop never waits out a
// long delay first — the loop checks between every message and inside
// every wait, and returns the results gathered so far.
app.post('/api/runs/:id/pause', (req, res) => {
  const run = liveRuns.get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Send run not found' });
  if (run.status !== 'running') return res.status(400).json({ error: 'This send is not running' });
  run.paused = true;
  run.nextAt = null;
  run.nextKind = 'paused';
  res.json(publicRun(run));
});
app.post('/api/runs/:id/resume', (req, res) => {
  const run = liveRuns.get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Send run not found' });
  if (run.status !== 'running') return res.status(400).json({ error: 'This send is not running' });
  run.paused = false;
  res.json(publicRun(run));
});
app.post('/api/runs/:id/stop', (req, res) => {
  const run = liveRuns.get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Send run not found' });
  if (run.status !== 'running') return res.status(400).json({ error: 'This send is not running' });
  run.stopRequested = true;
  run.paused = false;
  res.json(publicRun(run));
});

app.post('/api/command', (req, res) => {
  res.json(parseCommand(req.body.text || ''));
});

app.post('/api/group-link/inspect', async (req, res) => {
  try { res.json(await inspectGroupLink(manager, activeProfileId(req), req.body.link)); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/contact-series/preview', (req, res) => {
  try { res.json(generateNumberSeries(req.body.from, req.body.to, req.body.limit)); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/group-add-jobs', async (req, res) => {
  try {
    if (!req.body.consentConfirmed) throw new Error('Confirm consent: only add numbers that have agreed to join the group');
    const groupId = req.body.groupId;
    if (!groupId) throw new Error('Select a group');
    let numbers = [...new Set([...(req.body.numbers || []), ...extractPhonesFromText(req.body.numbersText || '')])];
    if (req.body.seriesFrom && req.body.seriesTo) {
      const series = generateNumberSeries(req.body.seriesFrom, req.body.seriesTo, 5000);
      numbers = [...new Set([...numbers, ...series.numbers])];
    }
    if (!numbers.length) throw new Error('Enter numbers to add, or enter a series');
    const job = {
      id: `add-job-${Date.now()}`,
      enabled: true,
      profileId: activeProfileId(req),
      groupId,
      remaining: numbers.slice(0, 5000),
      total: numbers.slice(0, 5000).length,
      batchSize: Math.max(1, Math.min(Number(req.body.batchSize) || 5, 10)),
      intervalMinutes: Math.max(5, Number(req.body.intervalMinutes) || 30),
      ...normalizeAddDelays(req.body),
      inviteOnFail: req.body.inviteOnFail !== false,
      lastBatchSummary: null,
      results: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    saveAddJob(job);
    startAddJob(job);
    if (req.body.runFirstBatchNow) await runAddBatch(job);
    res.json(job);
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/group-add-jobs/:id/stop', (req, res) => {
  const jobs = readJson('add-jobs.json', []);
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: 'Add job not found' });
  job.enabled = false;
  job.updatedAt = new Date().toISOString();
  writeJson('add-jobs.json', jobs);
  stopAddJob(job.id);
  res.json({ ok: true, job });
});

app.post('/api/group-add-jobs/:id/start', (req, res) => {
  const jobs = readJson('add-jobs.json', []);
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) return res.status(404).json({ error: 'Add job not found' });
  job.enabled = true;
  job.updatedAt = new Date().toISOString();
  writeJson('add-jobs.json', jobs);
  startAddJob(job);
  res.json({ ok: true, job });
});

app.post('/api/schedules', (req, res) => {
  const schedules = readJson('schedules.json', []);
  const schedule = {
    id: `schedule-${Date.now()}`,
    enabled: true,
    startAt: req.body.startAt || null,
    intervalMinutes: Number(req.body.intervalMinutes),
    payload: {
      profileId: activeProfileId(req),
      message: req.body.message,
      groupIds: req.body.groupIds || [],
      numbers: [...new Set([...(req.body.numbers || []), ...extractPhonesFromText(req.body.numbersText || '')])],
      senderIds: [...new Set([
        ...(req.body.senderIds || []),
        ...extractSenderIdsFromText(req.body.senderIdsText || ''),
        ...extractSenderIdsFromText(req.body.numbersText || '')
      ])].map(normalizeSenderId).filter(Boolean),
      dryRun: Boolean(req.body.dryRun),
      delayMs: req.body.delayMs,
      randomDelayMs: req.body.randomDelayMs,
      maxRecipients: req.body.maxRecipients,
      antiBan: req.body.antiBan ? normalizeAntiBan(req.body.antiBan) : undefined,
      variants: req.body.variants,
      variantCount: req.body.variantCount,
      mediaId: req.body.mediaId || null,
      greetingEnabled: req.body.greetingEnabled !== false,
      footerEnabled: req.body.footerEnabled === true
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  schedules.push(schedule);
  writeJson('schedules.json', schedules);
  startSchedule(schedule);
  res.json(schedule);
});

app.post('/api/schedules/:id/stop', (req, res) => {
  const schedules = readJson('schedules.json', []);
  const schedule = schedules.find((s) => s.id === req.params.id);
  if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
  schedule.enabled = false;
  schedule.updatedAt = new Date().toISOString();
  writeJson('schedules.json', schedules);
  stopSchedule(req.params.id);
  res.json({ ok: true, schedule });
});

app.post('/api/schedules/:id/start', (req, res) => {
  const schedules = readJson('schedules.json', []);
  const schedule = schedules.find((s) => s.id === req.params.id);
  if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
  schedule.enabled = true;
  schedule.updatedAt = new Date().toISOString();
  writeJson('schedules.json', schedules);
  startSchedule(schedule);
  res.json({ ok: true, schedule });
});

app.delete('/api/schedules/:id', (req, res) => {
  stopSchedule(req.params.id);
  const schedules = readJson('schedules.json', []).filter((s) => s.id !== req.params.id);
  writeJson('schedules.json', schedules);
  res.json({ ok: true });
});

const port = process.env.PORT || 3000;
if (require.main === module) {
  // Restore previously-linked WhatsApp sessions on (re)start, then keep
  // them alive: a 60s keepalive probes each connected client and the
  // manager auto-reconnects transient drops with backoff. A forced
  // logout / auth failure is never faked as connected — it surfaces as
  // "relink needed" (QR / pairing code) in /api/state.
  manager.autoStartSavedProfiles().catch(() => {});
  manager.startKeepalive();
  for (const schedule of readJson('schedules.json', [])) {
    if (schedule.enabled !== false) startSchedule(schedule);
  }
  for (const job of readJson('add-jobs.json', [])) {
    if (job.enabled) startAddJob(job);
  }
  app.listen(port, '0.0.0.0', () => console.log(`WhatsApp Agent Sender running on port ${port}`));
}

module.exports = app;
