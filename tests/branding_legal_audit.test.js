'use strict';

/**
 * Platform-wide branding, product-description and legal-content contract.
 *
 * These tests exist because the platform was previously described as a
 * CRYPTOCURRENCY arbitrage product in its legal documents while the product,
 * its marketing pages, its bot and its instrument configuration are
 * multi-asset. They pin the corrected state so it cannot silently regress:
 *
 *   - the product identity everywhere a customer reads it;
 *   - the asset categories the Terms claim (against the REAL instrument list);
 *   - the preserved legal operator / KVK and the disclosures that must not be
 *     dropped;
 *   - the privacy statements that were corrected because they were not true of
 *     this application (E2E encryption, penetration testing, phone number, ad
 *     personalisation);
 *   - the public origin as ONE value (the domain cutover is env-driven) and the
 *     absence of any live link to a domain that does not serve the app yet.
 *
 * Sources of truth used here are the real files and the real modules, never a
 * copy of a string.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const TOS = read('public/terms-of-service.html');
const PRIVACY = read('public/privacy-policy.html');
const INDEX = read('public/index.html');
const MANIFEST = read('public/manifest.webmanifest');
const HOW = read('public/how-it-works.html');
const PARTNERS = read('public/partners.html');
const BUSINESS = read('public/business-registration.html');
const PAGES = fs.readdirSync(path.join(ROOT, 'public')).filter((f) => f.endsWith('.html'));

const { BRAND } = require(path.join(ROOT, 'services', 'brand.js'));
const { ASSET_CATEGORIES } = require(path.join(ROOT, 'services', 'tradingAssets.js'));

/** Strip tags/scripts so a claim about "visible text" cannot match markup. */
function visibleText(html) {
    return html
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ');
}

/* ------------------------------------------------------------------ *
 * 1. Product identity
 * ------------------------------------------------------------------ */

test('1. the Terms describe an automated multi-asset platform', () => {
    assert.match(TOS, /automated multi-asset arbitrage trading platform/i,
        'the Terms must describe the product as an automated multi-asset arbitrage platform');
    assert.ok(!/cryptocurrency arbitrage trading platform/i.test(TOS),
        'the Terms must not describe the product as crypto-only');
    assert.ok(!/AI-powered/i.test(TOS),
        'the Terms must not claim an AI-powered engine (no such capability is implemented)');
    assert.ok(!/crypto arbitrage platform/i.test(TOS));
});

test('2. the Privacy Policy describes the same platform', () => {
    assert.match(PRIVACY, /automated multi-asset arbitrage trading platform/i);
    assert.ok(!/cryptocurrency arbitrage/i.test(PRIVACY),
        'the Privacy Policy must not describe the product as crypto-only');
});

test('3. every public product description is multi-asset or market-neutral', () => {
    const head = INDEX.slice(0, INDEX.indexOf('</head>'));
    const desc = (attr) => {
        const m = head.match(new RegExp('<meta[^>]+' + attr + '[^>]+>'));
        return m ? m[0] : '';
    };
    for (const attr of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
        const tag = desc(attr);
        assert.ok(tag, 'missing ' + attr);
        assert.match(tag, /multi-asset/i, attr + ' must state the multi-asset identity');
        assert.ok(!/crypto(currency)? (trading|arbitrage) platform/i.test(tag),
            attr + ' must not present the platform as crypto-only');
    }
    assert.match(MANIFEST, /multi-asset/i, 'the PWA description must match the identity');
    assert.match(HOW, /multiple markets/i, 'how-it-works must describe the broad market scope');
});

test('4. no public page presents Kalderix as a crypto-only product', () => {
    const banned = /crypto(currency)?[- ](only|trading platform|arbitrage platform)|digital currency trading platform/i;
    for (const page of PAGES) {
        const text = visibleText(read('public/' + page));
        assert.ok(!banned.test(text), page + ' describes the platform as crypto-only');
    }
});

/* ------------------------------------------------------------------ *
 * 2. Supported asset categories are real, not marketing
 * ------------------------------------------------------------------ */

test('5. the Terms list exactly the instrument classes the platform configures', () => {
    // Each configured category must be represented by its own words in the Terms.
    const wording = {
        precious_metals: /precious metals/i,
        foreign_exchange: /foreign exchange/i,
        equities_indices: /stocks and indices/i,
        crypto: /cryptocurrenc/i,
        energy_commodities: /energy and other commodities/i
    };
    for (const category of ASSET_CATEGORIES) {
        const re = wording[category.id];
        assert.ok(re, 'no Terms wording mapped for configured category ' + category.id);
        assert.match(TOS, re, 'the Terms must mention ' + category.label);
        assert.ok(category.assets.length > 0, category.id + ' must actually contain instruments');
    }
    // Agricultural commodities are a subset of the energy/commodities class and are
    // explicitly named because they are configured (corn, wheat, soybean, coffee, sugar).
    assert.match(TOS, /agricultural commodities/i);
    // The 47-instrument universe is described as "supported instruments", never as
    // venue connectivity the platform does not have.
    assert.ok(!/connected to \d+|executes on (the )?(binance|coinbase|nyse)/i.test(TOS));
});

/* ------------------------------------------------------------------ *
 * 3. Legal identity and preserved disclosures
 * ------------------------------------------------------------------ */

test('6. the legal operator is named in both documents and never changes', () => {
    assert.match(TOS, /operated by Arbitrix Trading/);
    assert.match(PRIVACY, /operated by Arbitrix Trading/);
    assert.strictEqual(BRAND.legalName, 'Arbitrix Trading');
    assert.strictEqual(BRAND.kvk, '72923513');
    assert.match(BUSINESS, /KVK Number: 72923513|KVK 72923513/i,
        'the published registration number must stay intact');
});

test('7. the risk disclosures survive the rewrite', () => {
    assert.match(TOS, /substantial risk of loss/i);
    assert.match(TOS, /does not guarantee profits/i);
    assert.match(TOS, /not risk-free/i);
    assert.match(TOS, /Past performance is not indicative of future results/i);
    assert.match(TOS, /Only invest what you can afford to lose/i);
    // No positive promise of profit anywhere.
    assert.ok(!/(guaranteed|risk-free) (profit|return)/i.test(TOS));
    assert.ok(!/guaranteed (profit|return)/i.test(PRIVACY));
});

test('8. the withdrawal conditions are unchanged', () => {
    assert.match(TOS, /Withdrawals require a prior qualifying deposit in LIVE mode/i);
    assert.match(TOS, /At least one completed trade is required/i);
    assert.match(TOS, /minimum withdrawal amount applies/i);
    assert.match(TOS, /Processing time: 24-72 hours/i);
});

test('9. the promotional-credit clause matches the implemented rules', () => {
    assert.match(TOS, /Promotional credit is virtual trading capital/i);
    assert.match(TOS, /not withdrawable/i);
    assert.match(TOS, /qualifying deposit and at least one completed trade/i);
    assert.match(TOS, /limit displayed in the platform/i);
    // It must not become a cash promise.
    assert.ok(!/promotional credit[^.]{0,60}(is|will be) (refundable|cash)/i.test(TOS));
});

/* ------------------------------------------------------------------ *
 * 4. Privacy accuracy (no unverified practices)
 * ------------------------------------------------------------------ */

test('10. the privacy policy makes no unverified security claims', () => {
    assert.ok(!/end-to-end encryption/i.test(PRIVACY),
        'the app uses HTTPS in transit, not end-to-end encryption');
    assert.ok(!/penetration testing/i.test(PRIVACY),
        'no penetration-testing programme is evidenced, so it must not be claimed');
    assert.ok(!/industry-standard security measures/i.test(PRIVACY));
    assert.match(PRIVACY, /HTTPS\/TLS/);
    assert.match(PRIVACY, /salted hashes/);
    assert.match(PRIVACY, /two-factor authentication/i);
});

test('11. the privacy policy lists what the platform actually collects', () => {
    // KYC form fields (services/KYCService.js): legal name, DOB, country, address,
    // an ID document and a selfie holding it.
    assert.match(PRIVACY, /full legal name/i);
    assert.match(PRIVACY, /date of birth/i);
    assert.match(PRIVACY, /selfie holding that document/i);
    // Referral, ledger and support records are real features.
    assert.match(PRIVACY, /Referral Information/i);
    assert.match(PRIVACY, /each executed trade/i);
    assert.match(PRIVACY, /Telegram support bot/i);
    // Phone number is NOT collected anywhere (registration: name, email, password).
    assert.ok(!/phone number/i.test(PRIVACY), 'no phone number is collected');
});

test('12. cookies and tracking are described accurately', () => {
    assert.match(PRIVACY, /Meta \(Facebook\) pixel/);
    assert.match(PRIVACY, /only after you accept analytics/i);
    assert.ok(!/personalized (content|advertisements|advertising)/i.test(PRIVACY),
        'the platform does not personalise advertising inside the app');
    assert.match(PRIVACY, /browser storage used to keep you signed in/i);
});

test('13. both documents carry the same review date', () => {
    assert.match(TOS, /Last Updated: 29 November 2026/);
    assert.match(PRIVACY, /Last Updated: 29 November 2026/);
});

/* ------------------------------------------------------------------ *
 * 5. One public origin, and no link to a domain that does not serve us
 * ------------------------------------------------------------------ */

test('14. every absolute brand-domain URL in a shipped page uses the configured origin', () => {
    const offenders = [];
    for (const page of PAGES) {
        const html = read('public/' + page);
        for (const m of html.matchAll(/https?:\/\/(?:www\.)?(?:arbitrix\.pro|kalderix\.co)[^\s"'<>)]*/g)) {
            if (m[0] !== BRAND.origin && !m[0].startsWith(BRAND.origin + '/')) {
                offenders.push(page + ': ' + m[0]);
            }
        }
    }
    assert.deepStrictEqual(offenders, [],
        'a page hard-codes a host that is not BRAND.origin - it must follow the cutover');
});

test('15. kalderix.co is DISPLAYED but never LINKED until it is the configured origin', () => {
    // The legal pages name kalderix.co as the website (a content fact), but nothing
    // may point a navigable URL at it while it is a parking page - a link would send
    // customers to a dead host. State-aware: after the cutover, links are fine.
    if (BRAND.origin === 'https://kalderix.co') return;
    for (const page of PAGES) {
        const html = read('public/' + page);
        assert.ok(!/(?:href|src|content)\s*=\s*"[^"]*kalderix\.co/i.test(html),
            page + ' points a navigable URL at the new domain before it serves this application');
        assert.ok(!html.includes('www.kalderix.co'), page + ' references an unverified www host');
    }
});

test('16. the public origin is one value with a documented resolution order', () => {
    const script = (env) => {
        const code = "const {BRAND}=require('./services/brand');" +
            "process.stdout.write(JSON.stringify({origin:BRAND.origin,url:BRAND.url('/how-it-works'),q:BRAND.url('?support=1')}));";
        const out = execFileSync(process.execPath, ['-e', code], {
            cwd: ROOT,
            env: Object.assign({}, process.env, { PUBLIC_ORIGIN: '', BASE_URL: '' }, env),
            encoding: 'utf8'
        });
        return JSON.parse(out);
    };
    const shipped = script({});
    assert.strictEqual(shipped.origin, 'https://' + BRAND.domain, 'default origin is the brand domain');
    assert.strictEqual(shipped.url, shipped.origin + '/how-it-works');

    const flipped = script({ PUBLIC_ORIGIN: 'https://kalderix.co' });
    assert.strictEqual(flipped.origin, 'https://kalderix.co');
    assert.strictEqual(flipped.url, 'https://kalderix.co/how-it-works');
    assert.strictEqual(flipped.q, 'https://kalderix.co/?support=1');

    const viaBase = script({ BASE_URL: 'https://kalderix.co/' });
    assert.strictEqual(viaBase.origin, 'https://kalderix.co', 'an absolute https BASE_URL is honoured, slash stripped');

    const dev = script({ BASE_URL: 'http://localhost:8080' });
    assert.strictEqual(dev.origin, 'https://' + BRAND.domain,
        'a dev BASE_URL must never leak into a customer-facing link');
});

test('17. support-bot and partner links follow that origin in all six locales', () => {
    const code = "const i=require('./services/telegram-i18n');" +
        "const L=['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'];" +
        "process.stdout.write(JSON.stringify(L.map(l=>i.t(l,'trustLinks')+i.t(l,'platformLink')+i.t(l,'onboardCreateAccount'))));";
    const out = execFileSync(process.execPath, ['-e', code], {
        cwd: ROOT,
        env: Object.assign({}, process.env, { PUBLIC_ORIGIN: 'https://kalderix.co', BASE_URL: '' }),
        encoding: 'utf8'
    });
    const strings = JSON.parse(out);
    assert.strictEqual(strings.length, 7);
    strings.forEach((s, i) => {
        assert.ok(s.includes('https://kalderix.co'), 'locale ' + i + ' must use the configured origin');
        assert.ok(!s.includes('arbitrix.pro'), 'locale ' + i + ' still points at the retired host');
    });
});

test('18. the cutover document lists every hard-coded URL that must change', () => {
    const doc = read('docs/branding/DOMAIN-CUTOVER.md');
    for (const file of ['public/partners.html', 'public/deposit-tutorials.html',
        'public/operating-license.html', 'public/terms-of-service.html',
        'public/privacy-policy.html']) {
        assert.ok(doc.includes(file), 'the cutover doc must list ' + file);
    }
    assert.match(doc, /Parking Page|parking page/, 'the doc must record why the cutover is blocked');
    assert.match(doc, /PUBLIC_ORIGIN/);
    assert.match(doc, /no working HTTPS|does not resolve|timeout/i);
});

/* ------------------------------------------------------------------ *
 * 6. Money figures and brand wording are consistent
 * ------------------------------------------------------------------ */

test('19. the $50 minimum is stated consistently on every public surface', () => {
    assert.match(INDEX, /landing\.compare\.live\.p1[^\n]*\$50/, 'the landing comparison must say $50');
    assert.match(PARTNERS, /first qualifying deposit of \$50 or more/);
    assert.match(PARTNERS, /at least \$50/);
    assert.ok(!/\$100 or more/.test(PARTNERS), 'no "$100 or more" claim may remain');
    assert.ok(!/deposits from \$100/.test(INDEX), 'the landing must not claim a $100 deposit floor');
    // The flow example must stay arithmetically honest at the new floor.
    assert.match(PARTNERS, /\$50 qualifying deposit/);
    assert.match(PARTNERS, /\$10 reward/);
});

test('20. no customer-facing Arbitrix branding outside the permitted identifiers', () => {
    // Permitted: the legal entity, the Telegram identifiers, the public/mail
    // domains, the knowledge-base filename and the storage/config identifiers.
    const allowed = [
        /Arbitrix Trading/,
        /@ArbitrixSupportBot/,
        /@Arbitrix_CSA1/,
        /@ArbitrixAnnouncements/,
        /t\.me\/ArbitrixAnnouncements/,
        // BRAND.source: the pre-rename literal kept so transactions written before
        // the rename still map to the product (internal, never rendered).
        /source: 'Arbitrix'/,
        // Published recording filenames, served from /video. Renaming them is an
        // asset migration, not a copy edit.
        /arbitrix-partner-payout/,
        /@AlexArbitrix/,
        /@OliviaArbitrix/,
        /arbitrix\.pro/,
        /arbitrix\.ai/,
        /arbitrix-support-telegram/,
        /arbitrix-knowledge/,
        /arbi_auth_entry/,
        /arbitrix:mode-changed/
    ];
    const offenders = [];
    for (const page of PAGES) {
        const html = read('public/' + page);
        // Match the TOKEN but judge the CONTEXT: the legal entity is two words
        // ("Arbitrix Trading"), so a whitespace-bounded scan would flag it.
        for (const m of html.matchAll(/[Aa]rbitrix/g)) {
            const context = html.slice(Math.max(0, m.index - 24), m.index + 40);
            if (!allowed.some((re) => re.test(context))) {
                offenders.push(page + ': ' + context.replace(/\s+/g, ' ').trim());
            }
        }
    }
    assert.deepStrictEqual(offenders, [], 'old brand wording is still customer-facing');
});

test('21. the wordmark is the product name, with no stray capability suffix', () => {
    for (const page of ['business-registration.html', 'how-it-works.html', 'partners.html']) {
        assert.ok(!/<span>Kalderix <span>AI<\/span><\/span>/.test(read('public/' + page)),
            page + ' still appends an "AI" suffix the product does not claim');
    }
    assert.strictEqual(BRAND.name, 'Kalderix');
});

test('22. a customer is never told the platform is risk-free or profit-guaranteed', () => {
    const banned = /(?<!no )(?<!not )(?<!never )(guaranteed (profit|returns?)|risk-free (profit|trading))/i;
    for (const page of PAGES) {
        const text = visibleText(read('public/' + page));
        assert.ok(!banned.test(text), page + ' makes a guaranteed-profit or risk-free claim');
    }
});

test('23. all six locales describe a broad market scope, never a crypto-only one', () => {
    // The five asset classes the platform configures must be localised everywhere.
    for (const key of ['crypto', 'metals', 'forex', 'stocks', 'commodities']) {
        const hits = INDEX.split("'landing.assets." + key + "'").length - 1;
        assert.strictEqual(hits, 7, 'landing.assets.' + key + ' must exist in every locale');
    }
    // The live hero subtitle is a market-scope statement and names no crypto asset,
    // i.e. the first thing a visitor reads is not a crypto-only pitch.
    const heroes = INDEX.split("'landing.hero.subtitle':").slice(1).map((s) => s.split("',")[0]);
    assert.strictEqual(heroes.length, 7, 'one localised hero subtitle per locale');
    heroes.forEach((h, i) => {
        assert.ok(!/crypto|cripto|كريبتو|加密货币/i.test(h), 'locale ' + i + ' hero mentions crypto');
        assert.match(h, /market|mercado|march|أسواق|市场|thị trường/i, 'locale ' + i + ' hero must name the market scope');
    });
    // The (currently unused) short descriptor states three or more asset classes in
    // every locale, so it can never be reused as a crypto-only tagline.
    const subs = INDEX.split("'landing.subtitle':").slice(1).map((s) => s.split("',")[0]);
    assert.strictEqual(subs.length, 7, 'one localised short descriptor per locale');
    const CRYPTO = /crypto|cripto|العملات الرقمية|加密|tiền mã hóa/i;
    const FX = /forex|divisas|devises|فوركس|外汇|ngoại hối/i;
    const EQUITY = /stock|acci|açõ|action|أسهم|股|cổ phiếu/i;
    subs.forEach((v, i) => {
        assert.ok(CRYPTO.test(v) && FX.test(v) && EQUITY.test(v),
            'locale ' + i + ' short descriptor must list several asset classes');
    });
});
