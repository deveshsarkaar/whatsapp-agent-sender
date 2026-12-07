const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  generateFingerprint,
  fingerprintLabel,
  platformForUserAgent,
  getOrCreateFingerprint,
  loadFingerprints
} = require('../src/fingerprints');
const { USER_AGENTS } = require('../src/proxies');

const DATA_FILE = path.join(__dirname, '..', 'data', 'fingerprints.json');

test('generateFingerprint is deterministic for a fixed random source and matches the proxy country', () => {
  const fp = generateFingerprint('IN', () => 0);
  assert.equal(fp.userAgent, USER_AGENTS[0]);
  assert.equal(fp.platform, 'Win32');
  assert.deepEqual(fp.viewport, { width: 1920, height: 1080, deviceScaleFactor: 1 });
  assert.equal(fp.deviceScaleFactor, 1);
  assert.equal(fp.timezone, 'Asia/Kolkata');
  assert.equal(fp.locale, 'en-IN');
  assert.equal(fp.country, 'IN');
  assert.equal(fingerprintLabel(fp), 'Chrome 131 · Windows · 1920x1080 · Asia/Kolkata');
});

test('generateFingerprint without a country picks a real timezone/locale; platform follows the user-agent', () => {
  const fp = generateFingerprint(null, () => 0);
  assert.ok(fp.timezone);
  assert.ok(fp.locale);
  assert.equal(platformForUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), 'MacIntel');
  assert.equal(platformForUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), 'Linux x86_64');
  assert.match(fingerprintLabel(fp), /Chrome \d+ · (Windows|Mac|Linux) · \d+x\d+ · \S+/);
});

test('same profile gets the same fingerprint again, different profiles get different ones', (t) => {
  // Back up any real fingerprints file, restore it after the test.
  const backup = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : null;
  t.after(() => {
    if (backup === null) { try { fs.unlinkSync(DATA_FILE); } catch {} } else fs.writeFileSync(DATA_FILE, backup);
  });
  try { fs.unlinkSync(DATA_FILE); } catch {}

  const first = getOrCreateFingerprint('test-profile-1', 'IN', () => 0.1);
  const again = getOrCreateFingerprint('test-profile-1', 'IN', () => 0.9);
  assert.deepEqual(again, first); // stable: a new random source must NOT change it

  const other = getOrCreateFingerprint('test-profile-2', 'US', () => 0.1);
  assert.notDeepEqual(other, first); // different profile -> different fingerprint
  assert.equal(other.timezone, 'America/New_York');
  assert.equal(other.locale, 'en-US');
  assert.equal(loadFingerprints()['test-profile-1'].userAgent, first.userAgent);
});

test('changing the proxy country updates only timezone/locale, not the device identity', (t) => {
  const backup = fs.existsSync(DATA_FILE) ? fs.readFileSync(DATA_FILE, 'utf8') : null;
  t.after(() => {
    if (backup === null) { try { fs.unlinkSync(DATA_FILE); } catch {} } else fs.writeFileSync(DATA_FILE, backup);
  });
  try { fs.unlinkSync(DATA_FILE); } catch {}

  const before = getOrCreateFingerprint('test-profile-3', 'IN', () => 0.2);
  const after = getOrCreateFingerprint('test-profile-3', 'US', () => 0.8);
  assert.equal(after.userAgent, before.userAgent);
  assert.deepEqual(after.viewport, before.viewport);
  assert.equal(after.platform, before.platform);
  assert.equal(after.timezone, 'America/New_York');
  assert.equal(after.locale, 'en-US');
  assert.equal(after.country, 'US');
});
