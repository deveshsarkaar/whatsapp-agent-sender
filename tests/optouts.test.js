const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeOptOut, addOptOut, removeOptOut, listOptOuts, isOptedOutValue } = require('../src/optouts');
const { DATA_DIR } = require('../src/store');

function resetOptOuts() {
  fs.writeFileSync(path.join(DATA_DIR, 'optouts.json'), '[]');
}

test('normalizeOptOut: Chat IDs lowercase, numbers become +digits', () => {
  assert.equal(normalizeOptOut('198337429000229@LID'), '198337429000229@lid');
  assert.equal(normalizeOptOut('9876543210'), '+919876543210');
  assert.equal(normalizeOptOut('+91 98765 43210'), '+919876543210');
  assert.equal(normalizeOptOut('not-a-number'), null);
  assert.equal(normalizeOptOut(''), null);
});

test('add / remove / list round-trip, no duplicates', () => {
  resetOptOuts();
  const first = addOptOut('198337429000229@lid');
  assert.equal(first.added, true);
  const again = addOptOut('198337429000229@lid');
  assert.equal(again.added, false);
  assert.deepEqual(listOptOuts(), ['198337429000229@lid']);
  assert.equal(isOptedOutValue('198337429000229@lid'), true);
  assert.equal(isOptedOutValue('9876543210'), false);
  const removed = removeOptOut('198337429000229@lid');
  assert.equal(removed.count, 0);
  assert.deepEqual(listOptOuts(), []);
  resetOptOuts();
});
