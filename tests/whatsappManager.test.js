const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WhatsAppManager, reconnectDelayMs, isTransientDisconnectReason, clearStaleChromiumLocks, MAX_RECONNECT_ATTEMPTS } = require('../src/whatsappManager');

test('reconnect backoff is 10s, 30s, 60s, then capped at 5 minutes', () => {
  assert.equal(reconnectDelayMs(1), 10_000);
  assert.equal(reconnectDelayMs(2), 30_000);
  assert.equal(reconnectDelayMs(3), 60_000);
  assert.equal(reconnectDelayMs(4), 120_000);
  assert.equal(reconnectDelayMs(5), 300_000);
  assert.equal(reconnectDelayMs(10), 300_000);
  assert.equal(reconnectDelayMs(99), 300_000);
  assert.equal(MAX_RECONNECT_ATTEMPTS, 10);
});

test('logout / auth_failure are not transient, unknown drops are', () => {
  assert.equal(isTransientDisconnectReason('LOGOUT'), false);
  assert.equal(isTransientDisconnectReason('logout'), false);
  assert.equal(isTransientDisconnectReason('auth_failure'), false);
  assert.equal(isTransientDisconnectReason('UNPAIRED'), false);
  assert.equal(isTransientDisconnectReason(''), true);
  assert.equal(isTransientDisconnectReason(undefined), true);
  assert.equal(isTransientDisconnectReason('CONNECTION_LOST'), true);
  assert.equal(isTransientDisconnectReason('TIMEOUT'), true);
});

test('transient disconnect schedules a reconnect; forced logout does not', async () => {
  const manager = new WhatsAppManager();
  let starts = 0;
  manager.startProfile = async () => { starts += 1; return manager.getProfileState('p1'); };
  manager.state.set('p1', { status: 'ready', socketState: 'CONNECTED', connected: true, reconnectAttempts: 0, needsRelink: false });

  const scheduled = manager.handleDisconnect('p1', 'CONNECTION_LOST');
  assert.equal(scheduled, true);
  assert.equal(manager.getProfileState('p1').status, 'disconnected');
  assert.equal(manager.getProfileState('p1').reconnectAttempts, 1);
  assert.equal(manager.getProfileState('p1').lastDisconnectReason, 'CONNECTION_LOST');
  assert.ok(manager.getProfileState('p1').nextReconnectAt);
  assert.equal(manager.getProfileState('p1').needsRelink, false);
  manager.clearAllReconnectTimers();
  assert.equal(starts, 0); // not yet — the retry fires after the backoff delay

  const relink = manager.handleDisconnect('p1', 'LOGOUT');
  assert.equal(relink, false);
  assert.equal(manager.getProfileState('p1').needsRelink, true);
  assert.equal(manager.getProfileState('p1').reconnectAttempts, 0);
  assert.equal(manager.getProfileState('p1').nextReconnectAt, null);
  assert.match(manager.getProfileState('p1').error, /relink needed/i);
});

test('scheduleReconnect fires startProfile after the delay and stops after 10 attempts', async () => {
  const manager = new WhatsAppManager();
  let starts = 0;
  manager.startProfile = async () => { starts += 1; };
  manager.state.set('p1', { status: 'disconnected', reconnectAttempts: 0, needsRelink: false });

  assert.equal(manager.scheduleReconnect('p1', 10), true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(starts, 1);
  assert.equal(manager.getProfileState('p1').reconnectAttempts, 1);

  // Exhausted: no 11th retry, clear relink status instead.
  manager.state.set('p1', { status: 'disconnected', reconnectAttempts: 10, needsRelink: false, lastDisconnectReason: 'x' });
  assert.equal(manager.scheduleReconnect('p1', 10), false);
  assert.equal(manager.getProfileState('p1').needsRelink, true);
  assert.match(manager.getProfileState('p1').error, /relink needed/i);
  assert.equal(starts, 1);
});

test('auth failure stops retries and surfaces relink needed', () => {
  const manager = new WhatsAppManager();
  manager.state.set('p1', { status: 'ready', reconnectAttempts: 3, needsRelink: false });
  manager.scheduleReconnect('p1', 60_000);
  assert.ok(manager.reconnectTimers.has('p1'));

  manager.handleAuthFailure('p1', 'auth_failure');
  assert.equal(manager.getProfileState('p1').status, 'auth_failure');
  assert.equal(manager.getProfileState('p1').needsRelink, true);
  assert.equal(manager.getProfileState('p1').reconnectAttempts, 0);
  assert.equal(manager.reconnectTimers.has('p1'), false);
  assert.equal(manager.scheduleReconnect('p1', 10), false);
  assert.match(manager.getProfileState('p1').error, /relink needed/i);
});

test('keepalive marks a connected client seen and reconnects a dead one', async () => {
  const manager = new WhatsAppManager();
  manager.profiles = () => ({ activeProfileId: 'p1', profiles: [{ id: 'p1' }] });
  manager.hasSavedSession = () => true;
  let starts = 0;
  manager.startProfile = async () => { starts += 1; };
  manager.clients.set('p1', { getState: async () => 'CONNECTED', destroy: async () => {} });
  manager.state.set('p1', { status: 'ready', socketState: 'CONNECTED', connected: true, reconnectAttempts: 0, needsRelink: false, lastSeen: null });

  await manager.checkKeepaliveOnce();
  assert.ok(manager.getProfileState('p1').lastSeen);
  assert.equal(starts, 0);

  // getState now times out (never resolves) on a supposedly-ready client.
  // One missed probe must not flap a healthy connection; the second does.
  manager.keepaliveTimeoutMs = 10;
  manager.destroyTimeoutMs = 10;
  manager.clients.set('p1', { getState: () => new Promise(() => {}), destroy: async () => {} });
  await manager.checkKeepaliveOnce();
  assert.equal(manager.getProfileState('p1').status, 'ready');
  assert.equal(manager.getProfileState('p1').keepaliveFailures, 1);
  assert.equal(manager.reconnectTimers.has('p1'), false);

  await manager.checkKeepaliveOnce();
  assert.equal(manager.getProfileState('p1').status, 'disconnected');
  assert.equal(manager.getProfileState('p1').reconnectAttempts, 1);
  assert.ok(manager.reconnectTimers.has('p1'));
  manager.clearAllReconnectTimers();
  manager.stopKeepalive();
});

test('ensureReady tries one reconnect for a disconnected profile', async () => {
  const manager = new WhatsAppManager();
  const fakeClient = {
    info: { pushname: 'Test', wid: { _serialized: '919999999999@c.us' } },
    getState: async () => 'CONNECTED',
    getChats: async () => []
  };
  manager.profiles = () => ({ activeProfileId: 'p1', profiles: [{ id: 'p1' }] });
  manager.startProfile = async () => {
    manager.clients.set('p1', fakeClient);
    manager.setProfileState('p1', { status: 'ready', socketState: 'CONNECTED', connected: true });
    return manager.getProfileState('p1');
  };
  manager.state.set('p1', { status: 'disconnected', reconnectAttempts: 0, needsRelink: false, error: 'dropped' });

  const client = await manager.ensureReady('p1', 5000);
  assert.equal(client, fakeClient);
});

test('publicState exposes lastSeen / disconnect / reconnect fields', () => {
  const manager = new WhatsAppManager();
  manager.profiles = () => ({ activeProfileId: 'p1', profiles: [{ id: 'p1', name: 'Main' }] });
  manager.state.set('p1', { status: 'disconnected', connected: false, lastSeen: '2026-12-07T00:00:00.000Z', lastDisconnectAt: '2026-12-07T01:00:00.000Z', lastDisconnectReason: 'CONNECTION_LOST', reconnectAttempts: 2, nextReconnectAt: '2026-12-07T01:01:00.000Z', needsRelink: false });

  const state = manager.publicState();
  assert.equal(state.profiles[0].lastSeen, '2026-12-07T00:00:00.000Z');
  assert.equal(state.profiles[0].lastDisconnectReason, 'CONNECTION_LOST');
  assert.equal(state.profiles[0].reconnectAttempts, 2);
  assert.equal(state.profiles[0].nextReconnectAt, '2026-12-07T01:01:00.000Z');
  assert.equal(state.profiles[0].needsRelink, false);
});

test('syncClientState marks CONNECTED socket as connected', async () => {
  const manager = new WhatsAppManager();
  manager.clients.set('p1', {
    info: { pushname: 'Test', wid: { _serialized: '919999999999@c.us' } },
    getState: async () => 'CONNECTED'
  });
  manager.state.set('p1', { status: 'qr', qrDataUrl: 'x', pairingCode: null, info: null, error: null });

  const state = await manager.syncClientState('p1');

  assert.equal(state.connected, true);
  assert.equal(state.status, 'ready');
  assert.equal(state.qrDataUrl, null);
});

test('createProfile supports multiple accounts and dedupes same phone', () => {
  const manager = new WhatsAppManager();
  let data = { activeProfileId: null, profiles: [] };
  manager.profiles = () => data;
  manager.saveProfiles = (next) => { data = next; };

  const first = manager.createProfile('Main', '9876543210');
  const second = manager.createProfile('Sales', '+91 91234 56789');
  const duplicate = manager.createProfile('Main Again', '+919876543210');

  assert.notEqual(first.id, second.id);
  assert.equal(data.profiles.length, 2);
  assert.equal(duplicate.id, first.id);
  assert.equal(data.activeProfileId, first.id);
  assert.equal(first.phone, '+919876543210');
  assert.equal(second.phone, '+919123456789');
});

test('ensureReady promotes authenticated client after chats load', async () => {
  const manager = new WhatsAppManager();
  const fakeClient = {
    info: { pushname: 'Test', wid: { _serialized: '919999999999@c.us' } },
    getState: async () => 'CONNECTED',
    getChats: async () => [
      { id: { _serialized: '123@g.us', server: 'g.us' }, name: 'Test Group', participants: [] },
      { id: { _serialized: '919999999999@c.us', server: 'c.us' }, name: 'Direct Chat' }
    ]
  };
  manager.clients.set('p1', fakeClient);
  manager.state.set('p1', { status: 'authenticated', qrDataUrl: null, pairingCode: null, info: null, error: null, socketState: 'CONNECTED' });

  const client = await manager.ensureReady('p1', 2000);
  const groups = await manager.listGroups('p1');

  assert.equal(client, fakeClient);
  assert.equal(manager.getProfileState('p1').status, 'ready');
  assert.deepEqual(groups, [{ id: '123@g.us', name: 'Test Group', participants: null, type: 'group', parentGroupId: null, communityId: null, isCommunityAnnouncement: false, isCommunityGroup: false }]);
});

test('clearStaleChromiumLocks removes an old-container lock but preserves session data', () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-session-'));
  try {
    fs.writeFileSync(path.join(sessionDir, 'session-data.txt'), 'keep me');
    fs.symlinkSync('old-container-12345', path.join(sessionDir, 'SingletonLock'));
    fs.symlinkSync('cookie-target', path.join(sessionDir, 'SingletonCookie'));
    fs.writeFileSync(path.join(sessionDir, 'SingletonSocket'), '');

    const result = clearStaleChromiumLocks(sessionDir, { hostname: 'new-container' });

    assert.equal(result.active, false);
    assert.deepEqual(result.removed.sort(), ['SingletonCookie', 'SingletonLock', 'SingletonSocket']);
    assert.equal(fs.readFileSync(path.join(sessionDir, 'session-data.txt'), 'utf8'), 'keep me');
    assert.equal(fs.existsSync(path.join(sessionDir, 'SingletonLock')), false);
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('clearStaleChromiumLocks keeps a live Chromium lock for the same session', () => {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-session-'));
  try {
    fs.symlinkSync('this-host-4242', path.join(sessionDir, 'SingletonLock'));

    const active = clearStaleChromiumLocks(sessionDir, {
      hostname: 'this-host',
      processCmdline: () => `/usr/bin/chromium --user-data-dir=${sessionDir}`
    });
    assert.equal(active.active, true);
    assert.deepEqual(active.removed, []);
    assert.equal(fs.lstatSync(path.join(sessionDir, 'SingletonLock')).isSymbolicLink(), true);

    const dead = clearStaleChromiumLocks(sessionDir, {
      hostname: 'this-host',
      processCmdline: () => null
    });
    assert.equal(dead.active, false);
    assert.deepEqual(dead.removed, ['SingletonLock']);
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
});

test('startProfile serializes duplicate starts for one profile', async () => {
  const manager = new WhatsAppManager();
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  manager.startProfileOnce = async () => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return manager.getProfileState('p1');
  };

  await Promise.all([manager.startProfile('p1'), manager.startProfile('p1')]);

  assert.equal(calls, 2);
  assert.equal(maxActive, 1);
});

test('a stale client disconnect cannot disconnect its replacement', () => {
  const manager = new WhatsAppManager();
  const oldClient = {};
  const newClient = {};
  manager.clients.set('p1', newClient);
  manager.state.set('p1', { status: 'ready', socketState: 'CONNECTED', connected: true, reconnectAttempts: 0, needsRelink: false });

  const handled = manager.handleDisconnect('p1', 'CONNECTION_LOST', oldClient);

  assert.equal(handled, false);
  assert.equal(manager.clients.get('p1'), newClient);
  assert.equal(manager.getProfileState('p1').status, 'ready');
  assert.equal(manager.reconnectTimers.has('p1'), false);
});

test('scheduled reconnect preserves a pending pairing-code connect', async () => {
  const manager = new WhatsAppManager();
  let seenOptions = null;
  manager.startProfile = async (id, options) => { seenOptions = options; };
  manager.state.set('p1', {
    status: 'error',
    reconnectAttempts: 0,
    needsRelink: false,
    connectMode: 'pairing',
    pairPhoneNumber: '919999999999'
  });

  assert.equal(manager.scheduleReconnect('p1', 10), true);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(seenOptions.rotateProxy, true);
  assert.equal(seenOptions.connectMode, 'pairing');
  assert.equal(seenOptions.pairPhoneNumber, '919999999999');
});

test('autoStartSavedProfiles starts saved profiles one at a time', async () => {
  const manager = new WhatsAppManager();
  manager.autoStartPollMs = 5;
  manager.profiles = () => ({ activeProfileId: 'p1', profiles: [{ id: 'p1' }, { id: 'p2' }] });
  manager.hasSavedSession = () => true;
  const events = [];
  manager.startProfile = async (id) => {
    events.push(`start:${id}`);
    manager.setProfileState(id, { status: 'starting' });
    setTimeout(() => {
      events.push(`ready:${id}`);
      manager.setProfileState(id, { status: 'ready', socketState: 'CONNECTED' });
    }, 20);
    return manager.getProfileState(id);
  };

  const started = await manager.autoStartSavedProfiles({ settleTimeoutMs: 1000 });

  assert.deepEqual(started, ['p1', 'p2']);
  assert.deepEqual(events, ['start:p1', 'ready:p1', 'start:p2', 'ready:p2']);
});

test('destroyClient kills a wedged Chromium instead of blocking reconnect', async () => {
  const manager = new WhatsAppManager();
  manager.destroyTimeoutMs = 10;
  manager.destroyKillWaitMs = 10;
  let killedWith = null;
  const browserProcess = {
    killed: false,
    kill(signal) { killedWith = signal; this.killed = true; }
  };
  manager.clients.set('p1', {
    destroy: () => new Promise(() => {}),
    pupBrowser: { process: () => browserProcess }
  });

  await manager.destroyClient('p1');

  assert.equal(killedWith, 'SIGKILL');
  assert.equal(manager.clients.has('p1'), false);
  assert.equal(manager.destroyPromises.has('p1'), false);
});
