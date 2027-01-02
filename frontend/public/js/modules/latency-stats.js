// ========================================
// LATENCY STATISTICS - pure functions, no DOM
// ========================================

// Timers are not exact: browsers round performance.now() (Firefox to 1 ms by default,
// more with fingerprinting protection). The spread used to judge outliers never goes below this.
const MIN_SPREAD_MS = 1;

export function calculateMedian(values) {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function calculateMAD(values, median) {
    return calculateMedian(values.map(value => Math.abs(value - median)));
}

// Modified z-score outlier removal (Iglewicz and Hoaglin), threshold 3.5.
// With a rounded clock more than half of the samples can be identical, which makes the
// median absolute deviation 0 and the score 0/0. The floor keeps such samples.
export function removeOutliers(samples) {
    if (samples.length < 5) return samples;

    const median = calculateMedian(samples);
    const spread = Math.max(calculateMAD(samples, median), MIN_SPREAD_MS);

    return samples.filter(sample => Math.abs(0.6745 * (sample - median) / spread) <= 3.5);
}

export function calculateJitter(samples) {
    if (samples.length < 2) return 0;

    let sumDifferences = 0;
    for (let i = 1; i < samples.length; i++) {
        sumDifferences += Math.abs(samples[i] - samples[i - 1]);
    }
    return sumDifferences / (samples.length - 1);
}

export function calculateJitterStats(samples) {
    if (samples.length < 2) return { consistency: 100 };

    const differences = [];
    for (let i = 1; i < samples.length; i++) {
        differences.push(Math.abs(samples[i] - samples[i - 1]));
    }

    const avgJitter = differences.reduce((a, b) => a + b, 0) / differences.length;
    const maxJitter = Math.max(...differences);

    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    const variance = samples.reduce((sum, value) => sum + Math.pow(value - mean, 2), 0) / samples.length;
    const coefficientOfVariation = (Math.sqrt(variance) / mean) * 100;
    const consistency = Math.max(0, Math.min(100, 100 - coefficientOfVariation));

    return { avgJitter, maxJitter, consistency: Math.round(consistency) };
}

// Score out of 100. The number of clean samples is judged against what the measurement
// asks for (at least 8 clean samples out of at most 15 pings), so a normal run scores 100.
export function calculateLatencyConfidence(cleanCount, totalCount, jitter, average) {
    let score = 100;

    if (cleanCount < 5) {
        score -= 40;
    } else if (cleanCount < 8) {
        score -= 25;
    }

    const outlierRatio = totalCount > 0 ? (totalCount - cleanCount) / totalCount : 1;
    if (outlierRatio > 0.3) {
        score -= 20;
    } else if (outlierRatio > 0.15) {
        score -= 10;
    }

    const jitterRatio = average > 0 ? jitter / average : 0;
    if (jitterRatio > 0.5) {
        score -= 25;
    } else if (jitterRatio > 0.3) {
        score -= 15;
    } else if (jitterRatio > 0.15) {
        score -= 8;
    }

    return Math.max(0, Math.min(100, Math.round(score)));
}
