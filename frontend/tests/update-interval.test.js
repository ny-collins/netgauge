import { getOptimalUpdateInterval } from '../public/js/config.js';

// The interval depends on the device, so these tests pass the device in instead of
// reading the machine the tests happen to run on.
describe('getOptimalUpdateInterval', () => {
    test('weak devices update less often', () => {
        expect(getOptimalUpdateInterval({ hardwareConcurrency: 2, deviceMemory: 8 })).toBe(200);
        expect(getOptimalUpdateInterval({ hardwareConcurrency: 8, deviceMemory: 2 })).toBe(200);
    });

    test('strong devices update often', () => {
        expect(getOptimalUpdateInterval({ hardwareConcurrency: 8, deviceMemory: 8 })).toBe(50);
    });

    test('everything in between, and missing values, use 100 ms', () => {
        expect(getOptimalUpdateInterval({ hardwareConcurrency: 4, deviceMemory: 4 })).toBe(100);
        expect(getOptimalUpdateInterval({})).toBe(100);
    });
});
