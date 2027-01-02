// ========================================
// ADAPTIVE TEST CONFIGURATION
// ========================================
//
// Derives the configuration for ONE test from the settings and the measured latency and jitter.
// It returns a copy and never changes CONFIG, so one test cannot affect the next.
// The number of connections is not changed here: it is a user setting, and every server
// is tested the same way so that their results can be compared.

export function buildTestConfig(base, latency, jitter) {
    const config = JSON.parse(JSON.stringify(base));
    const average = latency && latency.average;
    if (!average) return config;

    let minDuration = base.duration.download.min;
    let variance = 0.25;

    // A longer round trip needs more time before the rate settles (TCP slow start),
    // and the rate varies more from sample to sample.
    if (average > 150) {
        minDuration = Math.max(minDuration, 12);
        variance = 0.40;
    } else if (average > 80) {
        minDuration = Math.max(minDuration, 10);
        variance = 0.35;
    }

    const jitterValue = jitter && Number.isFinite(jitter.value) ? jitter.value : 0;
    if (jitterValue > 50) {
        variance = Math.min(variance + 0.20, 0.60);
    } else if (jitterValue > 20) {
        variance += 0.10;
    }

    for (const kind of ['download', 'upload']) {
        config.duration[kind].min = Math.min(minDuration, config.duration[kind].max);
    }
    config.stability.varianceThreshold = variance;
    return config;
}
