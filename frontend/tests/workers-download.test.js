/**
 * Download worker: how it reacts when individual connections fail.
 * The worker runs for real; only fetch is replaced.
 */

import '../public/js/workers/download.worker.js';

const THREADS = 4;

function makeConfig() {
    return {
        apiBase: 'http://test.invalid',
        chunkSize: 512,
        updateInterval: 10,
        warmupDuration: 0.05,
        duration: { download: { min: 0.1, max: 1.2, default: 1 } },
        // A threshold of 0 is never met, so the test always runs to its maximum duration.
        stability: { sampleCount: 5, checkWindow: 10, varianceThreshold: 0 },
        maxRetries: 1,
        retryDelay: 5,
        connectionTimeout: 150
    };
}

const CHUNK = () => new Uint8Array(65536);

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

// A connection that never answers; like the real fetch it rejects when its signal aborts.
function hangingFetch(signal) {
    return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            reject(error);
        });
    });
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

const errorsOf = (messages) => messages.filter(m => m.type === 'download_error');
const resultOf = (messages) => messages.find(m => m.type === 'download_complete');

// In the app the worker is terminated after each phase. Here it is stopped explicitly, so that
// threads of one test cannot keep running into the next.
afterEach(async () => {
    self.onmessage({ data: { type: 'abort' } });
    await new Promise(resolve => setTimeout(resolve, 40));
});

describe('download worker and failing connections', () => {
    test('a connection that times out ends only that attempt, not the test', async () => {
        let calls = 0;
        const messages = await runWorker(async (_url, { signal }) => (++calls === 1 ? hangingFetch(signal) : endlessStream()));

        // The test used to be aborted when the first attempt's timeout (150 ms) fired.
        expect(resultOf(messages).duration).toBeGreaterThan(1.0);
        expect(errorsOf(messages).length).toBe(0);
        expect(calls).toBeGreaterThan(THREADS); // the timed-out thread tried again
    });

    test('a failed attempt does not leave a timer that aborts the test later', async () => {
        let calls = 0;
        const messages = await runWorker(async () => {
            if (++calls === 1) throw new TypeError('Failed to fetch');
            return endlessStream();
        });
        // Failed at once, timer armed for 150 ms: the test must still run to its maximum.
        expect(resultOf(messages).duration).toBeGreaterThan(1.0);
        expect(errorsOf(messages).length).toBe(0);
    });

    test('one thread that fails for good is a warning, not an error', async () => {
        let calls = 0;
        const messages = await runWorker(async () => {
            calls++;
            // call 1: the first thread; call 5: its retry
            if (calls === 1 || calls === 5) throw new TypeError('Failed to fetch');
            return endlessStream();
        });

        expect(errorsOf(messages).length).toBe(0);
        const result = resultOf(messages);
        expect(result.duration).toBeGreaterThan(1.0);
        expect(result.warnings).toContain('1/4 threads failed during test');
    });

    test('when most threads fail the test stops with exactly one error', async () => {
        const messages = await runWorker(async () => { throw new TypeError('Failed to fetch'); });
        const errors = errorsOf(messages);
        expect(errors.length).toBe(1);
        expect(errors[0].failedThreads).toBeGreaterThan(THREADS / 2);
        expect(errors[0].error).toMatch(/fetch/i);
    });
});
