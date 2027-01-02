// NetGauge node on Cloudflare Workers: node protocol v1.
//
//   GET|HEAD /api/ping      latency probe
//   GET      /api/info      what this node is, and which Cloudflare data centre served you
//   GET      /api/download  size=<MB> | stream=true, chunk=<KB>
//   POST     /api/upload    body is read and discarded
//   GET      /health, /
//
// Same wire format as backend/server.js, so the frontend can talk to either node.
// There are no byte budgets here: Workers have no egress charge, and the free
// plan stops answering after its daily request quota instead of billing.

const PROTOCOL_VERSION = 1;
const VERSION = '0.1.0';
const MB = 1024 * 1024;

// A Worker has 10 ms of CPU per request on the free plan, so writes are never
// smaller than this, whatever ?chunk= asks for. The frontend asks for 512 KB.
const MIN_WRITE_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;

// IATA code of a Cloudflare data centre -> city, for display only.
const COLOS = {
  NBO: 'Nairobi', MBA: 'Mombasa', JNB: 'Johannesburg', CPT: 'Cape Town', DUR: 'Durban',
  LOS: 'Lagos', ACC: 'Accra', DAR: 'Dar es Salaam', EBB: 'Entebbe', KGL: 'Kigali',
  ADD: 'Addis Ababa', CAI: 'Cairo', CMN: 'Casablanca', TUN: 'Tunis', LHR: 'London',
  AMS: 'Amsterdam', FRA: 'Frankfurt', CDG: 'Paris', MRS: 'Marseille', MAD: 'Madrid',
  DXB: 'Dubai', BOM: 'Mumbai', SIN: 'Singapore', IAD: 'Ashburn', LAX: 'Los Angeles',
};

// ---------- configuration (wrangler.jsonc "vars") ----------

let cachedFor;
let cached;

function readConfig(env) {
  if (cachedFor === env) return cached;
  const errors = [];
  const num = (name, fallback, min, max) => {
    const raw = env[name];
    if (raw === undefined || String(raw).trim() === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push(`${name}=${JSON.stringify(raw)}`);
      return fallback;
    }
    return value;
  };

  const rawOrigins = String(env.ALLOWED_ORIGINS || '*').trim();
  let origins = null;
  if (rawOrigins !== '*') {
    origins = new Set(rawOrigins.split(',').map((o) => o.trim()).filter(Boolean));
    for (const o of origins) {
      let normalised = null;
      try { normalised = new URL(o).origin; } catch (_e) { /* reported below */ }
      if (normalised !== o) errors.push(`ALLOWED_ORIGINS entry ${JSON.stringify(o)}`);
    }
  }

  const cfg = {
    name: env.SERVER_NAME || 'NetGauge Near Node (Cloudflare)',
    origins,
    maxDownloadMB: num('MAX_DOWNLOAD_SIZE_MB', 50, 1, 1000),
    maxUploadMB: num('MAX_UPLOAD_SIZE_MB', 20, 1, 100), // the free plan's request body limit is 100 MB
    maxStreamSeconds: num('MAX_STREAM_SECONDS', 30, 1, 600),
  };
  if (errors.length > 0) throw new Error(`Invalid configuration: ${errors.join(', ')}`);
  cachedFor = env;
  cached = cfg;
  return cfg;
}

// ---------- helpers ----------

// Random data is generated on the first request, not at module load: the
// Workers runtime does not allow crypto.getRandomValues in global scope.
let randomBuffer;
function getRandomBuffer() {
  if (!randomBuffer) {
    randomBuffer = new Uint8Array(MB);
    for (let i = 0; i < MB; i += 65536) crypto.getRandomValues(randomBuffer.subarray(i, i + 65536));
  }
  return randomBuffer;
}

function baseHeaders(origin, cfg, extra) {
  const h = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Access-Control-Expose-Headers': 'Retry-After',
    Vary: 'Origin',
    ...extra,
  };
  if (cfg === null || cfg.origins === null) h['Access-Control-Allow-Origin'] = '*';
  else if (origin && cfg.origins.has(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(body, status, origin, cfg, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: baseHeaders(origin, cfg, { 'Content-Type': 'application/json', ...extra }),
  });
}

// Whole number from query values: undefined if absent, NaN if malformed or repeated.
function wholeNumber(values) {
  if (values.length === 0) return undefined;
  if (values.length > 1) return NaN;
  return /^\d+$/.test(values[0]) ? Number(values[0]) : NaN;
}

// ---------- download ----------

function makeSource(totalBytes, writeBytes, seconds, endCleanly) {
  const data = getRandomBuffer();
  let sent = 0;
  let done = false;
  let deadline = Infinity;
  let timer;
  let ctl;

  // A stream may end early and cleanly; a sized body promised a length, so it must fail.
  const end = (timeLimit) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try {
      if (timeLimit && !endCleanly) ctl.error(new Error('Download time limit reached')); else ctl.close();
    } catch (_e) { /* already closed or cancelled */ }
  };

  return new ReadableStream({
    start(controller) {
      ctl = controller;
      // Two independent clocks, because either can fail to advance: the Workers
      // clock only moves on I/O, and a timer cannot fire while a loop that never
      // yields is running. The timer also ends a download whose client has stopped reading.
      deadline = Date.now() + seconds * 1000;
      timer = setTimeout(() => end(true), seconds * 1000);
    },
    pull(controller) {
      if (done) return;
      if (sent >= totalBytes) { end(false); return; }
      if (Date.now() >= deadline) { end(true); return; }
      const n = Math.min(writeBytes, totalBytes - sent);
      sent += n;
      controller.enqueue(data.subarray(0, n));
    },
    cancel() {
      done = true;
      clearTimeout(timer);
    },
  });
}

function download(url, origin, cfg, ctx) {
  const size = wholeNumber(url.searchParams.getAll('size'));
  if (Number.isNaN(size) || size === 0) {
    return json({ error: 'Invalid size parameter. Must be a whole number of megabytes, at least 1.' }, 400, origin, cfg);
  }
  const chunk = wholeNumber(url.searchParams.getAll('chunk'));
  if (Number.isNaN(chunk)) {
    return json({ error: 'Invalid chunk parameter. Must be a whole number of kilobytes.' }, 400, origin, cfg);
  }

  const stream = url.searchParams.get('stream') === 'true';
  const totalBytes = stream ? Infinity : Math.min(size || 5, cfg.maxDownloadMB) * MB;
  const writeBytes = Math.min(Math.max((chunk === undefined ? 64 : chunk) * 1024, MIN_WRITE_BYTES), MAX_WRITE_BYTES);

  const headers = baseHeaders(origin, cfg, {
    'Content-Type': 'application/octet-stream',
    // no-transform: nothing on the way may compress the body, or the speed would be wrong.
    'Cache-Control': 'no-store, no-transform',
  });

  const source = makeSource(totalBytes, writeBytes, cfg.maxStreamSeconds, stream);
  if (stream) return new Response(source, { headers });

  // FixedLengthStream (Workers only) makes the runtime send an exact Content-Length.
  if (typeof FixedLengthStream === 'function') {
    const { readable, writable } = new FixedLengthStream(totalBytes);
    ctx.waitUntil(source.pipeTo(writable).catch(() => {}));
    return new Response(readable, { headers });
  }
  headers['Content-Length'] = String(totalBytes);
  return new Response(source, { headers });
}

// ---------- upload ----------

async function upload(request, origin, cfg) {
  const limit = cfg.maxUploadMB * MB;
  const tooLarge = () => json({ error: 'Upload too large', limitBytes: limit }, 413, origin, cfg);

  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) return tooLarge();

  const started = Date.now();
  let received = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > limit) {
        await reader.cancel().catch(() => {});
        return tooLarge();
      }
    }
  }
  return json({ success: true, receivedBytes: received, durationMs: Date.now() - started }, 200, origin, cfg);
}

// ---------- entry point ----------

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    let cfg;
    try {
      cfg = readConfig(env);
    } catch (err) {
      console.error(err.message);
      return json({ error: 'Node is misconfigured' }, 500, origin, null);
    }

    // CORS is not access control (no-cors requests carry no Origin); it only
    // decides which pages may read responses.
    if (cfg.origins && origin && !cfg.origins.has(origin)) {
      return json({ error: 'Origin not allowed' }, 403, origin, cfg);
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: baseHeaders(origin, cfg, {
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
          'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') || 'Content-Type',
          'Access-Control-Max-Age': '86400',
        }),
      });
    }

    const url = new URL(request.url);
    const { method } = request;
    const colo = (request.cf && request.cf.colo) || null;

    if (url.pathname === '/api/ping' && (method === 'GET' || method === 'HEAD')) {
      if (method === 'HEAD') return new Response(null, { status: 200, headers: baseHeaders(origin, cfg) });
      return json({ timestamp: Date.now() }, 200, origin, cfg);
    }
    if (url.pathname === '/api/info' && method === 'GET') {
      return json({
        protocol: PROTOCOL_VERSION,
        name: cfg.name,
        provider: 'cloudflare',
        location: colo ? `Cloudflare edge, ${COLOS[colo] || colo}` : 'Cloudflare edge',
        colo,
        clientCountry: (request.cf && request.cf.country) || null,
        version: VERSION,
        maxDownloadSize: cfg.maxDownloadMB,
        maxUploadSize: cfg.maxUploadMB,
        maxStreamSeconds: cfg.maxStreamSeconds,
      }, 200, origin, cfg);
    }
    if (url.pathname === '/api/download' && method === 'GET') return download(url, origin, cfg, ctx);
    if (url.pathname === '/api/upload' && method === 'POST') return upload(request, origin, cfg);
    if (url.pathname === '/health' && method === 'GET') {
      return json({ status: 'healthy', timestamp: Date.now(), colo }, 200, origin, cfg);
    }
    if (url.pathname === '/' && method === 'GET') {
      return json({ name: cfg.name, status: 'operational', protocol: PROTOCOL_VERSION, endpoints: { info: '/api/info', health: '/health' } }, 200, origin, cfg);
    }
    return json({ error: 'Endpoint not found' }, 404, origin, cfg);
  },
};
