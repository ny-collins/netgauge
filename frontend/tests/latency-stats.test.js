import {
    calculateMedian,
    calculateMAD,
    removeOutliers,
    calculateJitter,
    calculateJitterStats,
    calculateLatencyConfidence
} from '../public/js/modules/latency-stats.js';

describe('removeOutliers', () => {
    test('drops a spike and keeps ordinary samples', () => {
        const kept = removeOutliers([41.2, 38.9, 44.1, 39.5, 40.3, 150.8, 42.0, 39.9, 41.5, 40.8]);
        expect(kept).not.toContain(150.8);
        expect(kept.length).toBe(9);
    });

    test('keeps samples when the clock is rounded and most of them are equal (median absolute deviation 0)', () => {
        const samples = [40, 40, 40, 40, 40, 40, 41, 41, 42, 40];
        expect(calculateMAD(samples, calculateMedian(samples))).toBe(0);
        expect(removeOutliers(samples)).toEqual(samples);
    });

    test('still removes a real spike when the median absolute deviation is 0', () => {
        const kept = removeOutliers([40, 40, 40, 40, 40, 40, 40, 400]);
        expect(kept).not.toContain(400);
        expect(kept.length).toBe(7);
    });

    test('identical samples are all kept', () => {
        expect(removeOutliers([25, 25, 25, 25, 25, 25])).toEqual([25, 25, 25, 25, 25, 25]);
    });

    test('fewer than 5 samples are returned unchanged', () => {
        expect(removeOutliers([1, 100, 2])).toEqual([1, 100, 2]);
    });
});

describe('calculateLatencyConfidence', () => {
    test('a normal run (8 or more clean samples, no outliers, low jitter) scores 100', () => {
        expect(calculateLatencyConfidence(8, 8, 1, 40)).toBe(100);
        expect(calculateLatencyConfidence(10, 10, 1, 40)).toBe(100);
        expect(calculateLatencyConfidence(15, 15, 0, 40)).toBe(100);
    });

    test('too few clean samples lower the score', () => {
        expect(calculateLatencyConfidence(6, 6, 1, 40)).toBe(75);
        expect(calculateLatencyConfidence(3, 3, 1, 40)).toBe(60);
    });

    test('many outliers and high jitter lower the score', () => {
        expect(calculateLatencyConfidence(8, 15, 1, 40)).toBe(80);
        expect(calculateLatencyConfidence(10, 10, 25, 40)).toBe(75);
    });

    test('no samples at all never gives NaN and stays within 0 to 100', () => {
        const score = calculateLatencyConfidence(0, 0, 0, 0);
        expect(Number.isFinite(score)).toBe(true);
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(100);
    });
});

describe('jitter', () => {
    test('mean absolute difference between consecutive samples', () => {
        expect(calculateJitter([10, 12, 10, 14])).toBeCloseTo((2 + 2 + 4) / 3);
        expect(calculateJitter([10])).toBe(0);
    });

    test('stats for a steady series', () => {
        const stats = calculateJitterStats([20, 20, 20, 20]);
        expect(stats.avgJitter).toBe(0);
        expect(stats.consistency).toBe(100);
    });
});
