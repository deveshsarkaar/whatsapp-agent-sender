const path = require('path');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');
const { DATA_DIR, readJson, writeJson, appendLog } = require('./store');
const { normalizePhone } = require('./phone');

const CONNECTED_STATUSES = new Set(['ready', 'authenticated']);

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
  }

  profiles() {
    return readJson('profiles.json', { activeProfileId: null, profiles: [] });
  }

  saveProfiles(data) {
    writeJson('profiles.json', data);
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
    return this.state.get(id) || { status: 'stopped', qrDataUrl: null, pairingCode: null, info: null, error: null, socketState: null, connected: false };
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

    this.setProfileState(id, {
      status: 'starting',
      qrDataUrl: null,
      pairingCode: null,
      info: null,
      error: null,
      qrUpdatedAt: null,
      socketState: null,
      pairPhoneNumber
    });

    const clientOptions = {
      authStrategy: new LocalAuth({ clientId: id, dataPath: process.env.WA_AUTH_PATH || path.join(DATA_DIR, 'wwebjs_auth') }),
      puppeteer: {
        headless: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-zygote']
      }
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
        this.setProfileState(id, { status: 'error', error: `QR image nahi bana: ${error.message}` });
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
        error: null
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
        error: null
      });
      appendLog({ type: 'ready', profileId: id });
    });

    client.on('auth_failure', (message) => {
      this.setProfileState(id, { status: 'auth_failure', error: String(message || 'Auth failure') });
      appendLog({ type: 'auth_failure', profileId: id, message: String(message || '') });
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
      this.setProfileState(id, { status: 'disconnected', socketState: null, error: String(reason || '') });
      this.clients.delete(id);
      appendLog({ type: 'disconnected', profileId: id, reason: String(reason || '') });
    });

    this.clients.set(id, client);
    client.initialize().catch(async (error) => {
      this.setProfileState(id, { status: 'error', error: error.message });
      appendLog({ type: 'error', profileId: id, message: error.message });
      if (this.clients.get(id) === client) this.clients.delete(id);
      try { await client.destroy(); } catch {}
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
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() <= deadline) {
      const client = this.clients.get(id);
      if (!client) throw new Error(this.getProfileState(id).error || 'Profile is not ready');
      await this.syncClientState(id);
      const current = this.getProfileState(id);
      if (current.status === 'ready') return client;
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
      throw new Error(`WhatsApp connected hai, lekin chats load nahi hue: ${lastError?.message || 'ready timeout'}`);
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
      if (!client) throw new Error(this.getProfileState(id).error || 'WhatsApp client start nahi hua');
      if (typeof client.requestPairingCode !== 'function') {
        throw new Error('Pairing code is not available in this whatsapp-web.js version. Use QR connect, or update whatsapp-web.js.');
      }

      for (let i = 0; i < 120; i += 1) {
        const current = this.getProfileState(id);
        if (CONNECTED_STATUSES.has(current.status)) return null;
        if (current.pairingCode) return current.pairingCode;
        if (current.status === 'error' || current.status === 'auth_failure') throw new Error(current.error || 'WhatsApp client start nahi hua');
        await sleep(500);
      }
      throw new Error('Pairing code nahi bana, thodi der baad dobara try karo');
    } catch (error) {
      this.setProfileState(id, { error: error.message });
      throw error;
    }
  }

  async logoutProfile(id) {
    const client = this.clients.get(id);
    if (client) {
      try { await client.logout(); } catch {}
      try { await client.destroy(); } catch {}
      this.clients.delete(id);
    }
    this.state.set(id, { status: 'stopped', qrDataUrl: null, pairingCode: null, info: null, error: null, socketState: null, connected: false });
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
    throw new Error(`Chats/groups load nahi hue: ${lastError?.message || 'unknown error'}`);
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
          connected: Boolean(state.connected || CONNECTED_STATUSES.has(state.status) || state.socketState === 'CONNECTED')
        };
      })
    };
  }
}

module.exports = { WhatsAppManager };
