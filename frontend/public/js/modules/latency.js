
import { CONFIG } from '../config.js';
import { STATE } from '../state.js';
import { sleep } from '../utils.js';
import { removeOutliers, calculateMedian, calculateJitter, calculateJitterStats, calculateLatencyConfidence } from './latency-stats.js';
import {
    setProgress,
    updatePhaseUI,
    updateResultCard,
    drawSparkline,
    announceToScreenReader,
    highlightTrayCard
} from '../ui.js';

export async function measureLatency() {
    const maxSamples = 15; // Maximum attempts for unstable networks
    const minCleanSamples = 8; // Minimum clean (non-outlier) samples needed
    const samples = [];
    const abortController = new AbortController();
    const controllerIndex = STATE.abortControllers.push(abortController) - 1;
    let cleanupDone = false;

    const cleanup = () => {
        if (cleanupDone) return;
        cleanupDone = true;
        if (controllerIndex !== -1 && STATE.abortControllers[controllerIndex] === abortController) {
            STATE.abortControllers.splice(controllerIndex, 1);
        }
    };

    announceToScreenReader('Measuring latency');
    highlightTrayCard('latency');

    const sparkline = document.querySelector('#jitterSparkline path');
    if (sparkline) sparkline.setAttribute('d', '');

    try {
        let cleanSamples = [];
        let attempts = 0;
        
        // Continue until we have enough clean samples or hit max attempts
        while (attempts < maxSamples && cleanSamples.length < minCleanSamples) {
            if (STATE.cancelling || abortController.signal.aborted) break;

            const start = performance.now();
            const response = await fetch(`${CONFIG.apiBase}/api/ping?t=${Date.now()}`, {
                signal: abortController.signal,
                cache: 'no-store'
            });
            // A 429 or a 502 comes back quickly. Counting it would report a fast, healthy connection.
            if (!response.ok) throw new Error(`Status ${response.status}`);
            const duration = performance.now() - start;

            samples.push(duration);
            attempts++;

            // After minimum samples, check if we have enough clean data
            if (attempts >= 10) {
                const filteredSamples = removeOutliers(samples);
                cleanSamples = filteredSamples;
                
                if (cleanSamples.length >= minCleanSamples) {
                    console.log(`[Latency] Got ${cleanSamples.length} clean samples after ${attempts} attempts, stopping early`);
                    break;
                }
            }

            drawSparkline(samples);
            const currentAvg = samples.reduce((a, b) => a + b, 0) / samples.length;
            
            // Progress based on max possible samples (15)
            setProgress((attempts / maxSamples) * 25); // 25% of total progress

            if (attempts < maxSamples) {
                await sleep(100);
            }
        }

        if (samples.length === 0) throw new Error('No latency samples collected');

        const filteredSamples = removeOutliers(samples);
        const effectiveSamples = filteredSamples.length >= 5 ? filteredSamples : samples;
        
        console.log(`[Latency] Collected ${samples.length} total samples, ${filteredSamples.length} clean samples after outlier removal`);
        
        const average = effectiveSamples.reduce((a, b) => a + b, 0) / effectiveSamples.length;
        const min = Math.min(...effectiveSamples);
        const max = Math.max(...effectiveSamples);
        const median = calculateMedian(effectiveSamples);

        updatePhaseUI('jitter', 'active');
        const jitter = calculateJitter(effectiveSamples);
        const jitterStats = calculateJitterStats(effectiveSamples);
        STATE.testResults.jitter = { value: jitter, ...jitterStats };

        updateResultCard('jitter', { value: jitter, ...jitterStats });

        await new Promise(resolve => setTimeout(resolve, 800));
        updatePhaseUI('jitter', 'complete');

        announceToScreenReader(`Latency measured: ${average.toFixed(1)} milliseconds`);

        console.log(`[Latency] Avg: ${average.toFixed(1)}ms, Median: ${median.toFixed(1)}ms, Jitter: ${jitter.toFixed(1)}ms (${filteredSamples.length}/${samples.length} samples after outlier removal)`);

        const confidence = calculateLatencyConfidence(filteredSamples.length, samples.length, jitter, average);

        return { 
            average, 
            min, 
            max, 
            median, 
            samples: effectiveSamples, 
            outlierCount: samples.length - filteredSamples.length,
            confidence,
            jitter
        };

    } catch (error) {
        if (error.name === 'AbortError') {
            console.log('[Latency] Measurement aborted');
            return null;
        }
        throw error;
    } finally {
        cleanup();
    }
}
