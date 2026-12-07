const test = require('node:test');
const assert = require('node:assert/strict');
const { generateVariants } = require('../src/variants');
const { sendToRecipients } = require('../src/sender');

test('generates the requested number of unique variants for a rich message', () => {
  const msg = 'Hello! Check out our best offer today — premium quality at a great price. Contact us now to order.';
  const { variants, requested, generated } = generateVariants(msg, 50, Math.random);
  assert.equal(requested, 50);
  assert.equal(generated, 50);
  assert.equal(new Set(variants).size, 50);
  // Every variant keeps the price/meaning words: no variant drops "offer" family entirely.
  for (const v of variants) assert.ok(/offer|deal|discount/i.test(v), v);
});

test('short message with few swappable words reports fewer variants honestly', () => {
  const { variants, generated } = generateVariants('OK', 50, Math.random);
  assert.ok(generated >= 1 && generated <= 50);
  assert.ok(variants.includes('OK'));
});

test('empty message generates nothing', () => {
  const { variants, generated } = generateVariants('', 50);
  assert.deepEqual(variants, []);
  assert.equal(generated, 0);
});

test('count is clamped to 1..500', () => {
  assert.equal(generateVariants('Hello best offer', 9999).requested, 500);
  assert.equal(generateVariants('Hello best offer', 0).requested, 50);
});

test('sendToRecipients deals a different variant to each recipient', async () => {
  const sent = [];
  const client = { sendMessage: async (chatId, text) => { sent.push(text); return { id: {} }; } };
  const variants = ['Variant one', 'Variant two', 'Variant three'];
  const recipients = Array.from({ length: 6 }, (_, i) => ({ type: 'number', id: `+9190000002${i}`, label: `n${i}` }));
  await sendToRecipients({
    client, profileId: 'p1', recipients, message: 'Original',
    antiBan: { enabled: false, typingSimulation: false },
    maxRecipients: 0, variants
  });
  assert.equal(sent.length, 6);
  // Each of the 3 variants used exactly twice (shuffled, wrapping).
  const counts = {};
  for (const t of sent) counts[t] = (counts[t] || 0) + 1;
  assert.deepEqual(Object.values(counts).sort(), [2, 2, 2]);
  assert.ok(!sent.includes('Original'));
});
