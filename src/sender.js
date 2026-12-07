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
//
// Live delay timer: pass readAntiBan (a function returning the current
// anti-ban settings) and the delay is re-read before EVERY message, so
// the user can change the delay while a bulk send is running and the
// change applies to the messages not sent yet. Pass onTick to receive
// progress: { kind: 'sent' | 'delay' | 'break', waitMs, nextAt,
// sentCount, total } — 'delay'/'break' fire just before the wait, so the
// UI can show a live countdown to the next message.
async function sendToRecipients({
  client, profileId, recipients, message, dryRun = false,
  delayMs = 0, randomDelayMs: legacyRandomMs = 0, maxRecipients = 0,
  antiBan: antiBanInput, sentToday = 0, onBatch = null,
  variants = null, readAntiBan = null, onTick = null
}) {
  const antiBan = getAntiBan({ antiBan: antiBanInput });
  // The delay for each step comes from the live settings when a reader
  // is supplied, otherwise from the snapshot taken at send start.
  const liveAntiBan = () => {
    if (typeof readAntiBan !== 'function') return antiBan;
    try {
      const current = readAntiBan();
      return current ? getAntiBan({ antiBan: current }) : antiBan;
    } catch { return antiBan; }
  };
  const tick = (event) => {
    if (typeof onTick !== 'function') return;
    try { onTick(event); } catch { /* progress reporting never blocks sending */ }
  };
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
  const total = limited.length;
  for (const recipient of limited) {
    const stepBan = liveAntiBan();
    if (dailyLimitReached(sentCount, stepBan)) {
      results.push({ status: 'skipped', label: recipient.label || recipient.id, reason: `Daily limit ${stepBan.dailyLimit} reached` });
      continue;
    }
    // Groups and Sender IDs (@lid) are already full chat IDs and are
    // sent to exactly as-is. Phone numbers become <digits>@c.us.
    // A Sender ID is never converted to a phone number.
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
      : applyVariation(message, stepBan);
    variantIndex += 1;
    if (dryRun) {
      results.push({ status: 'dry_run', label, chatId });
      continue;
    }
    try {
      // Typing simulation: fetch the chat and show "typing..." briefly,
      // like a human writing the message.
      if (stepBan.enabled && stepBan.typingSimulation && client && typeof client.getChatById === 'function') {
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
      tick({ kind: 'sent', waitMs: 0, nextAt: null, sentCount, total });
    } catch (error) {
      results.push({ status: 'failed', label, chatId, reason: error.message });
      appendLog({ type: 'send', profileId, label, chatId, status: 'failed', reason: error.message });
      if (/disconnect|auth|not ready|closed/i.test(error.message)) break;
    }
    // Long random break after every batch, so sends do not run at a
    // fixed machine rhythm. The break is skipped after the last item.
    // The break length is re-read live, like the delay below.
    const isLast = recipient === limited[limited.length - 1];
    if (!isLast && stepBan.enabled && sinceBreak >= stepBan.batchSize) {
      sinceBreak = 0;
      if (typeof onBatch === 'function') {
        try { await onBatch({ sentCount }); } catch { /* rotation is best-effort */ }
      }
      const breakMs = randomBatchBreakMs(stepBan);
      if (breakMs > 0) {
        tick({ kind: 'break', waitMs: breakMs, nextAt: Date.now() + breakMs, sentCount, total });
        await sleep(breakMs);
      }
      continue;
    }
    if (isLast) break;
    const waitMs = stepBan.enabled
      ? randomDelayMs(stepBan)
      : Number(delayMs || 0) + (Number(legacyRandomMs) > 0 ? Math.floor(Math.random() * Number(legacyRandomMs)) : 0);
    if (waitMs > 0) {
      tick({ kind: 'delay', waitMs, nextAt: Date.now() + waitMs, sentCount, total });
      await sleep(waitMs);
    }
  }
  return results;
}

module.exports = { sendToRecipients, sleep };
