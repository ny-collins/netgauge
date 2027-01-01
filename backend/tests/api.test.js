const http = require('http');
const request = require('supertest');
const { app } = require('../server');
const pkg = require('../package.json');
const { listen, close, rawGet } = require('./helpers');

const MB = 1024 * 1024;

describe('node protocol v1', () => {
  test('GET /api/info describes the node', async () => {
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ protocol: 1, version: pkg.version, maxDownloadSize: 50, maxUploadSize: 20 });
    expect(typeof res.body.location).toBe('string');
    expect(typeof res.body.name).toBe('string');
  });

  test('GET and HEAD /api/ping succeed and are not cacheable', async () => {
    const get = await request(app).get('/api/ping');
    expect(get.status).toBe(200);
    expect(typeof get.body.timestamp).toBe('number');
    expect(get.header['cache-control']).toBe('no-store');
    expect((await request(app).head('/api/ping')).status).toBe(200);
  });

  test('/health reports status and uptime', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('healthy');
    expect(typeof res.body.uptime).toBe('number');
  });

  test.each([['get', '/metrics'], ['get', '/api/diagnostics'], ['get', '/api/test'], ['post', '/api/ping-batch']])(
    '%s %s no longer exists', async (method, path) => {
      const res = await request(app)[method](path);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Endpoint not found' });
    });

  test('security headers', async () => {
    const res = await request(app).get('/api/ping');
    expect(res.header['content-security-policy']).toContain('default-src \'none\'');
    expect(res.header['x-content-type-options']).toBe('nosniff');
    expect(res.header['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.header['x-powered-by']).toBeUndefined();
  });
});

describe('GET /api/download', () => {
  test.each(['size=0', 'size=-1', 'size=abc', 'size=1.5', 'size=1&size=2', 'chunk=abc', 'chunk=-5'])(
    'rejects %s with 400', async (query) => {
      const res = await request(app).get(`/api/download?${query}`);
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Invalid/);
    });

  test('clamps size to the configured maximum and is not cacheable or compressible', async () => {
    const res = await request(app).get('/api/download?size=999').buffer(false).parse((r, cb) => { r.on('data', () => {}); r.on('end', () => cb(null, null)); });
    expect(res.status).toBe(200);
    expect(Number(res.header['content-length'])).toBe(50 * MB);
    expect(res.header['cache-control']).toBe('no-store, no-transform');
    expect(res.header['content-type']).toBe('application/octet-stream');
  });

  test.each([16, 64, 100, 333, 512, 1000, 1024, 5000])(
    'sends exactly Content-Length bytes with chunk=%i', async (chunk) => {
      const { server, port } = await listen(app);
      try {
        const r = await rawGet(port, `/api/download?size=1&chunk=${chunk}`);
        expect(r.status).toBe(200);
        expect(r.declared).toBe(MB);
        expect(r.actual).toBe(MB);
      } finally {
        await close(server);
      }
    });
});

describe('POST /api/upload', () => {
  test('accepts an upload and reports the bytes received', async () => {
    const res = await request(app).post('/api/upload').set('Content-Type', 'application/octet-stream').send(Buffer.alloc(MB));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, receivedBytes: MB });
  });

  test('rejects a declared length over the limit before reading the body', async () => {
    const { server, port } = await listen(app);
    try {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ port, path: '/api/upload', method: 'POST', agent: false, headers: { 'Content-Length': String(500 * MB) } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.flushHeaders();
      });
      expect(status).toBe(413);
    } finally {
      await close(server);
    }
  });

  test('stops a chunked upload that goes over the limit', async () => {
    const { server, port } = await listen(app);
    try {
      const outcome = await new Promise((resolve) => {
        const req = http.request({ port, path: '/api/upload', method: 'POST', agent: false, headers: { 'Transfer-Encoding': 'chunked' } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', (e) => resolve(e.code));
        const block = Buffer.alloc(MB);
        let i = 0;
        const timer = setInterval(() => { if (i++ < 40) req.write(block); else { clearInterval(timer); req.end(); } }, 5);
        req.on('close', () => clearInterval(timer));
      });
      expect([413, 'ECONNRESET', 'EPIPE']).toContain(outcome);
    } finally {
      await close(server);
    }
  }, 15000);
});

describe('unknown routes and errors', () => {
  test('unknown endpoint gives a JSON 404', async () => {
    const res = await request(app).get('/api/nonexistent');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Endpoint not found' });
  });
});
