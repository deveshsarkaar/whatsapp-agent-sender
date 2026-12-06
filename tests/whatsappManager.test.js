const test = require('node:test');
const assert = require('node:assert/strict');
const { WhatsAppManager } = require('../src/whatsappManager');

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
  assert.deepEqual(groups, [{ id: '123@g.us', name: 'Test Group', participants: null }]);
});
