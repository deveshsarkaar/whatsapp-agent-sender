const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInviteCode, generateNumberSeries, summarizeTarget, listTargets, addParticipantsBatch, normalizeAddDelays, addDelayWarning, inviteMessageForGroup } = require('../src/groupTools');

const MY_WID = '919999999999@c.us';

function makeAddSetup({ addBehavior, inviteCode = 'AbCdEf123456' } = {}) {
  const sent = [];
  const sleeps = [];
  const chat = {
    isGroup: true,
    participants: [{ id: { _serialized: MY_WID }, isSuperAdmin: true }],
    addParticipants: addBehavior,
    getInviteCode: async () => inviteCode
  };
  const client = {
    info: { wid: { _serialized: MY_WID } },
    getChatById: async () => chat,
    sendMessage: async (id, text) => { sent.push({ id, text }); return { id: { _serialized: 'wamid.1' } }; }
  };
  const manager = { ensureReady: async () => client };
  const sleep = async (ms) => { sleeps.push(ms); };
  return { manager, client, chat, sent, sleeps, sleep };
}

test('normalizeAddDelays clamps delay to 5s minimum and keeps 0 batch delay', () => {
  assert.deepEqual(normalizeAddDelays({}), { delayMs: 8000, batchDelayMs: 60000 });
  assert.deepEqual(normalizeAddDelays({ delayMs: 1000, batchDelayMs: 10000 }), { delayMs: 5000, batchDelayMs: 10000 });
  assert.deepEqual(normalizeAddDelays({ delayMs: 12000, batchDelayMs: 0 }), { delayMs: 12000, batchDelayMs: 0 });
  assert.deepEqual(normalizeAddDelays({ batchDelayMs: 9999999 }), { delayMs: 8000, batchDelayMs: 600000 });
});

test('addDelayWarning flags low per-number and batch delays', () => {
  assert.match(addDelayWarning({ delayMs: 5000 }), /risk of the number being banned/);
  assert.match(addDelayWarning({ delayMs: 8000, batchDelayMs: 10000 }), /risk of the number being banned/);
  assert.equal(addDelayWarning({ delayMs: 8000, batchDelayMs: 60000 }), null);
});

test('inviteMessageForGroup contains group name and invite link', () => {
  const text = inviteMessageForGroup('Resellers 1', 'https://chat.whatsapp.com/AbCdEf123456');
  assert.match(text, /Resellers 1/);
  assert.match(text, /https:\/\/chat\.whatsapp\.com\/AbCdEf123456/);
});

test('addParticipantsBatch marks success as added', async () => {
  const { manager, sleeps, sleep } = makeAddSetup({ addBehavior: async () => [{ status: 200 }] });
  const { results } = await addParticipantsBatch(manager, 'p1', '123@g.us', ['+919876543210'], { delayMs: 5000, batchDelayMs: 0, sleep });
  assert.equal(results[0].status, 'added');
  assert.deepEqual(sleeps, [5000]);
});

test('addParticipantsBatch invites on privacy failure with invite link', async () => {
  const { manager, sent, sleep } = makeAddSetup({ addBehavior: async () => { throw new Error('privacy: cannot add this participant'); } });
  const { results } = await addParticipantsBatch(manager, 'p1', '123@g.us', ['+919876543210'], { delayMs: 5000, batchDelayMs: 0, sleep });
  assert.equal(results[0].status, 'invited');
  assert.equal(results[0].inviteLink, 'https://chat.whatsapp.com/AbCdEf123456');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, '919876543210@c.us');
  assert.match(sent[0].text, /chat\.whatsapp\.com\/AbCdEf123456/);
});

test('addParticipantsBatch invites on 403 result status too', async () => {
  const { manager, sent, sleep } = makeAddSetup({ addBehavior: async () => [{ status: 403 }] });
  const { results } = await addParticipantsBatch(manager, 'p1', '123@g.us', ['+919876543210'], { delayMs: 5000, batchDelayMs: 0, sleep });
  assert.equal(results[0].status, 'invited');
  assert.equal(sent.length, 1);
});

test('addParticipantsBatch does not invite when inviteOnFail is false', async () => {
  const { manager, sent, sleep } = makeAddSetup({ addBehavior: async () => { throw new Error('privacy: cannot add this participant'); } });
  const { results } = await addParticipantsBatch(manager, 'p1', '123@g.us', ['+919876543210'], { delayMs: 5000, batchDelayMs: 0, inviteOnFail: false, sleep });
  assert.equal(results[0].status, 'failed');
  assert.equal(sent.length, 0);
});

test('addParticipantsBatch does not invite on fatal disconnect and stops', async () => {
  const { manager, sent, sleep } = makeAddSetup({ addBehavior: async () => { throw new Error('disconnected from WhatsApp'); } });
  const { results } = await addParticipantsBatch(manager, 'p1', '123@g.us', ['+919876543210', '+919876543211'], { delayMs: 5000, batchDelayMs: 60000, sleep });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'failed');
  assert.equal(sent.length, 0);
});

test('addParticipantsBatch applies batch delay after a batch', async () => {
  const { manager, sleeps, sleep } = makeAddSetup({ addBehavior: async () => [{ status: 200 }] });
  await addParticipantsBatch(manager, 'p1', '123@g.us', ['+919876543210', '+919876543211'], { delayMs: 5000, batchDelayMs: 60000, sleep });
  assert.deepEqual(sleeps, [5000, 5000, 60000]);
});

test('addParticipantsBatch reports failed when invite link cannot be fetched', async () => {
  const { manager, sent, sleep } = makeAddSetup({ addBehavior: async () => { throw new Error('privacy: cannot add'); }, inviteCode: null });
  const { results } = await addParticipantsBatch(manager, 'p1', '123@g.us', ['+919876543210'], { delayMs: 5000, batchDelayMs: 0, sleep });
  assert.equal(results[0].status, 'failed');
  assert.match(results[0].reason, /invite link not found/);
  assert.equal(sent.length, 0);
});

test('parseInviteCode extracts WhatsApp group invite code', () => {
  assert.equal(parseInviteCode('https://chat.whatsapp.com/AbCdEf123456'), 'AbCdEf123456');
  assert.equal(parseInviteCode('not a link'), null);
});

test('summarizeTarget marks own admin community/channel targets', () => {
  const target = summarizeTarget({
    id: { _serialized: '123@g.us' },
    name: 'My Community',
    isGroup: true,
    isCommunityAnnouncement: true,
    participants: [{ id: { _serialized: '919999999999@c.us' }, isSuperAdmin: true }]
  }, '919999999999@c.us');
  assert.equal(target.type, 'community_announcement');
  assert.equal(target.own, true);
  assert.equal(target.canSend, true);
});

test('summarizeTarget detects community subgroup from linked parent metadata', () => {
  const target = summarizeTarget({
    id: { _serialized: '456@g.us', server: 'g.us' },
    name: 'Community Subgroup',
    isGroup: true,
    groupMetadata: {
      linkedParentGroupId: { _serialized: '123@g.us' },
      participants: []
    }
  }, '919999999999@c.us');
  assert.equal(target.type, 'community_group');
  assert.equal(target.parentGroupId, '123@g.us');
  assert.equal(target.communityId, '123@g.us');
  assert.equal(target.canSend, true);
});

test('listTargets includes communities and channels from chats/channels', async () => {
  const chats = [
    { id: { _serialized: '123@g.us', server: 'g.us' }, name: 'Community', isGroup: true, groupMetadata: { isParentGroup: true, participants: [{ id: { _serialized: '919999999999@c.us' }, isSuperAdmin: true }] } },
    { id: { _serialized: '456@g.us', server: 'g.us' }, name: 'Subgroup', isGroup: true, groupMetadata: { linkedParentGroupId: { _serialized: '123@g.us' }, participants: [] } }
  ];
  const channels = [
    { id: { _serialized: '789@newsletter', server: 'newsletter' }, name: 'Channel', isChannel: true, channelMetadata: { membershipType: 'owner' } }
  ];
  const manager = {
    ensureReady: async () => ({ info: { wid: { _serialized: '919999999999@c.us' } }, getChannels: async () => channels }),
    getProfileState: () => ({ info: { wid: '919999999999@c.us' } }),
    getChatsWithRetry: async () => chats
  };
  const targets = await listTargets(manager, 'p1', { ownOnly: true });
  assert.deepEqual(targets.map((t) => t.type).sort(), ['channel', 'community_announcement', 'community_group']);
});

test('generateNumberSeries builds capped Indian number series', () => {
  const series = generateNumberSeries('9876543210', '9876543212');
  assert.equal(series.total, 3);
  assert.deepEqual(series.numbers, ['+919876543210', '+919876543211', '+919876543212']);
});
