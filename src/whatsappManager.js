const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');
const { DATA_DIR, readJson, writeJson, appendLog } = require('./store');
const { normalizePhone } = require('./phone');
const { pickProxy, rotateProxy, buildProxyClientOptions, proxyLabel } = require('./proxies');
const { getOrCreateFingerprint, rotateFingerprint, fingerprintLabel } = require('./fingerprints');
const { getAntiBan } = require('./antiBan');

const CONNECTED_STATUSES = new Set(['ready', 'authenticated']);

// Reconnect policy: transient WhatsApp Web drops are retried with backoff,
// capped at 5 minutes, for at most 10 attempts. A forced logout /
// auth failure is NOT transient — it needs a fresh QR / pairing-code relink.
const MAX_RECONNECT_ATTEMPTS = 10;
const RECONNECT_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000];
const KEEPALIVE_INTERVAL_MS = 60_000;

function reconnectDelayMs(attempt) {
  // attempt is 1-based: 1 -> 10s, 2 -> 30s, 3 -> 60s, 4 -> 120s, 5+ -> 300s (cap).
  const index = Math.max(0, Math.min((attempt || 1) - 1, RECONNECT_DELAYS_MS.length - 1));
  return RECONNECT_DELAYS_MS[index];
}

function isTransientDisconnectReason(reason) {
  const text = String(reason || '').toLowerCase();
  if (!text) return true; // unknown drop: retry, do not assume a logout
  // whatsapp-web.js 'disconnected' reasons for a forced logout / unlink.
  if (text.includes('logout') || text.includes('log_out') || text.includes('auth_failure') ||
      text.includes('auth failure') || text.includes('unpaired') || text.includes('unpair')) return false;
  return true;
}

function isRelinkReason(reason) {
  return !isTransientDisconnectReason(reason);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clientInfo(client) {
  if (!client?.info) return null;
  return {
    pushname: client.info.pushname || null,
    wid: client.info.wid?._serialized || client.info.wid || null
  };
}

function chatId(chat) {
  return chat?.id?._serialized || chat?.id || null;
}

function chatName(chat) {
  return chat?.name || chat?.formattedTitle || chat?.groupMetadata?.subject || chatId(chat) || 'Group';
}

function isGroupChat(chat) {
  const id = chatId(chat);
  return Boolean(chat?.isGroup || chat?.id?.server === 'g.us' || String(id || '').endsWith('@g.us'));
}

class WhatsAppManager {
  constructor() {
    this.clients = new Map();
    this.state = new Map();
    this.reconnectTimers = new Map();
    this.keepaliveTimer = null;
  }

  // --- reconnect / keepalive helpers (pure logic is unit-tested) ---

  clearReconnectTimer(id) {
    const timer = this.reconnectTimers.get(id);
    if (timer) { clearTimeout(timer); this.reconnectTimers.delete(id); }
  }

  clearAllReconnectTimers() {
    for (const id of [...this.reconnectTimers.keys()]) this.clearReconnectTimer(id);
  }

  // Schedule one reconnect attempt after delayMs (default: backoff for the
  // next attempt). Returns true if a retry was scheduled.
  scheduleReconnect(id, delayMs) {
    const current = this.getProfileState(id);
    if (current.status === 'auth_failure' || current.needsRelink) return false;
    const attempts = (current.reconnectAttempts || 0) + 1;
    if (attempts > MAX_RECONNECT_ATTEMPTS) {
      this.setProfileState(id, {
        status: 'disconnected',
        error: `Reconnect failed ${MAX_RECONNECT_ATTEMPTS} times — relink needed. Connect again with a QR code or pairing code.`,
        needsRelink: true,
        reconnectAttempts: attempts - 1,
        nextReconnectAt: null
      });
      appendLog({ type: 'reconnect_exhausted', profileId: id, reason: current.lastDisconnectReason || '' });
      return false;
    }
    const delay = Number(delayMs ?? reconnectDelayMs(attempts));
    const nextReconnectAt = new Date(Date.now() + delay).toISOString();
    this.clearReconnectTimer(id);
    this.setProfileState(id, { reconnectAttempts: attempts, nextReconnectAt });
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(id);
      this.setProfileState(id, { nextReconnectAt: null });
      // Reconnect rotates to a different residential proxy when one is
      // available, so a dropped session does not retry from the same IP.
      this.startProfile(id, { rotateProxy: true }).catch((error) => {
        // startProfile/initialize failure is itself a transient drop unless
        // it is an auth failure; schedule the next backoff attempt.
        const state = this.getProfileState(id);
        if (state.status === 'auth_failure' || state.needsRelink) return;
        this.setProfileState(id, { lastDisconnectAt: new Date().toISOString(), lastDisconnectReason: error.message });
        this.scheduleReconnect(id);
      });
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    this.reconnectTimers.set(id, timer);
    appendLog({ type: 'reconnect_scheduled', profileId: id, attempt: attempts, delayMs: delay });
    return true;
  }

  // Central handler for a dropped connection. Session files are NEVER
  // deleted here — a transient drop must be able to resume from LocalAuth.
  handleDisconnect(id, reason) {
    const now = new Date().toISOString();
    const reasonText = String(reason || '');
    this.clients.delete(id);
    const current = this.getProfileState(id);
    this.setProfileState(id, {
      status: 'disconnected',
      socketState: null,
      error: reasonText,
      lastDisconnectAt: now,
      lastDisconnectReason: reasonText,
      lastSeen: current.lastSeen || null
    });
    appendLog({ type: 'disconnected', profileId: id, reason: reasonText });
    if (isRelinkReason(reasonText)) {
      this.clearReconnectTimer(id);
      this.setProfileState(id, {
        error: 'Logged out — relink needed. Connect again with a QR code or pairing code.',
        needsRelink: true,
        reconnectAttempts: 0,
        nextReconnectAt: null
      });
      return false;
    }
    return this.scheduleReconnect(id);
  }

  handleAuthFailure(id, message) {
    this.clearReconnectTimer(id);
    this.setProfileState(id, {
      status: 'auth_failure',
      socketState: null,
      error: 'Auth failure — relink needed. Connect again with a QR code or pairing code.',
      needsRelink: true,
      reconnectAttempts: 0,
      nextReconnectAt: null,
      lastDisconnectAt: new Date().toISOString(),
      lastDisconnectReason: String(message || 'auth_failure')
    });
    appendLog({ type: 'auth_failure', profileId: id, message: String(message || '') });
  }

  // Does a saved LocalAuth session exist for this profile? Only profiles
  // with a session are auto-started — a brand-new profile still needs its
  // first manual QR / pairing-code connect.
  hasSavedSession(id) {
    try {
      const authPath = process.env.WA_AUTH_PATH || path.join(DATA_DIR, 'wwebjs_auth');
      return fs.existsSync(path.join(authPath, `session-${id}`));
    } catch { return false; }
  }

  // On server/VPS restart, restore every previously-linked profile.
  async autoStartSavedProfiles() {
    const data = this.profiles();
    const started = [];
    for (const profile of data.profiles || []) {
      if (!this.hasSavedSession(profile.id)) continue;
      try {
        await this.startProfile(profile.id);
        started.push(profile.id);
      } catch (error) {
        appendLog({ type: 'autostart_error', profileId: profile.id, reason: error.message });
      }
    }
    return started;
  }

  startKeepalive(intervalMs = KEEPALIVE_INTERVAL_MS) {
    this.stopKeepalive();
    const timer = setInterval(() => { this.checkKeepaliveOnce().catch(() => {}); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.keepaliveTimer = timer;
    return timer;
  }

  stopKeepalive() {
    if (this.keepaliveTimer) { clearInterval(this.keepaliveTimer); this.keepaliveTimer = null; }
  }

  // One keepalive pass: for each client, probe getState() with a short
  // timeout. A connected client updates lastSeen; a dropped one triggers
  // the reconnect logic instead of silently staying "ready".
  async checkKeepaliveOnce() {
    for (const [id, client] of [...this.clients.entries()]) {
      const current = this.getProfileState(id);
      if (current.status === 'auth_failure' || current.needsRelink) continue;
      if (!['ready', 'authenticated'].includes(current.status)) continue;
      let socketState = null;
      try {
        socketState = await Promise.race([
          client.getState(),
          sleep(5000).then(() => null)
        ]);
      } catch { socketState = null; }
      if (socketState === 'CONNECTED') {
        this.setProfileState(id, { lastSeen: new Date().toISOString(), socketState: 'CONNECTED' });
        continue;
      }
      if (socketState) {
        // Socket moved to another state (e.g. OPENING / UNPAIRED_IDLE):
        // let the client events handle it, but do not trust "ready".
        this.setProfileState(id, { socketState });
        continue;
      }
      // getState timed out / errored on a supposedly-connected client.
      try { await this.destroyClient(id); } catch {}
      this.handleDisconnect(id, 'keepalive: getState timeout');
    }
    // Profiles with no client that are in a transient disconnected state
    // and have no retry pending (e.g. after a restart) get one scheduled.
    for (const profile of (this.profiles().profiles || [])) {
      const state = this.getProfileState(profile.id);
      if (this.clients.has(profile.id)) continue;
      if (state.status !== 'disconnected' || state.needsRelink) continue;
      if (this.reconnectTimers.has(profile.id)) continue;
      if (!this.hasSavedSession(profile.id)) continue;
      this.scheduleReconnect(profile.id);
    }
  }

  profiles() {
    return readJson('profiles.json', { activeProfileId: null, profiles: [] });
  }

  saveProfiles(data) {
    writeJson('profiles.json', data);
  }

  // Residential proxies live in settings.json (same local store as the
  // other settings). Passwords are never logged; API responses strip
  // them via sanitizeProxy() in server.js.
  getProxies() {
    const settings = readJson('settings.json', {});
    return Array.isArray(settings.proxies) ? settings.proxies : [];
  }

  // Assign a proxy to a profile (proxyId null = clear, then a random
  // enabled proxy is used on the next start; proxyId 'none' = explicit
  // no proxy, use the VPS IP). Takes effect on the next start/reconnect
  // — a running client is not restarted here.
  setProfileProxy(id, proxyId) {
    const data = this.profiles();
    const profile = data.profiles.find((p) => p.id === id);
    if (!profile) throw new Error('Profile not found');
    if (proxyId && proxyId !== 'none') {
      const proxy = this.getProxies().find((p) => p.id === proxyId);
      if (!proxy) throw new Error('Proxy not found');
    }
    profile.proxyId = proxyId || null;
    this.saveProfiles(data);
    return profile;
  }

  // Resolve the proxy for a (re)start: assigned proxy wins when enabled,
  // otherwise a random enabled proxy; null = no proxy, use the VPS IP.
  // With rotateProxy, pick a different enabled proxy than the one this
  // profile is currently on (falls back to the current one when it is
  // the only enabled proxy).
  resolveProxy(id, options = {}) {
    const proxies = this.getProxies();
    const profile = this.profiles().profiles.find((p) => p.id === id);
    const current = this.getProfileState(id);
    if (options.rotateProxy && current.currentProxyId) {
      // A sticky proxy stays put on reconnect: the profile keeps the
      // same IP. Only rotating (or old, session-less) proxies rotate.
      const currentProxy = proxies.find((p) => p.id === current.currentProxyId);
      if (currentProxy?.sessionType === 'sticky') return currentProxy;
      const next = rotateProxy(proxies, current.currentProxyId, options.randomFn);
      if (next) return next;
      return proxies.find((p) => p.id === current.currentProxyId) || null;
    }
    return pickProxy(proxies, profile?.proxyId, options.randomFn);
  }

  createProfile(name, phone) {
    const data = this.profiles();
    const normalizedPhone = normalizePhone(phone) || String(phone || '').trim();
    if (normalizedPhone) {
      const existing = data.profiles.find((p) => (normalizePhone(p.phone) || p.phone) === normalizedPhone);
      if (existing) {
        data.activeProfileId = existing.id;
        this.saveProfiles(data);
        return existing;
      }
    }
    const id = `profile-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const profile = { id, name: name || id, phone: normalizedPhone || '', createdAt: new Date().toISOString() };
    data.profiles.push(profile);
    if (!data.activeProfileId) data.activeProfileId = id;
    this.saveProfiles(data);
    return profile;
  }

  setActiveProfile(id) {
    const data = this.profiles();
    if (!data.profiles.some((p) => p.id === id)) throw new Error('Profile not found');
    data.activeProfileId = id;
    this.saveProfiles(data);
    return data;
  }

  getProfileState(id) {
    return this.state.get(id) || { status: 'stopped', qrDataUrl: null, pairingCode: null, info: null, error: null, socketState: null, connected: false, lastSeen: null, lastDisconnectAt: null, lastDisconnectReason: null, reconnectAttempts: 0, nextReconnectAt: null, needsRelink: false, currentProxyId: null, currentProxyLabel: null, currentFingerprint: null };
  }

  setProfileState(id, patch) {
    const next = { ...this.getProfileState(id), ...patch };
    next.connected = CONNECTED_STATUSES.has(next.status) || next.socketState === 'CONNECTED';
    this.state.set(id, next);
    return next;
  }

  async destroyClient(id) {
    const client = this.clients.get(id);
    if (!client) return;
    this.clients.delete(id);
    try { await client.destroy(); } catch {}
  }

  async startProfile(id, options = {}) {
    const pairPhoneNumber = options.pairPhoneNumber || null;
    if (this.clients.has(id)) {
      const current = this.getProfileState(id);
      const needsPairingRestart = pairPhoneNumber && !CONNECTED_STATUSES.has(current.status) && current.pairPhoneNumber !== pairPhoneNumber;
      if (!needsPairingRestart && !['error', 'disconnected', 'auth_failure'].includes(current.status)) return current;
      await this.destroyClient(id);
    }
    const data = this.profiles();
    const profile = data.profiles.find((p) => p.id === id);
    if (!profile) throw new Error('Profile not found');

    // A manual (re)start cancels any pending auto-retry timer. The
    // reconnect attempt counter is NOT reset here — it resets only on a
    // successful ready/authenticated, so backoff cannot loop forever.
    this.clearReconnectTimer(id);
    // Residential proxy for this start: assigned proxy, else random
    // enabled proxy; on a reconnect rotation, a different one. The
    // proxy (if any) decides the IP WhatsApp Web sees.
    const proxy = this.resolveProxy(id, options);
    const proxyOpts = buildProxyClientOptions(proxy, options.randomFn);
    // Stable fingerprint for this profile: generated once, saved in
    // data/fingerprints.json, and reused on every start/reconnect so
    // WhatsApp does not see a new device each time. Its timezone/locale
    // follow the proxy country when one is known. When the anti-ban
    // setting "rotate fingerprint on reconnect" is on, a reconnect
    // (options.rotateProxy) generates a fresh fingerprint instead.
    const antiBan = getAntiBan(readJson('settings.json', {}));
    const fingerprint = (options.rotateProxy && antiBan.rotateFingerprintOnReconnect)
      ? rotateFingerprint(id, proxy?.country, options.randomFn)
      : getOrCreateFingerprint(id, proxy?.country, options.randomFn);
    this.setProfileState(id, {
      status: 'starting',
      qrDataUrl: null,
      pairingCode: null,
      info: null,
      error: null,
      qrUpdatedAt: null,
      socketState: null,
      pairPhoneNumber,
      needsRelink: false,
      nextReconnectAt: null,
      currentProxyId: proxy ? proxy.id : null,
      currentProxyLabel: proxyLabel(proxy),
      currentFingerprint: {
        label: fingerprintLabel(fingerprint),
        userAgent: fingerprint.userAgent,
        platform: fingerprint.platform,
        viewport: fingerprint.viewport,
        deviceScaleFactor: fingerprint.deviceScaleFactor,
        timezone: fingerprint.timezone,
        locale: fingerprint.locale
      }
    });

    const clientOptions = {
      authStrategy: new LocalAuth({ clientId: id, dataPath: process.env.WA_AUTH_PATH || path.join(DATA_DIR, 'wwebjs_auth') }),
      puppeteer: {
        headless: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-zygote', ...(proxyOpts ? proxyOpts.args.filter((a) => !a.startsWith('--lang=')) : []), `--lang=${fingerprint.locale}`],
        defaultViewport: fingerprint.viewport,
        env: { ...process.env, TZ: fingerprint.timezone }
      },
      userAgent: fingerprint.userAgent,
      ...(proxyOpts?.proxyAuthentication ? { proxyAuthentication: proxyOpts.proxyAuthentication } : {})
    };
    if (pairPhoneNumber) {
      clientOptions.pairWithPhoneNumber = {
        phoneNumber: pairPhoneNumber,
        showNotification: true,
        intervalMs: 180000
      };
    }

    const client = new Client(clientOptions);

    client.on('loading_screen', (percent) => {
      const current = this.getProfileState(id);
      if (CONNECTED_STATUSES.has(current.status)) return;
      this.setProfileState(id, { status: 'starting', loadingPercent: percent, error: null });
    });

    client.on('qr', async (qr) => {
      try {
        const qrDataUrl = await QRCode.toDataURL(qr, { width: 360, margin: 2, errorCorrectionLevel: 'M' });
        this.setProfileState(id, { status: 'qr', qrDataUrl, pairingCode: null, error: null, qrUpdatedAt: new Date().toISOString() });
        appendLog({ type: 'qr', profileId: id });
      } catch (error) {
        this.setProfileState(id, { status: 'error', error: `QR image could not be created: ${error.message}` });
        appendLog({ type: 'error', profileId: id, message: error.message });
      }
    });

    client.on('code', (code) => {
      this.setProfileState(id, { status: 'pairing_code', pairingCode: code, qrDataUrl: null, error: null });
      appendLog({ type: 'pairing_code_requested', profileId: id });
    });

    client.on('authenticated', () => {
      this.setProfileState(id, {
        status: 'authenticated',
        qrDataUrl: null,
        pairingCode: null,
        info: clientInfo(client) || this.getProfileState(id).info,
        error: null,
        lastSeen: new Date().toISOString(),
        reconnectAttempts: 0,
        needsRelink: false,
        nextReconnectAt: null
      });
      appendLog({ type: 'authenticated', profileId: id });
    });

    client.on('change_state', (socketState) => {
      const current = this.getProfileState(id);
      const patch = { socketState };
      if (socketState === 'CONNECTED') {
        patch.status = client.info || current.status === 'ready' ? 'ready' : 'authenticated';
        patch.qrDataUrl = null;
        patch.pairingCode = null;
        patch.info = clientInfo(client) || current.info;
        patch.error = null;
        patch.lastSeen = new Date().toISOString();
        patch.reconnectAttempts = 0;
        patch.needsRelink = false;
      } else if (socketState === 'UNPAIRED' || socketState === 'UNPAIRED_IDLE') {
        if (!['qr', 'pairing_code'].includes(current.status)) patch.status = 'starting';
      } else if (socketState === 'PAIRING') {
        patch.status = current.pairingCode ? 'pairing_code' : 'starting';
      }
      this.setProfileState(id, patch);
    });

    client.on('ready', () => {
      this.setProfileState(id, {
        status: 'ready',
        socketState: 'CONNECTED',
        qrDataUrl: null,
        pairingCode: null,
        info: clientInfo(client),
        error: null,
        lastSeen: new Date().toISOString(),
        reconnectAttempts: 0,
        needsRelink: false,
        nextReconnectAt: null
      });
      appendLog({ type: 'ready', profileId: id });
    });

    client.on('auth_failure', (message) => {
      // Forced logout / session invalid: never auto-retry, surface relink.
      this.handleAuthFailure(id, message);
    });

    client.on('message', async (msg) => {
      try {
        if (msg.fromMe) return;
        if (readJson('settings.json', {}).autoReplyEnabled === false) return;
        const rules = readJson('auto-replies.json', []);
        const text = String(msg.body || '').toLowerCase();
        const rule = rules.find((r) => r.enabled !== false && r.keyword && text.includes(String(r.keyword).toLowerCase()));
        if (rule?.reply) {
          await msg.reply(rule.reply);
          appendLog({ type: 'auto_reply', profileId: id, keyword: rule.keyword, status: 'sent' });
        }
      } catch (error) {
        appendLog({ type: 'auto_reply_error', profileId: id, reason: error.message });
      }
    });

    client.on('disconnected', (reason) => {
      // Transient drops auto-reconnect with backoff; a forced logout
      // surfaces "relink needed" and never retries. Session files are
      // never deleted here.
      this.handleDisconnect(id, reason);
    });

    this.clients.set(id, client);
    client.initialize().catch(async (error) => {
      const state = this.getProfileState(id);
      if (state.status === 'auth_failure' || state.needsRelink) return;
      this.setProfileState(id, { status: 'error', error: error.message, lastDisconnectAt: new Date().toISOString(), lastDisconnectReason: error.message });
      appendLog({ type: 'error', profileId: id, message: error.message });
      if (this.clients.get(id) === client) this.clients.delete(id);
      try { await client.destroy(); } catch {}
      // A failed (re)start is a transient drop: retry with backoff,
      // unless a retry is already pending (e.g. 'disconnected' fired too).
      if (this.hasSavedSession(id) && !this.reconnectTimers.has(id)) this.scheduleReconnect(id);
    });
    return this.getProfileState(id);
  }

  async syncClientState(id) {
    const client = this.clients.get(id);
    if (!client) return this.getProfileState(id);
    try {
      const socketState = await Promise.race([
        client.getState(),
        sleep(1500).then(() => null)
      ]);
      if (socketState) {
        const current = this.getProfileState(id);
        const patch = { socketState };
        if (socketState === 'CONNECTED') {
          patch.status = client.info || current.status === 'ready' ? 'ready' : 'authenticated';
          patch.qrDataUrl = null;
          patch.pairingCode = null;
          patch.info = clientInfo(client) || current.info;
          patch.error = null;
          patch.lastSeen = new Date().toISOString();
          patch.reconnectAttempts = 0;
          patch.needsRelink = false;
        }
        this.setProfileState(id, patch);
      }
    } catch {}
    return this.getProfileState(id);
  }

  async syncAllStates() {
    await Promise.all([...this.clients.keys()].map((id) => this.syncClientState(id)));
  }

  async ensureReady(id, timeoutMs = 45000) {
    let lastError = null;
    // If the profile is disconnected (but not force-logged-out), try one
    // reconnect before giving up — a send/schedule should not fail just
    // because the socket dropped since the last keepalive pass.
    {
      const state = this.getProfileState(id);
      const profileExists = this.profiles().profiles?.some((p) => p.id === id);
      if (profileExists && !this.clients.get(id) && state.status !== 'auth_failure' && !state.needsRelink &&
          ['stopped', 'disconnected', 'error'].includes(state.status)) {
        try { await this.startProfile(id); } catch (error) { lastError = error; }
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const client = this.clients.get(id);
      if (!client) {
        const state = this.getProfileState(id);
        if (state.status === 'auth_failure' || state.needsRelink) throw new Error(state.error || 'Relink needed — connect again with a QR code or pairing code.');
        throw new Error(this.getProfileState(id).error || 'Profile is not ready');
      }
      await this.syncClientState(id);
      const current = this.getProfileState(id);
      if (current.status === 'ready') return client;
      if (current.status === 'disconnected' && !current.needsRelink && !this.reconnectTimers.has(id)) {
        this.scheduleReconnect(id);
      }
      if (current.status === 'error' || current.status === 'auth_failure') throw new Error(current.error || 'Profile is not ready');
      if (current.status === 'authenticated' || current.socketState === 'CONNECTED') {
        try {
          await client.getChats();
          this.setProfileState(id, { status: 'ready', socketState: 'CONNECTED', info: clientInfo(client) || current.info, error: null });
          return client;
        } catch (error) {
          lastError = error;
        }
      }
      await sleep(1000);
    }
    const current = this.getProfileState(id);
    if (current.status === 'authenticated' || current.socketState === 'CONNECTED') {
      throw new Error(`WhatsApp is connected, but chats could not be loaded: ${lastError?.message || 'ready timeout'}`);
    }
    throw new Error(current.error || 'Profile is not ready');
  }

  async requestPairingCode(id, phone) {
    try {
      const normalized = normalizePhone(phone);
      if (!normalized) throw new Error('Phone number sahi format me likho, country code ke saath');
      const digits = normalized.replace(/\D/g, '');

      await this.syncClientState(id);
      if (CONNECTED_STATUSES.has(this.getProfileState(id).status)) return null;

      await this.startProfile(id, { pairPhoneNumber: digits });
      const client = this.clients.get(id);
      if (!client) throw new Error(this.getProfileState(id).error || 'WhatsApp client did not start');
      if (typeof client.requestPairingCode !== 'function') {
        throw new Error('Pairing code is not available in this whatsapp-web.js version. Use QR connect, or update whatsapp-web.js.');
      }

      for (let i = 0; i < 120; i += 1) {
        const current = this.getProfileState(id);
        if (CONNECTED_STATUSES.has(current.status)) return null;
        if (current.pairingCode) return current.pairingCode;
        if (current.status === 'error' || current.status === 'auth_failure') throw new Error(current.error || 'WhatsApp client did not start');
        await sleep(500);
      }
      throw new Error('Pairing code could not be created, try again in a little while');
    } catch (error) {
      this.setProfileState(id, { error: error.message });
      throw error;
    }
  }

  async logoutProfile(id) {
    this.clearReconnectTimer(id);
    const client = this.clients.get(id);
    if (client) {
      try { await client.logout(); } catch {}
      try { await client.destroy(); } catch {}
      this.clients.delete(id);
    }
    this.state.set(id, { status: 'stopped', qrDataUrl: null, pairingCode: null, info: null, error: null, socketState: null, connected: false, lastSeen: null, lastDisconnectAt: null, lastDisconnectReason: null, reconnectAttempts: 0, nextReconnectAt: null, needsRelink: false, currentProxyId: null, currentProxyLabel: null, currentFingerprint: null });
  }

  async removeProfile(id) {
    await this.logoutProfile(id);
    const data = this.profiles();
    data.profiles = data.profiles.filter((p) => p.id !== id);
    if (data.activeProfileId === id) data.activeProfileId = data.profiles[0]?.id || null;
    this.saveProfiles(data);
    return data;
  }

  getClient(id) {
    return this.clients.get(id);
  }

  async getChatsWithRetry(id) {
    const client = await this.ensureReady(id);
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const chats = await client.getChats();
        this.setProfileState(id, { status: 'ready', socketState: 'CONNECTED', info: clientInfo(client) || this.getProfileState(id).info, error: null });
        return chats;
      } catch (error) {
        lastError = error;
        await sleep(1500);
      }
    }
    throw new Error(`Chats/groups could not be loaded: ${lastError?.message || 'unknown error'}`);
  }

  async listGroups(id) {
    const chats = await this.getChatsWithRetry(id);
    return chats
      .filter(isGroupChat)
      .map((chat) => {
        const metadata = chat.groupMetadata || {};
        const parentGroupId = chat.parentGroupId?._serialized || chat.parentGroupId || metadata.parentGroupId?._serialized || metadata.parentGroupId || metadata.linkedParentGroupId?._serialized || metadata.linkedParentGroupId || null;
        const isCommunityAnnouncement = Boolean(chat.isCommunityAnnouncement || metadata.isCommunityAnnouncement || metadata.isCommunityAnnouncementGroup || chat.isParentGroup || metadata.isParentGroup);
        const isCommunityGroup = Boolean(parentGroupId || chat.isSubGroup || metadata.isSubGroup);
        return {
          id: chatId(chat),
          name: chatName(chat),
          participants: chat.participants?.length || metadata.participants?.length || null,
          type: isCommunityAnnouncement ? 'community_announcement' : isCommunityGroup ? 'community_group' : 'group',
          parentGroupId,
          communityId: parentGroupId || (isCommunityAnnouncement ? chatId(chat) : null),
          isCommunityAnnouncement,
          isCommunityGroup
        };
      })
      .filter((group) => group.id)
      .sort((a, b) => `${a.type}-${a.name}`.localeCompare(`${b.type}-${b.name}`));
  }

  publicState() {
    const data = this.profiles();
    return {
      activeProfileId: data.activeProfileId,
      profiles: data.profiles.map((profile) => {
        const state = this.getProfileState(profile.id);
        return {
          ...profile,
          ...state,
          lastSeen: state.lastSeen || null,
          lastDisconnectAt: state.lastDisconnectAt || null,
          lastDisconnectReason: state.lastDisconnectReason || null,
          reconnectAttempts: state.reconnectAttempts || 0,
          nextReconnectAt: state.nextReconnectAt || null,
          needsRelink: Boolean(state.needsRelink),
          currentProxyId: state.currentProxyId || null,
          currentProxyLabel: state.currentProxyLabel || null,
          currentFingerprint: state.currentFingerprint || null,
          connected: Boolean(state.connected || CONNECTED_STATUSES.has(state.status) || state.socketState === 'CONNECTED')
        };
      })
    };
  }
}

module.exports = { WhatsAppManager, reconnectDelayMs, isTransientDisconnectReason, MAX_RECONNECT_ATTEMPTS, KEEPALIVE_INTERVAL_MS };
