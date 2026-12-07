// Bulk-message variant generator.
//
// The user writes ONE message; this builds many different wordings of it
// (default 50) so 100 recipients do not all receive the identical text —
// identical bulk text is one of the strongest spam signals WhatsApp uses.
// Every variant keeps the same meaning: only safe swaps are applied —
// greeting, closer, punctuation/emoji, and a small dictionary of
// meaning-preserving synonyms. No words are removed, no prices, links,
// numbers or names are ever changed, and spintax {A|B} in the message is
// expanded first. This is a local word-swap engine, not an AI paraphraser:
// if a message has almost no swappable words, fewer unique variants are
// possible and generateVariants reports how many it actually made.
//
// Greetings and footer quotes come from the same phrase libraries the
// WhatsApp Bulk Sender extension ships (assets/greetings.json —
// time-based Good morning/afternoon/evening/night pools plus a general
// pool — and assets/footer-lines.txt, 1,794 quote lines). A time-based
// greeting is prepended when the message does not start with one; a
// footer quote is appended from a shuffled cycle (no quote repeats until
// every line has been used once). Both are toggles: greeting on by
// default, footer off by default.

const fs = require('fs');
const path = require('path');
const { applyVariation } = require('./antiBan');

const GREETINGS = ['Hello', 'Hi', 'Hey', 'Namaste', 'Hello there'];
const CLOSERS = ['', 'Thanks!', 'Thank you!', 'Regards', 'Thanks for reading!'];
const TRAILING_EMOJI = ['', '', '🔥', '✅', '👉', '📲'];

// Phrase libraries, loaded once from assets/ (bundled with the repo).
// Fall back to the small built-in lists if the files are missing.
let greetingLibrary = null;
let footerLines = [];
function loadLibraries() {
  if (greetingLibrary) return;
  try {
    greetingLibrary = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'assets', 'greetings.json'), 'utf8'));
  } catch { greetingLibrary = { time_based: {}, general: GREETINGS }; }
  try {
    footerLines = fs.readFileSync(path.join(__dirname, '..', 'assets', 'footer-lines.txt'), 'utf8')
      .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch { footerLines = []; }
}
loadLibraries();

// Time-of-day greeting: morning 05–12, afternoon 12–17, evening 17–21,
// night otherwise. Picks from that pool, falling back to the general pool.
function timeGreeting(date = new Date(), randomFn = Math.random) {
  loadLibraries();
  const hour = date.getHours();
  const period = hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 17 ? 'afternoon' : hour >= 17 && hour < 21 ? 'evening' : 'night';
  const pool = (greetingLibrary.time_based && greetingLibrary.time_based[period]) || greetingLibrary.general || GREETINGS;
  return pool[Math.floor(randomFn() * pool.length)];
}

// A shuffled footer cycle: every quote line is used once before any
// repeats, so a bulk run never sends the same footer twice in a row.
function newFooterCycle(randomFn = Math.random) {
  loadLibraries();
  const cycle = footerLines.slice();
  for (let i = cycle.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1));
    [cycle[i], cycle[j]] = [cycle[j], cycle[i]];
  }
  return { cycle, index: 0 };
}
function nextFooter(cycleState) {
  if (!cycleState || !cycleState.cycle.length) return '';
  const line = cycleState.cycle[cycleState.index % cycleState.cycle.length];
  cycleState.index += 1;
  return line;
}

// Meaning-preserving swaps only. Keys are matched case-insensitively as
// whole words; the replacement keeps the original capitalisation.
const SYNONYMS = {
  hello: ['Hi', 'Hey', 'Hello'],
  hi: ['Hello', 'Hey', 'Hi'],
  check: ['check out', 'have a look at', 'take a look at'],
  'check out': ['have a look at', 'take a look at', 'check'],
  best: ['best', 'top', 'amazing'],
  amazing: ['amazing', 'great', 'excellent'],
  great: ['great', 'amazing', 'excellent'],
  offer: ['offer', 'deal', 'discount'],
  deal: ['deal', 'offer', 'discount'],
  discount: ['discount', 'offer', 'deal'],
  available: ['available', 'in stock', 'ready'],
  now: ['now', 'today', 'right now'],
  today: ['today', 'now', 'right now'],
  limited: ['limited', 'exclusive', 'special'],
  exclusive: ['exclusive', 'limited', 'special'],
  special: ['special', 'exclusive', 'limited'],
  price: ['price', 'cost', 'rate'],
  cost: ['cost', 'price', 'rate'],
  buy: ['buy', 'get', 'grab'],
  get: ['get', 'grab', 'buy'],
  grab: ['grab', 'get', 'buy'],
  new: ['new', 'latest', 'fresh'],
  latest: ['latest', 'new', 'fresh'],
  free: ['free', 'at no cost', 'complimentary'],
  fast: ['fast', 'quick', 'super-fast'],
  quick: ['quick', 'fast', 'super-fast'],
  premium: ['premium', 'top-quality', 'best'],
  hurry: ['hurry', 'act fast', 'do not miss it'],
  contact: ['contact', 'message', 'reach out to'],
  message: ['message', 'DM', 'text'],
  dm: ['DM', 'message', 'text'],
  join: ['join', 'become a part of', 'sign up for'],
  order: ['order', 'book', 'place your order for'],
  book: ['book', 'order', 'reserve'],
  sale: ['sale', 'offer', 'deal'],
  stock: ['stock', 'collection', 'range']
};

function capitalize(word, template) {
  if (!template) return word;
  if (template[0] === template[0].toUpperCase()) return word[0].toUpperCase() + word.slice(1);
  return word;
}

function swapSynonyms(text, randomFn) {
  // Multi-word keys first ("check out" before "check").
  const keys = Object.keys(SYNONYMS).sort((a, b) => b.length - a.length);
  let out = text;
  for (const key of keys) {
    const pattern = new RegExp(`\\b${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
    out = out.replace(pattern, (match) => {
      const options = SYNONYMS[key];
      // 50% chance to keep the original word, so variants stay varied.
      if (randomFn() < 0.5) return match;
      const pick = options[Math.floor(randomFn() * options.length)];
      return capitalize(pick, match);
    });
  }
  return out;
}

function oneVariant(base, randomFn, options = {}) {
  let text = applyVariation(base, { enabled: true, messageVariation: true }, randomFn);
  text = swapSynonyms(text, randomFn);
  // Greeting: prepend a time-based greeting when the message does not
  // start with one already. {name} is left for the sender to replace
  // per recipient — it is not a greeting and is never expanded here.
  const startsWithGreeting = /^(hello|hi|hey|namaste|dear)\b/i.test(text);
  if (!startsWithGreeting && options.greeting !== false && randomFn() < 0.7) {
    text = `${timeGreeting(options.date, randomFn)}, ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  }
  // Closer: append a random closer sometimes.
  const closer = CLOSERS[Math.floor(randomFn() * CLOSERS.length)];
  if (closer) text = `${text.replace(/[.!?]*$/, '')} ${closer}`;
  // Trailing emoji sometimes.
  const emoji = TRAILING_EMOJI[Math.floor(randomFn() * TRAILING_EMOJI.length)];
  if (emoji) text = `${text} ${emoji}`;
  // Footer quote: one line from the shuffled cycle, when enabled.
  if (options.footer === true && options.footerCycle) {
    const line = nextFooter(options.footerCycle);
    if (line) text = `${text}\n${line}`;
  }
  return text;
}

// Build up to `count` unique variants of `message`. Returns
// { variants, requested, generated }. If the message has too few
// swappable words, generated < requested — the caller shows that number.
// Third argument is either a random function (old callers) or an options
// object { randomFn, greeting, footer, date }: greeting defaults on,
// footer defaults off.
function generateVariants(message, count = 50, randomOrOptions = Math.random) {
  const options = typeof randomOrOptions === 'function' ? { randomFn: randomOrOptions } : (randomOrOptions || {});
  const randomFn = options.randomFn || Math.random;
  const base = String(message || '').trim();
  const requested = Math.max(1, Math.min(500, Number(count) || 50));
  if (!base) return { variants: [], requested, generated: 0 };
  const footerCycle = options.footer === true ? newFooterCycle(randomFn) : null;
  const seen = new Set();
  const variants = [];
  const maxAttempts = requested * 60;
  for (let i = 0; i < maxAttempts && variants.length < requested; i += 1) {
    const v = oneVariant(base, randomFn, { ...options, footerCycle });
    if (!seen.has(v)) {
      seen.add(v);
      variants.push(v);
    }
  }
  // The original message is always a valid variant.
  if (!variants.includes(base)) variants.unshift(base);
  return { variants: variants.slice(0, requested), requested, generated: Math.min(variants.length, requested) };
}

// Shuffle a copy (Fisher-Yates) so recipients get variants in random order.
function shuffled(variants, randomFn = Math.random) {
  const arr = variants.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

module.exports = { SYNONYMS, GREETINGS, CLOSERS, generateVariants, shuffled, swapSynonyms, timeGreeting, newFooterCycle, nextFooter, loadLibraries };
