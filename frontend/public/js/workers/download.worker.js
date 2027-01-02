
import { monitorLoop } from '../worker-utils.js';

const MESSAGE_TYPES = {
    START_DOWNLOAD: 'start_download',
    PROGRESS_UPDATE: 'progress_update',
    DOWNLOAD_COMPLETE: 'download_complete',
    DOWNLOAD_ERROR: 'download_error',
    ABORT: 'abort',
    LIMIT_REACHED: 'limit_reached'
};

let isRunning = false;
let abortController = null;
let startTime = 0;
let totalBytes = 0;
let warmupBytes = 0; // Track bytes transferred during warm-up period
let speedSamples = [];
let lastSampleTime = 0;
let lastBytes = 0;
let lastIntervalSpeed = 0;
let warmupPeriodEnd = 0; // When warm-up period ends
let failedThreads = new Set(); // Track which threads have failed
let totalThreadCount = 0; // Track total threads for failure rate calculation
let counters = []; // per-thread byte counters of the running test
let endedThreads = new Set(); // threads the server stopped (HTTP 429 or stream closed early)
let budgetBlocked = null; // { scope, retryAfter } once the server has answered 429
let settled = false; // true once the "every thread ended" outcome has been reported

let config = {};

function isSpeedStable(samples) {
    if (samples.length < config.stability.sampleCount) return false;
    const checkWindow = Math.min(samples.length, config.stability.checkWindow);
    const recentSamples = samples.slice(-checkWindow);
    const avg = recentSamples.reduce((a, b) => a + b, 0) / recentSamples.length;
    const variance = recentSamples.reduce((sum, speed) => {
        const diff = (speed - avg) / avg;
        return sum + (diff * diff);
    }, 0) / recentSamples.length;
    return variance < config.stability.varianceThreshold;
}

function calculateStability(samples) {
    if (samples.length < 2) return 100;
    const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
    const variance = samples.reduce((sum, speed) => {
        const diff = (speed - avg) / avg;
        return sum + (diff * diff);
    }, 0) / samples.length;
    return Math.max(0, Math.min(100, (1 - variance * 10) * 100));
}

async function readBudgetBody(response) {
    let body = null;
    try { body = await response.json(); } catch (e) { /* body is not JSON */ }
    let header = NaN;
    try { header = Number(response.headers.get('Retry-After')); } catch (e) { /* header not readable */ }
    return {
        scope: body && body.scope === 'global' ? 'global' : 'client',
        retryAfter: Number(body && body.retryAfter) || header || 60
    };
}

// Called when a thread stops because the server ended it, not because the test did.
// Once no thread can still deliver data, finish instead of idling until max duration.
function checkAllEnded() {
    if (settled || !isRunning || abortController.signal.aborted) return;
    if (endedThreads.size === 0) return;
    if (endedThreads.size + failedThreads.size < totalThreadCount) return;
    settled = true;

    const received = counters.reduce((sum, c) => sum + c.bytes, 0);
    isRunning = false;
    if (received === 0) {
        self.postMessage({
            type: MESSAGE_TYPES.DOWNLOAD_ERROR,
            code: budgetBlocked ? 'budget_exhausted' : undefined,
            scope: budgetBlocked ? budgetBlocked.scope : undefined,
            retryAfter: budgetBlocked ? budgetBlocked.retryAfter : undefined,
            error: budgetBlocked ? 'Transfer budget exhausted' : 'Server closed the connection'
        });
    } else {
        self.postMessage({ type: MESSAGE_TYPES.LIMIT_REACHED });
    }
    abortController.abort();
}

// A thread that cannot recover is recorded as failed. The test goes on with the other
// threads and reports the failure as a warning; it only stops with an error when most of
// the threads have failed and the result would mean nothing.
function recordThreadFailure(threadId, error) {
    failedThreads.add(threadId);

    if (failedThreads.size * 2 > totalThreadCount && !settled) {
        console.error(`[Download Worker] Too many threads failed (${failedThreads.size}/${totalThreadCount}), aborting test`);
        settled = true;
        isRunning = false;
        self.postMessage({
            type: MESSAGE_TYPES.DOWNLOAD_ERROR,
            error: error.message,
            failedThreads: failedThreads.size,
            totalThreads: totalThreadCount
        });
        abortController.abort();
        return;
    }

    checkAllEnded();
}

async function downloadThread(threadId, byteCounter) {
    const maxRetries = config.maxRetries ?? 2;
    const timeoutMs = config.connectionTimeout || 10000;
    let retryCount = 0;

    while (isRunning && !abortController.signal.aborted) {
        // Each attempt has its own controller. Its connection timeout ends this attempt only;
        // it must not abort the other threads, which share the test-wide controller.
        const attempt = new AbortController();
        const endAttempt = () => attempt.abort();
        abortController.signal.addEventListener('abort', endAttempt, { once: true });
        let timeoutId = setTimeout(endAttempt, timeoutMs);

        try {
            const url = `${config.apiBase}/api/download?stream=true&chunk=${config.chunkSize}&t=${Date.now()}`;

            const response = await fetch(url, {
                signal: attempt.signal,
                cache: 'no-store',
                keepalive: true,
                priority: 'high'
            });

            // The timeout covers the time to the response headers, not the stream.
            clearTimeout(timeoutId);
            timeoutId = null;

            if (response.status === 429) {
                // Data budget used up: retrying cannot help and is not a thread failure.
                if (!budgetBlocked) budgetBlocked = await readBudgetBody(response);
                endedThreads.add(threadId);
                checkAllEnded();
                return;
            }

            if (!response.ok) throw new Error(`Status ${response.status}`);
            if (!response.body) throw new Error('No body');

            const reader = response.body.getReader();
            let serverEnded = false;

            while (isRunning && !abortController.signal.aborted) {
                const { done, value } = await reader.read();
                if (done) {
                    serverEnded = isRunning && !abortController.signal.aborted;
                    break;
                }
                byteCounter.bytes += value.length;
            }

            try { await reader.cancel(); } catch (_error) { /* ignore cancel errors */ }

            if (serverEnded) {
                endedThreads.add(threadId);
                checkAllEnded();
            }
            return;

        } catch (error) {
            // The test itself is over: not a failure.
            if (abortController.signal.aborted || !isRunning) return;

            // Anything else, including this attempt's own timeout, is a failure of this thread.
            retryCount++;
            if (retryCount > maxRetries) {
                console.error(`[Download Worker] Thread ${threadId} failed after ${maxRetries} retries:`, error);
                recordThreadFailure(threadId, error);
                return;
            }
            console.warn(`[Download Worker] Thread ${threadId} error, retrying (${retryCount}/${maxRetries}):`, error.message);
            await new Promise(resolve => setTimeout(resolve, config.retryDelay || 1000));

        } finally {
            if (timeoutId) clearTimeout(timeoutId);
            abortController.signal.removeEventListener('abort', endAttempt);
        }
    }
}

async function monitorLoopWrapper(threadCount, byteCounters) {
    const isRunningRef = { value: isRunning };
    const totalBytesRef = { value: totalBytes };
    const warmupBytesRef = { value: warmupBytes };
    const warmupPeriodEndRef = { value: warmupPeriodEnd };
    const lastSampleTimeRef = { value: lastSampleTime };
    const lastBytesRef = { value: lastBytes };
    const lastIntervalSpeedRef = { value: lastIntervalSpeed };

    await monitorLoop(config, 'download', threadCount, byteCounters, MESSAGE_TYPES, isRunningRef, startTime, totalBytesRef, warmupBytesRef, warmupPeriodEndRef, speedSamples, lastSampleTimeRef, lastBytesRef, lastIntervalSpeedRef, isSpeedStable, calculateStability, abortController.signal, failedThreads, totalThreadCount);

    isRunning = isRunningRef.value;
    totalBytes = totalBytesRef.value;
    warmupBytes = warmupBytesRef.value;
    warmupPeriodEnd = warmupPeriodEndRef.value;
    lastSampleTime = lastSampleTimeRef.value;
    lastBytes = lastBytesRef.value;
    lastIntervalSpeed = lastIntervalSpeedRef.value;
}

self.onmessage = async function(e) {
    // Input validation: guard against malformed messages
    if (!e.data || typeof e.data !== 'object') {
        console.error('[Download Worker] Received invalid message:', e.data);
        return;
    }

    const { type, config: workerConfig, threadCount } = e.data;

    switch (type) {
    case MESSAGE_TYPES.START_DOWNLOAD: {
        // Validate critical config properties
        if (!workerConfig || typeof workerConfig !== 'object') {
            console.error('[Download Worker] Missing or invalid config object');
            self.postMessage({ type: MESSAGE_TYPES.DOWNLOAD_ERROR, error: 'Invalid configuration' });
            return;
        }
        
        if (typeof workerConfig.apiBase !== 'string' || workerConfig.apiBase.length === 0) {
            console.error('[Download Worker] Invalid apiBase:', workerConfig.apiBase);
            self.postMessage({ type: MESSAGE_TYPES.DOWNLOAD_ERROR, error: 'Invalid API base URL' });
            return;
        }
        
        if (typeof threadCount !== 'number' || threadCount <= 0 || threadCount > 16) {
            console.error('[Download Worker] Invalid threadCount:', threadCount);
            self.postMessage({ type: MESSAGE_TYPES.DOWNLOAD_ERROR, error: 'Invalid thread count' });
            return;
        }
        
        config = workerConfig;
        isRunning = true;
        abortController = new AbortController();
        startTime = performance.now();
        totalBytes = 0;
        speedSamples = [];
        lastSampleTime = 0;
        lastBytes = 0;
        failedThreads.clear(); // Reset failed threads tracker
        endedThreads.clear();
        budgetBlocked = null;
        settled = false;
        totalThreadCount = threadCount; // Store total thread count

        const byteCounters = Array.from({ length: threadCount }, () => ({ bytes: 0 }));
        counters = byteCounters;

        byteCounters.forEach((counter, i) => {
            downloadThread(i, counter);
        });

        monitorLoopWrapper(threadCount, byteCounters);
        break;
    }

    case MESSAGE_TYPES.ABORT: {
        isRunning = false;
        if (abortController) {
            abortController.abort();
        }
        break;
    }
    }
};
