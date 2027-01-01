require('dotenv').config({ quiet: true });

// ========================================
// Configuration
//
// Every numeric setting goes through num(), which rejects anything that is
// not a finite number in range ("abc", "5abc", "", NaN). A bad value stops the
// server at startup instead of silently turning a limit off.
// ========================================

const MB = 1024 * 1024;
const GB = 1024 * MB;
const errors = [];

function num(name, fallback, { min = -Infinity, max = Infinity, integer = true } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  const ok = Number.isFinite(value) && (!integer || Number.isInteger(value)) && value >= min && value <= max;
  if (!ok) {
    const range = `${Number.isFinite(min) ? min : '-inf'} to ${Number.isFinite(max) ? max : 'inf'}`;
    errors.push(`Invalid ${name}: ${JSON.stringify(raw)}. Must be ${integer ? 'a whole number' : 'a number'} from ${range}.`);
    return fallback;
  }
  return value;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = raw.trim().toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  errors.push(`Invalid ${name}: ${JSON.stringify(raw)}. Must be true or false.`);
  return fallback;
}

// "*" or a comma-separated list of exact origins such as https://netgauge.pages.dev
function origins(name) {
  const raw = (process.env[name] || '*').trim();
  if (raw === '*') return { corsOrigin: '*', corsOrigins: null };
  const list = raw.split(',').map((o) => o.trim()).filter(Boolean);
  for (const o of list) {
    let normalised = null;
    try { normalised = new URL(o).origin; } catch (_e) { /* reported below */ }
    if (normalised !== o) {
      errors.push(`Invalid ${name} entry: ${JSON.stringify(o)}. Use an exact origin such as https://example.com (scheme and host, no path or trailing slash).`);
    }
  }
  return { corsOrigin: raw, corsOrigins: new Set(list) };
}

const config = {
  port: num('PORT', 3000, { min: 1, max: 65535 }),
  // Anything other than "development" is treated as production, so a missing
  // NODE_ENV never turns on development behaviour.
  nodeEnv: process.env.NODE_ENV || 'production',
  logLevel: process.env.LOG_LEVEL || 'info',

  serverName: process.env.SERVER_NAME || 'NetGauge Speed Test Server',
  serverLocation: process.env.SERVER_LOCATION || 'EU WEST (Amsterdam, Netherlands)',

  // Number of proxies in front of the app whose X-Forwarded-For entry is trusted.
  trustProxyHops: num('TRUST_PROXY_HOPS', 1, { min: 0, max: 10 }),

  ...origins('CORS_ORIGIN'),

  maxDownloadSizeMB: num('MAX_DOWNLOAD_SIZE_MB', 50, { min: 1, max: 1000 }),
  maxUploadSizeMB: num('MAX_UPLOAD_SIZE_MB', 20, { min: 1, max: 1000 }),
  // A download is closed after this many seconds. Tests last at most ~22 s.
  maxStreamSeconds: num('MAX_STREAM_SECONDS', 30, { min: 1, max: 600, integer: false }),

  // Concurrent downloads and uploads, across all clients and per client.
  maxInflightRequests: num('MAX_INFLIGHT_REQUESTS', 100, { min: 1 }),
  maxConcurrentPerIp: num('MAX_CONCURRENT_PER_IP', 12, { min: 1 }),

  rateLimit: {
    enabled: bool('ENABLE_RATE_LIMIT', true),
    windowMs: num('RATE_LIMIT_WINDOW_MS', 60000, { min: 1000 }),
    max: num('RATE_LIMIT_MAX', 300, { min: 1 }),
  },

  // Egress cost control. Download bytes are counted per client (hourly) and
  // across all clients (daily). A limit of 0 disables that check.
  transferBudget: {
    perIpBytes: Math.round(num('TRANSFER_BUDGET_MB_PER_HOUR', 2048, { min: 0, integer: false }) * MB),
    perIpWindowMs: num('TRANSFER_BUDGET_WINDOW_MS', 3600000, { min: 1000 }),
    globalBytes: Math.round(num('TRANSFER_BUDGET_GB_PER_DAY', 5, { min: 0, integer: false }) * GB),
    globalWindowMs: 86400000,
  },
};

if (errors.length > 0) {
  throw new Error(`Configuration validation failed:\n${errors.join('\n')}`);
}

module.exports = config;
