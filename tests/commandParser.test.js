const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCommand, parseIntervalMinutes } = require('../src/commandParser');

test('parseIntervalMinutes understands Hinglish hours', () => {
  assert.equal(parseIntervalMinutes('har 2 ghante bhejo'), 120);
  assert.equal(parseIntervalMinutes('every 30 minutes'), 30);
});

test('parseCommand understands group schedule command', () => {
  const parsed = parseCommand('VIP aur Online Sallutions groups me ye message har 2 ghante bhejo: Hello offer');
  assert.equal(parsed.action, 'send_groups');
  assert.deepEqual(parsed.groupKeywords, ['VIP Reseller', 'Online Sallutions']);
  assert.equal(parsed.intervalMinutes, 120);
  assert.equal(parsed.message, 'Hello offer');
});

test('parseCommand extracts numbers', () => {
  const parsed = parseCommand('is number par message bhejo 9876543210: Hi');
  assert.equal(parsed.action, 'send_numbers');
  assert.deepEqual(parsed.numbers, ['+919876543210']);
});
