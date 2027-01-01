'use strict';

const crypto = require('crypto');
const { STATUS_CODES } = require('http');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const pino = require('pino');
const pinoHttp = require('pino-http');
const config = require('./config');
const pkg = require('./package.json');
const { createTransferBudget } = require('./lib/transferBudget');
const { clientKey } = require('./lib/clientKey');

const MB = 1024 * 1024;

// A NetGauge node implements "node protocol v1": GET|HEAD /api/ping,
// GET /api/info, GET /api/download and POST /api/upload. /health is for the host.
const PROTOCOL_VERSION = 1;

const app = express();
app.set('trust proxy', config.trustProxyHops);
app.disable('x-powered-by');

const logger = pino({
  level: config.logLevel,
  transport: config.nodeEnv === 'development' ? { target: 'pino-pretty', options: { colorize: true } } : undefined,
});

// Download bytes are counted per client and across all clients (see config).
// Handlers read app.locals.transferBudget on every request so tests can swap it.
app.locals.transferBudget = createTransferBudget({
  perKeyBytes: config.transferBudget.perIpBytes,
  perKeyWindowMs: config.transferBudget.perIpWindowMs,
  globalBytes: config.transferBudget.globalBytes,
  globalWindowMs: config.transferBudget.globalWindowMs,
});
setInterval(() => app.locals.transferBudget.sweep(), 10 * 60 * 1000).unref();

// Every download sends a prefix of this one buffer (chunk sizes are at most 1 MB).
const RANDOM_BUFFER = crypto.randomBytes(MB);

// ========================================
// Middleware
// ========================================

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: { defaultSrc: ['\'none\''], frameAncestors: ['\'none\''], baseUri: ['\'none\''], formAction: ['\'none\''] },
  },
  hsts: { maxAge: 31536000, includeSubDomains: true },
  referrerPolicy: { policy: 'no-referrer' },
}));

app.use(pinoHttp({
  logger,
  // /api/ping is called about a hundred times per test and /health by the host.
  autoLogging: { ignore: (req) => req.url.startsWith('/api/ping') || req.url === '/health' },
  customLogLevel: (req, res) => (res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
  customSuccessMessage: (req, res) => `${req.method} ${req.url.split('?')[0]} ${res.statusCode}`,
  customErrorMessage: (req, res, err) => `${req.method} ${req.url.split('?')[0]} ${res.statusCode} - ${err.message}`,
  serializers: {
    req: (req) => ({ method: req.method, url: req.url.split('?')[0], ip: req.ip }),
    res: (res) => ({ status: res.statusCode }),
  },
}));

// CORS lets the browser read responses. It is not access control: requests
// without an Origin header (curl, no-cors embeds) are served regardless. The
// byte budgets are what bound the cost.
app.use(cors({
  origin: config.corsOrigins
    ? (origin, callback) => {
      if (!origin || config.corsOrigins.has(origin)) return callback(null, true);
      const err = new Error('Origin not allowed');
      err.status = 403;
      err.expose = true;
      return callback(err);
    }
    : '*',
  exposedHeaders: ['Retry-After'],
  maxAge: 86400,
}));

app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

if (config.rateLimit.enabled) {
  // Only the light endpoints. Transfers are limited by the gate and the budgets.
  app.use(['/api/ping', '/api/info'], rateLimit({
    windowMs: config.rateLimit.windowMs,
    limit: config.rateLimit.max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => clientKey(req.ip),
    message: { error: 'Too many requests' },
  }));
}

// ========================================
// Concurrency gate for transfers
// ========================================

let inflight = 0;
let shuttingDown = false;
const perClient = new Map();
app.locals.inflight = () => inflight;

function transferGate(req, res, next) {
  const key = clientKey(req.ip);
  if (inflight >= config.maxInflightRequests) {
    logger.warn({ inflight, max: config.maxInflightRequests }, 'Server busy');
    res.set('Retry-After', '30');
    return res.status(503).json({ error: 'Service temporarily overloaded', retryAfter: 30 });
  }
  const mine = perClient.get(key) || 0;
  if (mine >= config.maxConcurrentPerIp) {
    res.set('Retry-After', '5');
    return res.status(429).json({ error: 'Too many concurrent transfers', retryAfter: 5 });
  }

  inflight++;
  perClient.set(key, mine + 1);
  let released = false;
  // 'close' fires exactly once per response, whether it finished or the client left.
  res.once('close', () => {
    if (released) return;
    released = true;
    inflight--;
    const left = (perClient.get(key) || 1) - 1;
    if (left <= 0) perClient.delete(key); else perClient.set(key, left);
  });
  next();
}

// ========================================
// Node protocol v1
// ========================================

app.get('/api/ping', (req, res) => {
  res.json({ timestamp: Date.now() });
});

app.get('/api/info', (req, res) => {
  res.json({
    protocol: PROTOCOL_VERSION,
    name: config.serverName,
    location: config.serverLocation,
    version: pkg.version,
    maxDownloadSize: config.maxDownloadSizeMB,
    maxUploadSize: config.maxUploadSizeMB,
    maxStreamSeconds: config.maxStreamSeconds,
  });
});

// Whole number from a query value: undefined if absent, NaN if malformed.
function wholeNumber(value) {
  if (value === undefined) return undefined;
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
}

// size=<MB>           a download of exactly that many megabytes
// stream=true         no fixed size; runs until the time cap or the budget ends it
// chunk=<KB>          write size, 16 to 1024 (default 64)
app.get('/api/download', transferGate, (req, res) => {
  const size = wholeNumber(req.query.size);
  if (Number.isNaN(size) || size === 0) {
    return res.status(400).json({ error: 'Invalid size parameter. Must be a whole number of megabytes, at least 1.' });
  }
  const chunk = wholeNumber(req.query.chunk);
  if (Number.isNaN(chunk)) {
    return res.status(400).json({ error: 'Invalid chunk parameter. Must be a whole number of kilobytes.' });
  }

  const stream = req.query.stream === 'true';
  const totalBytes = stream ? Infinity : Math.min(size || 5, config.maxDownloadSizeMB) * MB;
  const chunkSize = Math.min(Math.max(chunk === undefined ? 64 : chunk, 16), 1024) * 1024;

  const budget = app.locals.transferBudget;
  const key = clientKey(req.ip);
  const firstNeed = Math.min(chunkSize, totalBytes);
  const blockedBy = budget.blockedBy(key, stream ? firstNeed : totalBytes);
  if (blockedBy) {
    const retryAfter = budget.retryAfterSeconds(key, stream ? firstNeed : totalBytes);
    logger.warn({ ip: key, scope: blockedBy, retryAfter }, 'Transfer budget exhausted');
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Transfer budget exhausted', scope: blockedBy, retryAfter });
  }

  res.set({
    'Content-Type': 'application/octet-stream',
    // no-transform: an intermediary must not compress the body, or the speed would be wrong.
    'Cache-Control': 'no-store, no-transform',
  });
  if (!stream) res.set('Content-Length', String(totalBytes));

  const deadline = Date.now() + config.maxStreamSeconds * 1000;
  let sent = 0;
  let closed = false;
  res.once('close', () => { closed = true; });

  // A stream can end cleanly early. A sized response promised a Content-Length,
  // so ending it early would look like a complete (and corrupt) download: cut the connection instead.
  const stopEarly = () => (stream ? res.end() : res.destroy());

  const pump = () => {
    if (closed) return;
    const remaining = totalBytes - sent;
    if (remaining <= 0) return res.end();
    if (shuttingDown || Date.now() >= deadline) return stopEarly();

    const n = Math.min(chunkSize, remaining);
    if (budget.remaining(key) < n) return stopEarly();
    budget.consume(key, n);
    sent += n;

    if (res.write(RANDOM_BUFFER.subarray(0, n))) setImmediate(pump);
    else res.once('drain', pump);
  };
  pump();
});

app.post('/api/upload', transferGate, (req, res) => {
  const limit = config.maxUploadSizeMB * MB;
  const startedAt = performance.now();
  let received = 0;
  let rejected = false;

  const rejectTooLarge = () => {
    if (rejected) return;
    rejected = true;
    logger.warn({ received, limit }, 'Upload size exceeded limit');
    res.set('Connection', 'close').status(413).json({ error: 'Upload too large', limitBytes: limit });
    res.once('finish', () => req.destroy()); // only after the response has been written
  };

  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) return rejectTooLarge();

  req.on('data', (chunk) => {
    if (rejected) return;
    received += chunk.length;
    if (received > limit) rejectTooLarge();
  });
  req.on('end', () => {
    if (rejected) return;
    res.json({ success: true, receivedBytes: received, durationMs: Math.round(performance.now() - startedAt) });
  });
  req.on('error', (err) => logger.debug({ err, received }, 'Upload interrupted'));
});

// ========================================
// Host endpoints
// ========================================

app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'healthy', uptime: process.uptime(), ip: req.ip });
});

app.get('/', (req, res) => {
  res.json({ name: config.serverName, status: 'operational', protocol: PROTOCOL_VERSION, endpoints: { info: '/api/info', health: '/health' } });
});

// ========================================
// Errors
// ========================================

app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

app.use((err, req, res, _next) => {
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) {
    logger.error({ err, path: req.path, method: req.method }, 'Unhandled error');
  } else {
    logger.warn({ path: req.path, method: req.method, status, reason: err.message }, 'Request rejected');
  }
  if (res.headersSent) return res.destroy();
  const message = status >= 500 ? 'Internal server error' : (err.expose ? err.message : STATUS_CODES[status]);
  return res.status(status).json({ error: message });
});

// ========================================
// Startup
// ========================================

function start(port = config.port) {
  const server = app.listen(port, () => {
    logger.info({ port, env: config.nodeEnv, location: config.serverLocation, version: pkg.version }, 'NetGauge node listening');
  });
  // Longer than the idle timeout of typical proxies, so a proxy never reuses a connection Node has just closed.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  return server;
}

if (require.main === module) {
  const server = start();
  const shutdown = (signal) => {
    logger.info({ signal }, 'Shutting down');
    shuttingDown = true; // running downloads end at their next chunk
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => { server.closeAllConnections(); process.exit(1); }, 10000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { app, start };
