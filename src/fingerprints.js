// Stable per-profile browser fingerprints for WhatsApp Agent Sender.
//
// Every profile gets ONE fingerprint, generated once and saved in
// data/fingerprints.json: user-agent, viewport, platform, timezone,
// locale and deviceScaleFactor. The SAME fingerprint is reused on every
// start / reconnect, so WhatsApp Web does not see a brand-new device on
// every restart. Different profiles get different fingerprints.
//
// Honest limit (also in README): this is browser fingerprint
// randomisation for the WhatsApp Web session only. It does NOT change
// WhatsApp's real device ID or the phone's hardware identity — the
// phone-side device identity stays the same. It only makes each Web
// session look like a different, consistent browser.
//
// No secrets live here: a fingerprint contains only public browser
// characteristics, so it is safe to show in /api/state.

const { readJson, writeJson } = require('./store');
const { USER_AGENTS, COUNTRY_TIMEZONES } = require('./proxies');

const VIEWPORTS = [
  { width: 1920, height: 1080, deviceScaleFactor: 1 },
  { width: 1366, height: 768, deviceScaleFactor: 1 },
  { width: 1536, height: 864, deviceScaleFactor: 1 },
  { width: 1440, height: 900, deviceScaleFactor: 2 },
  { width: 1280, height: 720, deviceScaleFactor: 1 },
  { width: 1600, height: 900, deviceScaleFactor: 1 }
];

// Timezone/locale pool used when a profile has no proxy country:
// same entries as the proxy country map, so a "random" fingerprint
// still looks like a real place.
const TIMEZONE_LOCALES = Object.values(COUNTRY_TIMEZONES);

function pickRandom(list, randomFn = Math.random) {
  if (!Array.isArray(list) || !list.length) return null;
  return list[Math.floor(randomFn() * list.length)];
}

function platformForUserAgent(userAgent) {
  const ua = String(userAgent || '');
  if (ua.includes('Macintosh')) return 'MacIntel';
  if (ua.includes('X11')) return 'Linux x86_64';
  return 'Win32';
}

function osLabelForUserAgent(userAgent) {
  const ua = String(userAgent || '');
  if (ua.includes('Macintosh')) return 'Mac';
  if (ua.includes('X11')) return 'Linux';
  return 'Windows';
}

function chromeVersion(userAgent) {
  const match = String(userAgent || '').match(/Chrome\/(\d+)/);
  return match ? match[1] : '';
}

// Short human label for the UI, e.g. "Chrome 131 · Windows · 1920x1080 · Asia/Kolkata".
function fingerprintLabel(fp) {
  if (!fp) return null;
  const chrome = chromeVersion(fp.userAgent);
  const os = osLabelForUserAgent(fp.userAgent);
  const viewport = fp.viewport ? `${fp.viewport.width}x${fp.viewport.height}` : '';
  return [`Chrome ${chrome}`.trim(), os, viewport, fp.timezone].filter(Boolean).join(' · ');
}

function generateFingerprint(country, randomFn = Math.random) {
  const code = String(country || '').trim().toUpperCase();
  const place = COUNTRY_TIMEZONES[code] || pickRandom(TIMEZONE_LOCALES, randomFn);
  const userAgent = pickRandom(USER_AGENTS, randomFn);
  const viewport = { ...pickRandom(VIEWPORTS, randomFn) };
  return {
    userAgent,
    platform: platformForUserAgent(userAgent),
    viewport,
    deviceScaleFactor: viewport.deviceScaleFactor,
    timezone: place.timezone,
    locale: place.locale,
    country: code || null,
    createdAt: new Date().toISOString()
  };
}

function loadFingerprints() {
  const data = readJson('fingerprints.json', {});
  return data && typeof data === 'object' ? data : {};
}

function saveFingerprints(data) {
  writeJson('fingerprints.json', data);
}

// Return the saved fingerprint for a profile, creating one on first use.
// If a proxy country is now known and differs from the saved one, only
// timezone/locale/country are updated to match it — the user-agent,
// viewport and platform stay stable, so the device still looks the same.
function getOrCreateFingerprint(profileId, country, randomFn = Math.random) {
  if (!profileId) throw new Error('Profile id required');
  const all = loadFingerprints();
  let fp = all[profileId];
  const code = String(country || '').trim().toUpperCase();
  if (!fp) {
    fp = generateFingerprint(code || null, randomFn);
    all[profileId] = fp;
    saveFingerprints(all);
    return fp;
  }
  if (code && COUNTRY_TIMEZONES[code] && fp.country !== code) {
    fp = { ...fp, timezone: COUNTRY_TIMEZONES[code].timezone, locale: COUNTRY_TIMEZONES[code].locale, country: code };
    all[profileId] = fp;
    saveFingerprints(all);
  }
  return fp;
}

// Replace a profile's fingerprint with a freshly generated one (used
// when the anti-ban setting "rotate fingerprint on reconnect" is on).
// The old fingerprint is discarded, so WhatsApp sees a new device.
function rotateFingerprint(profileId, country, randomFn = Math.random) {
  if (!profileId) throw new Error('Profile id required');
  const all = loadFingerprints();
  const fp = generateFingerprint(String(country || '').trim().toUpperCase() || null, randomFn);
  all[profileId] = fp;
  saveFingerprints(all);
  return fp;
}

module.exports = {
  VIEWPORTS,
  TIMEZONE_LOCALES,
  pickRandom,
  platformForUserAgent,
  osLabelForUserAgent,
  chromeVersion,
  fingerprintLabel,
  generateFingerprint,
  loadFingerprints,
  saveFingerprints,
  getOrCreateFingerprint,
  rotateFingerprint
};
