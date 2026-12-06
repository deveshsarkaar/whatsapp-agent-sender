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
  const found = new Set();
  const matches = String(text || '').match(/\+?\d[\d\s\-()]{7,}\d/g) || [];
  for (const match of matches) {
    const normalized = normalizePhone(match);
    if (normalized) found.add(normalized);
  }
  return [...found];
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
  phoneToChatId
};
