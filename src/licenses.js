// License keys for WhatsApp Agent Sender.
//
// Admin generates a key with:
// - validityDays (e.g. 30 = 1 month, 90 = 3 months)
// - maxWhatsAppAccounts (how many WhatsApp profiles that key may add)
//
// Login devices are intentionally NOT limited: the same key may be used
// to log in from many browsers/devices. The limit is only on WhatsApp
// accounts/profiles owned by that license.
//
// Keys and session tokens are never stored in plain text — only SHA-256
// hashes live in data/licenses.json. Deleting, revoking or regenerating
// a key deletes every login session for that license, so all browsers
// using the old key are logged out on their next request.

const crypto = require('crypto');
const { readJson, writeJson } = require('./store');

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 confusion

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function timingSafeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function normalizeLicenseKey(key) {
  return String(key || '').trim().toUpperCase().replace(/\s+/g, '');
}

function randomKeyGroup(length = 6) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += KEY_ALPHABET[bytes[i] % KEY_ALPHABET.length];
  return out;
}

function generateLicenseKey() {
  return `SHWA-${randomKeyGroup()}-${randomKeyGroup()}-${randomKeyGroup()}-${randomKeyGroup()}`;
}

function validatePositiveInteger(value, label, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new Error(`${label} must be a whole number between 1 and ${max}`);
  }
  return number;
}

function licenseStatus(license, now = Date.now()) {
  if (!license) return 'missing';
  if (license.status === 'revoked') return 'revoked';
  if (license.expiresAt && new Date(license.expiresAt).getTime() <= now) return 'expired';
  if (!license.activatedAt && license.startsOnFirstUse) return 'not_activated';
  return 'active';
}

function publicLicense(license, extra = {}) {
  if (!license) return null;
  const status = licenseStatus(license);
  return {
    id: license.id,
    label: license.label || '',
    keyPrefix: license.keyPrefix || 'SHWA',
    keyLast4: license.keyLast4 || '',
    validityDays: license.validityDays,
    maxWhatsAppAccounts: license.maxWhatsAppAccounts,
    startsOnFirstUse: Boolean(license.startsOnFirstUse),
    status,
    createdAt: license.createdAt,
    activatedAt: license.activatedAt || null,
    expiresAt: license.expiresAt || null,
    revokedAt: license.revokedAt || null,
    updatedAt: license.updatedAt || license.createdAt,
    ...extra
  };
}

class LicenseStore {
  constructor(load, save) {
    this.load = load || (() => readJson('licenses.json', { licenses: [], sessions: [], adminSessions: [] }));
    this.save = save || ((data) => writeJson('licenses.json', data));
  }

  data() {
    const data = this.load() || {};
    return {
      licenses: Array.isArray(data.licenses) ? data.licenses : [],
      sessions: Array.isArray(data.sessions) ? data.sessions : [],
      adminSessions: Array.isArray(data.adminSessions) ? data.adminSessions : []
    };
  }

  write(data) {
    this.save(data);
    return data;
  }

  listLicenses() {
    const data = this.data();
    return data.licenses.map((license) => publicLicense(license, {
      activeLoginSessions: data.sessions.filter((s) => s.licenseId === license.id).length
    }));
  }

  getLicense(id) {
    return this.data().licenses.find((license) => license.id === id) || null;
  }

  createLicense(input = {}) {
    const validityDays = validatePositiveInteger(input.validityDays, 'Validity days', 3650);
    const maxWhatsAppAccounts = validatePositiveInteger(input.maxWhatsAppAccounts, 'WhatsApp account limit', 100);
    const startsOnFirstUse = input.startsOnFirstUse !== false;
    const now = new Date();
    const key = generateLicenseKey();
    const license = {
      id: `lic-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      label: String(input.label || '').trim().slice(0, 120),
      keyHash: sha256(normalizeLicenseKey(key)),
      keyPrefix: 'SHWA',
      keyLast4: key.slice(-4),
      validityDays,
      maxWhatsAppAccounts,
      startsOnFirstUse,
      status: 'active',
      createdAt: now.toISOString(),
      activatedAt: startsOnFirstUse ? null : now.toISOString(),
      expiresAt: startsOnFirstUse ? null : new Date(now.getTime() + validityDays * DAY_MS).toISOString(),
      revokedAt: null,
      updatedAt: now.toISOString(),
      settings: {}
    };
    const data = this.data();
    data.licenses.push(license);
    this.write(data);
    return { license: publicLicense(license), key };
  }

  findByKey(key) {
    const hash = sha256(normalizeLicenseKey(key));
    return this.data().licenses.find((license) => timingSafeEqualHex(license.keyHash, hash)) || null;
  }

  // Validate a customer key. With activate=true, first successful use
  // starts the validity clock when startsOnFirstUse is enabled.
  validateKey(key, options = {}) {
    const data = this.data();
    const hash = sha256(normalizeLicenseKey(key));
    const license = data.licenses.find((item) => timingSafeEqualHex(item.keyHash, hash));
    if (!license) return { ok: false, error: 'Invalid license key' };
    if (license.status === 'revoked') return { ok: false, error: 'This license key has been revoked', license };
    const now = Date.now();
    if (license.expiresAt && new Date(license.expiresAt).getTime() <= now) {
      return { ok: false, error: 'This license key has expired', license };
    }
    if (options.activate && license.startsOnFirstUse && !license.activatedAt) {
      license.activatedAt = new Date(now).toISOString();
      license.expiresAt = new Date(now + license.validityDays * DAY_MS).toISOString();
      license.updatedAt = license.activatedAt;
      this.write(data);
    }
    return { ok: true, license };
  }

  isLicenseActive(id) {
    const license = this.getLicense(id);
    return Boolean(license && licenseStatus(license) === 'active');
  }

  createSession(licenseId) {
    const data = this.data();
    const license = data.licenses.find((item) => item.id === licenseId);
    if (!license || licenseStatus(license) !== 'active') throw new Error('License is not active');
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    const sessionExpiry = license.expiresAt
      ? Math.min(new Date(license.expiresAt).getTime(), now + 30 * DAY_MS)
      : now + 30 * DAY_MS;
    data.sessions.push({
      id: `sess-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      licenseId,
      tokenHash: sha256(token),
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      expiresAt: new Date(sessionExpiry).toISOString()
    });
    this.write(data);
    return token;
  }

  validateSession(token) {
    if (!token) return null;
    const data = this.data();
    const hash = sha256(token);
    const session = data.sessions.find((item) => timingSafeEqualHex(item.tokenHash, hash));
    if (!session) return null;
    if (session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()) {
      data.sessions = data.sessions.filter((item) => item.id !== session.id);
      this.write(data);
      return null;
    }
    const license = data.licenses.find((item) => item.id === session.licenseId);
    if (!license || licenseStatus(license) !== 'active') return null;
    if (!session.lastSeenAt || Date.now() - new Date(session.lastSeenAt).getTime() > 5 * 60 * 1000) {
      session.lastSeenAt = new Date().toISOString();
      this.write(data);
    }
    return { session, license };
  }

  deleteSession(token) {
    if (!token) return false;
    const data = this.data();
    const hash = sha256(token);
    const before = data.sessions.length;
    data.sessions = data.sessions.filter((item) => !timingSafeEqualHex(item.tokenHash, hash));
    if (data.sessions.length !== before) this.write(data);
    return data.sessions.length !== before;
  }

  deleteAllSessionsForLicense(licenseId, data = this.data()) {
    const before = data.sessions.length;
    data.sessions = data.sessions.filter((session) => session.licenseId !== licenseId);
    return before - data.sessions.length;
  }

  revokeLicense(id) {
    const data = this.data();
    const license = data.licenses.find((item) => item.id === id);
    if (!license) return null;
    license.status = 'revoked';
    license.revokedAt = new Date().toISOString();
    license.updatedAt = license.revokedAt;
    const sessionsRemoved = this.deleteAllSessionsForLicense(id, data);
    this.write(data);
    return { license: publicLicense(license), sessionsRemoved };
  }

  reactivateLicense(id) {
    const data = this.data();
    const license = data.licenses.find((item) => item.id === id);
    if (!license) return null;
    license.status = 'active';
    license.revokedAt = null;
    license.updatedAt = new Date().toISOString();
    this.write(data);
    return publicLicense(license);
  }

  deleteLicense(id) {
    const data = this.data();
    const license = data.licenses.find((item) => item.id === id);
    if (!license) return null;
    const sessionsRemoved = this.deleteAllSessionsForLicense(id, data);
    data.licenses = data.licenses.filter((item) => item.id !== id);
    this.write(data);
    return { license: publicLicense(license), sessionsRemoved };
  }

  // Change/regenerate the key: old key stops working immediately and
  // every browser logged in with it is logged out.
  regenerateLicenseKey(id) {
    const data = this.data();
    const license = data.licenses.find((item) => item.id === id);
    if (!license) return null;
    const key = generateLicenseKey();
    license.keyHash = sha256(normalizeLicenseKey(key));
    license.keyPrefix = 'SHWA';
    license.keyLast4 = key.slice(-4);
    license.updatedAt = new Date().toISOString();
    const sessionsRemoved = this.deleteAllSessionsForLicense(id, data);
    this.write(data);
    return { license: publicLicense(license), key, sessionsRemoved };
  }

  updateLicense(id, input = {}) {
    const data = this.data();
    const license = data.licenses.find((item) => item.id === id);
    if (!license) return null;
    if (input.label !== undefined) license.label = String(input.label || '').trim().slice(0, 120);
    if (input.maxWhatsAppAccounts !== undefined) {
      license.maxWhatsAppAccounts = validatePositiveInteger(input.maxWhatsAppAccounts, 'WhatsApp account limit', 100);
    }
    if (input.validityDays !== undefined) {
      license.validityDays = validatePositiveInteger(input.validityDays, 'Validity days', 3650);
      if (license.activatedAt) {
        license.expiresAt = new Date(new Date(license.activatedAt).getTime() + license.validityDays * DAY_MS).toISOString();
      } else if (!license.startsOnFirstUse) {
        license.expiresAt = new Date(new Date(license.createdAt).getTime() + license.validityDays * DAY_MS).toISOString();
      }
    }
    if (input.extendDays !== undefined) {
      const extendDays = validatePositiveInteger(input.extendDays, 'Extend days', 3650);
      const base = license.expiresAt && new Date(license.expiresAt).getTime() > Date.now()
        ? new Date(license.expiresAt).getTime()
        : Date.now();
      if (!license.activatedAt) license.activatedAt = new Date().toISOString();
      license.expiresAt = new Date(base + extendDays * DAY_MS).toISOString();
      license.validityDays += extendDays;
      if (license.status === 'revoked' && input.reactivate === true) {
        license.status = 'active';
        license.revokedAt = null;
      }
    }
    license.updatedAt = new Date().toISOString();
    this.write(data);
    return publicLicense(license);
  }

  getLicenseSettings(id) {
    const license = this.getLicense(id);
    return license?.settings && typeof license.settings === 'object' ? license.settings : {};
  }

  saveLicenseSettings(id, settings) {
    const data = this.data();
    const license = data.licenses.find((item) => item.id === id);
    if (!license) return null;
    license.settings = { ...(license.settings || {}), ...(settings || {}) };
    license.updatedAt = new Date().toISOString();
    this.write(data);
    return license.settings;
  }

  createAdminSession(passwordFingerprint) {
    const data = this.data();
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    data.adminSessions.push({
      id: `admin-sess-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      tokenHash: sha256(token),
      passwordFingerprint,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 12 * 60 * 60 * 1000).toISOString()
    });
    this.write(data);
    return token;
  }

  validateAdminSession(token, passwordFingerprint) {
    if (!token || !passwordFingerprint) return false;
    const data = this.data();
    const hash = sha256(token);
    const session = data.adminSessions.find((item) => timingSafeEqualHex(item.tokenHash, hash));
    if (!session) return false;
    if (session.passwordFingerprint !== passwordFingerprint) return false;
    if (session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()) {
      data.adminSessions = data.adminSessions.filter((item) => item.id !== session.id);
      this.write(data);
      return false;
    }
    return true;
  }

  deleteAdminSession(token) {
    if (!token) return false;
    const data = this.data();
    const hash = sha256(token);
    const before = data.adminSessions.length;
    data.adminSessions = data.adminSessions.filter((item) => !timingSafeEqualHex(item.tokenHash, hash));
    if (data.adminSessions.length !== before) this.write(data);
    return data.adminSessions.length !== before;
  }
}

const licenseStore = new LicenseStore();

module.exports = {
  LicenseStore,
  licenseStore,
  generateLicenseKey,
  normalizeLicenseKey,
  licenseStatus,
  publicLicense,
  sha256
};
