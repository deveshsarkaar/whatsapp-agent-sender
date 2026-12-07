// Residential proxy plumbing for WhatsApp Agent Sender.
//
// Honest boundary: this app does NOT include or create residential IPs.
// A proxy only works after the user buys one from a paid residential
// proxy provider (e.g. Bright Data, Oxylabs, Smartproxy) and pastes its
// host / port / username / password here. A proxy changes the IP WhatsApp
// Web sees; it reduces, but never eliminates, block / logout risk.
//
// Security: proxy passwords are stored in data/settings.json (the same
// local store the app already uses for settings) and are NEVER written
// to logs. API responses always go through sanitizeProxy(), which strips
// the password. The password is only used in memory when launching the
// browser (via whatsapp-web.js proxyAuthentication) and is never put in
// a URL, a log line, or a state dump.

const USER_AGENTS = [
  // Current desktop Chrome user-agents, rotated per profile start so
  // every profile does not present the exact same fingerprint.
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
];

// Country code (ISO 2-letter, upper-case) -> IANA timezone + locale.
// Only used when the proxy carries a country label; otherwise the VPS
// default timezone/locale stays untouched.
const COUNTRY_TIMEZONES = {
  IN: { timezone: 'Asia/Kolkata', locale: 'en-IN' },
  US: { timezone: 'America/New_York', locale: 'en-US' },
  GB: { timezone: 'Europe/London', locale: 'en-GB' },
  AE: { timezone: 'Asia/Dubai', locale: 'en-AE' },
  CA: { timezone: 'America/Toronto', locale: 'en-CA' },
  PK: { timezone: 'Asia/Karachi', locale: 'en-PK' },
  AU: { timezone: 'Australia/Sydney', locale: 'en-AU' },
  DE: { timezone: 'Europe/Berlin', locale: 'de-DE' },
  FR: { timezone: 'Europe/Paris', locale: 'fr-FR' },
  SG: { timezone: 'Asia/Singapore', locale: 'en-SG' }
};

function pickRandom(list, randomFn = Math.random) {
  if (!Array.isArray(list) || !list.length) return null;
  return list[Math.floor(randomFn() * list.length)];
}

function randomUserAgent(randomFn = Math.random) {
  return pickRandom(USER_AGENTS, randomFn) || USER_AGENTS[0];
}

function countryInfo(country) {
  const code = String(country || '').trim().toUpperCase();
  return COUNTRY_TIMEZONES[code] || null;
}

function timezoneForCountry(country) {
  return countryInfo(country)?.timezone || null;
}

function localeForCountry(country) {
  return countryInfo(country)?.locale || null;
}

function proxyLabel(proxy) {
  if (!proxy) return null;
  const place = [proxy.country, proxy.city].filter(Boolean).join(' / ');
  const name = proxy.label || place || `${proxy.host}:${proxy.port}`;
  return place && proxy.label ? `${proxy.label} (${place})` : name;
}

// Public view of a proxy: everything except the password.
function sanitizeProxy(proxy) {
  if (!proxy) return null;
  const { password, ...rest } = proxy;
  return { ...rest, hasPassword: Boolean(password) };
}

function sanitizeProxies(proxies) {
  return (Array.isArray(proxies) ? proxies : []).map(sanitizeProxy);
}

// Validate + normalise a proxy submitted from the UI/API. Throws on bad input.
function validateProxyInput(body = {}) {
  const host = String(body.host || '').trim();
  const port = Number(body.port);
  if (!host) throw new Error('Enter a proxy host');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a proxy port between 1 and 65535');
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if ((username && !password) || (!username && password)) {
    throw new Error('Enter both a proxy username and password, or leave both empty');
  }
  const country = String(body.country || '').trim().toUpperCase().slice(0, 2);
  const city = String(body.city || '').trim();
  const label = String(body.label || '').trim();
  // Protocol: how the browser talks to the proxy. HTTP is the default
  // most residential sellers use; SOCKS5 sellers need socks5://, HTTPS
  // sellers need https://. Stored so buildProxyClientOptions can use it.
  const protocolRaw = String(body.protocol || 'http').trim().toLowerCase();
  const protocol = ['http', 'https', 'socks5'].includes(protocolRaw) ? protocolRaw : null;
  if (!protocol) throw new Error('Proxy protocol must be HTTP, HTTPS or SOCKS5');
  // Session type is provider-side behaviour, stored as metadata: sticky
  // keeps the same proxy IP for the profile (reconnect does not rotate
  // away from a sticky proxy); rotating allows the reconnect rotation.
  // Old proxies without a sessionType keep the old rotate behaviour.
  const sessionRaw = String(body.sessionType || 'sticky').trim().toLowerCase();
  const sessionType = ['sticky', 'rotating'].includes(sessionRaw) ? sessionRaw : 'sticky';
  return {
    id: `proxy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    host,
    port,
    username,
    password,
    country,
    city,
    label,
    protocol,
    sessionType,
    enabled: body.enabled !== false,
    createdAt: new Date().toISOString()
  };
}

function enabledProxies(proxies) {
  return (Array.isArray(proxies) ? proxies : []).filter((p) => p && p.enabled !== false);
}

// Pick the proxy for a profile start:
// - assigned proxy (by id) wins, but only if it exists and is enabled;
// - otherwise a random enabled proxy;
// - null when no enabled proxy exists (profile then uses the VPS IP).
// Assigned id 'none' is an explicit "no proxy, use the VPS IP" choice:
// it must NOT fall back to a random proxy.
function pickProxy(proxies, assignedId, randomFn = Math.random) {
  if (assignedId === 'none') return null;
  const enabled = enabledProxies(proxies);
  if (!enabled.length) return null;
  if (assignedId) {
    const assigned = enabled.find((p) => p.id === assignedId);
    if (assigned) return assigned;
  }
  return pickRandom(enabled, randomFn);
}

// Pick a different enabled proxy than `currentId` (for reconnect
// rotation). Returns null when there is no other enabled proxy — the
// caller then keeps the current one.
function rotateProxy(proxies, currentId, randomFn = Math.random) {
  const enabled = enabledProxies(proxies);
  const others = enabled.filter((p) => p.id !== currentId);
  if (!others.length) return null;
  return pickRandom(others, randomFn);
}

// Build everything a whatsapp-web.js Client needs for one proxy:
// Puppeteer --proxy-server arg, proxyAuthentication for page.authenticate,
// a random user-agent, and timezone/locale from the proxy country label.
function buildProxyClientOptions(proxy, randomFn = Math.random) {
  if (!proxy) return null;
  const userAgent = randomUserAgent(randomFn);
  const timezone = timezoneForCountry(proxy.country);
  const locale = localeForCountry(proxy.country);
  // Scheme follows the proxy's protocol: most residential sellers are
  // HTTP; SOCKS5 sellers need socks5://, HTTPS sellers https://.
  const scheme = proxy.protocol === 'socks5' ? 'socks5' : proxy.protocol === 'https' ? 'https' : 'http';
  const args = [`--proxy-server=${scheme}://${proxy.host}:${proxy.port}`];
  if (locale) args.push(`--lang=${locale}`);
  const options = { args, userAgent, timezone, locale, proxy };
  if (proxy.username && proxy.password) {
    options.proxyAuthentication = { username: proxy.username, password: proxy.password };
  }
  return options;
}

module.exports = {
  USER_AGENTS,
  COUNTRY_TIMEZONES,
  pickRandom,
  randomUserAgent,
  countryInfo,
  timezoneForCountry,
  localeForCountry,
  proxyLabel,
  sanitizeProxy,
  sanitizeProxies,
  validateProxyInput,
  enabledProxies,
  pickProxy,
  rotateProxy,
  buildProxyClientOptions
};
