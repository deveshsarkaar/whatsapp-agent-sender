const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const {
  normalizeSenderId, extractSenderIdsFromText,
  extractSenderIdsFromWorkbookBuffer, extractPhonesFromText
} = require('../src/phone');
const { sendToRecipients } = require('../src/sender');

test('normalizeSenderId accepts only explicit @lid values', () => {
  assert.equal(normalizeSenderId('123456789012345@lid'), '123456789012345@lid');
  assert.equal(normalizeSenderId('123456789012345@LID'), '123456789012345@lid');
  assert.equal(normalizeSenderId('  123456789012345@lid  '), '123456789012345@lid');
  // Bare digits are phone numbers, never Sender IDs.
  assert.equal(normalizeSenderId('9876543210'), null);
  assert.equal(normalizeSenderId('123456789012345'), null);
  assert.equal(normalizeSenderId('123456789012345@c.us'), null);
  assert.equal(normalizeSenderId(''), null);
  assert.equal(normalizeSenderId(null), null);
});

test('extractSenderIdsFromText finds @lid values and dedupes', () => {
  assert.deepEqual(
    extractSenderIdsFromText('send to 111111111111111@lid and 222222222222222@lid, again 111111111111111@lid'),
    ['111111111111111@lid', '222222222222222@lid']
  );
  assert.deepEqual(extractSenderIdsFromText('call 9876543210'), []);
});

test('a Sender ID is never misread as a phone number', () => {
  assert.deepEqual(extractPhonesFromText('123456789012345@lid'), []);
  assert.deepEqual(extractPhonesFromText('reach 123456789012345@lid or 9876543210'), ['+919876543210']);
});

test('extractSenderIdsFromWorkbookBuffer reads @lid cells', () => {
  const sheet = XLSX.utils.aoa_to_sheet([
    ['Name', 'Sender ID'],
    ['A', '111111111111111@lid'],
    ['B', '222222222222222@lid'],
    ['C', '9876543210']
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  assert.deepEqual(
    extractSenderIdsFromWorkbookBuffer(buffer).sort(),
    ['111111111111111@lid', '222222222222222@lid']
  );
});

test('sender: a @lid recipient is messaged exactly as-is', async () => {
  const seen = [];
  const client = {
    sendMessage: async (chatId, text) => { seen.push({ chatId, text }); return { id: { _serialized: 'msg-1' } }; },
    getChatById: async () => null
  };
  const results = await sendToRecipients({
    client, profileId: 'p1',
    recipients: [{ type: 'lid', id: '123456789012345@lid', label: '123456789012345@lid' }],
    message: 'Hello',
    antiBan: { enabled: false, typingSimulation: false, messageVariation: false }
  });
  assert.equal(results[0].status, 'sent');
  assert.equal(results[0].chatId, '123456789012345@lid');
  assert.deepEqual(seen, [{ chatId: '123456789012345@lid', text: 'Hello' }]);
});

// Sender-ID sends go through the same pipeline as numbers: each
// recipient gets its own variant wording and a random delay gap, so
// bulk text does not look identical (ban risk) — variants + random
// delay, not one fixed message at one fixed rhythm.
test('sender: each @lid recipient gets its own variant and a random gap', async () => {
  const seen = [];
  const client = {
    sendMessage: async (chatId, text) => { seen.push({ chatId, text }); return { id: { _serialized: 'msg-1' } }; },
    getChatById: async () => null
  };
  const waits = [];
  await sendToRecipients({
    client, profileId: 'p1',
    recipients: [
      { type: 'lid', id: '111111111111111@lid', label: 'A' },
      { type: 'lid', id: '222222222222222@lid', label: 'B' },
      { type: 'lid', id: '333333333333333@lid', label: 'C' }
    ],
    message: 'Hello',
    antiBan: { enabled: true, minDelaySec: 8, maxDelaySec: 25, batchSize: 10, dailyLimit: 0, typingSimulation: false, messageVariation: false },
    variants: ['Hello one', 'Hello two', 'Hello three'],
    onTick: (tick) => { if (tick.kind === 'delay') waits.push(tick.waitMs); }
  });
  // Three different wordings, one per recipient.
  assert.deepEqual(seen.map((s) => s.text).sort(), ['Hello one', 'Hello three', 'Hello two']);
  // Two gaps between three sends, each inside the random 8–25s range.
  assert.equal(waits.length, 2);
  for (const waitMs of waits) assert.ok(waitMs >= 8000 && waitMs <= 25000, `gap ${waitMs}ms outside 8-25s`);
});
