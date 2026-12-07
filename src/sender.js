const { phoneToChatId } = require('./phone');
const { appendLog } = require('./store');
const { getAntiBan, randomDelayMs, randomBatchBreakMs, applyVariation, dailyLimitReached } = require('./antiBan');
const { shuffled } = require('./variants');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Error thrown inside the loop when the user stops a run. The results
// gathered so far are returned with it (via err.results).
class StopError extends Error {
  constructor(results) {
    super('Send stopped');
    this.results = results;
  }
}

// Classify a send failure, like the Bulk Sender extension does:
// - ambiguous (timeout / network / rate limit): the message may already
//   have been accepted — never retry, report 'uncertain', never duplicate.
// - permanent (chat not found, not registered, blocked, invalid id):
//   retrying cannot help — report 'failed', no retry.
// - anything else: transient, safe to retry with backoff.
function classifySendError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  if (/timeout|timed out|network|connection|disconnected|service unavailable|rate limit|econnreset|socket hang up/.test(message)) return 'ambiguous';
  if (/chat not found|chat_not_found|invalid wid|invalid jid|no lid for user|contact not found|not registered|failed to find or create chat|blocked|is not a valid|forbidden/.test(message)) return 'permanent';
  return 'transient';
}

// {name} in the message is replaced with the recipient's name — but
// only when a real name is known (a label that is not the id itself, not
// a bare number and not a Chat ID). Otherwise the placeholder stays in
// the text, so nothing is ever invented as a name.
function personalizeMessage(text, recipient) {
  const label = String(recipient?.label || '').trim();
  const id = String(recipient?.id || '');
  const isName = label && label !== id && !/^\+?\d{6,25}$/.test(label) && !/^\d{6,25}@lid$/i.test(label) && !label.endsWith('@c.us') && !label.endsWith('@g.us');
  if (!isName) return String(text || '');
  return String(text || '').replace(/\{name\}/gi, label);
}

// A recipient is opted out when their chat id (lowercased) or their
// normalised phone number appears in the opt-out list.
function isOptedOut(recipient, optOuts) {
  if (!Array.isArray(optOuts) || !optOuts.length) return false;
  const chatId = recipient.type === 'number' ? phoneToChatId(recipient.id) : String(recipient.id || '').toLowerCase();
  const set = new Set(optOuts.map((v) => String(v).toLowerCase().trim()));
  return set.has(String(chatId || '').toLowerCase()) || set.has(String(recipient.id || '').toLowerCase());
}

// Interruptible sleep: waits in short slices so a pause takes effect
// quickly and a stop cancels the wait instead of sleeping through it.
// While paused, waits until resumed (or stopped).
async function sleepInterruptible(ms, control) {
  const deadline = Date.now() + Math.max(0, ms);
  while (Date.now() < deadline) {
    if (control?.isStopped?.()) throw new StopError(null);
    if (control?.isPaused?.()) {
      await sleep(500);
      continue;
    }
    await sleep(Math.min(500, deadline - Date.now()));
  }
  if (control?.isStopped?.()) throw new StopError(null);
}

async function waitWhilePaused(control) {
  while (control?.isPaused?.()) {
    if (control?.isStopped?.()) throw new StopError(null);
    await sleep(500);
  }
  if (control?.isStopped?.()) throw new StopError(null);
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
// progress: { kind: 'sent' | 'delay' | 'break' | 'retry', waitMs, nextAt,
// sentCount, total } — 'delay'/'break'/'retry' fire just before the wait,
// so the UI can show a live countdown to the next message.
//
// Pause / resume / stop: pass control { isPaused, isStopped }. The loop
// checks before every send and inside every wait, so a stop never waits
// out a long delay first. onResult(result) is called for every result
// as it happens, so the dashboard can show live sent/failed counts.
//
// Retry: a transient failure is retried up to antiBan.retryAttempts
// times with exponential backoff (retryDelaySec * 2^attempt, jittered,
// capped at 120s). Ambiguous and permanent failures are never retried.
// A failure that may have been accepted is reported 'uncertain', not
// 'failed', and is never auto-retried — retrying it could double-send.
//
// Media: pass media { messageMedia } (a whatsapp-web.js MessageMedia)
// and the message text is sent as its caption. Without media the text
// is sent as a plain message. Works for numbers, groups and Chat IDs.
async function sendToRecipients({
  client, profileId, recipients, message, dryRun = false,
  delayMs = 0, randomDelayMs: legacyRandomMs = 0, maxRecipients = 0,
  antiBan: antiBanInput, sentToday = 0, onBatch = null,
  variants = null, readAntiBan = null, onTick = null,
  control = null, optOuts = [], media = null, onResult = null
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
  const report = (result) => {
    if (typeof onResult !== 'function') return;
    try { onResult(result); } catch { /* reporting never blocks sending */ }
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
    const skipped = { status: 'skipped', reason: `Max recipients limit ${limited.length} reached`, count: recipients.length - limited.length };
    results.push(skipped);
    report(skipped);
  }

  let sentCount = Number(sentToday) || 0;
  let sinceBreak = 0;
  const total = limited.length;
  const push = (result) => { results.push(result); report(result); };
  try {
    for (const recipient of limited) {
      await waitWhilePaused(control);
      const stepBan = liveAntiBan();
      if (dailyLimitReached(sentCount, stepBan)) {
        push({ status: 'skipped', type: recipient.type, id: recipient.id, label: recipient.label || recipient.id, reason: `Daily limit ${stepBan.dailyLimit} reached` });
        continue;
      }
      // Opted-out people are never messaged, in any run.
      if (isOptedOut(recipient, optOuts)) {
        push({ status: 'skipped-optout', type: recipient.type, id: recipient.id, label: recipient.label || recipient.id, reason: 'On the opt-out list' });
        continue;
      }
      // Groups and Chat IDs (@lid) are already full chat IDs and are
      // sent to exactly as-is. Phone numbers become <digits>@c.us.
      // A Chat ID is never converted to a phone number.
      const chatId = recipient.type === 'number' ? phoneToChatId(recipient.id) : recipient.id;
      const label = recipient.label || recipient.id;
      if (!chatId) {
        push({ status: 'skipped', type: recipient.type, id: recipient.id, label, reason: 'Invalid recipient' });
        continue;
      }
      // Each recipient gets its own wording: a bulk variant when available,
      // otherwise the spintax expansion of the message. {name} is then
      // replaced with the recipient's real name when one is known.
      const baseText = variantList
        ? variantList[variantIndex % variantList.length]
        : applyVariation(message, stepBan);
      variantIndex += 1;
      const text = personalizeMessage(baseText, recipient);
      if (dryRun) {
        push({ status: 'dry_run', type: recipient.type, id: recipient.id, label, chatId });
        continue;
      }
      // Typing simulation: fetch the chat and show "typing..." briefly,
      // like a human writing the message.
      if (stepBan.enabled && stepBan.typingSimulation && client && typeof client.getChatById === 'function') {
        try {
          const chat = await client.getChatById(chatId);
          if (chat && typeof chat.sendStateTyping === 'function') {
            await chat.sendStateTyping();
            await sleepInterruptible(800 + Math.floor(Math.random() * 2200), control);
          }
        } catch (error) {
          if (error instanceof StopError) throw error;
          /* typing is best-effort; never block the send */
        }
      }
      // Send with retry: only transient errors are retried.
      const maxAttempts = Number(stepBan.retryAttempts) || 0;
      let attempt = 0;
      let done = false;
      while (!done) {
        try {
          const sent = media && media.messageMedia
            ? await client.sendMessage(chatId, media.messageMedia, { caption: text })
            : await client.sendMessage(chatId, text);
          push({ status: 'sent', type: recipient.type, id: recipient.id, label, chatId, messageId: sent?.id?._serialized || null });
          appendLog({ type: 'send', profileId, label, chatId, status: 'sent' });
          sentCount += 1;
          sinceBreak += 1;
          tick({ kind: 'sent', waitMs: 0, nextAt: null, sentCount, total });
          done = true;
        } catch (error) {
          const kind = classifySendError(error);
          // A lost connection stops the whole run: continuing would fail
          // every remaining recipient the same way.
          if (/auth|not ready|closed/i.test(String(error?.message || ''))) {
            push({ status: 'uncertain', type: recipient.type, id: recipient.id, label, chatId, reason: error.message });
            appendLog({ type: 'send', profileId, label, chatId, status: 'uncertain', reason: error.message });
            throw new StopError(results);
          }
          if (kind === 'ambiguous') {
            push({ status: 'uncertain', type: recipient.type, id: recipient.id, label, chatId, reason: error.message });
            appendLog({ type: 'send', profileId, label, chatId, status: 'uncertain', reason: error.message });
            done = true;
          } else if (kind === 'permanent' || attempt >= maxAttempts) {
            push({ status: 'failed', type: recipient.type, id: recipient.id, label, chatId, reason: error.message });
            appendLog({ type: 'send', profileId, label, chatId, status: 'failed', reason: error.message });
            done = true;
          } else {
            attempt += 1;
            const base = (Number(stepBan.retryDelaySec) || 4) * (2 ** (attempt - 1));
            const jitter = 0.85 + Math.random() * 0.3;
            const waitMs = Math.min(120000, Math.round(base * 1000 * jitter));
            tick({ kind: 'retry', waitMs, nextAt: Date.now() + waitMs, sentCount, total });
            await sleepInterruptible(waitMs, control);
          }
        }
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
          await sleepInterruptible(breakMs, control);
        }
        continue;
      }
      if (isLast) break;
      const waitMs = stepBan.enabled
        ? randomDelayMs(stepBan)
        : Number(delayMs || 0) + (Number(legacyRandomMs) > 0 ? Math.floor(Math.random() * Number(legacyRandomMs)) : 0);
      if (waitMs > 0) {
        tick({ kind: 'delay', waitMs, nextAt: Date.now() + waitMs, sentCount, total });
        await sleepInterruptible(waitMs, control);
      }
    }
  } catch (error) {
    if (error instanceof StopError) {
      // A stop is not a crash: return what was sent so far.
      return results;
    }
    throw error;
  }
  return results;
}

module.exports = { sendToRecipients, sleep, classifySendError, personalizeMessage, isOptedOut, StopError };
