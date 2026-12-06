const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const { normalizePhone, extractPhonesFromText, extractPhonesFromWorkbookBuffer } = require('../src/phone');

test('normalizePhone adds +91 to Indian 10-digit numbers', () => {
  assert.equal(normalizePhone('9876543210'), '+919876543210');
  assert.equal(normalizePhone('+91 98765-43210'), '+919876543210');
  assert.equal(normalizePhone('09876543210'), '+919876543210');
});

test('extractPhonesFromText dedupes numbers', () => {
  assert.deepEqual(extractPhonesFromText('call 9876543210 or +91 9876543210'), ['+919876543210']);
});

test('extractPhonesFromWorkbookBuffer reads all cells', () => {
  const sheet = XLSX.utils.aoa_to_sheet([['Name', 'Phone'], ['A', '9876543210'], ['B', '+1 415 555 2671']]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  assert.deepEqual(extractPhonesFromWorkbookBuffer(buffer).sort(), ['+14155552671', '+919876543210']);
});
