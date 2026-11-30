'use strict';

/**
 * Legal pages: the website we DISPLAY vs the origin we OPERATE.
 *
 * The brand is Kalderix and its website is kalderix.co, which is now BOTH the
 * displayed website and the origin the application is served from. The legal
 * pages must therefore:
 *
 *   - name kalderix.co as the website (what the customer reads);
 *   - point every FUNCTIONAL link at the canonical origin, rendered from the
 *     {{CANONICAL_ORIGIN}} token so it follows the deployment;
 *   - keep the legal entity, the KVK number and the contact channel intact;
 *   - never hard-code the host: one module owns it (services/OriginPolicy.js).
 *
 * These tests are content and wiring pins. They do not change any runtime
 * configuration.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const TOS = read('public/terms-of-service.html');
const PRIVACY = read('public/privacy-policy.html');
const BUSINESS = read('public/business-registration.html');
const LICENSE = read('public/operating-license.html');
const LEGAL_PAGES = {
    'terms-of-service.html': TOS,
    'privacy-policy.html': PRIVACY,
    'business-registration.html': BUSINESS,
    'operating-license.html': LICENSE
};
const PAGES = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.html'));

const { BRAND } = require(path.join(ROOT, 'services', 'brand.js'));
const telegramI18n = require(path.join(ROOT, 'services', 'telegram-i18n.js'));

/** The paragraph that presents the website, without tags, as a customer sees it. */
function websiteLine(html) {
    const m = html.match(/<strong>Website:<\/strong>[^\n]*/);
    return m ? m[0].replace(/<[^>]+>/g, '').trim() : null;
}

test('1. the Privacy Policy displays kalderix.co as the website', () => {
    const line = websiteLine(PRIVACY);
    assert.ok(line, 'the Privacy Policy must keep a Website line in its contact section');
    assert.match(line, /kalderix\.co/, 'the displayed website must be the brand domain');
    assert.ok(!/arbitrix\.pro/i.test(line), 'the old website must not be displayed');
    assert.ok(!/www\.kalderix\.co/i.test(line), 'www was never verified - do not display it');
});

test('2. the Terms of Service displays the same website', () => {
    const line = websiteLine(TOS);
    assert.ok(line, 'the Terms must keep a Website line in its contact section');
    assert.match(line, /kalderix\.co/);
    assert.ok(!/arbitrix\.pro/i.test(line));
});

test('3. no legal page presents the old domain as the website', () => {
    for (const [name, html] of Object.entries(LEGAL_PAGES)) {
        const visible = html
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/<[^>]+>/g, ' ');
        assert.ok(!/website\s*:?\s*(?:https?:\/\/)?(?:www\.)?arbitrix\.pro/i.test(visible),
            name + ' still presents arbitrix.pro as the website');
        assert.ok(!/www\.arbitrix\.pro/i.test(visible), name + ' presents the www host');
    }
});

test('4. the website line is printed, not linked, while the domain is not operational', () => {
    // A hyperlink would send the customer to a parking page. Once the cutover makes
    // https://kalderix.co the origin, linking it becomes correct - so this pin is
    // state-aware, exactly like the audit gate.
    if (BRAND.origin === 'https://kalderix.co') return;
    for (const [name, html] of Object.entries({ 'terms-of-service.html': TOS, 'privacy-policy.html': PRIVACY })) {
        const paragraph = html.match(/<p><strong>Website:<\/strong>[\s\S]*?<\/p>/)[0];
        assert.ok(!/href/i.test(paragraph), name + ' must not hyperlink a domain that does not serve the app');
        assert.match(paragraph, /<span class="legal-website">kalderix\.co<\/span>/,
            name + ' keeps a stable, styleable hook around the displayed domain');
    }
});

test('5. the contact channel is rendered from the canonical origin', () => {
    // The support deep link is a FUNCTIONAL absolute URL: it is written as the
    // origin token so it must resolve to whatever origin serves the deployment,
    // and it can never be left pointing at the retired host.
    for (const [name, html] of Object.entries({ 'terms-of-service.html': TOS, 'privacy-policy.html': PRIVACY })) {
        assert.match(html, /<a href="\{\{CANONICAL_ORIGIN\}\}\/\?support=1">/,
            name + ' must build the support link from the canonical origin token');
        assert.match(html, /in-app chat inside your Kalderix account/,
            name + ' must describe the support channel that actually exists');
    }
    // No legal page may point a functional link at the legacy host any more: the
    // token guarantees the link follows the origin, and a literal cannot.
    for (const [name, html] of Object.entries(LEGAL_PAGES)) {
        assert.ok(!/href\s*=\s*"https?:\/\/(www\.)?arbitrix\.pro/i.test(html),
            name + ' must not hard-link the legacy host');
        assert.ok(!/href\s*=\s*"https?:\/\/kalderix\.co/i.test(html),
            name + ' must not hard-link the canonical host either - it uses the token');
    }
});

test('6. the legal entity and registration details are untouched', () => {
    assert.match(TOS, /operated by Arbitrix Trading/);
    assert.match(PRIVACY, /operated by Arbitrix Trading/);
    assert.match(BUSINESS, /Arbitrix Trading/);
    assert.match(BUSINESS, /KVK Number:\s*72923513|KVK 72923513/);
    assert.strictEqual(BRAND.legalName, 'Arbitrix Trading');
    assert.strictEqual(BRAND.kvk, '72923513');
    // No invented entity, address, regulator or mailbox.
    for (const [name, html] of Object.entries(LEGAL_PAGES)) {
        assert.ok(!/support@kalderix/i.test(html), name + ' invents a mailbox');
        assert.ok(!/KvK-registered address:|Registered office:/i.test(html), name + ' invents an address');
        assert.ok(!/Financial Conduct Authority|AFM|DNB|SEC\b/i.test(html), name + ' invents a regulator');
    }
});

test('7. the application operates on the canonical origin and keeps the legacy one compatible', () => {
    assert.strictEqual(BRAND.origin, 'https://' + BRAND.domain, 'origin is the canonical domain');
    assert.strictEqual(BRAND.domain, 'kalderix.co', 'the platform domain is kalderix.co');
    assert.ok(BRAND.legacyDomains.includes('arbitrix.pro'),
        'the legacy host stays listed: already-sent links must keep working');
    assert.strictEqual(BRAND.url('/?support=1'), BRAND.origin + '/?support=1');
    // Canonical / og:url describe where a page is SERVED. They are written as the
    // origin token (resolved per request) or, where a page is static, relative.
    for (const page of PAGES) {
        const html = read('public/' + page);
        for (const m of html.matchAll(/<link rel="canonical" href="([^"]+)"/g)) {
            assert.ok(m[1].startsWith('{{CANONICAL_ORIGIN}}') || m[1].startsWith('/') || m[1].startsWith(BRAND.origin),
                page + ' canonical must follow the served origin (token, relative or canonical)');
            assert.ok(!/arbitrix\.pro/i.test(m[1]), page + ' canonical must not name the legacy host');
        }
        for (const m of html.matchAll(/<meta property="og:url" content="([^"]+)"/g)) {
            assert.ok(m[1].startsWith('{{CANONICAL_ORIGIN}}') || m[1].startsWith(BRAND.origin),
                page + ' og:url must follow the served origin');
            assert.ok(!/arbitrix\.pro/i.test(m[1]), page + ' og:url must not name the legacy host');
        }
    }
});

test('8. exactly one module owns the domain; no other runtime file hard-codes it', () => {
    const runtime = ['server.js'].concat(
        fs.readdirSync(path.join(ROOT, 'services'), { recursive: true })
            .filter((f) => typeof f === 'string' && f.endsWith('.js'))
            .map((f) => 'services/' + f)
    );
    // services/OriginPolicy.js is the one place a host literal may live (it holds
    // the canonical and legacy host names). Every other runtime module must derive
    // URLs from BRAND/PUBLIC_ORIGIN, or a future domain change would need a sweep.
    const OWNER = 'services/OriginPolicy.js';
    const offenders = runtime.filter((f) => {
        if (f === OWNER) return false;
        const src = read(f);
        const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
        return /https?:\/\/[^'"\s]*kalderix\.co|kalderix\.co\//.test(code);
    });
    assert.deepStrictEqual(offenders, [],
        'a runtime module other than services/OriginPolicy.js hard-codes the public domain');
});

test('9. the support bot names the right website in all six locales', () => {
    for (const lang of ['en', 'es', 'pt', 'fr', 'ar', 'zh']) {
        const copy = telegramI18n.t(lang, 'onboardCreateAccount');
        assert.match(copy, /kalderix\.co/, lang + ' must name the brand website');
        assert.ok(!/arbitrix\.pro/.test(copy), lang + ' still names the old website');
        assert.ok(!/https?:\/\//.test(copy), lang + ' must not embed a URL to a domain that is not live');
    }
    // Functional links stay on the working origin and still flip with it.
    const links = telegramI18n.t('en', 'platformLink');
    assert.ok(links.includes(BRAND.origin + '/how-it-works'),
        'a working link must point at the served origin');
});

test('10. the cutover document records the display / operational split', () => {
    const doc = read('docs/branding/DOMAIN-CUTOVER.md');
    assert.match(doc, /display/i, 'the doc must explain the displayed-website decision');
    assert.match(doc, /public\/privacy-policy\.html/, 'the doc must list the legal pages');
    assert.match(doc, /public\/terms-of-service\.html/);
    assert.match(doc, /arbitrix-knowledge\.json/, 'the doc must list the remaining hard-coded links');
});

test('11. every other public page is untouched by this correction', () => {
    // Only the two legal pages display the website; no marketing page gained a
    // kalderix.co reference and none lost its working links.
    for (const page of ['index.html', 'partners.html', 'how-it-works.html', 'deposit-tutorials.html']) {
        const html = read('public/' + page);
        assert.ok(!html.includes('kalderix.co'), page + ' should not reference the new domain yet');
    }
});
