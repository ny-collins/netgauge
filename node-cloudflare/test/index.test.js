import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const MB = 1024 * 1024;
const ctx = { waitUntil() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function call(path, { method = 'GET', headers = {}, body, env = {}, cf } = {}) {
  const init = { method, headers, body };
  if (body && typeof body !== 'string' && !(body instanceof Uint8Array)) init.duplex = 'half';
  const request = new Request(`https://node.test${path}`, init);
  if (cf) Object.defineProperty(request, 'cf', { value: cf });
  return worker.fetch(request, env, ctx);
}

// Counts the body without keeping it.
async function countBytes(res) {
  let n = 0;
  for await (const chunk of res.body) n += chunk.length;
  return n;
}

describe('info, ping, health, routing', () => {
  test('/api/info describes the node', async () => {
    const res = await call('/api/info');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.protocol, 1);
    assert.equal(body.provider, 'cloudflare');
    assert.equal(body.maxDownloadSize, 50);
    assert.equal(body.maxUploadSize, 20);
    assert.equal(body.colo, null);
  });

  test('/api/info reports the data centre and client country when Cloudflare provides them', async () => {
    const body = await (await call('/api/info', { cf: { colo: 'NBO', country: 'KE' } })).json();
    assert.equal(body.colo, 'NBO');
    assert.equal(body.location, 'Cloudflare edge, Nairobi');
    assert.equal(body.clientCountry, 'KE');
    const other = await (await call('/api/info', { cf: { colo: 'XYZ' } })).json();
    assert.equal(other.location, 'Cloudflare edge, XYZ');
  });

  test('GET and HEAD /api/ping succeed and are not cacheable', async () => {
    const get = await call('/api/ping');
    assert.equal(get.status, 200);
    assert.equal(typeof (await get.json()).timestamp, 'number');
    assert.equal(get.headers.get('cache-control'), 'no-store');
    const head = await call('/api/ping', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  });

  test('/health', async () => {
    const body = await (await call('/health')).json();
    assert.equal(body.status, 'healthy');
  });

  test('unknown paths and wrong methods give a JSON 404', async () => {
    for (const [path, method] of [['/nope', 'GET'], ['/metrics', 'GET'], ['/api/ping', 'PUT'], ['/api/upload', 'GET']]) {
      const res = await call(path, { method, body: method === 'PUT' ? 'x' : undefined });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.deepEqual(await res.json(), { error: 'Endpoint not found' });
    }
  });
});

describe('GET /api/download', () => {
  for (const query of ['size=0', 'size=-1', 'size=abc', 'size=1.5', 'size=1&size=2', 'chunk=abc', 'chunk=-5']) {
    test(`rejects ${query} with 400`, async () => {
      const res = await call(`/api/download?${query}`);
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /Invalid/);
    });
  }

  for (const chunk of [undefined, 16, 100, 333, 512, 1000, 1024, 5000]) {
    test(`sends exactly Content-Length bytes with chunk=${chunk}`, async () => {
      const res = await call(`/api/download?size=1${chunk === undefined ? '' : `&chunk=${chunk}`}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), String(MB));
      assert.equal(res.headers.get('content-type'), 'application/octet-stream');
      assert.equal(res.headers.get('cache-control'), 'no-store, no-transform');
      const data = Buffer.from(await res.arrayBuffer());
      assert.equal(data.length, MB);
      assert.ok(data.subarray(0, 4096).some((b) => b !== 0), 'data is not all zeros');
    });
  }

  test('size is clamped to MAX_DOWNLOAD_SIZE_MB', async () => {
    const res = await call('/api/download?size=999', { env: { MAX_DOWNLOAD_SIZE_MB: '2' } });
    assert.equal(res.headers.get('content-length'), String(2 * MB));
    assert.equal(await countBytes(res), 2 * MB);
  });

  test('a stream ends cleanly at MAX_STREAM_SECONDS', async () => {
    const started = Date.now();
    const res = await call('/api/download?stream=true&chunk=512', { env: { MAX_STREAM_SECONDS: '1' } });
    assert.equal(res.headers.get('content-length'), null);
    const n = await countBytes(res);
    const took = Date.now() - started;
    assert.ok(took >= 900 && took < 4000, `took ${took} ms`);
    assert.ok(n > 0 && n % (512 * 1024) === 0, `got ${n} bytes`);
  });

  test('cancelling a stream stops it and clears its timer (the test would hang otherwise)', async () => {
    const res = await call('/api/download?stream=true', { env: { MAX_STREAM_SECONDS: '600' } });
    const reader = res.body.getReader();
    for (let i = 0; i < 3; i++) await reader.read();
    await reader.cancel();
  });

  test('a stream whose client stopped reading is still ended by the time limit', async () => {
    const res = await call('/api/download?stream=true', { env: { MAX_STREAM_SECONDS: '1' } });
    const reader = res.body.getReader();
    await reader.read();
    await sleep(1300);
    let reads = 0;
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
      assert.ok(++reads <= 3, 'stream kept producing after its time limit');
    }
  });

  test('a sized download that runs out of time fails instead of ending short', async () => {
    const res = await call('/api/download?size=50', { env: { MAX_STREAM_SECONDS: '1' } });
    const reader = res.body.getReader();
    await reader.read();
    await sleep(1300);
    await assert.rejects(async () => { for (;;) { const { done } = await reader.read(); if (done) return; } }, /time limit/);
  });
});

describe('POST /api/upload', () => {
  test('accepts an upload and reports the bytes received', async () => {
    const res = await call('/api/upload', { method: 'POST', body: new Uint8Array(MB) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.receivedBytes, MB);
  });

  test('a declared length over the limit is refused without reading the body', async () => {
    const res = await call('/api/upload', { method: 'POST', headers: { 'Content-Length': String(500 * MB) } });
    assert.equal(res.status, 413);
  });

  test('a chunked upload that goes over the limit is stopped', async () => {
    let sent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (sent >= 4) return controller.close();
        sent++;
        controller.enqueue(new Uint8Array(512 * 1024));
        return undefined;
      },
    });
    const res = await call('/api/upload', { method: 'POST', body, env: { MAX_UPLOAD_SIZE_MB: '1' } });
    assert.equal(res.status, 413);
    assert.ok(sent < 4, 'stopped reading before the end');
  });
});

describe('CORS', () => {
  const env = { ALLOWED_ORIGINS: 'https://netgauge.pages.dev' };

  test('an allowed origin is echoed and Retry-After is readable', async () => {
    const res = await call('/api/ping', { env, headers: { Origin: 'https://netgauge.pages.dev' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://netgauge.pages.dev');
    assert.match(res.headers.get('access-control-expose-headers'), /Retry-After/);
  });

  test('another origin gets a clear 403, no origin is served', async () => {
    const bad = await call('/api/ping', { env, headers: { Origin: 'https://evil.example' } });
    assert.equal(bad.status, 403);
    assert.deepEqual(await bad.json(), { error: 'Origin not allowed' });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    assert.equal((await call('/api/ping', { env })).status, 200);
  });

  test('preflight', async () => {
    const res = await call('/api/upload', { method: 'OPTIONS', env, headers: { Origin: 'https://netgauge.pages.dev', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(res.status, 204);
    assert.match(res.headers.get('access-control-allow-methods'), /POST/);
  });

  test('default allows every origin', async () => {
    const res = await call('/api/ping', { headers: { Origin: 'https://anything.example' } });
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  });
});

describe('configuration', () => {
  for (const env of [{ MAX_DOWNLOAD_SIZE_MB: 'abc' }, { MAX_STREAM_SECONDS: '5x' }, { MAX_UPLOAD_SIZE_MB: '0' }, { ALLOWED_ORIGINS: 'https://netgauge.pages.dev/' }]) {
    test(`${JSON.stringify(env)} gives 500 instead of silently disabling a limit`, async () => {
      const original = console.error;
      console.error = () => {};
      try {
        const res = await call('/api/ping', { env });
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), { error: 'Node is misconfigured' });
      } finally {
        console.error = original;
      }
    });
  }
});
