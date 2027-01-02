// ========================================
// SETTINGS - what the user can change, stored separately from CONFIG
// ========================================
//
// Only these two values are saved. The rest of CONFIG (server address, chunk size,
// thresholds) comes from the code, so a saved copy can never pin an old server address.

export const SETTINGS_KEY = 'netgauge.settings';
export const LEGACY_SETTINGS_KEY = 'config'; // older versions saved the whole CONFIG here

export const SETTINGS_LIMITS = {
    threads: { min: 1, max: 8 },
    maxDuration: { min: 5, max: 20 }
};

export const DEFAULT_SETTINGS = { threads: 4, maxDuration: 20 };

function whole(value, { min, max }, fallback) {
    const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.round(number)));
}

// Any input becomes valid settings: missing or malformed fields fall back to the defaults.
export function sanitizeSettings(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return {
        threads: whole(source.threads, SETTINGS_LIMITS.threads, DEFAULT_SETTINGS.threads),
        maxDuration: whole(source.maxDuration, SETTINGS_LIMITS.maxDuration, DEFAULT_SETTINGS.maxDuration)
    };
}

export function applySettings(config, settings) {
    const s = sanitizeSettings(settings);
    config.threads.download = s.threads;
    config.threads.upload = s.threads;
    config.duration.download.max = s.maxDuration;
    config.duration.upload.max = s.maxDuration;
    return s;
}

export function settingsFromConfig(config) {
    return sanitizeSettings({
        threads: config.threads.download,
        maxDuration: config.duration.download.max
    });
}

export function isDefaultSettings(settings) {
    const s = sanitizeSettings(settings);
    return s.threads === DEFAULT_SETTINGS.threads && s.maxDuration === DEFAULT_SETTINGS.maxDuration;
}

export function readSettings(storage) {
    try {
        storage.removeItem(LEGACY_SETTINGS_KEY);
        const saved = storage.getItem(SETTINGS_KEY);
        return saved ? sanitizeSettings(JSON.parse(saved)) : { ...DEFAULT_SETTINGS };
    } catch (_error) {
        return { ...DEFAULT_SETTINGS };
    }
}

export function writeSettings(storage, settings) {
    try {
        storage.setItem(SETTINGS_KEY, JSON.stringify(sanitizeSettings(settings)));
    } catch (_error) { /* storage unavailable: the settings last for this page only */ }
}

export function clearSettings(storage) {
    try {
        storage.removeItem(SETTINGS_KEY);
        storage.removeItem(LEGACY_SETTINGS_KEY);
    } catch (_error) { /* storage unavailable */ }
}
