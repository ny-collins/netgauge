import { buildTestConfig } from '../public/js/adaptive.js';

function base() {
    return {
        apiBase: 'https://node.example',
        threads: { download: 3, upload: 3, min: 1, max: 8 },
        duration: { download: { min: 8, max: 20 }, upload: { min: 8, max: 20 } },
        stability: { sampleCount: 5, checkWindow: 10, varianceThreshold: 0.3 }
    };
}

describe('buildTestConfig', () => {
    test('returns a copy and leaves the base configuration unchanged', () => {
        const config = base();
        const snapshot = JSON.stringify(config);
        const test = buildTestConfig(config, { average: 200 }, { value: 60 });
        expect(JSON.stringify(config)).toBe(snapshot);
        expect(test).not.toBe(config);
    });

    test('never changes the number of connections, whatever the latency', () => {
        for (const average of [5, 50, 100, 400]) {
            const test = buildTestConfig(base(), { average }, { value: 0 });
            expect(test.threads.download).toBe(3);
            expect(test.threads.upload).toBe(3);
        }
    });

    test('latency sets the minimum duration and the stability threshold', () => {
        const low = buildTestConfig(base(), { average: 40 }, { value: 1 });
        expect(low.duration.download.min).toBe(8);
        expect(low.stability.varianceThreshold).toBe(0.25);

        const medium = buildTestConfig(base(), { average: 100 }, { value: 1 });
        expect(medium.duration.download.min).toBe(10);
        expect(medium.stability.varianceThreshold).toBe(0.35);

        const high = buildTestConfig(base(), { average: 480 }, { value: 1 });
        expect(high.duration.upload.min).toBe(12);
        expect(high.stability.varianceThreshold).toBe(0.40);
    });

    test('a slow server does not leave its settings behind for the next test (the old code did)', () => {
        const config = base();
        buildTestConfig(config, { average: 480 }, { value: 1 });
        const next = buildTestConfig(config, { average: 40 }, { value: 1 });
        expect(next.duration.download.min).toBe(8);
        expect(next.stability.varianceThreshold).toBe(0.25);
    });

    test('jitter relaxes the stability threshold, up to a limit', () => {
        expect(buildTestConfig(base(), { average: 40 }, { value: 30 }).stability.varianceThreshold).toBeCloseTo(0.35);
        expect(buildTestConfig(base(), { average: 40 }, { value: 80 }).stability.varianceThreshold).toBeCloseTo(0.45);
        expect(buildTestConfig(base(), { average: 480 }, { value: 80 }).stability.varianceThreshold).toBeCloseTo(0.60);
    });

    test('the minimum never exceeds the maximum', () => {
        const config = base();
        config.duration.download.max = 6;
        config.duration.upload.max = 6;
        const test = buildTestConfig(config, { average: 480 }, { value: 1 });
        expect(test.duration.download.min).toBe(6);
    });

    test('without a latency result the copy is returned as it is', () => {
        const test = buildTestConfig(base(), null, null);
        expect(test).toEqual(base());
    });
});
