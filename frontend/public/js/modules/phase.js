// ========================================
// TRANSFER PHASE - runs one download or upload test in a Web Worker
// ========================================

import { CONFIG } from '../config.js';
import { STATE } from '../state.js';
import { scheduleIdleTask, cancelIdleTask, performanceMonitor, measureLoadedLatency, createBudgetError } from '../utils.js';
import { updateGauge, setProgress, announceToScreenReader, startSpeedCurve, updateSpeedCurve, stopSpeedCurve, highlightTrayCard } from '../ui.js';

const UI_UPDATE_INTERVAL = 100; // ms between gauge updates

// The phase uses the share of the overall progress bar between `from` and `to`.
export const PHASES = {
    download: {
        label: 'Download',
        workerUrl: '/js/workers/download.worker.js',
        startType: 'start_download',
        completeType: 'download_complete',
        errorType: 'download_error',
        from: 25,
        to: 60
    },
    upload: {
        label: 'Upload',
        workerUrl: '/js/workers/upload.worker.js',
        startType: 'start_upload',
        completeType: 'upload_complete',
        errorType: 'upload_error',
        from: 60,
        to: 95
    }
};

export function runTransferPhase(kind) {
    const phase = PHASES[kind];
    const config = STATE.activeConfig || CONFIG;
    const threadCount = config.threads[kind];
    const maxDuration = config.duration[kind].max * 1000;
    const tag = `[${phase.label}]`;

    console.log(`${tag} Starting with ${threadCount} threads (Web Worker)`);
    announceToScreenReader(`Starting ${kind} test with ${threadCount} threads`);

    startSpeedCurve(kind);
    highlightTrayCard(kind);

    return new Promise((resolve, reject) => {
        // Aborted by cancelTest() through STATE.abortControllers.
        const cancel = new AbortController();
        // Stops the loaded-latency pings. They belong to the transfer, so they end with it.
        const loaded = new AbortController();
        STATE.abortControllers.push(cancel);

        const worker = new Worker(phase.workerUrl, { type: 'module' });

        let settled = false;
        let idleTaskId = null;
        let smoothedSpeed = 0;
        let limitReached = false; // the server closed the streams early (data limit)
        let lastUiUpdate = 0;
        const testStartTime = performance.now();

        const release = () => {
            cancel.signal.removeEventListener('abort', onCancel);
            STATE.abortControllers = STATE.abortControllers.filter(c => c !== cancel);
            loaded.abort();
            if (idleTaskId) {
                cancelIdleTask(idleTaskId);
                idleTaskId = null;
            }
            worker.terminate();
        };

        const succeed = (result) => {
            if (settled) return;
            settled = true;
            release();
            resolve(result);
        };

        const fail = (error) => {
            if (settled) return;
            settled = true;
            release();
            reject(error);
        };

        function onCancel() {
            try { worker.postMessage({ type: 'abort' }); } catch (_error) { /* worker already gone */ }
            fail(new Error(`${phase.label} test cancelled`));
        }
        cancel.signal.addEventListener('abort', onCancel, { once: true });

        worker.postMessage({ type: phase.startType, config, threadCount });

        const loadedLatencyPromise = measureLoadedLatency(config, loaded, maxDuration);

        const animateProgressTo = (target, completedEarly) => {
            const startTime = performance.now();
            const startProgress = phase.from + ((startTime - testStartTime) / maxDuration) * (phase.to - phase.from);
            const length = completedEarly ? 500 : 200;

            const step = () => {
                const progress = Math.min((performance.now() - startTime) / length, 1);
                const eased = 1 - Math.pow(1 - progress, 3);
                setProgress(startProgress + (target - startProgress) * eased);
                if (progress < 1) requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
        };

        worker.onmessage = async function(e) {
            if (settled) return;
            const { type, ...data } = e.data;

            if (type === 'progress_update') {
                const now = performance.now();
                smoothedSpeed = smoothedSpeed === 0 ? data.currentSpeed : smoothedSpeed * 0.7 + data.currentSpeed * 0.3;

                if (now - lastUiUpdate >= UI_UPDATE_INTERVAL) {
                    updateGauge(smoothedSpeed, kind);
                    updateSpeedCurve(data.currentSpeed); // raw speed for the curve
                    lastUiUpdate = now;

                    if (idleTaskId) cancelIdleTask(idleTaskId);
                    idleTaskId = scheduleIdleTask(() => performanceMonitor.recordMemoryUsage());
                }

                const elapsed = now - testStartTime;
                const share = Math.min(elapsed / maxDuration, 1);
                setProgress(Math.min(phase.from + share * (phase.to - phase.from), phase.to));

                const card = document.querySelector(`.tray-card[data-metric="${kind}"]`);
                if (card) card.style.setProperty('--progress', (share * 100).toFixed(2));
                return;
            }

            if (type === 'limit_reached') {
                limitReached = true;
                return;
            }

            if (type === phase.errorType) {
                console.error(`${tag} Worker error:`, data.error);
                if (data.code === 'budget_exhausted') {
                    fail(createBudgetError(data.scope, data.retryAfter));
                } else {
                    fail(new Error(`${phase.label} test failed: ${data.error}`));
                }
                return;
            }

            if (type === phase.completeType) {
                const { speed, bytesTransferred, duration, effectiveDuration, stability, confidence, warnings, completedEarly } = data;

                animateProgressTo(phase.to, completedEarly);

                // The transfer is over, so stop the pings now. Pings sent after this would
                // measure an idle connection, not a loaded one.
                loaded.abort();
                const loadedLatency = await loadedLatencyPromise.catch(error => {
                    console.warn(`${tag} Loaded latency measurement failed:`, error);
                    return null;
                });
                if (settled) return; // cancelled while the last ping was in flight

                const idleLatency = STATE.testResults.latency && STATE.testResults.latency.average;
                if (loadedLatency && idleLatency) {
                    console.log(`${tag} Final: ${speed.toFixed(2)} Mbps (Loaded latency: ${loadedLatency.average.toFixed(1)}ms, Bufferbloat: ${(loadedLatency.average - idleLatency).toFixed(1)}ms)`);
                } else {
                    console.log(`${tag} Final: ${speed.toFixed(2)} Mbps (No loaded latency data)`);
                }

                stopSpeedCurve();

                if (speed > 10000 || speed < 0 || !isFinite(speed)) {
                    console.warn(`${tag} Invalid speed measurement:`, speed);
                    fail(new Error(`Invalid ${kind} measurement result`));
                    return;
                }

                announceToScreenReader(`${phase.label} complete: ${speed.toFixed(1)} megabits per second`);

                const allWarnings = warnings || [];
                succeed({
                    speed,
                    bytesTransferred,
                    duration,
                    effectiveDuration,
                    stability,
                    loadedLatency,
                    confidence: confidence || 0,
                    warnings: limitReached
                        ? [...allWarnings, 'Server data limit reached; result is from a shorter test']
                        : allWarnings
                });
            }
        };

        worker.onerror = function(error) {
            console.error(`${tag} Worker error:`, error);
            fail(new Error(`${phase.label} worker failed`));
        };
    });
}
