const test = require('node:test');
const assert = require('node:assert/strict');
const { parseInviteCode, generateNumberSeries, summarizeTarget } = require('../src/groupTools');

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

test('generateNumberSeries builds capped Indian number series', () => {
  const series = generateNumberSeries('9876543210', '9876543212');
  assert.equal(series.total, 3);
  assert.deepEqual(series.numbers, ['+919876543210', '+919876543211', '+919876543212']);
});
