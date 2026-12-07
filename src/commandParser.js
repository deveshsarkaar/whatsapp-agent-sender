const { extractPhonesFromText } = require('./phone');

function parseIntervalMinutes(text) {
  const value = String(text || '').toLowerCase();
  const hourMatch = value.match(/(\d+(?:\.\d+)?)\s*(ghante|ghanta|hour|hours|hr|hrs)/);
  if (hourMatch) return Math.round(Number(hourMatch[1]) * 60);
  const minuteMatch = value.match(/(\d+)\s*(minute|minutes|min|mins)/);
  if (minuteMatch) return Number(minuteMatch[1]);
  if (/har\s*2\s*ghante|every\s*2\s*hours/.test(value)) return 120;
  return null;
}

function parseCommand(text) {
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();
  const intervalMinutes = parseIntervalMinutes(raw);
  const numbers = extractPhonesFromText(raw);
  const groupKeywords = [];
  const keywordMap = [
    ['vip', 'VIP Reseller'],
    ['online sallutions', 'Online Sallutions'],
    ['online solutions', 'Online Sallutions'],
    ['district', 'District'],
    ['premium ai', 'Premium AI & Digital Tools Market'],
    ['resllers freinds', 'RESLLERS FREINDS'],
    ['resellers friends', 'RESLLERS FREINDS'],
    ['a2z', 'A2Z Resellers']
  ];
  for (const [needle, label] of keywordMap) {
    if (lower.includes(needle) && !groupKeywords.includes(label)) groupKeywords.push(label);
  }

  let message = '';
  const quoted = raw.match(/["“](.+?)["”]/s);
  if (quoted) message = quoted[1].trim();
  if (!message) {
    const colon = raw.split(':');
    if (colon.length > 1) message = colon.slice(1).join(':').trim();
  }

  let action = 'unknown';
  if (lower.includes('excel') || lower.includes('csv')) action = 'send_excel_numbers';
  else if (numbers.length) action = 'send_numbers';
  else if (groupKeywords.length || lower.includes('group')) action = 'send_groups';
  else if (lower.includes('bhejo') || lower.includes('send')) action = 'send_selected';

  return {
    action,
    groupKeywords,
    numbers,
    intervalMinutes,
    message,
    understood: [
      action !== 'unknown' ? `Action: ${action}` : 'Action is not clear',
      groupKeywords.length ? `Groups: ${groupKeywords.join(', ')}` : '',
      numbers.length ? `Numbers: ${numbers.join(', ')}` : '',
      intervalMinutes ? `Repeat: every ${intervalMinutes} minutes` : '',
      message ? 'Message found in the command' : 'Message must be written separately in the message box'
    ].filter(Boolean).join(' | ')
  };
}

module.exports = { parseCommand, parseIntervalMinutes };
