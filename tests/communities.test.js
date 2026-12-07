const test = require('node:test');
const assert = require('node:assert/strict');
const {
  groupChatsByCommunity, memberRowFromParticipant, getCommunityMembers
} = require('../src/groupTools');

function fakeChat(id, name, extra = {}) {
  return {
    id: { _serialized: id },
    isGroup: true,
    name,
    groupMetadata: { participants: [] },
    participants: [],
    ...extra
  };
}

test('groupChatsByCommunity groups announcement + subgroups, drops plain groups', () => {
  const targets = [
    { id: '120363111111111111@g.us', name: 'Software HUB', type: 'community_announcement', communityId: '120363111111111111@g.us', parentGroupId: null },
    { id: '120363222222222222@g.us', name: 'VIP Resellers', type: 'community_group', communityId: '120363111111111111@g.us', parentGroupId: '120363111111111111@g.us' },
    { id: '120363333333333333@g.us', name: 'General Chat', type: 'community_group', communityId: '120363111111111111@g.us', parentGroupId: '120363111111111111@g.us' },
    { id: '120363444444444444@g.us', name: 'Just a group', type: 'group', communityId: null, parentGroupId: null }
  ];
  const communities = groupChatsByCommunity(targets);
  assert.equal(communities.length, 1);
  assert.equal(communities[0].id, '120363111111111111@g.us');
  assert.equal(communities[0].name, 'Software HUB');
  assert.equal(communities[0].subgroups.length, 2);
});

test('memberRowFromParticipant never treats Chat ID digits as a phone number', () => {
  const lid = memberRowFromParticipant(
    { id: { _serialized: '198337429000229@lid' }, isAdmin: true },
    'Community: Software HUB',
    { pushname: 'Devesh' }
  );
  assert.deepEqual(lid, {
    name: 'Devesh', number: '', chatId: '198337429000229@lid',
    source: 'Community: Software HUB', participantRole: 'Admin'
  });
  const owner = memberRowFromParticipant(
    { id: { _serialized: '257706845835337@lid' }, isSuperAdmin: true },
    'Community: Software HUB',
    null
  );
  assert.equal(owner.participantRole, 'Owner');
  assert.equal(owner.name, '');
  const phone = memberRowFromParticipant(
    { id: { _serialized: '919876543210@c.us' }, isAdmin: false },
    'Community: Software HUB',
    { pushname: 'Asha' }
  );
  assert.equal(phone.number, '919876543210');
  assert.equal(phone.participantRole, 'Member');
});

test('getCommunityMembers dedupes members across subgroups', async () => {
  const announcement = fakeChat('120363111111111111@g.us', 'Software HUB', { isCommunityAnnouncement: true });
  const subgroup = fakeChat('120363222222222222@g.us', 'VIP Resellers', {
    parentGroupId: { _serialized: '120363111111111111@g.us' }
  });
  const chatsById = {
    '120363111111111111@g.us': {
      participants: [
        { id: { _serialized: '111111111111111@lid' }, isAdmin: true },
        { id: { _serialized: '222222222222222@lid' }, isAdmin: false }
      ]
    },
    '120363222222222222@g.us': {
      participants: [
        { id: { _serialized: '222222222222222@lid' }, isAdmin: false },
        { id: { _serialized: '333333333333333@lid' }, isAdmin: false }
      ]
    }
  };
  const contacts = {
    '111111111111111@lid': { pushname: 'Devesh' },
    '222222222222222@lid': { pushname: 'Asha' },
    '333333333333333@lid': null
  };
  const client = {
    getChatById: async (id) => chatsById[id] || { participants: [] },
    getContactById: async (id) => contacts[id] || null
  };
  const manager = {
    ensureReady: async () => client,
    getChatsWithRetry: async () => [announcement, subgroup],
    getProfileState: () => ({})
  };
  const result = await getCommunityMembers(manager, 'p1', ['120363111111111111@g.us']);
  assert.equal(result.count, 3); // 222... appears in both groups, counted once
  assert.deepEqual(result.rows.map((r) => r.chatId).sort(), [
    '111111111111111@lid', '222222222222222@lid', '333333333333333@lid'
  ]);
  assert.equal(result.rows.find((r) => r.chatId === '111111111111111@lid').name, 'Devesh');
  assert.equal(result.rows.find((r) => r.chatId === '333333333333333@lid').name, '');
  assert.equal(result.communities[0].members, 3);
});
