// These tests need a server built with different environment variables, so each
// group loads a fresh copy of the app.
function freshApp(env) {
  const saved = {};
  for (const k of Object.keys(env)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    let app;
    jest.isolateModules(() => { ({ app } = require('../server')); });
    return app;
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const request = require('supertest');

describe('CORS with an allow-list', () => {
  const origin = 'https://netgauge.pages.dev';
  let app;
  beforeAll(() => { app = freshApp({ CORS_ORIGIN: origin }); });

  test('an allowed origin is echoed and Retry-After is readable by the page', async () => {
    const res = await request(app).get('/api/ping').set('Origin', origin);
    expect(res.status).toBe(200);
    expect(res.header['access-control-allow-origin']).toBe(origin);
    expect(res.header['access-control-expose-headers']).toContain('Retry-After');
  });

  test('another origin gets a clear 403', async () => {
    const res = await request(app).get('/api/ping').set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Origin not allowed' });
  });

  test('a request without an Origin header (curl) is served', async () => {
    expect((await request(app).get('/api/ping')).status).toBe(200);
  });

  test('preflight for the upload is answered', async () => {
    const res = await request(app).options('/api/upload').set('Origin', origin).set('Access-Control-Request-Method', 'POST');
    expect(res.status).toBe(204);
    expect(res.header['access-control-allow-origin']).toBe(origin);
  });
});

describe('CORS default', () => {
  test('allows every origin', async () => {
    const app = freshApp({ CORS_ORIGIN: undefined });
    const res = await request(app).get('/api/ping').set('Origin', 'https://anything.example');
    expect(res.header['access-control-allow-origin']).toBe('*');
  });
});

describe('rate limit', () => {
  test('/api/ping is limited per client and answers 429 with JSON and Retry-After', async () => {
    const app = freshApp({ RATE_LIMIT_MAX: '3' });
    for (let i = 0; i < 3; i++) expect((await request(app).get('/api/ping')).status).toBe(200);
    const res = await request(app).get('/api/ping');
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: 'Too many requests' });
    expect(Number(res.header['retry-after'])).toBeGreaterThan(0);
  });

  test('can be switched off', async () => {
    const app = freshApp({ RATE_LIMIT_MAX: '2', ENABLE_RATE_LIMIT: 'false' });
    for (let i = 0; i < 5; i++) expect((await request(app).get('/api/ping')).status).toBe(200);
  });
});
