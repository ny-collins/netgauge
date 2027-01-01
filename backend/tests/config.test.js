// Loads config/index.js fresh with the given environment.
function load(env) {
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; }
  let cfg;
  try {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    jest.isolateModules(() => { cfg = require('../config'); });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  return cfg;
}

describe('config', () => {
  test('defaults', () => {
    const c = load({ NODE_ENV: undefined, CORS_ORIGIN: undefined });
    expect(c.nodeEnv).toBe('production');
    expect(c.maxDownloadSizeMB).toBe(50);
    expect(c.maxUploadSizeMB).toBe(20);
    expect(c.maxStreamSeconds).toBe(30);
    expect(c.rateLimit.max).toBe(300);
    expect(c.transferBudget.perIpBytes).toBe(2048 * 1024 * 1024);
    expect(c.transferBudget.globalBytes).toBe(5 * 1024 * 1024 * 1024);
    expect(c.corsOrigins).toBeNull();
  });

  test.each([
    'MAX_DOWNLOAD_SIZE_MB', 'MAX_UPLOAD_SIZE_MB', 'MAX_INFLIGHT_REQUESTS', 'MAX_CONCURRENT_PER_IP',
    'RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW_MS', 'MAX_STREAM_SECONDS', 'TRANSFER_BUDGET_MB_PER_HOUR',
    'TRANSFER_BUDGET_GB_PER_DAY', 'TRANSFER_BUDGET_WINDOW_MS', 'TRUST_PROXY_HOPS', 'PORT',
  ])('%s rejects text, partial numbers and out-of-range values', (name) => {
    for (const bad of ['abc', '5abc', '-1e9', 'Infinity']) {
      expect(() => load({ [name]: bad })).toThrow(name);
    }
  });

  test('a limit of 0 is allowed for the budgets and means off', () => {
    const c = load({ TRANSFER_BUDGET_MB_PER_HOUR: '0', TRANSFER_BUDGET_GB_PER_DAY: '0' });
    expect(c.transferBudget.perIpBytes).toBe(0);
    expect(c.transferBudget.globalBytes).toBe(0);
  });

  test('booleans must be true or false', () => {
    expect(load({ ENABLE_RATE_LIMIT: 'false' }).rateLimit.enabled).toBe(false);
    expect(() => load({ ENABLE_RATE_LIMIT: 'yes' })).toThrow('ENABLE_RATE_LIMIT');
  });

  test('CORS origins must be exact origins', () => {
    const c = load({ CORS_ORIGIN: 'https://netgauge.pages.dev, http://localhost:8080' });
    expect([...c.corsOrigins]).toEqual(['https://netgauge.pages.dev', 'http://localhost:8080']);
    expect(() => load({ CORS_ORIGIN: 'https://netgauge.pages.dev/' })).toThrow('CORS_ORIGIN');
    expect(() => load({ CORS_ORIGIN: 'netgauge.pages.dev' })).toThrow('CORS_ORIGIN');
  });

  test('all problems are reported together', () => {
    expect(() => load({ MAX_DOWNLOAD_SIZE_MB: 'x', RATE_LIMIT_MAX: 'y' })).toThrow(/MAX_DOWNLOAD_SIZE_MB[\s\S]*RATE_LIMIT_MAX/);
  });
});
