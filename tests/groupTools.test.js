const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInviteCode, generateNumberSeries, summarizeTarget, listTargets } = require('../src/groupTools');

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
