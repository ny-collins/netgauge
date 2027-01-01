const request = require('supertest');
const { app } = require('../server');
const config = require('../config');
const { createTransferBudget } = require('../lib/transferBudget');

const MB = 1024 * 1024;
const countBytes = (res, cb) => {
  let n = 0;
  res.on('data', (c) => { n += c.length; });
  res.on('end', () => cb(null, n));
};

describe('download transfer budget', () => {
  let original;
  let originalSeconds;
  beforeEach(() => {
    original = app.locals.transferBudget;
    originalSeconds = config.maxStreamSeconds;
  });
  afterEach(() => {
    app.locals.transferBudget = original;
    config.maxStreamSeconds = originalSeconds;
  });

  test('a sized download larger than the remaining budget gets 429 with Retry-After', async () => {
    app.locals.transferBudget = createTransferBudget({ perKeyBytes: 1 * MB, perKeyWindowMs: 60000 });
    const res = await request(app).get('/api/download?size=2');
    expect(res.status).toBe(429);
    expect(parseInt(res.header['retry-after'], 10)).toBeGreaterThan(0);
    expect(res.body.error).toBe('Transfer budget exhausted');
  });

  test('budget is consumed by sized downloads and then refuses', async () => {
    app.locals.transferBudget = createTransferBudget({ perKeyBytes: 2 * MB, perKeyWindowMs: 60000 });
    expect((await request(app).get('/api/download?size=1')).status).toBe(200);
    expect((await request(app).get('/api/download?size=1')).status).toBe(200);
    expect((await request(app).get('/api/download?size=1')).status).toBe(429);
  });

  test('a stream ends by itself when the budget runs out', async () => {
    app.locals.transferBudget = createTransferBudget({ perKeyBytes: 1 * MB, perKeyWindowMs: 60000 });
    const res = await request(app)
      .get('/api/download?stream=true&chunk=512')
      .buffer(true)
      .parse(countBytes);
    expect(res.status).toBe(200);
    expect(res.body).toBeGreaterThan(0);
    expect(res.body).toBeLessThanOrEqual(1 * MB);
  });

  test('a stream is refused up front when no budget is left', async () => {
    const b = createTransferBudget({ perKeyBytes: 1 * MB, perKeyWindowMs: 60000 });
    app.locals.transferBudget = b;
    await request(app).get('/api/download?size=1');
    const res = await request(app).get('/api/download?stream=true&chunk=512');
    expect(res.status).toBe(429);
  });

  test('a stream is cut off after maxStreamSeconds even with no byte budget', async () => {
    app.locals.transferBudget = createTransferBudget({});
    config.maxStreamSeconds = 0.3;
    const started = Date.now();
    const res = await request(app)
      .get('/api/download?stream=true&chunk=16')
      .maxResponseSize(Number.MAX_SAFE_INTEGER)
      .buffer(true)
      .parse(countBytes);
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15000);

  test('429 body says whether the client or the whole server is out of budget', async () => {
    app.locals.transferBudget = createTransferBudget({ perKeyBytes: 1 * MB, perKeyWindowMs: 60000 });
    let res = await request(app).get('/api/download?size=2');
    expect(res.status).toBe(429);
    expect(res.body.scope).toBe('client');
    app.locals.transferBudget = createTransferBudget({ globalBytes: 1 * MB, globalWindowMs: 86400000 });
    res = await request(app).get('/api/download?size=2');
    expect(res.status).toBe(429);
    expect(res.body.scope).toBe('global');
    expect(res.body.retryAfter).toBeGreaterThan(86000);
  });

  test('disabled budget leaves sized downloads unrestricted', async () => {
    app.locals.transferBudget = createTransferBudget({});
    const res = await request(app).get('/api/download?size=1');
    expect(res.status).toBe(200);
  });
});
