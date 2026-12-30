/**
 * Download data-budget handling: message helpers, and the real download worker
 * driven with a mocked fetch.
 */

import { formatRetryAfter, budgetMessage, createBudgetError } from '../public/js/utils.js';
import '../public/js/workers/download.worker.js';

describe('retry-after formatting', () => {
    test('rounds up and uses the right unit', () => {
        expect(formatRetryAfter(1)).toBe('1 second');
        expect(formatRetryAfter(45)).toBe('45 seconds');
        expect(formatRetryAfter(60)).toBe('1 minute');
        expect(formatRetryAfter(61)).toBe('2 minutes');
        expect(formatRetryAfter(3600)).toBe('1 hour');
        expect(formatRetryAfter(5400)).toBe('2 hours');
        expect(formatRetryAfter(86400)).toBe('24 hours');
    });

    test('bad input becomes 1 second, never NaN', () => {
        expect(formatRetryAfter(undefined)).toBe('1 second');
        expect(formatRetryAfter(0)).toBe('1 second');
        expect(formatRetryAfter('abc')).toBe('1 second');
    });
});

describe('budget messages', () => {
    test('client scope and global scope read differently', () => {
        expect(budgetMessage('client', 600)).toContain('this connection');
        expect(budgetMessage('client', 600)).toContain('10 minutes');
        expect(budgetMessage('global', 7200)).toContain('daily data limit');
        expect(budgetMessage('global', 7200)).toContain('2 hours');
    });

    test('createBudgetError carries a code the UI can check', () => {
        const err = createBudgetError('global', 90);
        expect(err.code).toBe('budget_exhausted');
        expect(err.scope).toBe('global');
        expect(err.retryAfter).toBe(90);
        expect(err.message).toContain('2 minutes');
        expect(createBudgetError('whatever', 5).scope).toBe('client');
    });
});

// ---------- worker harness ----------

const THREADS = 4;

function makeConfig() {
    return {
        apiBase: 'http://test.invalid',
        chunkSize: 512,
        updateInterval: 10,
        warmupDuration: 0.05,
        duration: { download: { min: 0.1, max: 0.5, default: 0.3 } },
        stability: { sampleCount: 5, checkWindow: 10, varianceThreshold: 0.3 },
        maxRetries: 1,
        retryDelay: 5,
        connectionTimeout: 10000
    };
}

const CHUNK = () => new Uint8Array(65536);

function finiteStream(chunks) {
    return {
        ok: true, status: 200, headers: { get: () => null },
        body: { getReader() {
            let n = 0;
            return {
                read: async () => (n++ < chunks ? { done: false, value: CHUNK() } : { done: true, value: undefined }),
                cancel: async () => {}
            };
        } }
    };
}

function endlessStream() {
    return {
        ok: true, status: 200, headers: { get: () => null },
        body: { getReader() {
            return {
                read: () => new Promise((resolve) => setTimeout(() => resolve({ done: false, value: CHUNK() }), 2)),
                cancel: async () => {}
            };
        } }
    };
}

function tooMany(body, retryAfterHeader) {
    return {
        ok: false, status: 429,
        headers: { get: (k) => (String(k).toLowerCase() === 'retry-after' ? retryAfterHeader : null) },
        json: async () => { if (body === undefined) throw new Error('not json'); return body; }
    };
}

function runWorker(fetchImpl) {
    return new Promise((resolve, reject) => {
        const messages = [];
        const timer = setTimeout(() => reject(new Error('worker did not finish: ' + JSON.stringify(messages.map(m => m.type)))), 8000);
        self.postMessage = (m) => {
            messages.push(m);
            if (m.type === 'download_complete') {
                clearTimeout(timer);
                resolve(messages);
            }
        };
        globalThis.fetch = fetchImpl;
        self.onmessage({ data: { type: 'start_download', config: makeConfig(), threadCount: THREADS } });
    });
}

const types = (messages) => messages.map(m => m.type);

describe('download worker and the data budget', () => {
    test('429 on every thread: one budget_exhausted error, no retries', async () => {
        let calls = 0;
        const messages = await runWorker(async () => { calls++; return tooMany({ error: 'x', scope: 'client', retryAfter: 120 }); });
        const errors = messages.filter(m => m.type === 'download_error');
        expect(errors.length).toBe(1);
        expect(errors[0].code).toBe('budget_exhausted');
        expect(errors[0].scope).toBe('client');
        expect(errors[0].retryAfter).toBe(120);
        expect(calls).toBe(THREADS);
    });

    test('global scope is passed through', async () => {
        const messages = await runWorker(async () => tooMany({ scope: 'global', retryAfter: 7200 }));
        const err = messages.find(m => m.type === 'download_error');
        expect(err.scope).toBe('global');
        expect(err.retryAfter).toBe(7200);
    });

    test('429 without a JSON body falls back to the Retry-After header', async () => {
        const messages = await runWorker(async () => tooMany(undefined, '90'));
        const err = messages.find(m => m.type === 'download_error');
        expect(err.code).toBe('budget_exhausted');
        expect(err.scope).toBe('client');
        expect(err.retryAfter).toBe(90);
    });

    test('streams closed early after some data: limit_reached then a normal result', async () => {
        const messages = await runWorker(async () => finiteStream(3));
        expect(messages.some(m => m.type === 'download_error')).toBe(false);
        const t = types(messages);
        expect(t.indexOf('limit_reached')).toBeGreaterThan(-1);
        expect(t.indexOf('limit_reached')).toBeLessThan(t.indexOf('download_complete'));
        const done = messages.find(m => m.type === 'download_complete');
        expect(done.bytesTransferred).toBeGreaterThan(-1);
    });

    test('some threads hit 429 mid-test while others keep streaming: test runs to its normal end', async () => {
        let calls = 0;
        const messages = await runWorker(async () => (++calls <= 2 ? tooMany({ scope: 'client', retryAfter: 60 }) : endlessStream()));
        expect(messages.some(m => m.type === 'download_error')).toBe(false);
        expect(messages.some(m => m.type === 'limit_reached')).toBe(false);
        expect(messages.some(m => m.type === 'download_complete')).toBe(true);
    });

    test('a network error on one thread is retried (it used to throw ReferenceError)', async () => {
        let calls = 0;
        const messages = await runWorker(async () => {
            calls++;
            if (calls === 1) throw new TypeError('Failed to fetch');
            return endlessStream();
        });
        expect(calls).toBeGreaterThan(THREADS);
        expect(messages.some(m => m.type === 'download_error')).toBe(false);
        expect(messages.some(m => m.type === 'download_complete')).toBe(true);
    });
});
