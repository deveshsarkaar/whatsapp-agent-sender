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

function readEntries() {
  const list = readJson('optouts.json', []);
  if (!Array.isArray(list)) return [];
  // Backward compatible: old entries are plain strings (owner list).
  return list.map((entry) => typeof entry === 'string'
    ? { value: entry, licenseId: null }
    : { value: entry?.value, licenseId: entry?.licenseId || null })
    .filter((entry) => entry.value);
}

function listOptOuts(licenseId = null) {
  return readEntries()
    .filter((entry) => (entry.licenseId || null) === (licenseId || null))
    .map((entry) => entry.value);
}

function addOptOut(value, licenseId = null) {
  const normalized = normalizeOptOut(value);
  if (!normalized) throw new Error('Enter a phone number or a Chat ID (…@lid)');
  const entries = readEntries();
  const own = entries.filter((entry) => (entry.licenseId || null) === (licenseId || null));
  if (own.some((entry) => entry.value === normalized)) {
    return { added: false, value: normalized, count: own.length };
  }
  entries.push({ value: normalized, licenseId: licenseId || null });
  writeJson('optouts.json', entries);
  return { added: true, value: normalized, count: own.length + 1 };
}

function removeOptOut(value, licenseId = null) {
  const normalized = normalizeOptOut(value);
  if (!normalized) throw new Error('Enter a phone number or a Chat ID (…@lid)');
  const entries = readEntries().filter((entry) => !(
    entry.value === normalized && (entry.licenseId || null) === (licenseId || null)
  ));
  writeJson('optouts.json', entries);
  return { removed: true, value: normalized, count: listOptOuts(licenseId).length };
}

function isOptedOutValue(value, list) {
  const normalized = normalizeOptOut(value);
  if (!normalized) return false;
  const entries = Array.isArray(list) ? list : listOptOuts();
  return entries.includes(normalized);
}

module.exports = { normalizeOptOut, listOptOuts, addOptOut, removeOptOut, isOptedOutValue };
