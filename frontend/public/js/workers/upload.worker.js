
import { monitorLoop } from '../worker-utils.js';

const MESSAGE_TYPES = {
    START_UPLOAD: 'start_upload',
    PROGRESS_UPDATE: 'progress_update',
    UPLOAD_COMPLETE: 'upload_complete',
    UPLOAD_ERROR: 'upload_error',
    ABORT: 'abort'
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
let settled = false; // true once the "too many threads failed" error has been reported

let config = {};

let uploadBlob = null;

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

function createUploadBlob() {
    // Optimize memory: Create smaller 5MB chunks that can be reused
    // Instead of threadCount * uploadSize MB allocated at once
    const totalSize = Math.min(config.uploadSize * 1024 * 1024, 5 * 1024 * 1024); // Cap at 5MB per blob
    const chunkSize = 65536; // 64KB chunks
    const chunksNeeded = Math.ceil(totalSize / chunkSize);
    const chunks = [];

    for (let i = 0; i < chunksNeeded; i++) {
        const chunk = new Uint8Array(chunkSize);
        crypto.getRandomValues(chunk);
        chunks.push(chunk.buffer);
    }

    return new Blob(chunks, { type: 'application/octet-stream' });
}

// A thread that cannot recover is recorded as failed. The test goes on with the other
// threads and reports the failure as a warning; it only stops with an error when most of
// the threads have failed and the result would mean nothing.
function recordThreadFailure(threadId, error) {
    failedThreads.add(threadId);

    if (failedThreads.size * 2 > totalThreadCount && !settled) {
        console.error(`[Upload Worker] Too many threads failed (${failedThreads.size}/${totalThreadCount}), aborting test`);
        settled = true;
        isRunning = false;
        self.postMessage({
            type: MESSAGE_TYPES.UPLOAD_ERROR,
            error: error.message,
            failedThreads: failedThreads.size,
            totalThreads: totalThreadCount
        });
        abortController.abort();
    }
}

// Sends the blob once. The timeout is a stall timeout: it restarts whenever bytes move, so a slow
// link is not cut off while it is still making progress. Resolves with the bytes sent.
function sendBlob(byteCounter, alreadySent, stallMs) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        let finished = false;
        let sent = 0;
        let stallTimer = null;

        const finish = (error) => {
            if (finished) return;
            finished = true;
            clearTimeout(stallTimer);
            abortController.signal.removeEventListener('abort', onAbort);
            if (error) reject(error); else resolve(sent);
        };

        const armStallTimer = () => {
            clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
                if (finished) return;
                finish(new Error(`Upload stalled (no progress for ${stallMs / 1000}s)`));
                xhr.abort();
            }, stallMs);
        };

        const onAbort = () => {
            xhr.abort();
            finish(new Error('Aborted'));
        };
        abortController.signal.addEventListener('abort', onAbort, { once: true });

        xhr.upload.onprogress = (event) => {
            if (!event.lengthComputable) return;
            sent = event.loaded;
            byteCounter.bytes = alreadySent + event.loaded;
            armStallTimer();
        };
        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) finish();
            else finish(new Error(`HTTP ${xhr.status}: ${xhr.statusText}`));
        };
        xhr.onerror = () => finish(new Error('Network error'));
        xhr.onabort = () => finish(new Error('Aborted'));

        xhr.open('POST', `${config.apiBase}/api/upload?t=${Date.now()}`, true);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        armStallTimer();
        xhr.send(uploadBlob);
    });
}

async function uploadThread(threadId, byteCounter) {
    const maxRetries = config.maxRetries ?? 2;
    const stallMs = config.connectionTimeout || 10000;
    let retryCount = 0;
    let completedBytes = 0; // bytes of finished or failed requests: they were sent either way

    while (isRunning && !abortController.signal.aborted) {
        try {
            const sent = await sendBlob(byteCounter, completedBytes, stallMs);
            completedBytes += sent;
            retryCount = 0;
        } catch (error) {
            // Bytes sent before a failure still count; without this the counter would drop back.
            completedBytes = byteCounter.bytes;

            if (abortController.signal.aborted || !isRunning) return;

            retryCount++;
            if (retryCount > maxRetries) {
                console.error(`[Upload Worker] Thread ${threadId} failed after ${maxRetries} retries:`, error);
                recordThreadFailure(threadId, error);
                return;
            }
            console.warn(`[Upload Worker] Thread ${threadId} error, retrying (${retryCount}/${maxRetries}):`, error.message);
            await new Promise(resolve => setTimeout(resolve, config.retryDelay || 1000));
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

    await monitorLoop(config, 'upload', threadCount, byteCounters, MESSAGE_TYPES, isRunningRef, startTime, totalBytesRef, warmupBytesRef, warmupPeriodEndRef, speedSamples, lastSampleTimeRef, lastBytesRef, lastIntervalSpeedRef, isSpeedStable, calculateStability, abortController.signal, failedThreads, totalThreadCount);

    isRunning = isRunningRef.value;
    totalBytes = totalBytesRef.value;
    warmupBytes = warmupBytesRef.value;
    warmupPeriodEnd = warmupPeriodEndRef.value;
    lastSampleTime = lastSampleTimeRef.value;
    lastBytes = lastBytesRef.value;
    lastIntervalSpeed = lastIntervalSpeedRef.value;
}

self.onmessage = function(e) {
    // Input validation: guard against malformed messages
    if (!e.data || typeof e.data !== 'object') {
        console.error('[Upload Worker] Received invalid message:', e.data);
        return;
    }

    const { type, config: workerConfig, threadCount } = e.data;

    switch (type) {
    case MESSAGE_TYPES.START_UPLOAD: {
        // Validate critical config properties
        if (!workerConfig || typeof workerConfig !== 'object') {
            console.error('[Upload Worker] Missing or invalid config object');
            self.postMessage({ type: MESSAGE_TYPES.UPLOAD_ERROR, error: 'Invalid configuration' });
            return;
        }
        
        if (typeof workerConfig.apiBase !== 'string' || workerConfig.apiBase.length === 0) {
            console.error('[Upload Worker] Invalid apiBase:', workerConfig.apiBase);
            self.postMessage({ type: MESSAGE_TYPES.UPLOAD_ERROR, error: 'Invalid API base URL' });
            return;
        }
        
        if (typeof threadCount !== 'number' || threadCount <= 0 || threadCount > 16) {
            console.error('[Upload Worker] Invalid threadCount:', threadCount);
            self.postMessage({ type: MESSAGE_TYPES.UPLOAD_ERROR, error: 'Invalid thread count' });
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
        totalThreadCount = threadCount; // Store total thread count
        settled = false;

        uploadBlob = createUploadBlob();

        const byteCounters = [];
        for (let i = 0; i < threadCount; i++) {
            byteCounters.push({ bytes: 0 });
        }

        for (let i = 0; i < threadCount; i++) {
            uploadThread(i, byteCounters[i]);
        }

        monitorLoopWrapper(threadCount, byteCounters);
        break;
    }

    case MESSAGE_TYPES.ABORT: {
        isRunning = false;
        if (abortController) {
            abortController.abort();
        }
        // Explicit memory cleanup - dereference the blob to allow garbage collection
        if (uploadBlob) {
            uploadBlob = null;
            console.log('[Upload Worker] Blob dereferenced for memory cleanup');
        }
        break;
    }
    }
};

