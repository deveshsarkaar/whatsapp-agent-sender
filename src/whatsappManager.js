const path = require('path');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');
const { DATA_DIR, readJson, writeJson, appendLog } = require('./store');
const { normalizePhone } = require('./phone');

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
    const id = `profile-${Date.now()}`;
    const profile = { id, name: name || id, phone: phone || '', createdAt: new Date().toISOString() };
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
    return this.state.get(id) || { status: 'stopped', qrDataUrl: null, pairingCode: null, info: null, error: null };
  }

  async startProfile(id) {
    if (this.clients.has(id)) {
      const current = this.getProfileState(id);
      if (!['error', 'disconnected', 'auth_failure'].includes(current.status)) return current;
      const staleClient = this.clients.get(id);
      this.clients.delete(id);
      try { await staleClient.destroy(); } catch {}
    }
    const data = this.profiles();
    const profile = data.profiles.find((p) => p.id === id);
    if (!profile) throw new Error('Profile not found');

    this.state.set(id, { status: 'starting', qrDataUrl: null, pairingCode: null, info: null, error: null, qrUpdatedAt: null });
    const client = new Client({
      authStrategy: new LocalAuth({ clientId: id, dataPath: process.env.WA_AUTH_PATH || path.join(DATA_DIR, 'wwebjs_auth') }),
      puppeteer: {
        headless: true,
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-zygote']
      }
    });

    client.on('qr', async (qr) => {
      try {
        const qrDataUrl = await QRCode.toDataURL(qr, { width: 360, margin: 2, errorCorrectionLevel: 'M' });
        this.state.set(id, { ...this.getProfileState(id), status: 'qr', qrDataUrl, error: null, qrUpdatedAt: new Date().toISOString() });
        appendLog({ type: 'qr', profileId: id });
      } catch (error) {
        this.state.set(id, { ...this.getProfileState(id), status: 'error', error: `QR image nahi bana: ${error.message}` });
        appendLog({ type: 'error', profileId: id, message: error.message });
      }
    });

    client.on('ready', () => {
      this.state.set(id, {
        ...this.getProfileState(id),
        status: 'ready',
        qrDataUrl: null,
        pairingCode: null,
        info: client.info ? { pushname: client.info.pushname, wid: client.info.wid?._serialized } : null,
        error: null
      });
      appendLog({ type: 'ready', profileId: id });
    });

    client.on('auth_failure', (message) => {
      this.state.set(id, { ...this.getProfileState(id), status: 'auth_failure', error: String(message || 'Auth failure') });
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
      this.state.set(id, { ...this.getProfileState(id), status: 'disconnected', error: String(reason || '') });
      this.clients.delete(id);
      appendLog({ type: 'disconnected', profileId: id, reason: String(reason || '') });
    });

    this.clients.set(id, client);
    client.initialize().catch(async (error) => {
      this.state.set(id, { ...this.getProfileState(id), status: 'error', error: error.message });
      appendLog({ type: 'error', profileId: id, message: error.message });
      if (this.clients.get(id) === client) this.clients.delete(id);
      try { await client.destroy(); } catch {}
    });
    return this.getProfileState(id);
  }

  async requestPairingCode(id, phone) {
    await this.startProfile(id);
    const client = this.clients.get(id);
    if (!client) throw new Error(this.getProfileState(id).error || 'WhatsApp client start nahi hua');
    const normalized = normalizePhone(phone);
    if (!normalized) throw new Error('Phone number sahi format me likho, country code ke saath');
    const digits = normalized.replace(/\D/g, '');
    if (typeof client.requestPairingCode !== 'function') {
      const error = 'Pairing code is not available in this whatsapp-web.js version. Use QR connect, or update whatsapp-web.js.';
      this.state.set(id, { ...this.getProfileState(id), error });
      throw new Error(error);
    }
    for (let i = 0; i < 120; i += 1) {
      const current = this.getProfileState(id);
      if (current.status === 'ready') return null;
      if (current.status === 'error') throw new Error(current.error || 'WhatsApp client start nahi hua');
      if (current.qrDataUrl || current.status === 'qr') break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!this.getProfileState(id).qrDataUrl && this.getProfileState(id).status !== 'qr') {
      throw new Error('QR ready nahi hua, thodi der baad dobara try karo');
    }
    const code = await client.requestPairingCode(digits);
    this.state.set(id, { ...this.getProfileState(id), status: 'pairing_code', pairingCode: code, error: null });
    appendLog({ type: 'pairing_code_requested', profileId: id });
    return code;
  }

  async logoutProfile(id) {
    const client = this.clients.get(id);
    if (client) {
      try { await client.logout(); } catch {}
      try { await client.destroy(); } catch {}
      this.clients.delete(id);
    }
    this.state.set(id, { status: 'stopped', qrDataUrl: null, pairingCode: null, info: null, error: null });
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

  async listGroups(id) {
    const client = this.clients.get(id);
    if (!client || this.getProfileState(id).status !== 'ready') throw new Error('Profile is not ready');
    const chats = await client.getChats();
    return chats
      .filter((chat) => chat.isGroup)
      .map((chat) => ({ id: chat.id._serialized, name: chat.name, participants: chat.participants?.length || null }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  publicState() {
    const data = this.profiles();
    return {
      activeProfileId: data.activeProfileId,
      profiles: data.profiles.map((profile) => ({ ...profile, ...this.getProfileState(profile.id) }))
    };
  }
}

module.exports = { WhatsAppManager };
