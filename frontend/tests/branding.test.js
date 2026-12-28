/**
 * Branding and deployment-consistency tests (NetGauge).
 * Fail if an old project name or URL comes back, or if the frontend, backend
 * URL, CSP hashes, manifest and sitemap drift apart.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

const FRONTEND = 'https://netgauge.pages.dev';
const BACKEND = 'https://netgauge-backend.up.railway.app';

const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage']);
const SKIP_FILES = new Set([
    'docs/CHANGELOG.md',
    'frontend/tests/branding.test.js',
    'frontend/package-lock.json',
    'backend/package-lock.json'
]);
const BINARY = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf)$/i;

const OLD_NAMES = [
    /speedcheck/i,
    /speed-test-ahc/i,
    /speed-test\.up\.railway/i,
    /speed-test-backend/i,
    /speed-test-worker/i,
    /internet_speed_test/i,
    /Speed Test App/
];

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), out);
        } else {
            out.push(path.join(dir, entry.name));
        }
    }
    return out;
}

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function inlineScriptHashes(html) {
    const hashes = [];
    const re = /<script([^>]*)>([\s\S]*?)<\/script>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
        if (m[1].includes('src=') || !m[2].trim()) continue;
        hashes.push('sha256-' + crypto.createHash('sha256').update(m[2], 'utf8').digest('base64'));
    }
    return hashes;
}

describe('branding', () => {
    test('no old project name or URL remains outside the changelog', () => {
        const offenders = [];
        for (const file of walk(root)) {
            const rel = path.relative(root, file).split(path.sep).join('/');
            if (SKIP_FILES.has(rel) || BINARY.test(rel)) continue;
            const text = fs.readFileSync(file, 'utf8');
            for (const pattern of OLD_NAMES) {
                if (pattern.test(text)) offenders.push(rel + ' :: ' + pattern.source);
            }
        }
        expect(offenders).toEqual([]);
    });

    test('web manifest uses the new name and its icons exist', () => {
        const manifest = JSON.parse(read('frontend/public/site.webmanifest'));
        expect(manifest.name).toBe('NetGauge Internet Speed Test');
        expect(manifest.short_name).toBe('NetGauge');
        for (const icon of manifest.icons) {
            expect(fs.existsSync(path.join(root, 'frontend/public', icon.src))).toBe(true);
        }
    });

    test('cache name prefix matches between sw.js and build-version.js', () => {
        const sw = read('frontend/public/sw.js').match(/const CACHE_NAME = '([a-z-]+)-v[\d.]+';/);
        const build = read('frontend/build-version.js').match(/const CACHE_NAME = '([a-z-]+)-v\[/);
        expect(sw && sw[1]).toBe('netgauge');
        expect(build && build[1]).toBe('netgauge');
    });

    test('Pages project is named netgauge', () => {
        expect(read('frontend/wrangler.toml')).toMatch(/^name = "netgauge"$/m);
    });

    test('index.html has no old Search Console or Facebook tags and no edge banner', () => {
        const html = read('frontend/public/index.html');
        expect(html).not.toMatch(/google-site-verification/);
        expect(html).not.toMatch(/fb:app_id/);
        expect(html).not.toMatch(/africa-banner/);
        expect(html).toContain("const primaryDomain = '" + FRONTEND + "';");
        expect(fs.existsSync(path.join(root, 'frontend/public/js/region-banner.js'))).toBe(false);
    });

    test('index.html states that the project is not affiliated with Ookla', () => {
        expect(read('frontend/public/index.html')).toContain('not affiliated with or endorsed by Ookla');
        expect(read('README.md')).toContain('not affiliated with or endorsed by Ookla');
    });
});

describe('deployment consistency', () => {
    test('backend URL is the same in config.js, _headers and frontend/server.js', () => {
        expect(read('frontend/public/js/config.js')).toContain("'" + BACKEND + "'");
        expect(read('frontend/public/_headers')).toContain('connect-src \'self\' ' + BACKEND + ' ');
        expect(read('frontend/server.js')).toContain("'" + BACKEND + "'");
    });

    test('every inline script in every page is allowed by the CSP', () => {
        const pages = walk(path.join(root, 'frontend/public')).filter((f) => f.endsWith('.html'));
        const hashes = pages.flatMap((f) => inlineScriptHashes(fs.readFileSync(f, 'utf8')));
        expect(hashes.length).toBeGreaterThan(1);
        const headers = read('frontend/public/_headers');
        const server = read('frontend/server.js');
        for (const h of hashes) {
            expect(headers).toContain(h);
            expect(server).toContain(h);
        }
    });

    test('sitemap and robots point at the frontend origin', () => {
        const locs = [...read('frontend/public/sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
        expect(locs.length).toBeGreaterThan(0);
        for (const loc of locs) expect(loc.startsWith(FRONTEND + '/')).toBe(true);
        expect(read('frontend/public/robots.txt')).toContain('Sitemap: ' + FRONTEND + '/sitemap.xml');
    });

    test('Open Graph images on the learn pages exist on disk', () => {
        const pages = ['learn.html', 'learn/basics.html', 'learn/future.html', 'learn/methodology.html',
            'learn/technical.html', 'learn/troubleshooting.html'];
        for (const page of pages) {
            const html = read('frontend/public/' + page);
            const m = html.match(/property="og:image" content="([^"]+)"/);
            expect(m).not.toBeNull();
            expect(m[1].startsWith(FRONTEND + '/')).toBe(true);
            expect(fs.existsSync(path.join(root, 'frontend/public', m[1].slice(FRONTEND.length)))).toBe(true);
        }
    });
});

function pngSize(rel) {
    const b = fs.readFileSync(path.join(root, rel));
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

describe('icons and images', () => {
    test('PNG icons and social images have the expected sizes', () => {
        const expected = {
            'frontend/public/assets/favicon-192x192.png': [192, 192],
            'frontend/public/assets/favicon-512x512.png': [512, 512],
            'frontend/public/assets/maskable-512x512.png': [512, 512],
            'frontend/public/assets/apple-touch-icon.png': [180, 180],
            'frontend/public/assets/social-preview.png': [1200, 630],
            'frontend/public/assets/learn_page.png': [1200, 630]
        };
        for (const [rel, size] of Object.entries(expected)) {
            expect(pngSize(rel)).toEqual(size);
        }
    });

    test('manifest declares a maskable icon', () => {
        const manifest = JSON.parse(read('frontend/public/site.webmanifest'));
        expect(manifest.icons.some((i) => i.purpose === 'maskable')).toBe(true);
    });

    test('pages draw the NetGauge mark, not the old lightning bolt', () => {
        const pages = walk(path.join(root, 'frontend/public')).filter((f) => f.endsWith('.html'));
        for (const file of pages) {
            expect(fs.readFileSync(file, 'utf8')).not.toMatch(/data-lucide="zap" class="logo-icon"/);
        }
        expect(read('frontend/public/index.html')).toContain('class="logo-icon" viewBox="0 0 120 120"');
    });

    test('Apple touch icon is a PNG', () => {
        expect(read('frontend/public/index.html')).toContain('rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png"');
    });
});
