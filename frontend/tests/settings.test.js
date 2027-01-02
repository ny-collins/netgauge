import {
    DEFAULT_SETTINGS,
    SETTINGS_KEY,
    LEGACY_SETTINGS_KEY,
    sanitizeSettings,
    applySettings,
    settingsFromConfig,
    isDefaultSettings,
    readSettings,
    writeSettings,
    clearSettings
} from '../public/js/settings.js';

function makeConfig() {
    return {
        apiBase: 'https://current.example',
        threads: { download: 4, upload: 4, min: 1, max: 8 },
        duration: { download: { min: 8, max: 20, default: 15 }, upload: { min: 8, max: 20, default: 15 } }
    };
}

function makeStorage(initial = {}) {
    const data = { ...initial };
    return {
        data,
        getItem: (k) => (k in data ? data[k] : null),
        setItem: (k, v) => { data[k] = String(v); },
        removeItem: (k) => { delete data[k]; }
    };
}

describe('sanitizeSettings', () => {
    test('valid values pass through', () => {
        expect(sanitizeSettings({ threads: 6, maxDuration: 12 })).toEqual({ threads: 6, maxDuration: 12 });
    });

    test('out-of-range values are clamped', () => {
        expect(sanitizeSettings({ threads: 99, maxDuration: 1 })).toEqual({ threads: 8, maxDuration: 5 });
        expect(sanitizeSettings({ threads: -3, maxDuration: 500 })).toEqual({ threads: 1, maxDuration: 20 });
    });

    test('numeric strings (slider values) are accepted, other input falls back to the defaults', () => {
        expect(sanitizeSettings({ threads: '5', maxDuration: '15' })).toEqual({ threads: 5, maxDuration: 15 });
        for (const bad of [null, undefined, 'x', 7, [], {}, { threads: 'abc', maxDuration: NaN }, { threads: Infinity }]) {
            expect(sanitizeSettings(bad)).toEqual(DEFAULT_SETTINGS);
        }
    });
});

describe('applySettings', () => {
    test('sets threads and duration for both directions and nothing else', () => {
        const config = makeConfig();
        applySettings(config, { threads: 2, maxDuration: 9 });
        expect(config.threads.download).toBe(2);
        expect(config.threads.upload).toBe(2);
        expect(config.duration.download.max).toBe(9);
        expect(config.duration.upload.max).toBe(9);
        expect(config.apiBase).toBe('https://current.example');
        expect(config.duration.download.min).toBe(8);
    });

    test('settingsFromConfig and isDefaultSettings agree with the defaults', () => {
        const config = makeConfig();
        expect(isDefaultSettings(settingsFromConfig(config))).toBe(true);
        applySettings(config, { threads: 5, maxDuration: 20 });
        expect(isDefaultSettings(settingsFromConfig(config))).toBe(false);
    });
});

describe('storage', () => {
    test('round trip', () => {
        const storage = makeStorage();
        writeSettings(storage, { threads: 3, maxDuration: 10 });
        expect(JSON.parse(storage.data[SETTINGS_KEY])).toEqual({ threads: 3, maxDuration: 10 });
        expect(readSettings(storage)).toEqual({ threads: 3, maxDuration: 10 });
    });

    test('an old saved CONFIG (with a server address) is discarded, not merged', () => {
        const storage = makeStorage({
            [LEGACY_SETTINGS_KEY]: JSON.stringify({ apiBase: 'https://old-backend.example', threads: { download: 8, upload: 8 } })
        });
        expect(readSettings(storage)).toEqual(DEFAULT_SETTINGS);
        expect(LEGACY_SETTINGS_KEY in storage.data).toBe(false);
    });

    test('corrupt JSON gives the defaults', () => {
        expect(readSettings(makeStorage({ [SETTINGS_KEY]: '{not json' }))).toEqual(DEFAULT_SETTINGS);
    });

    test('unavailable storage never throws', () => {
        expect(readSettings(null)).toEqual(DEFAULT_SETTINGS);
        expect(() => writeSettings(null, DEFAULT_SETTINGS)).not.toThrow();
        expect(() => clearSettings(null)).not.toThrow();
    });

    test('clearSettings removes both keys', () => {
        const storage = makeStorage({ [SETTINGS_KEY]: '{}', [LEGACY_SETTINGS_KEY]: '{}' });
        clearSettings(storage);
        expect(storage.data).toEqual({});
    });
});
