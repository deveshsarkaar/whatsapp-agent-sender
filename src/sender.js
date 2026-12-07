const { phoneToChatId } = require('./phone');
const { appendLog } = require('./store');
const { getAntiBan, randomDelayMs, randomBatchBreakMs, applyVariation, dailyLimitReached } = require('./antiBan');
const { shuffled } = require('./variants');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Sends one message to many recipients with human-like anti-ban
// behaviour (see src/antiBan.js). maxRecipients 0 (or missing) means
// unlimited — the app puts no cap on how many numbers/groups a send can
// cover. delayMs/randomDelayMs are legacy per-send overrides; when the
// anti-ban engine is enabled its random min/max delay wins.
async function sendToRecipients({
  client, profileId, recipients, message, dryRun = false,
  delayMs = 0, randomDelayMs: legacyRandomMs = 0, maxRecipients = 0,
  antiBan: antiBanInput, sentToday = 0, onBatch = null,
  variants = null
}) {
  const antiBan = getAntiBan({ antiBan: antiBanInput });
  // Bulk variants: when the caller generated N different wordings of the
  // message, shuffle them once and deal a different one to each
  // recipient (wrapping only if there are more recipients than variants).
  const variantList = Array.isArray(variants) && variants.length ? shuffled(variants) : null;
  let variantIndex = 0;
  const results = [];
  // 0 / missing = unlimited. A positive number still caps the run.
  const cap = Number(maxRecipients) || 0;
  const limited = cap > 0 ? recipients.slice(0, cap) : recipients.slice();
  if (recipients.length > limited.length) {
    results.push({ status: 'skipped', reason: `Max recipients limit ${limited.length} reached`, count: recipients.length - limited.length });
  }

  let sentCount = Number(sentToday) || 0;
  let sinceBreak = 0;
  for (const recipient of limited) {
    if (dailyLimitReached(sentCount, antiBan)) {
      results.push({ status: 'skipped', label: recipient.label || recipient.id, reason: `Daily limit ${antiBan.dailyLimit} reached` });
      continue;
    }
    const chatId = recipient.type === 'number' ? phoneToChatId(recipient.id) : recipient.id;
    const label = recipient.label || recipient.id;
    if (!chatId) {
      results.push({ status: 'skipped', label, reason: 'Invalid recipient' });
      continue;
    }
    // Each recipient gets its own wording: a bulk variant when available,
    // otherwise the spintax expansion of the message.
    const text = variantList
      ? variantList[variantIndex % variantList.length]
      : applyVariation(message, antiBan);
    variantIndex += 1;
    if (dryRun) {
      results.push({ status: 'dry_run', label, chatId });
      continue;
    }
    try {
      // Typing simulation: fetch the chat and show "typing..." briefly,
      // like a human writing the message.
      if (antiBan.enabled && antiBan.typingSimulation && client && typeof client.getChatById === 'function') {
        try {
          const chat = await client.getChatById(chatId);
          if (chat && typeof chat.sendStateTyping === 'function') {
            await chat.sendStateTyping();
            await sleep(800 + Math.floor(Math.random() * 2200));
          }
        } catch { /* typing is best-effort; never block the send */ }
      }
      const sent = await client.sendMessage(chatId, text);
      results.push({ status: 'sent', label, chatId, messageId: sent?.id?._serialized || null });
      appendLog({ type: 'send', profileId, label, chatId, status: 'sent' });
      sentCount += 1;
      sinceBreak += 1;
    } catch (error) {
      results.push({ status: 'failed', label, chatId, reason: error.message });
      appendLog({ type: 'send', profileId, label, chatId, status: 'failed', reason: error.message });
      if (/disconnect|auth|not ready|closed/i.test(error.message)) break;
    }
    // Long random break after every batch, so sends do not run at a
    // fixed machine rhythm. The break is skipped after the last item.
    const isLast = recipient === limited[limited.length - 1];
    if (!isLast && antiBan.enabled && sinceBreak >= antiBan.batchSize) {
      sinceBreak = 0;
      if (typeof onBatch === 'function') {
        try { await onBatch({ sentCount }); } catch { /* rotation is best-effort */ }
      }
      const breakMs = randomBatchBreakMs(antiBan);
      if (breakMs > 0) await sleep(breakMs);
      continue;
    }
    if (isLast) break;
    const waitMs = antiBan.enabled
      ? randomDelayMs(antiBan)
      : Number(delayMs || 0) + (Number(legacyRandomMs) > 0 ? Math.floor(Math.random() * Number(legacyRandomMs)) : 0);
    if (waitMs > 0) await sleep(waitMs);
  }
  return results;
}

module.exports = { sendToRecipients, sleep };
