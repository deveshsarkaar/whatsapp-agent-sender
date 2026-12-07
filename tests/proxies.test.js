const test = require('node:test');
const assert = require('node:assert/strict');
const {
  USER_AGENTS,
  randomUserAgent,
  timezoneForCountry,
  localeForCountry,
  proxyLabel,
  sanitizeProxy,
  validateProxyInput,
  pickProxy,
  rotateProxy,
  buildProxyClientOptions
} = require('../src/proxies');
const { WhatsAppManager } = require('../src/whatsappManager');

const proxyA = { id: 'proxy-a', host: 'a.resi.example', port: 10001, username: 'user-a', password: 'secret-a', country: 'IN', city: 'Mumbai', label: 'India 1', enabled: true };
const proxyB = { id: 'proxy-b', host: 'b.resi.example', port: 10002, username: 'user-b', password: 'secret-b', country: 'US', city: 'New York', label: 'USA 1', enabled: true };
const proxyOff = { id: 'proxy-off', host: 'c.resi.example', port: 10003, username: '', password: '', country: 'GB', city: '', label: '', enabled: false };

test('validateProxyInput normalises a proxy and rejects bad port / half credentials', () => {
  const proxy = validateProxyInput({ host: '  brd.superproxy.io ', port: '22225', username: 'u1', password: 'p1', country: 'in', city: 'Delhi', label: 'IN Delhi' });
  assert.equal(proxy.host, 'brd.superproxy.io');
  assert.equal(proxy.port, 22225);
  assert.equal(proxy.country, 'IN');
  assert.equal(proxy.enabled, true);
  assert.ok(proxy.id.startsWith('proxy-'));
  assert.throws(() => validateProxyInput({ host: 'x.example', port: 0 }), /port/i);
  assert.throws(() => validateProxyInput({ host: 'x.example', port: 70000 }), /port/i);
  assert.throws(() => validateProxyInput({ host: '', port: 1234 }), /host/i);
  assert.throws(() => validateProxyInput({ host: 'x.example', port: 1234, username: 'u1' }), /username aur password/i);
});

test('sanitizeProxy strips the password and reports hasPassword', () => {
  const clean = sanitizeProxy(proxyA);
  assert.equal(clean.password, undefined);
  assert.equal(clean.hasPassword, true);
  assert.equal(clean.host, 'a.resi.example');
  assert.equal(sanitizeProxy({ ...proxyA, password: '' }).hasPassword, false);
  assert.equal(sanitizeProxy(null), null);
});

test('pickProxy: assigned enabled proxy wins, disabled assigned falls back to random, none returns null', () => {
  const proxies = [proxyA, proxyB, proxyOff];
  assert.equal(pickProxy(proxies, 'proxy-b', () => 0).id, 'proxy-b');
  // Assigned proxy is disabled -> random enabled proxy (deterministic random picks first enabled).
  assert.equal(pickProxy(proxies, 'proxy-off', () => 0).id, 'proxy-a');
  assert.equal(pickProxy(proxies, 'proxy-missing', () => 0).id, 'proxy-a');
  assert.equal(pickProxy([], null, () => 0), null);
  assert.equal(pickProxy([proxyOff], null, () => 0), null);
});

test('validateProxyInput stores protocol and session type, defaults http/sticky', () => {
  const def = validateProxyInput({ host: 'h.example', port: 8080 });
  assert.equal(def.protocol, 'http');
  assert.equal(def.sessionType, 'sticky');
  const socks = validateProxyInput({ host: 'h.example', port: 1080, protocol: 'SOCKS5', sessionType: 'rotating' });
  assert.equal(socks.protocol, 'socks5');
  assert.equal(socks.sessionType, 'rotating');
  assert.equal(validateProxyInput({ host: 'h.example', port: 8080, protocol: 'https' }).protocol, 'https');
  assert.throws(() => validateProxyInput({ host: 'h.example', port: 8080, protocol: 'ftp' }), /protocol/i);
  assert.equal(validateProxyInput({ host: 'h.example', port: 8080, sessionType: 'bogus' }).sessionType, 'sticky');
});

test('pickProxy: explicit none never falls back to a random proxy', () => {
  assert.equal(pickProxy([proxyA, proxyB], 'none', () => 0), null);
  assert.equal(pickProxy([proxyA, proxyB], null, () => 0).id, 'proxy-a');
});

test('buildProxyClientOptions uses the proxy protocol scheme', () => {
  const socks = buildProxyClientOptions({ ...proxyA, protocol: 'socks5' }, () => 0);
  assert.ok(socks.args.includes('--proxy-server=socks5://a.resi.example:10001'));
  const https = buildProxyClientOptions({ ...proxyA, protocol: 'https' }, () => 0);
  assert.ok(https.args.includes('--proxy-server=https://a.resi.example:10001'));
  const legacy = buildProxyClientOptions({ ...proxyA, protocol: undefined }, () => 0);
  assert.ok(legacy.args.includes('--proxy-server=http://a.resi.example:10001'));
});

test('manager: setProfileProxy accepts none; sticky proxy does not rotate on reconnect', () => {
  const manager = new WhatsAppManager();
  const profilesData = { activeProfileId: 'p1', profiles: [{ id: 'p1', name: 'Main', phone: '+911234567890', proxyId: null }] };
  manager.profiles = () => profilesData;
  manager.saveProfiles = () => {};
  const stickyA = { ...proxyA, sessionType: 'sticky' };
  const rotatingB = { ...proxyB, sessionType: 'rotating' };
  manager.getProxies = () => [stickyA, rotatingB, proxyOff];

  assert.equal(manager.setProfileProxy('p1', 'none').proxyId, 'none');
  assert.equal(manager.resolveProxy('p1'), null); // explicit no proxy: VPS IP
  assert.equal(manager.setProfileProxy('p1', null).proxyId, null);

  // Sticky assigned proxy stays on reconnect.
  manager.setProfileProxy('p1', 'proxy-a');
  manager.state.set('p1', { ...manager.getProfileState('p1'), currentProxyId: 'proxy-a' });
  assert.equal(manager.resolveProxy('p1', { rotateProxy: true, randomFn: () => 0 }).id, 'proxy-a');
  // Rotating assigned proxy rotates away.
  manager.setProfileProxy('p1', 'proxy-b');
  manager.state.set('p1', { ...manager.getProfileState('p1'), currentProxyId: 'proxy-b' });
  assert.equal(manager.resolveProxy('p1', { rotateProxy: true, randomFn: () => 0 }).id, 'proxy-a');
});

test('rotateProxy picks a different enabled proxy, null when there is no other', () => {
  assert.equal(rotateProxy([proxyA, proxyB], 'proxy-a', () => 0).id, 'proxy-b');
  assert.equal(rotateProxy([proxyA, proxyB], 'proxy-b', () => 0.99).id, 'proxy-a');
  assert.equal(rotateProxy([proxyA], 'proxy-a', () => 0), null);
  assert.equal(rotateProxy([proxyA, proxyOff], 'proxy-a', () => 0), null);
  assert.equal(rotateProxy([], 'proxy-a', () => 0), null);
});

test('buildProxyClientOptions wires proxy-server, auth, user-agent, timezone and locale', () => {
  const opts = buildProxyClientOptions(proxyA, () => 0);
  assert.ok(opts.args.includes('--proxy-server=http://a.resi.example:10001'));
  assert.ok(opts.args.includes('--lang=en-IN'));
  assert.equal(opts.userAgent, USER_AGENTS[0]);
  assert.equal(opts.timezone, 'Asia/Kolkata');
  assert.equal(opts.locale, 'en-IN');
  assert.deepEqual(opts.proxyAuthentication, { username: 'user-a', password: 'secret-a' });
  assert.equal(opts.proxy, proxyA);

  const us = buildProxyClientOptions(proxyB, () => 0);
  assert.equal(us.timezone, 'America/New_York');
  assert.equal(us.locale, 'en-US');

  const noAuth = buildProxyClientOptions({ ...proxyA, username: '', password: '' }, () => 0);
  assert.equal(noAuth.proxyAuthentication, undefined);
  assert.equal(buildProxyClientOptions(null), null);
});

test('random user-agent is from the list; country timezone/locale map is known', () => {
  assert.ok(USER_AGENTS.includes(randomUserAgent(() => 0)));
  assert.equal(timezoneForCountry('IN'), 'Asia/Kolkata');
  assert.equal(timezoneForCountry('AE'), 'Asia/Dubai');
  assert.equal(timezoneForCountry('XX'), null);
  assert.equal(localeForCountry('GB'), 'en-GB');
  assert.equal(localeForCountry(''), null);
  assert.equal(proxyLabel(proxyA), 'India 1 (IN / Mumbai)');
  assert.equal(proxyLabel({ host: 'h.example', port: 1234, country: '', city: '' }), 'h.example:1234');
});

test('manager: setProfileProxy validates profile and proxy; resolveProxy honours assignment and rotation', () => {
  const manager = new WhatsAppManager();
  const profilesData = { activeProfileId: 'p1', profiles: [{ id: 'p1', name: 'Main', phone: '+911234567890', proxyId: 'proxy-b' }] };
  manager.profiles = () => profilesData;
  manager.saveProfiles = () => {};
  manager.getProxies = () => [proxyA, proxyB, proxyOff];

  assert.equal(manager.resolveProxy('p1').id, 'proxy-b'); // assigned wins
  manager.state.set('p1', { ...manager.getProfileState('p1'), currentProxyId: 'proxy-b', currentProxyLabel: 'USA 1' });
  assert.equal(manager.resolveProxy('p1', { rotateProxy: true, randomFn: () => 0 }).id, 'proxy-a'); // rotates away

  const updated = manager.setProfileProxy('p1', 'proxy-a');
  assert.equal(updated.proxyId, 'proxy-a');
  assert.equal(manager.setProfileProxy('p1', null).proxyId, null);
  assert.throws(() => manager.setProfileProxy('p1', 'proxy-missing'), /Proxy not found/);
  assert.throws(() => manager.setProfileProxy('p-missing', null), /Profile not found/);
});

test('manager: reconnect rotation passes rotateProxy to startProfile', async () => {
  const manager = new WhatsAppManager();
  const seen = [];
  manager.startProfile = async (id, options) => { seen.push(options); return manager.getProfileState(id); };
  manager.state.set('p1', { status: 'disconnected', reconnectAttempts: 0, needsRelink: false });

  assert.equal(manager.scheduleReconnect('p1', 10), true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].rotateProxy, true);
  manager.clearAllReconnectTimers();
});
