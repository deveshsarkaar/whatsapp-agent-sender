const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_ANTI_BAN, normalizeAntiBan, randomDelayMs, randomBatchBreakMs,
  applyVariation, dailyLimitReached
} = require('../src/antiBan');
const { sendToRecipients } = require('../src/sender');

// Deterministic rng: always returns 0, so random picks the minimum.
const zero = () => 0;
const half = () => 0.5;

test('defaults are slow and unlimited (dailyLimit 0, no recipient cap)', () => {
  assert.equal(DEFAULT_ANTI_BAN.enabled, true);
  assert.equal(DEFAULT_ANTI_BAN.dailyLimit, 0);
  assert.ok(DEFAULT_ANTI_BAN.minDelaySec >= 5);
  assert.ok(DEFAULT_ANTI_BAN.maxDelaySec > DEFAULT_ANTI_BAN.minDelaySec);
  assert.ok(DEFAULT_ANTI_BAN.batchBreakMinSec >= 60);
});

test('normalize clamps bad values and keeps max >= min', () => {
  const ab = normalizeAntiBan({ minDelaySec: 50, maxDelaySec: 5, dailyLimit: -3, batchSize: 0 });
  assert.equal(ab.minDelaySec, 50);
  assert.equal(ab.maxDelaySec, 50);
  assert.equal(ab.dailyLimit, 0);
  assert.equal(ab.batchSize, 1);
});

test('random delay stays inside the configured range', () => {
  const ab = normalizeAntiBan({ minDelaySec: 8, maxDelaySec: 25 });
  assert.equal(randomDelayMs(ab, zero), 8000);
  assert.equal(randomDelayMs(ab, half), 16500);
  const brk = normalizeAntiBan({ batchBreakMinSec: 300, batchBreakMaxSec: 900 });
  assert.equal(randomBatchBreakMs(brk, zero), 300000);
});

test('spintax expands differently and plain text is unchanged', () => {
  const ab = normalizeAntiBan({ messageVariation: true });
  assert.equal(applyVariation('Hello {friend|bhai}', ab, zero), 'Hello friend');
  assert.equal(applyVariation('Hello {friend|bhai}', ab, () => 0.99), 'Hello bhai');
  assert.equal(applyVariation('Plain text', ab), 'Plain text');
  assert.equal(applyVariation('Hello {a|b}', normalizeAntiBan({ messageVariation: false })), 'Hello {a|b}');
});

test('daily limit: 0 means unlimited, a set limit stops the run', () => {
  assert.equal(dailyLimitReached(10000, normalizeAntiBan({ dailyLimit: 0 })), false);
  assert.equal(dailyLimitReached(99, normalizeAntiBan({ dailyLimit: 100 })), false);
  assert.equal(dailyLimitReached(100, normalizeAntiBan({ dailyLimit: 100 })), true);
});

test('sendToRecipients sends to every recipient when maxRecipients is 0 (unlimited)', async () => {
  const sent = [];
  const client = { sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return { id: { _serialized: `msg-${chatId}` } }; } };
  const recipients = Array.from({ length: 120 }, (_, i) => ({ type: 'number', id: `+9190000000${String(i).padStart(2, '0')}`, label: `n${i}` }));
  const results = await sendToRecipients({
    client, profileId: 'p1', recipients, message: 'Hi {there|friend}',
    antiBan: { enabled: true, minDelaySec: 0, maxDelaySec: 0, batchSize: 1000, batchBreakMinSec: 0, batchBreakMaxSec: 0, typingSimulation: false },
    maxRecipients: 0
  });
  assert.equal(results.filter((r) => r.status === 'sent').length, 120);
  assert.equal(sent.length, 120);
});

test('sendToRecipients stops at the daily limit', async () => {
  const sent = [];
  const client = { sendMessage: async (chatId) => { sent.push(chatId); return { id: {} }; } };
  const recipients = Array.from({ length: 5 }, (_, i) => ({ type: 'number', id: `+9190000001${i}`, label: `n${i}` }));
  const results = await sendToRecipients({
    client, profileId: 'p1', recipients, message: 'Hi',
    antiBan: { enabled: true, minDelaySec: 0, maxDelaySec: 0, batchSize: 1000, batchBreakMinSec: 0, batchBreakMaxSec: 0, dailyLimit: 2, typingSimulation: false },
    maxRecipients: 0, sentToday: 1
  });
  assert.equal(results.filter((r) => r.status === 'sent').length, 1);
  assert.equal(results.filter((r) => r.reason && r.reason.includes('Daily limit')).length, 4);
});
