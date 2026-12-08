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
const { licenseStore, publicLicense, sha256 } = require('./src/licenses');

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


// --- License keys + admin panel auth ---
// Admin panel lives on admin.<sender-domain>. Admin generates keys with
// validity days + WhatsApp account limit. Login devices are unlimited;
// only WhatsApp accounts/profiles per key are limited. Deleting,
// revoking or regenerating a key deletes all its login sessions, so
// every browser using that key is logged out on the next request.
const LICENSE_COOKIE = 'wa_license_session';
const ADMIN_COOKIE = 'wa_admin_session';
const loginAttempts = new Map();

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function isLocalHost(req) {
  return ['localhost', '127.0.0.1', '::1'].includes(String(req.hostname || '').toLowerCase());
}

function isAdminHost(req) {
  const host = String(req.hostname || '').toLowerCase();
  return host.startsWith('admin.') || (process.env.ADMIN_HOST && host === process.env.ADMIN_HOST.toLowerCase());
}

function cookieDomain(req) {
  const host = String(req.hostname || '').toLowerCase();
  if (host.startsWith('admin.')) return `.${host.slice('admin.'.length)}`;
  if (host === 'whatsapp.softwarehub.tech') return '.whatsapp.softwarehub.tech';
  return null;
}

function setAuthCookie(req, res, name, token, maxAgeSec, shareSubdomains = false) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [`${name}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (secure) parts.push('Secure');
  const domain = shareSubdomains ? cookieDomain(req) : null;
  if (domain) parts.push(`Domain=${domain}`);
  res.append('Set-Cookie', parts.join('; '));
}

function clearAuthCookie(req, res, name, shareSubdomains = false) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  const domain = shareSubdomains ? cookieDomain(req) : null;
  if (domain) parts.push(`Domain=${domain}`);
  res.append('Set-Cookie', parts.join('; '));
}

function adminAuthRecord() {
  return readJson('admin-auth.json', {});
}
function adminPasswordFingerprint() {
  const record = adminAuthRecord();
  if (record.passwordHash) return record.passwordHash;
  return process.env.ADMIN_PASSWORD ? sha256(process.env.ADMIN_PASSWORD) : null;
}

function authRequired() {
  if (process.env.LICENSE_AUTH_REQUIRED === 'false') return false;
  if (process.env.LICENSE_AUTH_REQUIRED === 'true') return true;
  return Boolean(adminPasswordFingerprint() || licenseStore.listLicenses().length);
}

function rateLimitLogin(req, res, scope) {
  const key = `${scope}:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
  const now = Date.now();
  const recent = (loginAttempts.get(key) || []).filter((at) => now - at < 15 * 60 * 1000);
  if (recent.length >= 10) {
    res.status(429).json({ error: 'Too many login attempts. Try again after 15 minutes.' });
    return false;
  }
  recent.push(now);
  loginAttempts.set(key, recent);
  return true;
}

function clearLoginAttempts(req, scope) {
  loginAttempts.delete(`${scope}:${req.ip || req.socket?.remoteAddress || 'unknown'}`);
}

function getAuth(req) {
  const cookies = parseCookies(req);
  const fingerprint = adminPasswordFingerprint();
  if (fingerprint && licenseStore.validateAdminSession(cookies[ADMIN_COOKIE], fingerprint)) {
    return { type: 'admin', isAdmin: true, licenseId: null, license: null };
  }
  const sessionAuth = licenseStore.validateSession(cookies[LICENSE_COOKIE]);
  if (sessionAuth) {
    return { type: 'license', isAdmin: false, licenseId: sessionAuth.license.id, license: sessionAuth.license };
  }
  const headerKey = req.headers['x-license-key'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (headerKey) {
    const result = licenseStore.validateKey(headerKey, { activate: true });
    if (result.ok) return { type: 'license', isAdmin: false, licenseId: result.license.id, license: result.license };
  }
  if (!authRequired()) return { type: 'owner', isAdmin: true, licenseId: null, license: null };
  return null;
}

function authLicenseId(req) {
  return req.auth?.licenseId || null;
}

function profileById(id) {
  return (manager.profiles().profiles || []).find((profile) => profile.id === id) || null;
}

function ownedProfile(req, id) {
  const profile = profileById(id);
  if (!profile || (profile.licenseId || null) !== authLicenseId(req)) return null;
  return profile;
}

function usedWhatsAppAccounts(licenseId) {
  return (manager.profiles().profiles || []).filter((profile) => (profile.licenseId || null) === (licenseId || null)).length;
}

function publicAuth(req) {
  if (!req.auth) return null;
  if (req.auth.isAdmin) return { type: 'admin', label: 'Admin / Owner', maxWhatsAppAccounts: null, usedWhatsAppAccounts: usedWhatsAppAccounts(null), expiresAt: null };
  return {
    type: 'license',
    ...publicLicense(req.auth.license),
    usedWhatsAppAccounts: usedWhatsAppAccounts(req.auth.licenseId)
  };
}

function requireAdmin(req, res, next) {
  if (!req.auth?.isAdmin) return res.status(403).json({ error: 'Admin access required' });
  return next();
}

function settingsForLicense(licenseId) {
  const globalSettings = readJson('settings.json', {});
  if (!licenseId) return globalSettings;
  const licenseSettings = licenseStore.getLicenseSettings(licenseId);
  return { ...globalSettings, ...licenseSettings, proxies: undefined, webhookUrl: undefined };
}

function antiBanForLicense(licenseId) {
  return getAntiBan(settingsForLicense(licenseId));
}

async function stopLicenseWork(licenseId, reason) {
  const profileIds = new Set((manager.profiles().profiles || [])
    .filter((profile) => (profile.licenseId || null) === licenseId)
    .map((profile) => profile.id));
  const schedules = readJson('schedules.json', []);
  let schedulesChanged = false;
  for (const schedule of schedules) {
    if (schedule.licenseId === licenseId || profileIds.has(schedule.payload?.profileId)) {
      schedule.enabled = false;
      schedule.updatedAt = new Date().toISOString();
      stopSchedule(schedule.id);
      schedulesChanged = true;
    }
  }
  if (schedulesChanged) writeJson('schedules.json', schedules);
  const jobs = readJson('add-jobs.json', []);
  let jobsChanged = false;
  for (const job of jobs) {
    if (job.licenseId === licenseId || profileIds.has(job.profileId)) {
      job.enabled = false;
      job.updatedAt = new Date().toISOString();
      stopAddJob(job.id);
      jobsChanged = true;
    }
  }
  if (jobsChanged) writeJson('add-jobs.json', jobs);
  for (const run of liveRuns.values()) {
    if (run.licenseId === licenseId || profileIds.has(run.profileId)) {
      run.stopRequested = true;
      run.paused = false;
    }
  }
  for (const profileId of profileIds) {
    await manager.stopProfileClient(profileId, reason).catch(() => {});
  }
}

app.use(express.json({ limit: '2mb' }));
app.get('/', (req, res, next) => {
  if (isAdminHost(req)) return res.sendFile(path.join(__dirname, 'public', 'admin.html'));
  return next();
});
app.get('/admin', (req, res) => {
  if (isAdminHost(req) || isLocalHost(req)) return res.sendFile(path.join(__dirname, 'public', 'admin.html'));
  return res.status(404).send('Not found');
});
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (/\.(html|js|css|webmanifest)$/.test(filePath) || filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

function activeProfileId(req) {
  const requested = req.body?.profileId || req.query?.profileId;
  if (requested) return ownedProfile(req, requested)?.id || null;
  return manager.activeProfileIdForLicense(authLicenseId(req));
}

// Settings as sent to the UI: proxy passwords are stripped, so a state
// dump / Raw Status view never leaks them.
function publicSettings(req) {
  const settings = settingsForLicense(authLicenseId(req));
  if (!req.auth?.isAdmin) {
    const { proxies: _proxies, webhookUrl: _webhookUrl, ...safeSettings } = settings;
    return { ...safeSettings, antiBan: getAntiBan(settings), proxies: [] };
  }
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

async function runSend({ profileId, licenseId = undefined, message, groupIds = [], numbers = [], senderIds = [], dryRun = false, delayMs = 0, randomDelayMs = 0, maxRecipients = 0, antiBan: antiBanOverride, variants = null, variantCount = 0, mediaId = null, greetingEnabled = true, footerEnabled = false }) {
  if (!profileId) throw new Error('Profile required');
  if (!message) throw new Error('Message required');
  const profile = profileById(profileId);
  if (!profile) throw new Error('Profile not found');
  const ownerLicenseId = licenseId === undefined ? (profile.licenseId || null) : (licenseId || null);
  if ((profile.licenseId || null) !== ownerLicenseId) throw new Error('Profile not found');
  if (ownerLicenseId && !licenseStore.isLicenseActive(ownerLicenseId)) {
    throw new Error('License key is expired, revoked or deleted');
  }
  const recipients = [
    ...groupIds.map((id) => ({ type: 'group', id, label: id })),
    ...numbers.map((number) => ({ type: 'number', id: number, label: number })),
    // Chat IDs (@lid) go through the exact same send pipeline as
    // numbers — variants, anti-ban delays, batch breaks, typing
    // simulation, daily limit and the Live Delay Timer all apply.
    ...senderIds.map((id) => ({ type: 'lid', id, label: id }))
  ];
  if (!recipients.length) throw new Error('No recipients selected');
  const antiBan = antiBanOverride ? normalizeAntiBan(antiBanOverride) : antiBanForLicense(ownerLicenseId);
  // Bulk variants: generate N different wordings server-side when asked
  // (variantCount > 0) and no explicit variant list was supplied.
  const variantList = Array.isArray(variants) && variants.length
    ? variants
    : (Number(variantCount) > 0 ? generateVariants(message, variantCount, { greeting: greetingEnabled !== false, footer: footerEnabled === true }).variants : null);
  // Media attachment: the message text is sent as its caption.
  const messageMedia = mediaId ? mediaToMessageMedia(mediaId, ownerLicenseId) : null;
  if (mediaId && !messageMedia) throw new Error('Attached file is no longer available — attach it again');
  const media = messageMedia ? { messageMedia } : null;
  // Opt-out list: these people are never messaged, in any run.
  const optOuts = listOptOuts(ownerLicenseId);
  const client = dryRun ? manager.getClient(profileId) : await manager.ensureReady(profileId);
  // Live Delay Timer: register this run so the dashboard can show the
  // countdown and the user can change the delay while it is running.
  // The delay is re-read before every message (see src/sender.js), so a
  // mid-run change applies to the messages not sent yet.
  const run = {
    id: `run-${Date.now()}-${Math.floor(Math.random() * 10000)}`, kind: 'send', profileId, licenseId: ownerLicenseId,
    status: 'running', sent: 0, failed: 0, uncertain: 0, total: recipients.length, nextAt: null, nextKind: null,
    minDelaySec: antiBan.minDelaySec, maxDelaySec: antiBan.maxDelaySec,
    delayOverride: null, paused: false, stopRequested: false,
    startedAt: new Date().toISOString(), finishedAt: null
  };
  liveRuns.set(run.id, run);
  pruneLiveRuns();
  const readAntiBan = () => run.delayOverride || antiBanForLicense(ownerLicenseId);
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
      const scheduleLicenseId = schedule.licenseId || profileById(schedule.payload?.profileId)?.licenseId || null;
      if (scheduleLicenseId && !licenseStore.isLicenseActive(scheduleLicenseId)) {
        schedule.enabled = false;
        const schedules = readJson('schedules.json', []);
        const saved = schedules.find((item) => item.id === schedule.id);
        if (saved) { saved.enabled = false; saved.updatedAt = new Date().toISOString(); writeJson('schedules.json', schedules); }
        stopSchedule(schedule.id);
        return;
      }
      const { results } = await runSend({ ...schedule.payload, licenseId: scheduleLicenseId });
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
  const jobLicenseId = job.licenseId || profileById(job.profileId)?.licenseId || null;
  if (jobLicenseId && !licenseStore.isLicenseActive(jobLicenseId)) {
    job.enabled = false;
    job.lastError = 'License key is expired, revoked or deleted';
    job.updatedAt = new Date().toISOString();
    saveAddJob(job);
    stopAddJob(job.id);
    return;
  }
  const batch = job.remaining.slice(0, job.batchSize);
  try {
    const { group, results } = await addParticipantsBatch(manager, job.profileId, job.groupId, batch, { delayMs: job.delayMs, batchDelayMs: job.batchDelayMs, inviteOnFail: job.inviteOnFail !== false, antiBan: antiBanForLicense(jobLicenseId) });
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


// --- License login (main sender site) ---
app.post('/api/license/login', (req, res) => {
  if (!rateLimitLogin(req, res, 'license')) return;
  const result = licenseStore.validateKey(req.body?.key, { activate: true });
  if (!result.ok) return res.status(401).json({ error: result.error });
  clearLoginAttempts(req, 'license');
  const token = licenseStore.createSession(result.license.id);
  const maxAgeSec = result.license.expiresAt
    ? Math.max(60, Math.min(30 * 24 * 60 * 60, Math.floor((new Date(result.license.expiresAt).getTime() - Date.now()) / 1000)))
    : 30 * 24 * 60 * 60;
  setAuthCookie(req, res, LICENSE_COOKIE, token, maxAgeSec);
  req.auth = { type: 'license', isAdmin: false, licenseId: result.license.id, license: result.license };
  return res.json({ ok: true, auth: publicAuth(req) });
});

app.post('/api/license/logout', (req, res) => {
  const cookies = parseCookies(req);
  licenseStore.deleteSession(cookies[LICENSE_COOKIE]);
  clearAuthCookie(req, res, LICENSE_COOKIE);
  res.json({ ok: true });
});

app.get('/api/license/me', (req, res) => {
  req.auth = getAuth(req);
  if (!req.auth) return res.status(401).json({ error: 'License key required' });
  return res.json({ auth: publicAuth(req), authRequired: authRequired() });
});

// --- Admin login + key management (admin subdomain) ---
function requireAdminHost(req, res, next) {
  if (!isAdminHost(req) && !isLocalHost(req)) return res.status(404).json({ error: 'Not found' });
  return next();
}

app.post('/api/admin/reset-password', requireAdminHost, (req, res) => {
  const record = adminAuthRecord();
  const token = String(req.body?.token || '');
  const password = String(req.body?.password || '');
  if (!record.resetTokenHash || !record.resetExpiresAt || Date.now() > Date.parse(record.resetExpiresAt) || sha256(token) !== record.resetTokenHash) {
    return res.status(401).json({ error: 'Reset link is invalid or expired' });
  }
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  writeJson('admin-auth.json', { passwordHash: sha256(password), updatedAt: new Date().toISOString() });
  return res.json({ ok: true });
});

app.post('/api/admin/login', requireAdminHost, (req, res) => {
  if (!adminPasswordFingerprint()) {
    return res.status(503).json({ error: 'Admin password is not set on the server. Set ADMIN_PASSWORD and restart the app.' });
  }
  if (!rateLimitLogin(req, res, 'admin')) return;
  if (sha256(req.body?.password || '') !== adminPasswordFingerprint()) {
    return res.status(401).json({ error: 'Wrong admin password' });
  }
  clearLoginAttempts(req, 'admin');
  const token = licenseStore.createAdminSession(adminPasswordFingerprint());
  setAuthCookie(req, res, ADMIN_COOKIE, token, 12 * 60 * 60, true);
  return res.json({ ok: true });
});

app.post('/api/admin/logout', requireAdminHost, (req, res) => {
  const cookies = parseCookies(req);
  licenseStore.deleteAdminSession(cookies[ADMIN_COOKIE]);
  clearAuthCookie(req, res, ADMIN_COOKIE, true);
  res.json({ ok: true });
});

app.get('/api/admin/me', requireAdminHost, (req, res) => {
  req.auth = getAuth(req);
  if (!req.auth?.isAdmin || req.auth.type !== 'admin') {
    return res.status(401).json({ error: 'Admin login required', adminConfigured: Boolean(adminPasswordFingerprint()) });
  }
  return res.json({ ok: true, adminConfigured: true });
});

function requireAdminSession(req, res, next) {
  req.auth = getAuth(req);
  if (!req.auth?.isAdmin || req.auth.type !== 'admin') return res.status(401).json({ error: 'Admin login required' });
  return next();
}

app.get('/api/admin/licenses', requireAdminHost, requireAdminSession, (req, res) => {
  const licenses = licenseStore.listLicenses().map((license) => ({
    ...license,
    usedWhatsAppAccounts: usedWhatsAppAccounts(license.id)
  }));
  res.json({ licenses });
});

app.post('/api/admin/licenses', requireAdminHost, requireAdminSession, (req, res) => {
  try {
    const created = licenseStore.createLicense(req.body || {});
    res.json({ ...created, license: { ...created.license, usedWhatsAppAccounts: 0, activeLoginSessions: 0 } });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/admin/licenses/:id/regenerate', requireAdminHost, requireAdminSession, async (req, res) => {
  const result = licenseStore.regenerateLicenseKey(req.params.id);
  if (!result) return res.status(404).json({ error: 'License not found' });
  await stopLicenseWork(req.params.id, 'License key changed by admin');
  return res.json(result);
});

app.post('/api/admin/licenses/:id/revoke', requireAdminHost, requireAdminSession, async (req, res) => {
  const result = licenseStore.revokeLicense(req.params.id);
  if (!result) return res.status(404).json({ error: 'License not found' });
  await stopLicenseWork(req.params.id, 'License key revoked by admin');
  return res.json(result);
});

app.post('/api/admin/licenses/:id/reactivate', requireAdminHost, requireAdminSession, (req, res) => {
  const license = licenseStore.reactivateLicense(req.params.id);
  if (!license) return res.status(404).json({ error: 'License not found' });
  return res.json({ license });
});

app.post('/api/admin/licenses/:id/extend', requireAdminHost, requireAdminSession, (req, res) => {
  try {
    const license = licenseStore.updateLicense(req.params.id, { extendDays: req.body?.days, reactivate: req.body?.reactivate === true });
    if (!license) return res.status(404).json({ error: 'License not found' });
    return res.json({ license });
  } catch (error) { return res.status(400).json({ error: error.message }); }
});

app.post('/api/admin/licenses/:id/update', requireAdminHost, requireAdminSession, (req, res) => {
  try {
    const license = licenseStore.updateLicense(req.params.id, req.body || {});
    if (!license) return res.status(404).json({ error: 'License not found' });
    return res.json({ license: { ...license, usedWhatsAppAccounts: usedWhatsAppAccounts(license.id) } });
  } catch (error) { return res.status(400).json({ error: error.message }); }
});


app.get('/api/admin/profiles', requireAdminHost, requireAdminSession, async (req, res) => {
  await manager.syncAllStates().catch(() => {});
  const licensesById = new Map(licenseStore.listLicenses().map((license) => [license.id, license]));
  const profiles = (manager.profiles().profiles || []).map((profile) => {
    const state = manager.getProfileState(profile.id);
    const license = profile.licenseId ? licensesById.get(profile.licenseId) : null;
    return {
      id: profile.id,
      name: profile.name,
      phone: profile.phone || state.info?.phone || '',
      licenseId: profile.licenseId || null,
      licenseLabel: license?.label || null,
      status: state.status,
      connected: Boolean(state.connected),
      needsRelink: Boolean(state.needsRelink),
      createdAt: profile.createdAt || null
    };
  });
  res.json({ profiles });
});

app.post('/api/admin/licenses/:id/assign-profile', requireAdminHost, requireAdminSession, (req, res) => {
  const license = licenseStore.getLicense(req.params.id);
  if (!license) return res.status(404).json({ error: 'License not found' });
  const profile = profileById(req.body?.profileId);
  if (!profile) return res.status(404).json({ error: 'WhatsApp account not found' });
  if ((profile.licenseId || null) !== license.id && usedWhatsAppAccounts(license.id) >= license.maxWhatsAppAccounts) {
    return res.status(400).json({ error: `WhatsApp account limit reached (${usedWhatsAppAccounts(license.id)}/${license.maxWhatsAppAccounts}). Increase the key limit first.` });
  }
  try {
    const result = manager.assignProfileToLicense(profile.id, license.id);
    return res.json({ ok: true, profile: result.profile, previousLicenseId: result.previousLicenseId, licenseId: result.licenseId });
  } catch (error) { return res.status(400).json({ error: error.message }); }
});

app.post('/api/admin/profiles/:id/unassign', requireAdminHost, requireAdminSession, (req, res) => {
  try {
    const result = manager.assignProfileToLicense(req.params.id, null);
    return res.json({ ok: true, profile: result.profile, previousLicenseId: result.previousLicenseId, licenseId: null });
  } catch (error) { return res.status(404).json({ error: error.message }); }
});

app.delete('/api/admin/licenses/:id', requireAdminHost, requireAdminSession, async (req, res) => {
  const result = licenseStore.deleteLicense(req.params.id);
  if (!result) return res.status(404).json({ error: 'License not found' });
  await stopLicenseWork(req.params.id, 'License key deleted by admin');
  return res.json(result);
});

// Every other API route needs an admin session, a valid license session,
// or a valid X-License-Key header. Version/OpenAPI stay public.
app.use('/api', (req, res, next) => {
  if (req.path === '/version' || req.path === '/openapi.json') return next();
  req.auth = getAuth(req);
  if (!req.auth) return res.status(401).json({ error: 'License key required' });
  return next();
});

app.get('/api/state', async (req, res) => {
  await manager.syncAllStates().catch(() => {});
  const licenseId = authLicenseId(req);
  const ownedProfileIds = new Set(manager.profilesForLicense(licenseId).map((profile) => profile.id));
  const belongsToAuth = (item, profileId) => (item?.licenseId || null) === licenseId || ownedProfileIds.has(profileId);
  res.json({
    ...manager.publicState({ licenseId }),
    auth: publicAuth(req),
    schedules: readJson('schedules.json', []).filter((schedule) => belongsToAuth(schedule, schedule.payload?.profileId)),
    addJobs: readJson('add-jobs.json', []).filter((job) => belongsToAuth(job, job.profileId)),
    templates: readJson('templates.json', []).filter((template) => (template.licenseId || null) === licenseId),
    savedLists: readJson('saved-lists.json', []).filter((list) => (list.licenseId || null) === licenseId),
    settings: publicSettings(req),
    proxies: req.auth?.isAdmin ? sanitizeProxies(readProxies()) : [],
    autoReplies: readJson('auto-replies.json', []).filter((rule) => (rule.licenseId || null) === licenseId),
    logs: readJson('logs.json', []).filter((log) => belongsToAuth(log, log.profileId)).slice(-200)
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
  const template = { id: `template-${Date.now()}`, licenseId: authLicenseId(req), name: req.body.name || 'Template', message: req.body.message || '', createdAt: new Date().toISOString() };
  if (!template.message) return res.status(400).json({ error: 'Enter a template message' });
  templates.push(template); writeJson('templates.json', templates); res.json(template);
});
app.delete('/api/templates/:id', (req, res) => {
  writeJson('templates.json', readJson('templates.json', []).filter((t) => !(t.id === req.params.id && (t.licenseId || null) === authLicenseId(req)))); res.json({ ok: true });
});

app.post('/api/saved-lists', (req, res) => {
  const lists = readJson('saved-lists.json', []);
  const list = { id: `list-${Date.now()}`, licenseId: authLicenseId(req), name: req.body.name || 'Saved list', groupIds: req.body.groupIds || [], numbers: [...new Set([...(req.body.numbers || []), ...extractPhonesFromText(req.body.numbersText || '')])], createdAt: new Date().toISOString() };
  lists.push(list); writeJson('saved-lists.json', lists); res.json(list);
});
app.delete('/api/saved-lists/:id', (req, res) => {
  writeJson('saved-lists.json', readJson('saved-lists.json', []).filter((l) => !(l.id === req.params.id && (l.licenseId || null) === authLicenseId(req)))); res.json({ ok: true });
});

app.post('/api/settings', (req, res) => {
  // Proxies are managed only via /api/proxies: a settings save carrying
  // the sanitised (password-stripped) proxy list must never overwrite
  // the stored passwords.
  const { proxies: _ignored, webhookUrl, ...body } = req.body || {};
  if (body.antiBan) body.antiBan = normalizeAntiBan(body.antiBan);
  if (!req.auth?.isAdmin) {
    const allowed = {};
    for (const key of ['antiBan', 'autoReplyEnabled', 'speed', 'retry', 'after', 'order', 'language', 'theme', 'appName', 'deliveryReports', 'autoCleanLogs']) {
      if (body[key] !== undefined) allowed[key] = body[key];
    }
    const saved = licenseStore.saveLicenseSettings(authLicenseId(req), allowed);
    return res.json({ ...settingsForLicense(authLicenseId(req)), ...saved, antiBan: antiBanForLicense(authLicenseId(req)) });
  }
  const settings = { ...readJson('settings.json', {}), ...body, updatedAt: new Date().toISOString() };
  if (webhookUrl !== undefined) settings.webhookUrl = webhookUrl;
  writeJson('settings.json', settings); return res.json(settings);
});

// --- Residential proxies (paid third-party service, not included) ---
// Passwords are stored in data/settings.json and never returned: every
// response goes through sanitizeProxy(). A proxy only takes effect on
// the next profile start / reconnect.
app.get('/api/proxies', requireAdmin, (req, res) => {
  res.json(sanitizeProxies(readProxies()));
});

app.post('/api/proxies', requireAdmin, (req, res) => {
  try {
    const proxy = validateProxyInput(req.body || {});
    const proxies = readProxies();
    proxies.push(proxy);
    writeProxies(proxies);
    res.json(sanitizeProxy(proxy));
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.delete('/api/proxies/:id', requireAdmin, (req, res) => {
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

app.post('/api/proxies/:id/test', requireAdmin, async (req, res) => {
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

app.post('/api/profiles/:id/proxy', requireAdmin, (req, res) => {
  try {
    const profile = manager.setProfileProxy(req.params.id, req.body.proxyId || null);
    res.json(profile);
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/auto-replies', (req, res) => {
  const rules = readJson('auto-replies.json', []);
  const rule = { id: `auto-${Date.now()}`, licenseId: authLicenseId(req), keyword: req.body.keyword || '', reply: req.body.reply || '', enabled: req.body.enabled !== false };
  if (!rule.keyword || !rule.reply) return res.status(400).json({ error: 'Enter a keyword and a reply' });
  rules.push(rule); writeJson('auto-replies.json', rules); res.json(rule);
});
app.post('/api/auto-replies/:id/toggle', (req, res) => {
  const rules = readJson('auto-replies.json', []); const rule = rules.find((r) => r.id === req.params.id && (r.licenseId || null) === authLicenseId(req));
  if (!rule) return res.status(404).json({ error: 'Rule not found' });
  rule.enabled = !rule.enabled; writeJson('auto-replies.json', rules); res.json(rule);
});
app.delete('/api/auto-replies/:id', (req, res) => {
  writeJson('auto-replies.json', readJson('auto-replies.json', []).filter((r) => !(r.id === req.params.id && (r.licenseId || null) === authLicenseId(req)))); res.json({ ok: true });
});

app.post('/api/webhook/test', requireAdmin, async (req, res) => {
  try {
    const url = new URL(req.body.url || readJson('settings.json', {}).webhookUrl || '');
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Webhook URL must start with http:// or https://');
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'test', at: new Date().toISOString(), source: 'whatsapp-agent-sender' }) });
    res.json({ ok: response.ok, status: response.status });
  } catch (error) { res.status(400).json({ error: error.message }); }
});

app.get('/api/export/logs.csv', (req, res) => {
  const ownedProfileIds = new Set(manager.profilesForLicense(authLicenseId(req)).map((profile) => profile.id));
  const logs = readJson('logs.json', []).filter((log) => (log.licenseId || null) === authLicenseId(req) || ownedProfileIds.has(log.profileId));
  const rows = [['at', 'type', 'profileId', 'label', 'chatId', 'status', 'reason'], ...logs.map((l) => [l.at || '', l.type || '', l.profileId || '', l.label || '', l.chatId || '', l.status || '', l.reason || ''])];
  const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', 'attachment; filename="whatsapp-logs.csv"'); res.send(csv);
});
app.post('/api/data/clear-logs', (req, res) => {
  const ownedProfileIds = new Set(manager.profilesForLicense(authLicenseId(req)).map((profile) => profile.id));
  writeJson('logs.json', readJson('logs.json', []).filter((log) => !((log.licenseId || null) === authLicenseId(req) || ownedProfileIds.has(log.profileId))));
  res.json({ ok: true });
});
app.delete('/api/group-add-jobs/:id', (req, res) => {
  const jobs = readJson('add-jobs.json', []);
  const job = jobs.find((j) => j.id === req.params.id && ((j.licenseId || null) === authLicenseId(req) || ownedProfile(req, j.profileId)));
  if (!job) return res.status(404).json({ error: 'Add job not found' });
  stopAddJob(req.params.id);
  writeJson('add-jobs.json', jobs.filter((j) => j.id !== req.params.id));
  return res.json({ ok: true });
});

app.post('/api/profiles', (req, res) => {
  try {
    const maxAccounts = req.auth?.isAdmin ? null : req.auth.license.maxWhatsAppAccounts;
    const profile = manager.createProfile(req.body.name, req.body.phone, authLicenseId(req), maxAccounts);
    // Pre-warm Chromium/WhatsApp Web immediately so the QR is ready
    // (or nearly ready) by the time the user taps QR Connect.
    if (process.env.NODE_ENV !== 'test') manager.startProfile(profile.id, { connectMode: 'qr' }).catch(() => {});
    return res.json(profile);
  } catch (error) { return res.status(400).json({ error: error.message }); }
});

// Full detail for one profile (Accounts page "View" button): status,
// phone, proxy, fingerprint, sent-today/total counts, last seen.
app.get('/api/profiles/:id', (req, res) => {
  const profile = ownedProfile(req, req.params.id);
  if (!profile) return res.status(404).json({ error: 'Profile not found' });
  const state = manager.getProfileState ? manager.getProfileState(req.params.id) : {};
  const logs = readJson('logs.json', []);
  const sentTotal = logs.filter((l) => l.type === 'send' && l.status === 'sent' && l.profileId === req.params.id).length;
  res.json({ ...profile, ...state, sentToday: sentTodayCount(req.params.id), sentTotal, isActive: manager.activeProfileIdForLicense(authLicenseId(req)) === req.params.id });
});

app.post('/api/active-profile', (req, res) => {
  try { res.json(manager.setActiveProfile(req.body.id, authLicenseId(req))); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/profiles/:id/start', async (req, res) => {
  if (!ownedProfile(req, req.params.id)) return res.status(404).json({ error: 'Profile not found' });
  try { return res.json(await manager.startProfile(req.params.id, { connectMode: 'qr' })); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/profiles/:id/pairing-code', async (req, res) => {
  if (!ownedProfile(req, req.params.id)) return res.status(404).json({ error: 'Profile not found' });
  try { return res.json({ code: await manager.requestPairingCode(req.params.id, req.body.phone) }); } catch (error) { res.status(400).json({ error: error.message }); }
});

app.post('/api/profiles/:id/logout', async (req, res) => {
  if (!ownedProfile(req, req.params.id)) return res.status(404).json({ error: 'Profile not found' });
  await manager.logoutProfile(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/profiles/:id', async (req, res) => {
  if (!ownedProfile(req, req.params.id)) return res.status(404).json({ error: 'Profile not found' });
  return res.json(await manager.removeProfile(req.params.id));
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
      licenseId: authLicenseId(req),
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
    res.json(saveMedia(req.file.buffer, req.file.originalname, req.file.mimetype, authLicenseId(req)));
  } catch (error) { res.status(400).json({ error: error.message }); }
});

// --- Opt-out list ---
app.get('/api/optouts', (req, res) => { res.json({ optOuts: listOptOuts(authLicenseId(req)) }); });
app.post('/api/optouts', (req, res) => {
  try { res.json(addOptOut(req.body.value, authLicenseId(req))); } catch (error) { res.status(400).json({ error: error.message }); }
});
app.delete('/api/optouts/:value', (req, res) => {
  try { res.json(removeOptOut(decodeURIComponent(req.params.value), authLicenseId(req))); } catch (error) { res.status(400).json({ error: error.message }); }
});

// --- Live Delay Timer ---
// Watch a running bulk send (countdown to the next message) and change
// its delay while it runs. The change applies to the messages not sent
// yet — never to a message already sending — and it is also saved to
// Settings, so the next send keeps the new delay.
app.get('/api/runs', (req, res) => {
  res.json({ runs: [...liveRuns.values()].filter((run) => (run.licenseId || null) === authLicenseId(req)).map(publicRun) });
});

app.post('/api/runs/:id/delay', (req, res) => {
  const run = liveRuns.get(req.params.id);
  if (!run || (run.licenseId || null) !== authLicenseId(req)) return res.status(404).json({ error: 'Send run not found' });
  if (run.status !== 'running') return res.status(400).json({ error: 'This send has already finished — change the delay in Settings for the next send' });
  const base = run.delayOverride || antiBanForLicense(run.licenseId || null);
  const merged = normalizeAntiBan({
    ...base,
    minDelaySec: req.body.minDelaySec !== undefined ? req.body.minDelaySec : base.minDelaySec,
    maxDelaySec: req.body.maxDelaySec !== undefined ? req.body.maxDelaySec : base.maxDelaySec
  });
  run.delayOverride = merged;
  run.minDelaySec = merged.minDelaySec;
  run.maxDelaySec = merged.maxDelaySec;
  if (run.licenseId) {
    licenseStore.saveLicenseSettings(run.licenseId, { antiBan: merged });
  } else {
    const settings = readJson('settings.json', {});
    settings.antiBan = merged;
    writeJson('settings.json', settings);
  }
  res.json(publicRun(run));
});

// Pause / resume / stop a running send. A stop never waits out a
// long delay first — the loop checks between every message and inside
// every wait, and returns the results gathered so far.
app.post('/api/runs/:id/pause', (req, res) => {
  const run = liveRuns.get(req.params.id);
  if (!run || (run.licenseId || null) !== authLicenseId(req)) return res.status(404).json({ error: 'Send run not found' });
  if (run.status !== 'running') return res.status(400).json({ error: 'This send is not running' });
  run.paused = true;
  run.nextAt = null;
  run.nextKind = 'paused';
  res.json(publicRun(run));
});
app.post('/api/runs/:id/resume', (req, res) => {
  const run = liveRuns.get(req.params.id);
  if (!run || (run.licenseId || null) !== authLicenseId(req)) return res.status(404).json({ error: 'Send run not found' });
  if (run.status !== 'running') return res.status(400).json({ error: 'This send is not running' });
  run.paused = false;
  res.json(publicRun(run));
});
app.post('/api/runs/:id/stop', (req, res) => {
  const run = liveRuns.get(req.params.id);
  if (!run || (run.licenseId || null) !== authLicenseId(req)) return res.status(404).json({ error: 'Send run not found' });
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
    const jobProfileId = activeProfileId(req);
    if (!jobProfileId) throw new Error('Profile not found');
    const job = {
      id: `add-job-${Date.now()}`,
      enabled: true,
      licenseId: authLicenseId(req),
      profileId: jobProfileId,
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
  const job = jobs.find((j) => j.id === req.params.id && ((j.licenseId || null) === authLicenseId(req) || ownedProfile(req, j.profileId)));
  if (!job) return res.status(404).json({ error: 'Add job not found' });
  job.enabled = false;
  job.updatedAt = new Date().toISOString();
  writeJson('add-jobs.json', jobs);
  stopAddJob(job.id);
  res.json({ ok: true, job });
});

app.post('/api/group-add-jobs/:id/start', (req, res) => {
  const jobs = readJson('add-jobs.json', []);
  const job = jobs.find((j) => j.id === req.params.id && ((j.licenseId || null) === authLicenseId(req) || ownedProfile(req, j.profileId)));
  if (!job) return res.status(404).json({ error: 'Add job not found' });
  job.enabled = true;
  job.updatedAt = new Date().toISOString();
  writeJson('add-jobs.json', jobs);
  startAddJob(job);
  res.json({ ok: true, job });
});

app.post('/api/schedules', (req, res) => {
  const schedules = readJson('schedules.json', []);
  const scheduleProfileId = activeProfileId(req);
  if (!scheduleProfileId) return res.status(400).json({ error: 'Profile not found' });
  const schedule = {
    id: `schedule-${Date.now()}`,
    licenseId: authLicenseId(req),
    enabled: true,
    startAt: req.body.startAt || null,
    intervalMinutes: Number(req.body.intervalMinutes),
    payload: {
      profileId: scheduleProfileId,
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
  const schedule = schedules.find((s) => s.id === req.params.id && ((s.licenseId || null) === authLicenseId(req) || ownedProfile(req, s.payload?.profileId)));
  if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
  schedule.enabled = false;
  schedule.updatedAt = new Date().toISOString();
  writeJson('schedules.json', schedules);
  stopSchedule(req.params.id);
  res.json({ ok: true, schedule });
});

app.post('/api/schedules/:id/start', (req, res) => {
  const schedules = readJson('schedules.json', []);
  const schedule = schedules.find((s) => s.id === req.params.id && ((s.licenseId || null) === authLicenseId(req) || ownedProfile(req, s.payload?.profileId)));
  if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
  schedule.enabled = true;
  schedule.updatedAt = new Date().toISOString();
  writeJson('schedules.json', schedules);
  startSchedule(schedule);
  res.json({ ok: true, schedule });
});

app.delete('/api/schedules/:id', (req, res) => {
  const schedules = readJson('schedules.json', []);
  const schedule = schedules.find((s) => s.id === req.params.id && ((s.licenseId || null) === authLicenseId(req) || ownedProfile(req, s.payload?.profileId)));
  if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
  stopSchedule(req.params.id);
  writeJson('schedules.json', schedules.filter((s) => s.id !== req.params.id));
  return res.json({ ok: true });
});

const port = process.env.PORT || 3000;
if (require.main === module) {
  // Restore previously-linked WhatsApp sessions on (re)start, then keep
  // them alive: a 60s keepalive probes each connected client and the
  // manager auto-reconnects transient drops with backoff. A forced
  // logout / auth failure is never faked as connected — it surfaces as
  // "relink needed" (QR / pairing code) in /api/state.
  manager.autoStartSavedProfiles({ shouldStartProfile: (profile) => !profile.licenseId || licenseStore.isLicenseActive(profile.licenseId) }).catch(() => {});
  manager.startKeepalive();
  for (const schedule of readJson('schedules.json', [])) {
    if (schedule.enabled !== false) startSchedule(schedule);
  }
  for (const job of readJson('add-jobs.json', [])) {
    if (job.enabled) startAddJob(job);
  }
  setInterval(() => {
    const inactiveLicenseIds = new Set((manager.profiles().profiles || [])
      .map((profile) => profile.licenseId)
      .filter((licenseId) => licenseId && !licenseStore.isLicenseActive(licenseId)));
    for (const licenseId of inactiveLicenseIds) {
      stopLicenseWork(licenseId, 'License key is expired, revoked or deleted').catch(() => {});
    }
  }, 60 * 1000).unref?.();
  app.listen(port, '0.0.0.0', () => console.log(`WhatsApp Agent Sender running on port ${port}`));
}

module.exports = app;
