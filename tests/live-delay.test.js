const test = require('node:test');
const assert = require('node:assert/strict');
const { sendToRecipients } = require('../src/sender');

function fakeClient() {
  return {
    sendMessage: async () => ({ id: { _serialized: 'msg-1' } }),
    getChatById: async () => null
  };
}

function recipients(n) {
  return Array.from({ length: n }, (_, i) => ({ type: 'number', id: `+91982000000${i}`, label: `Person ${i}` }));
}

// The delay is re-read before every message: a change made while the
// send is running must apply to the messages not sent yet.
test('live delay: changing the delay mid-run applies to later messages', async () => {
  let current = { enabled: true, minDelaySec: 0, maxDelaySec: 0, batchSize: 10, dailyLimit: 0, typingSimulation: false, messageVariation: false };
  const waits = [];
  const ticks = [];
  const client = fakeClient();
  const firstSend = client.sendMessage;
  let sends = 0;
  client.sendMessage = async (...args) => {
    const result = await firstSend(...args);
    sends += 1;
    // After the first message goes out, the user raises the delay to 1s.
    if (sends === 1) current = { ...current, minDelaySec: 1, maxDelaySec: 1 };
    return result;
  };
  await sendToRecipients({
    client, profileId: 'p1', recipients: recipients(3), message: 'Hello',
    antiBan: current,
    readAntiBan: () => current,
    onTick: (tick) => { ticks.push(tick); if (tick.kind === 'delay') waits.push(tick.waitMs); }
  });
  // The second gap used the new delay (1s): if the delay were only read
  // once at send start, both gaps would be 0. (A 0s gap produces no
  // wait tick at all, since there is nothing to count down.)
  assert.deepEqual(waits, [1000]);
  assert.deepEqual(ticks.filter((t) => t.kind === 'sent').map((t) => t.sentCount), [1, 2, 3]);
  assert.equal(ticks.filter((t) => t.kind === 'sent').at(-1).total, 3);
});

// onTick reports the countdown target, so the UI can show "next in Ns".
test('live delay: delay ticks carry nextAt after the send time', async () => {
  const before = Date.now();
  const waits = [];
  await sendToRecipients({
    client: fakeClient(), profileId: 'p1', recipients: recipients(2), message: 'Hello',
    antiBan: { enabled: true, minDelaySec: 1, maxDelaySec: 1, batchSize: 10, dailyLimit: 0, typingSimulation: false, messageVariation: false },
    onTick: (tick) => { if (tick.kind === 'delay') waits.push(tick); }
  });
  assert.equal(waits.length, 1);
  assert.equal(waits[0].waitMs, 1000);
  assert.ok(waits[0].nextAt >= before + 1000);
  assert.ok(waits[0].nextAt <= Date.now() + 1000);
});

// Without the live reader the send behaves exactly as before.
test('live delay: no reader means the start snapshot is used', async () => {
  const waits = [];
  await sendToRecipients({
    client: fakeClient(), profileId: 'p1', recipients: recipients(2), message: 'Hello',
    antiBan: { enabled: true, minDelaySec: 2, maxDelaySec: 2, batchSize: 10, dailyLimit: 0, typingSimulation: false, messageVariation: false },
    onTick: (tick) => { if (tick.kind === 'delay') waits.push(tick.waitMs); }
  });
  assert.deepEqual(waits, [2000]);
});
