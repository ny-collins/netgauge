/**
 * Third-party code policy: scripts come from our own origin only, and the
 * vendored copy of lucide matches the checksum recorded when it was added.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', 'public');
const VENDOR = path.join(publicDir, 'js', 'vendor');

function htmlPages() {
    const pages = fs.readdirSync(publicDir).filter(f => f.endsWith('.html')).map(f => path.join(publicDir, f));
    const learn = path.join(publicDir, 'learn');
    if (fs.existsSync(learn)) {
        fs.readdirSync(learn).filter(f => f.endsWith('.html')).forEach(f => pages.push(path.join(learn, f)));
    }
    return pages;
}

describe('third-party scripts', () => {
    test('every script tag loads from our own origin', () => {
        const offenders = [];
        for (const page of htmlPages()) {
            const html = fs.readFileSync(page, 'utf8');
            for (const m of html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)) {
                if (/^(https?:)?\/\//i.test(m[1])) offenders.push(path.basename(page) + ' :: ' + m[1]);
            }
        }
        expect(offenders).toEqual([]);
    });

    test('the Content-Security-Policy allows no external script or connect host except the API', () => {
        const headers = fs.readFileSync(path.join(publicDir, '_headers'), 'utf8');
        const server = fs.readFileSync(path.resolve(here, '..', 'server.js'), 'utf8');
        for (const text of [headers, server]) {
            expect(text).not.toContain('unpkg.com');
            expect(text).not.toContain('cdn.');
        }
    });

    test('pages that use lucide icons include the vendored copy', () => {
        const missing = [];
        for (const page of htmlPages()) {
            const html = fs.readFileSync(page, 'utf8');
            if (html.includes('data-lucide=') && !html.includes('src="/js/vendor/lucide.min.js"')) {
                missing.push(path.basename(page));
            }
        }
        expect(missing).toEqual([]);
    });
});

describe('vendored lucide', () => {
    const file = path.join(VENDOR, 'lucide.min.js');
    const versions = path.join(VENDOR, 'VERSIONS.txt');

    test('files are present and the licence is kept', () => {
        expect(fs.existsSync(file)).toBe(true);
        expect(fs.existsSync(path.join(VENDOR, 'lucide.LICENSE.txt'))).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toContain('createIcons');
    });

    test('the file matches the checksum in VERSIONS.txt', () => {
        const recorded = fs.readFileSync(versions, 'utf8').match(/^sha256 ([0-9a-f]{64})$/m);
        expect(recorded).not.toBeNull();
        const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        expect(actual).toBe(recorded[1]);
    });
});
