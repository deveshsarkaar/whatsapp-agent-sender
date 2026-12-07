const test = require('node:test');
const assert = require('node:assert/strict');
const { sendToRecipients, classifySendError, personalizeMessage } = require('../src/sender');
const { timeGreeting, newFooterCycle, nextFooter, generateVariants } = require('../src/variants');
const { applyVariation } = require('../src/antiBan');
const { normalizeAntiBan } = require('../src/antiBan');

test('classifySendError: timeouts are ambiguous, not-found is permanent, the rest is transient', () => {
  assert.equal(classifySendError(new Error('timeout after 30000ms')), 'ambiguous');
  assert.equal(classifySendError(new Error('network error')), 'ambiguous');
  assert.equal(classifySendError(new Error('chat not found')), 'permanent');
  assert.equal(classifySendError(new Error('contact not registered')), 'permanent');
  assert.equal(classifySendError(new Error('temporary server error')), 'transient');
});

test('applyVariation leaves a lone {name} placeholder alone (only {a|b} expands)', () => {
  const antiBan = { enabled: true, messageVariation: true };
  assert.equal(applyVariation('Hello {name}, how are you?', antiBan, () => 0), 'Hello {name}, how are you?');
  assert.equal(applyVariation('Pick {red|blue} now', antiBan, () => 0), 'Pick red now');
});

test('personalizeMessage replaces {name} only when a real name is known', () => {
  assert.equal(personalizeMessage('Hello {name}!', { id: '111@lid', label: 'Devesh' }), 'Hello Devesh!');
  // Label is the id itself or a bare number: no name invented.
  assert.equal(personalizeMessage('Hello {name}!', { id: '111@lid', label: '111@lid' }), 'Hello {name}!');
  assert.equal(personalizeMessage('Hello {name}!', { id: '+919876543210', label: '+919876543210' }), 'Hello {name}!');
});

test('timeGreeting picks the right time-of-day pool', () => {
  const morning = timeGreeting(new Date(2026, 0, 1, 9, 0), () => 0);
  assert.ok(/morning/i.test(morning), morning);
  const evening = timeGreeting(new Date(2026, 0, 1, 19, 0), () => 0);
  assert.ok(/evening/i.test(evening), evening);
});

test('footer cycle uses every quote once before repeating', () => {
  const cycle = newFooterCycle(() => 0.999); // near-identity shuffle
  const first = nextFooter(cycle);
  const seen = new Set([first]);
  for (let i = 0; i < 1793; i += 1) seen.add(nextFooter(cycle));
  assert.equal(seen.size, 1794);
  // After a full cycle it wraps to the first line again.
  assert.equal(nextFooter(cycle), first);
});

test('generateVariants with footer on appends a quote line to variants', () => {
  const { variants } = generateVariants('Check out our best offer today, premium quality at a great price.', 5, { greeting: false, footer: true });
  assert.ok(variants.some((v) => v.includes('\n')), 'no variant carried a footer line');
});

test('antiBan normalizes retry settings (defaults 1 attempt, 4s)', () => {
  const ab = normalizeAntiBan({});
  assert.equal(ab.retryAttempts, 1);
  assert.equal(ab.retryDelaySec, 4);
  assert.equal(normalizeAntiBan({ retryAttempts: 99, retryDelaySec: 0 }).retryAttempts, 3);
  assert.equal(normalizeAntiBan({ retryAttempts: 99, retryDelaySec: 0 }).retryDelaySec, 1);
});

test('sender: transient failure is retried, then succeeds', async () => {
  let calls = 0;
  const client = {
    sendMessage: async () => {
      calls += 1;
      if (calls <= 2) throw new Error('temporary server error');
      return { id: { _serialized: 'msg-1' } };
    }
  };
  const results = await sendToRecipients({
    client, profileId: 'p1',
    recipients: [{ type: 'number', id: '+919876543210', label: '+919876543210' }],
    message: 'Hello',
    antiBan: { enabled: true, typingSimulation: false, retryAttempts: 2, retryDelaySec: 1 }
  });
  assert.equal(calls, 3);
  assert.equal(results[0].status, 'sent');
});

test('sender: timeout is uncertain and never retried', async () => {
  let calls = 0;
  const client = {
    sendMessage: async () => { calls += 1; throw new Error('timeout after 30000ms'); }
  };
  const results = await sendToRecipients({
    client, profileId: 'p1',
    recipients: [{ type: 'number', id: '+919876543210', label: '+919876543210' }],
    message: 'Hello',
    antiBan: { enabled: true, typingSimulation: false, retryAttempts: 3, retryDelaySec: 1 }
  });
  assert.equal(calls, 1);
  assert.equal(results[0].status, 'uncertain');
});

test('sender: permanent failure is failed and never retried', async () => {
  let calls = 0;
  const client = {
    sendMessage: async () => { calls += 1; throw new Error('chat not found'); }
  };
  const results = await sendToRecipients({
    client, profileId: 'p1',
    recipients: [{ type: 'number', id: '+919876543210', label: '+919876543210' }],
    message: 'Hello',
    antiBan: { enabled: true, typingSimulation: false, retryAttempts: 3, retryDelaySec: 1 }
  });
  assert.equal(calls, 1);
  assert.equal(results[0].status, 'failed');
});

test('sender: opted-out recipient is skipped and never messaged', async () => {
  let calls = 0;
  const client = { sendMessage: async () => { calls += 1; return { id: {} }; } };
  const results = await sendToRecipients({
    client, profileId: 'p1',
    recipients: [
      { type: 'lid', id: '111111111111111@lid', label: '111111111111111@lid' },
      { type: 'lid', id: '222222222222222@lid', label: '222222222222222@lid' }
    ],
    message: 'Hello',
    antiBan: { enabled: false, typingSimulation: false },
    optOuts: ['111111111111111@lid']
  });
  assert.equal(calls, 1);
  assert.equal(results[0].status, 'skipped-optout');
  assert.equal(results[1].status, 'sent');
});

test('sender: {name} is replaced per recipient from their label', async () => {
  const sent = [];
  const client = { sendMessage: async (chatId, text) => { sent.push(text); return { id: {} }; } };
  await sendToRecipients({
    client, profileId: 'p1',
    recipients: [{ type: 'lid', id: '111111111111111@lid', label: 'Devesh' }],
    message: 'Hello {name}, check this out',
    antiBan: { enabled: false, typingSimulation: false, messageVariation: false }
  });
  assert.equal(sent[0], 'Hello Devesh, check this out');
});

test('sender: media is sent with the message as caption', async () => {
  const calls = [];
  const client = {
    sendMessage: async (chatId, media, opts) => { calls.push({ chatId, media, opts }); return { id: {} }; }
  };
  const fakeMedia = { mimetype: 'image/jpeg', data: 'abcd', filename: 'photo.jpg' };
  const results = await sendToRecipients({
    client, profileId: 'p1',
    recipients: [{ type: 'lid', id: '111111111111111@lid', label: '111111111111111@lid' }],
    message: 'Look at this',
    antiBan: { enabled: false, typingSimulation: false, messageVariation: false },
    media: { messageMedia: fakeMedia }
  });
  assert.equal(results[0].status, 'sent');
  assert.equal(calls[0].media, fakeMedia);
  assert.equal(calls[0].opts.caption, 'Look at this');
});

test('sender: stop ends the run and returns what was sent so far', async () => {
  const sent = [];
  const client = { sendMessage: async (chatId) => { sent.push(chatId); return { id: {} }; } };
  let stopped = false;
  const control = { isPaused: () => false, isStopped: () => stopped };
  const results = await sendToRecipients({
    client, profileId: 'p1',
    recipients: [
      { type: 'number', id: '+919000000001', label: 'a' },
      { type: 'number', id: '+919000000002', label: 'b' },
      { type: 'number', id: '+919000000003', label: 'c' }
    ],
    message: 'Hello',
    antiBan: { enabled: false, typingSimulation: false },
    control,
    onResult: () => { stopped = true; }
  });
  assert.equal(sent.length, 1);
  assert.equal(results.filter((r) => r.status === 'sent').length, 1);
});

test('sender: pause holds the run until resumed', async () => {
  const sent = [];
  const client = { sendMessage: async (chatId) => { sent.push(chatId); return { id: {} }; } };
  let paused = true;
  setTimeout(() => { paused = false; }, 600);
  const control = { isPaused: () => paused, isStopped: () => false };
  const started = Date.now();
  const results = await sendToRecipients({
    client, profileId: 'p1',
    recipients: [{ type: 'number', id: '+919876543210', label: 'x' }],
    message: 'Hello',
    antiBan: { enabled: false, typingSimulation: false },
    control
  });
  assert.ok(Date.now() - started >= 500, 'run did not wait for resume');
  assert.equal(results[0].status, 'sent');
});
