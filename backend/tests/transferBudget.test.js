const { createTransferBudget } = require('../lib/transferBudget');

function clock(start = 1000000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

describe('transferBudget (pure module)', () => {
  test('disabled when both limits are 0', () => {
    const b = createTransferBudget({});
    expect(b.enabled).toBe(false);
    expect(b.remaining('a')).toBe(Infinity);
    expect(b.consume('a', 1e12)).toBe(Infinity);
  });

  test('per-key budget is tracked separately for each key', () => {
    const c = clock();
    const b = createTransferBudget({ perKeyBytes: 1000, perKeyWindowMs: 60000, now: c.now });
    expect(b.remaining('a')).toBe(1000);
    expect(b.consume('a', 400)).toBe(600);
    expect(b.remaining('b')).toBe(1000);
    expect(b.consume('a', 600)).toBe(0);
    expect(b.remaining('a')).toBe(0);
    expect(b.remaining('b')).toBe(1000);
  });

  test('remaining never goes negative', () => {
    const c = clock();
    const b = createTransferBudget({ perKeyBytes: 100, now: c.now });
    b.consume('a', 500);
    expect(b.remaining('a')).toBe(0);
  });

  test('per-key window resets after perKeyWindowMs', () => {
    const c = clock();
    const b = createTransferBudget({ perKeyBytes: 100, perKeyWindowMs: 60000, now: c.now });
    b.consume('a', 100);
    expect(b.remaining('a')).toBe(0);
    c.advance(59999);
    expect(b.remaining('a')).toBe(0);
    c.advance(1);
    expect(b.remaining('a')).toBe(100);
  });

  test('global budget caps the total across keys', () => {
    const c = clock();
    const b = createTransferBudget({ globalBytes: 1000, globalWindowMs: 86400000, now: c.now });
    b.consume('a', 700);
    expect(b.remaining('b')).toBe(300);
    b.consume('b', 300);
    expect(b.remaining('c')).toBe(0);
    c.advance(86400000);
    expect(b.remaining('c')).toBe(1000);
  });

  test('remaining is the smaller of the key and global figures', () => {
    const c = clock();
    const b = createTransferBudget({ perKeyBytes: 500, globalBytes: 600, now: c.now });
    b.consume('a', 400);
    expect(b.remaining('a')).toBe(100);
    expect(b.remaining('b')).toBe(200);
  });

  test('retryAfterSeconds reports the blocking window, at least 1', () => {
    const c = clock();
    const b = createTransferBudget({ perKeyBytes: 100, perKeyWindowMs: 60000, globalBytes: 1000000, globalWindowMs: 86400000, now: c.now });
    b.consume('a', 100);
    expect(b.retryAfterSeconds('a')).toBe(60);
    c.advance(59500);
    expect(b.retryAfterSeconds('a')).toBe(1);
    const g = createTransferBudget({ globalBytes: 10, globalWindowMs: 86400000, now: c.now });
    g.consume('x', 10);
    expect(g.retryAfterSeconds('y')).toBe(86400);
  });

  test('blockedBy names the limit that cannot cover the request', () => {
    const c = clock();
    const b = createTransferBudget({ perKeyBytes: 500, globalBytes: 600, now: c.now });
    expect(b.blockedBy('a', 500)).toBe(null);
    expect(b.blockedBy('a', 501)).toBe('client');
    b.consume('a', 450);
    expect(b.blockedBy('b', 300)).toBe('global');
    expect(b.blockedBy('b', 100)).toBe(null);
  });

  test('retryAfterSeconds uses the window of the limit that blocks the request', () => {
    const c = clock();
    const g = createTransferBudget({ perKeyBytes: 1000, perKeyWindowMs: 60000, globalBytes: 100, globalWindowMs: 86400000, now: c.now });
    expect(g.retryAfterSeconds('a', 500)).toBe(86400);
    const k = createTransferBudget({ perKeyBytes: 1000, perKeyWindowMs: 60000, globalBytes: 1000000, globalWindowMs: 86400000, now: c.now });
    k.consume('a', 900);
    expect(k.retryAfterSeconds('a', 200)).toBe(60);
  });

  test('sweep removes expired keys', () => {
    const c = clock();
    const b = createTransferBudget({ perKeyBytes: 100, perKeyWindowMs: 1000, now: c.now });
    b.consume('a', 1);
    b.consume('b', 1);
    expect(b.size()).toBe(2);
    c.advance(1000);
    b.sweep();
    expect(b.size()).toBe(0);
  });

  test('maxKeys bounds memory by evicting the oldest key', () => {
    const c = clock();
    const b = createTransferBudget({ perKeyBytes: 100, perKeyWindowMs: 60000, maxKeys: 3, now: c.now });
    b.consume('a', 100);
    b.consume('b', 1);
    b.consume('c', 1);
    b.consume('d', 1);
    expect(b.size()).toBe(3);
    expect(b.remaining('a')).toBe(100); // evicted, so it starts fresh
  });
});
