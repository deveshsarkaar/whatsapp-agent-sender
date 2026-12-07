// Anti-ban behaviour for WhatsApp sending and group adding.
//
// Honest limit, stated in the UI and README too: nothing here makes a
// WhatsApp ban impossible. WhatsApp Web automation is against WhatsApp's
// terms, and any account can still be banned or logged out. These settings
// only make the account behave less like a bot: human-like random delays,
// pauses after small batches, typing simulation, message variation
// (spintax), per-batch proxy rotation and per-reconnect fingerprint
// rotation. Aggressive settings (tiny delays, huge batches) raise the
// risk; the defaults are deliberately slow.
//
// No hard limits: maxRecipients / dailyLimit of 0 means unlimited, and
// there is no cap on how many WhatsApp profiles/accounts can be added.

const DEFAULT_ANTI_BAN = Object.freeze({
  enabled: true,
  // Random delay between two sends/adds, in seconds.
  minDelaySec: 8,
  maxDelaySec: 25,
  // After this many sends/adds, take a long random break.
  batchSize: 10,
  batchBreakMinSec: 300,
  batchBreakMaxSec: 900,
  // Messages sent per profile per day. 0 = no limit.
  dailyLimit: 0,
  // Show "typing..." before sending, like a human.
  typingSimulation: true,
  // Expand {option A|option B} in the message differently each time.
  messageVariation: true,
  // Retry a failed send: attempts after the first try (0–3), with an
  // exponential backoff starting at retryDelaySec (jittered, capped at
  // 120s). Timeouts and network errors are never retried — the message
  // may already have been accepted, so retrying could duplicate it.
  // Permanent errors (chat not found, not registered, blocked) are
  // never retried either.
  retryAttempts: 1,
  retryDelaySec: 4,
  // Generate a fresh browser fingerprint on every reconnect (instead of
  // the stable per-profile fingerprint). Only takes effect on reconnect.
  // Note: proxy rotation already happens on reconnect when more than one
  // enabled residential proxy exists — a live send cannot change its IP
  // mid-run without dropping the WhatsApp session, so there is no
  // per-batch proxy switch.
  rotateFingerprintOnReconnect: false
});

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function normalizeAntiBan(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const minDelaySec = clampInt(raw.minDelaySec, DEFAULT_ANTI_BAN.minDelaySec, 0, 3600);
  const maxDelaySec = clampInt(raw.maxDelaySec, DEFAULT_ANTI_BAN.maxDelaySec, minDelaySec, 3600);
  const batchBreakMinSec = clampInt(raw.batchBreakMinSec, DEFAULT_ANTI_BAN.batchBreakMinSec, 0, 86400);
  const batchBreakMaxSec = clampInt(raw.batchBreakMaxSec, DEFAULT_ANTI_BAN.batchBreakMaxSec, batchBreakMinSec, 86400);
  return {
    enabled: raw.enabled !== false,
    minDelaySec,
    maxDelaySec,
    batchSize: clampInt(raw.batchSize, DEFAULT_ANTI_BAN.batchSize, 1, 1000),
    batchBreakMinSec,
    batchBreakMaxSec,
    dailyLimit: clampInt(raw.dailyLimit, DEFAULT_ANTI_BAN.dailyLimit, 0, 1000000),
    typingSimulation: raw.typingSimulation !== false,
    messageVariation: raw.messageVariation !== false,
    retryAttempts: clampInt(raw.retryAttempts, DEFAULT_ANTI_BAN.retryAttempts, 0, 3),
    retryDelaySec: clampInt(raw.retryDelaySec, DEFAULT_ANTI_BAN.retryDelaySec, 1, 120),
    rotateFingerprintOnReconnect: raw.rotateFingerprintOnReconnect === true
  };
}

function getAntiBan(settings) {
  return normalizeAntiBan(settings && settings.antiBan);
}

// Random integer in [min, max] (inclusive), using the injected rng so
// tests can pass a deterministic one.
function randomInt(min, max, randomFn = Math.random) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.floor(randomFn() * (hi - lo + 1));
}

// Random delay between two sends, in milliseconds.
function randomDelayMs(antiBan, randomFn = Math.random) {
  if (!antiBan || antiBan.enabled === false) return 0;
  return randomInt(antiBan.minDelaySec * 1000, antiBan.maxDelaySec * 1000, randomFn);
}

// Random long break after a batch, in milliseconds.
function randomBatchBreakMs(antiBan, randomFn = Math.random) {
  if (!antiBan || antiBan.enabled === false) return 0;
  return randomInt(antiBan.batchBreakMinSec * 1000, antiBan.batchBreakMaxSec * 1000, randomFn);
}

// Expand one {a|b|c} spintax group per occurrence, picking randomly.
// Text without spintax is returned unchanged. Only groups containing '|'
// are expanded: a lone {name} is a personalisation placeholder for the
// sender, not spintax, and is left exactly as-is.
function applyVariation(message, antiBan, randomFn = Math.random) {
  const text = String(message || '');
  if (!antiBan || antiBan.enabled === false || antiBan.messageVariation === false) return text;
  return text.replace(/\{([^{}]+)\}/g, (_match, group) => {
    if (!String(group).includes('|')) return _match;
    const options = String(group).split('|').map((s) => s.trim()).filter(Boolean);
    if (!options.length) return '';
    return options[Math.floor(randomFn() * options.length)];
  });
}

// 0 = unlimited. Returns true when the daily cap is reached.
function dailyLimitReached(sentToday, antiBan) {
  if (!antiBan || antiBan.enabled === false) return false;
  const limit = Number(antiBan.dailyLimit) || 0;
  if (limit <= 0) return false;
  return Number(sentToday) >= limit;
}

module.exports = {
  DEFAULT_ANTI_BAN,
  normalizeAntiBan,
  getAntiBan,
  randomInt,
  randomDelayMs,
  randomBatchBreakMs,
  applyVariation,
  dailyLimitReached
};
