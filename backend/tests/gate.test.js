const request = require('supertest');
const { app } = require('../server');
const config = require('../config');
const { listen, close, hold, sleep } = require('./helpers');

describe('transfer gate', () => {
  let server;
  let port;
  let saved;
  beforeAll(async () => { ({ server, port } = await listen(app)); });
  afterAll(() => close(server));
  beforeEach(() => { saved = { max: config.maxInflightRequests, perIp: config.maxConcurrentPerIp }; });
  afterEach(async () => {
    config.maxInflightRequests = saved.max;
    config.maxConcurrentPerIp = saved.perIp;
    await sleep(100);
  });

  test('the in-flight count returns to zero after finished transfers (never negative)', async () => {
    for (let i = 0; i < 15; i++) await request(app).get('/api/download?size=1');
    await request(app).post('/api/upload').send(Buffer.alloc(1024));
    await sleep(100);
    expect(app.locals.inflight()).toBe(0);
  });

  test('requests over MAX_INFLIGHT_REQUESTS get 503, and capacity comes back when they end', async () => {
    config.maxInflightRequests = 2;
    const a = await hold(port, '/api/download?size=50');
    const b = await hold(port, '/api/download?size=50');
    expect(app.locals.inflight()).toBe(2);

    const res = await request(app).get('/api/download?size=1');
    expect(res.status).toBe(503);
    expect(res.header['retry-after']).toBe('30');

    a.release();
    b.release();
    await sleep(150);
    expect(app.locals.inflight()).toBe(0);
    expect((await request(app).get('/api/download?size=1')).status).toBe(200);
  });

  test('one client cannot hold more than MAX_CONCURRENT_PER_IP transfers', async () => {
    config.maxConcurrentPerIp = 2;
    const a = await hold(port, '/api/download?size=50');
    const b = await hold(port, '/api/download?size=50');

    const res = await request(app).get('/api/download?size=1');
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('Too many concurrent transfers');

    a.release();
    b.release();
    await sleep(150);
    expect((await request(app).get('/api/download?size=1')).status).toBe(200);
  });

  test('light endpoints are not gated', async () => {
    config.maxInflightRequests = 1;
    const a = await hold(port, '/api/download?size=50');
    expect((await request(app).get('/api/ping')).status).toBe(200);
    a.release();
  });
});
