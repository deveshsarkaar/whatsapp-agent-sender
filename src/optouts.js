// Opt-out list (suppression): people who must never be messaged again.
//
// Stored in data/optouts.json as normalised values — phone numbers as
// +<digits>, Chat IDs lowercased. The sender checks every recipient
// against this list before sending (see src/sender.js isOptedOut) and
// reports those recipients as 'skipped-optout' instead of messaging
// them. Adding someone here never deletes history; it only blocks
// future sends.

const { normalizePhone } = require('./phone');
const { readJson, writeJson } = require('./store');

function normalizeOptOut(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^\d{6,25}@lid$/i.test(raw)) return raw.toLowerCase();
  const phone = normalizePhone(raw);
  if (phone) return phone;
  if (/^\d{6,25}@c\.us$/i.test(raw)) return `+${raw.split('@')[0]}`;
  return null;
}

function listOptOuts() {
  const list = readJson('optouts.json', []);
  return Array.isArray(list) ? list.filter((v) => typeof v === 'string') : [];
}

function addOptOut(value) {
  const normalized = normalizeOptOut(value);
  if (!normalized) throw new Error('Enter a phone number or a Chat ID (…@lid)');
  const list = listOptOuts();
  if (list.includes(normalized)) return { added: false, value: normalized, count: list.length };
  list.push(normalized);
  writeJson('optouts.json', list);
  return { added: true, value: normalized, count: list.length };
}

function removeOptOut(value) {
  const normalized = normalizeOptOut(value);
  if (!normalized) throw new Error('Enter a phone number or a Chat ID (…@lid)');
  const list = listOptOuts().filter((v) => v !== normalized);
  writeJson('optouts.json', list);
  return { removed: true, value: normalized, count: list.length };
}

function isOptedOutValue(value, list) {
  const normalized = normalizeOptOut(value);
  if (!normalized) return false;
  const entries = Array.isArray(list) ? list : listOptOuts();
  return entries.includes(normalized);
}

module.exports = { normalizeOptOut, listOptOuts, addOptOut, removeOptOut, isOptedOutValue };
