const { phoneToChatId } = require('./phone');
const { appendLog } = require('./store');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendToRecipients({ client, profileId, recipients, message, dryRun = false, delayMs = 4000, randomDelayMs = 0, maxRecipients = 50 }) {
  const results = [];
  const limited = recipients.slice(0, Number(maxRecipients) || 50);
  if (recipients.length > limited.length) {
    results.push({ status: 'skipped', reason: `Max recipients limit ${limited.length} reached`, count: recipients.length - limited.length });
  }

  for (const recipient of limited) {
    const chatId = recipient.type === 'number' ? phoneToChatId(recipient.id) : recipient.id;
    const label = recipient.label || recipient.id;
    if (!chatId) {
      results.push({ status: 'skipped', label, reason: 'Invalid recipient' });
      continue;
    }
    if (dryRun) {
      results.push({ status: 'dry_run', label, chatId });
      continue;
    }
    try {
      const sent = await client.sendMessage(chatId, message);
      results.push({ status: 'sent', label, chatId, messageId: sent?.id?._serialized || null });
      appendLog({ type: 'send', profileId, label, chatId, status: 'sent' });
    } catch (error) {
      results.push({ status: 'failed', label, chatId, reason: error.message });
      appendLog({ type: 'send', profileId, label, chatId, status: 'failed', reason: error.message });
      if (/disconnect|auth|not ready|closed/i.test(error.message)) break;
    }
    const waitMs = Number(delayMs || 0) + (Number(randomDelayMs) > 0 ? Math.floor(Math.random() * Number(randomDelayMs)) : 0);
    if (waitMs > 0) await sleep(waitMs);
  }
  return results;
}

module.exports = { sendToRecipients, sleep };
