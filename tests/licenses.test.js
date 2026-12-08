const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { LicenseStore } = require('../src/licenses');
const { WhatsAppManager } = require('../src/whatsappManager');

function memoryStore() {
  let data = { licenses: [], sessions: [], adminSessions: [] };
  return new LicenseStore(
    () => JSON.parse(JSON.stringify(data)),
    (next) => { data = JSON.parse(JSON.stringify(next)); }
  );
}

test('license key: validity starts on first use and login sessions are unlimited', () => {
  const store = memoryStore();
  const { license, key } = store.createLicense({ label: 'Customer', validityDays: 90, maxWhatsAppAccounts: 2 });
  assert.match(key, /^SHWA-/);
  assert.equal(license.status, 'not_activated');
  assert.equal(license.expiresAt, null);

  const first = store.validateKey(key, { activate: true });
  assert.equal(first.ok, true);
  assert.ok(first.license.activatedAt);
  assert.ok(first.license.expiresAt);

  const token1 = store.createSession(license.id);
  const token2 = store.createSession(license.id);
  const token3 = store.createSession(license.id);
  assert.ok(store.validateSession(token1));
  assert.ok(store.validateSession(token2));
  assert.ok(store.validateSession(token3));
});

test('license key: regenerate, revoke and delete logout every session', () => {
  const store = memoryStore();
  const { license, key } = store.createLicense({ validityDays: 30, maxWhatsAppAccounts: 1 });
  assert.equal(store.validateKey(key, { activate: true }).ok, true);
  const oldToken = store.createSession(license.id);

  const regenerated = store.regenerateLicenseKey(license.id);
  assert.notEqual(regenerated.key, key);
  assert.equal(store.validateSession(oldToken), null);
  assert.equal(store.validateKey(key).ok, false);
  assert.equal(store.validateKey(regenerated.key).ok, true);

  const newToken = store.createSession(license.id);
  store.revokeLicense(license.id);
  assert.equal(store.validateSession(newToken), null);
  assert.equal(store.validateKey(regenerated.key).ok, false);

  store.reactivateLicense(license.id);
  const thirdToken = store.createSession(license.id);
  store.deleteLicense(license.id);
  assert.equal(store.validateSession(thirdToken), null);
  assert.equal(store.validateKey(regenerated.key).ok, false);
});

test('profile creation enforces WhatsApp account limit per license', () => {
  const manager = new WhatsAppManager();
  let data = { activeProfileId: null, activeProfileByLicense: {}, profiles: [] };
  manager.profiles = () => JSON.parse(JSON.stringify(data));
  manager.saveProfiles = (next) => { data = JSON.parse(JSON.stringify(next)); };

  manager.createProfile('One', '+919876543210', 'lic-1', 2);
  manager.createProfile('Two', '+919876543211', 'lic-1', 2);
  assert.throws(
    () => manager.createProfile('Three', '+919876543212', 'lic-1', 2),
    /WhatsApp account limit reached \(2\/2\)/
  );
  // Same phone under another license is a separate workspace.
  manager.createProfile('Other', '+919876543210', 'lic-2', 1);
  assert.equal(manager.profilesForLicense('lic-1').length, 2);
  assert.equal(manager.profilesForLicense('lic-2').length, 1);
});

test('existing connected profile can be assigned to a license without changing its identity', () => {
  const manager = new WhatsAppManager();
  let data = {
    activeProfileId: 'profile-existing',
    activeProfileByLicense: {},
    profiles: [{ id:'profile-existing', name:'Existing', phone:'+919876543210', licenseId:null, createdAt:'2026-12-08T00:00:00.000Z' }]
  };
  manager.profiles = () => JSON.parse(JSON.stringify(data));
  manager.saveProfiles = (next) => { data = JSON.parse(JSON.stringify(next)); };
  const result = manager.assignProfileToLicense('profile-existing', 'lic-1');
  assert.equal(result.profile.id, 'profile-existing');
  assert.equal(result.profile.licenseId, 'lic-1');
  assert.equal(data.activeProfileId, null);
  assert.equal(data.activeProfileByLicense['lic-1'], 'profile-existing');
  assert.equal(manager.profilesForLicense('lic-1').length, 1);
  assert.equal(manager.profilesForLicense(null).length, 0);
});

function request(port, { method = 'GET', path, host = 'whatsapp.softwarehub.tech', cookie = '', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        Host: host,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(cookie ? { Cookie: cookie } : {})
      }
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(text || '{}'); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function cookieFrom(response) {
  const setCookie = response.headers['set-cookie']?.[0] || '';
  return setCookie.split(';')[0];
}

test('server: admin generates key, customer limit enforced, key change logs out everywhere', async (t) => {
  process.env.ADMIN_PASSWORD = 'test-admin-password';
  delete require.cache[require.resolve('../server')];
  const app = require('../server');
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const adminHost = 'admin.whatsapp.softwarehub.tech';
  let licenseId = null;
  let customerCookie = '';
  const createdProfileIds = [];

  try {
    assert.equal((await request(port, { path: '/api/state' })).status, 401);

    const adminLogin = await request(port, {
      method: 'POST', path: '/api/admin/login', host: adminHost,
      body: { password: 'test-admin-password' }
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = cookieFrom(adminLogin);
    assert.match(adminCookie, /^wa_admin_session=/);

    const created = await request(port, {
      method: 'POST', path: '/api/admin/licenses', host: adminHost, cookie: adminCookie,
      body: { label: 'Test Customer', validityDays: 90, maxWhatsAppAccounts: 2, startsOnFirstUse: true }
    });
    assert.equal(created.status, 200);
    licenseId = created.json.license.id;
    const key = created.json.key;
    assert.match(key, /^SHWA-/);

    const login1 = await request(port, { method: 'POST', path: '/api/license/login', body: { key } });
    const login2 = await request(port, { method: 'POST', path: '/api/license/login', body: { key } });
    assert.equal(login1.status, 200);
    assert.equal(login2.status, 200);
    customerCookie = cookieFrom(login1);
    const customerCookie2 = cookieFrom(login2);
    assert.equal((await request(port, { path: '/api/state', cookie: customerCookie })).status, 200);
    assert.equal((await request(port, { path: '/api/state', cookie: customerCookie2 })).status, 200);

    for (const [name, phone] of [['License One', '+919700000001'], ['License Two', '+919700000002']]) {
      const profile = await request(port, {
        method: 'POST', path: '/api/profiles', cookie: customerCookie, body: { name, phone }
      });
      assert.equal(profile.status, 200);
      createdProfileIds.push(profile.json.id);
    }
    const third = await request(port, {
      method: 'POST', path: '/api/profiles', cookie: customerCookie,
      body: { name: 'License Three', phone: '+919700000003' }
    });
    assert.equal(third.status, 400);
    assert.match(third.json.error, /limit reached \(2\/2\)/);

    const regenerated = await request(port, {
      method: 'POST', path: `/api/admin/licenses/${licenseId}/regenerate`,
      host: adminHost, cookie: adminCookie, body: {}
    });
    assert.equal(regenerated.status, 200);
    assert.notEqual(regenerated.json.key, key);
    assert.equal((await request(port, { path: '/api/state', cookie: customerCookie })).status, 401);
    assert.equal((await request(port, { path: '/api/state', cookie: customerCookie2 })).status, 401);
    assert.equal((await request(port, { method: 'POST', path: '/api/license/login', body: { key } })).status, 401);

    const relogin = await request(port, {
      method: 'POST', path: '/api/license/login', body: { key: regenerated.json.key }
    });
    assert.equal(relogin.status, 200);
    customerCookie = cookieFrom(relogin);
    const state = await request(port, { path: '/api/state', cookie: customerCookie });
    assert.equal(state.json.profiles.length, 2);
    assert.equal(state.json.auth.maxWhatsAppAccounts, 2);

    for (const profileId of createdProfileIds.splice(0)) {
      assert.equal((await request(port, {
        method: 'DELETE', path: `/api/profiles/${profileId}`, cookie: customerCookie
      })).status, 200);
    }

    const deleted = await request(port, {
      method: 'DELETE', path: `/api/admin/licenses/${licenseId}`,
      host: adminHost, cookie: adminCookie
    });
    assert.equal(deleted.status, 200);
    licenseId = null;
    assert.equal((await request(port, { path: '/api/state', cookie: customerCookie })).status, 401);
    assert.equal((await request(port, {
      method: 'POST', path: '/api/license/login', body: { key: regenerated.json.key }
    })).status, 401);
  } finally {
    if (licenseId) {
      const { licenseStore } = require('../src/licenses');
      licenseStore.deleteLicense(licenseId);
    }
    delete process.env.ADMIN_PASSWORD;
  }
});
