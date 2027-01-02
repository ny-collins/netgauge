/**
 * Upload worker: stall timeout, retries and byte counting.
 * The worker runs for real; XMLHttpRequest is replaced by a scripted fake.
 */

import '../public/js/workers/upload.worker.js';

const THREADS = 4;
const BLOB = 1024 * 1024; // the worker sends a blob of config.uploadSize MB

function makeConfig() {
    return {
        apiBase: 'http://test.invalid',
        uploadSize: 1,
        updateInterval: 10,
        warmupDuration: 0.05,
        duration: { upload: { min: 0.1, max: 1.0, default: 1 } },
        stability: { sampleCount: 5, checkWindow: 10, varianceThreshold: 0 },
        maxRetries: 1,
        retryDelay: 5,
        connectionTimeout: 120 // the stall timeout
    };
}

// script(request, n) decides what request number n does: 'ok', 'fail', 'stall', 'slow' or 'failAfterProgress'
function installFakeXhr(script) {
    let count = 0;
    globalThis.XMLHttpRequest = class FakeXHR {
        constructor() {
            this.upload = {};
            this.status = 200;
            this.statusText = 'OK';
            this.number = 0;
            this.aborted = false;
            this.timers = [];
        }
        open() {}
        setRequestHeader() {}
        after(ms, fn) { this.timers.push(setTimeout(() => { if (!this.aborted) fn(); }, ms)); }
        progress(loaded) { if (this.upload.onprogress) this.upload.onprogress({ lengthComputable: true, loaded }); }
        send() {
            this.number = ++count;
            const mode = script(this.number);
            if (mode === 'ok') {
                this.after(3, () => this.progress(BLOB / 2));
                this.after(50, () => { this.progress(BLOB); this.onload(); });
            } else if (mode === 'fail') {
                this.after(1, () => this.onerror());
            } else if (mode === 'failAfterProgress') {
                this.after(1, () => this.progress(600000));
                this.after(5, () => this.onerror());
            } else if (mode === 'stall') {
                this.after(1, () => this.progress(1000)); // then nothing more
            } else if (mode === 'slow') {
                // Takes 300 ms in total, longer than the stall timeout, but never goes silent for 120 ms.
                for (let i = 1; i <= 6; i++) this.after(i * 50, () => this.progress((BLOB * i) / 6));
                this.after(310, () => this.onload());
            }
        }
        abort() {
            if (this.aborted) return;
            this.aborted = true;
            this.timers.forEach(clearTimeout);
            if (this.onabort) this.onabort();
        }
    };
    return () => count;
}

function runWorker() {
    return new Promise((resolve, reject) => {
        const messages = [];
        const timer = setTimeout(() => reject(new Error('worker did not finish: ' + JSON.stringify(messages.map(m => m.type)))), 8000);
        self.postMessage = (m) => {
            messages.push(m);
            if (m.type === 'upload_complete') {
                clearTimeout(timer);
                resolve(messages);
            }
        };
        self.onmessage({ data: { type: 'start_upload', config: makeConfig(), threadCount: THREADS } });
    });
}

const errorsOf = (messages) => messages.filter(m => m.type === 'upload_error');
const resultOf = (messages) => messages.find(m => m.type === 'upload_complete');

// In the app the worker is terminated after each phase. Here it is stopped explicitly, so that
// threads of one test cannot keep running into the next.
afterEach(async () => {
    self.onmessage({ data: { type: 'abort' } });
    await new Promise(resolve => setTimeout(resolve, 40));
});

describe('upload worker', () => {
    test('a slow upload that keeps making progress is not cut off by the stall timeout', async () => {
        installFakeXhr(() => 'slow');
        const messages = await runWorker();
        expect(errorsOf(messages).length).toBe(0);
        expect(resultOf(messages).warnings.join(' ')).not.toMatch(/failed/);
    });

    test('a request that goes silent is aborted and retried', async () => {
        const requests = installFakeXhr((n) => (n === 1 ? 'stall' : 'ok'));
        const messages = await runWorker();
        expect(errorsOf(messages).length).toBe(0);
        expect(requests()).toBeGreaterThan(THREADS);
        expect(resultOf(messages).duration).toBeGreaterThan(0.9);
    });

    test('bytes sent before a failed request stay counted: the total never goes down', async () => {
        installFakeXhr((n) => (n <= THREADS ? 'failAfterProgress' : 'ok'));
        const messages = await runWorker();
        expect(errorsOf(messages).length).toBe(0);

        const totals = messages.filter(m => m.type === 'progress_update').map(m => m.totalBytes);
        expect(totals.length).toBeGreaterThan(5);
        for (let i = 1; i < totals.length; i++) {
            expect(totals[i]).toBeGreaterThanOrEqual(totals[i - 1]);
        }
        expect(Math.max(...totals)).toBeGreaterThan(THREADS * 600000);
    });

    test('one thread that fails for good is a warning, not an error', async () => {
        // request 1: the first thread; request 5: its retry. The others take 50 ms per request.
        installFakeXhr((n) => (n === 1 || n === 5 ? 'fail' : 'ok'));
        const messages = await runWorker();
        expect(errorsOf(messages).length).toBe(0);
        expect(resultOf(messages).warnings).toContain('1/4 threads failed during test');
    });

    test('when most threads fail the test stops with exactly one error', async () => {
        installFakeXhr(() => 'fail');
        const messages = await runWorker();
        const errors = errorsOf(messages);
        expect(errors.length).toBe(1);
        expect(errors[0].failedThreads).toBeGreaterThan(THREADS / 2);
    });
});
