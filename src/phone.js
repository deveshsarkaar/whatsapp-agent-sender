function normalizePhone(value) {
  if (value === null || value === undefined) return null;
  let digits = String(value).replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  if (digits.length < 10 || digits.length > 15) return null;
  return `+${digits}`;
}

function extractPhonesFromText(text) {
  // Sender IDs (@lid) are not phone numbers: strip them first so their
  // digits are never misread as a phone number.
  const cleaned = String(text || '').replace(/\d{6,25}@lid/gi, ' ');
  const found = new Set();
  const matches = cleaned.match(/\+?\d[\d\s\-()]{7,}\d/g) || [];
  for (const match of matches) {
    const normalized = normalizePhone(match);
    if (normalized) found.add(normalized);
  }
  return [...found];
}

// --- WhatsApp Sender IDs (@lid) ---
//
// Since WhatsApp's LID rollout, every account also has a Sender ID: a
// long numeric id followed by @lid (for example 123456789012345@lid).
// It identifies the same person as their phone number, but it is NOT a
// phone number — it must be sent to exactly as-is, never converted to
// @c.us and never treated as a phone number. Only an explicit @lid
// suffix counts as a Sender ID; bare digits are always read as phone
// numbers, never as Sender IDs.
function normalizeSenderId(value) {
  if (value === null || value === undefined) return null;
  const match = String(value).trim().toLowerCase().match(/^(\d{6,25})@lid$/);
  if (!match) return null;
  return `${match[1]}@lid`;
}

function extractSenderIdsFromText(text) {
  const found = new Set();
  const matches = String(text || '').toLowerCase().match(/\d{6,25}@lid/g) || [];
  for (const match of matches) {
    const id = normalizeSenderId(match);
    if (id) found.add(id);
  }
  return [...found];
}

function extractSenderIdsFromWorkbookBuffer(buffer) {
  const XLSX = require('xlsx');
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const found = new Set();
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' });
    for (const row of rows) {
      for (const cell of row) {
        for (const id of extractSenderIdsFromText(cell)) found.add(id);
      }
    }
  }
  return [...found];
}

function extractSenderIdsFromCsvText(text) {
  return extractSenderIdsFromText(text);
}

function phoneToChatId(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  return `${normalized.replace('+', '')}@c.us`;
}

function extractPhonesFromWorkbookBuffer(buffer) {
  const XLSX = require('xlsx');
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const found = new Set();
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '' });
    for (const row of rows) {
      for (const cell of row) {
        for (const phone of extractPhonesFromText(cell)) found.add(phone);
      }
    }
  }
  return [...found];
}

function extractPhonesFromCsvText(text) {
  return extractPhonesFromText(text);
}

module.exports = {
  normalizePhone,
  extractPhonesFromText,
  extractPhonesFromWorkbookBuffer,
  extractPhonesFromCsvText,
  phoneToChatId,
  normalizeSenderId,
  extractSenderIdsFromText,
  extractSenderIdsFromWorkbookBuffer,
  extractSenderIdsFromCsvText
};
