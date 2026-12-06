'use strict';

/**
 * Landing-page testimonials: four country-authentic testimonials (Germany,
 * Netherlands, Brazil, Saudi Arabia) wired to the existing i18n system.
 *
 * These pin the things that can silently rot: the section actually rendering,
 * one card per country, authentic naming per country, localized names/locations
 * (the Saudi name in Arabic script for `ar`), honest copy (no fabricated profit
 * claims), the risk note, and full 6-locale key parity.
 *
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const LANGS = ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'];
const DICT_SIZE = 1616; // +3 admin.doc.* keys for the admin KYC document download. History: 1640 -> 1590 -> 1595 -> 1591 -> 1590 -> 1586 -> 1601 (deposit help card retired; arbOpp tag + footer retired; KYC resubmission keys; admin download keys)
// +1 license.* key for the operating-license footer link (the four card-only
// keys left with the card).
// 1589 keys/locale now = 1557 outside landing.testimonials.* plus the 24
// landing.testimonials.* keys and the 2 bot.* engine-disclosure keys
// (1574 + 24 + 2 = 1600). The most recent additions are the 8 deposit/withdrawal
// tutorial keys (deposit.tutorials.* and withdraw.tutorial.*) added with the
// /deposit-tutorials page. Before those, 1566 outside landing.testimonials.*
// came from the 5 deposit funding-option keys
// (demo afterSwitch + external-purchase unavailable/destination copy), after the 50 deposit-page
// funding-option / verified-partner keys (deposit.choose.*, deposit.partner.*,
// admin.partner.*, admin.tab.partners). Earlier additions: the +15
// telegramLink.* keys for secure Telegram account linking (Phase 1), the
// expanded landing.assets.* universe (metals) and the 4 remaining landing
// arbOpp.* notification keys.
// BASE_OUTSIDE_TESTIMONIALS counts the keys OUTSIDE landing.testimonials.* and
// outside ALLOWED_EXTRA. Last change: +3 admin.doc.* keys for the admin KYC
// document download (Download / Downloading / Download failed), so
// 1535 -> 1538 and DICT_SIZE 1586 -> 1589. Before that the in-app-support
// consolidation retired four customer-facing Telegram support keys
// (support.telegramShort / support.officialTelegram / support.notConfigured /
// support.human.title) and added two (support.startChat / support.chatHint).
// Bumped by the 5 read-only admin reconciliation keys added with the Q8QPay
// settlement work (1590 keys/locale; testimonials keys themselves unchanged).
const BASE_OUTSIDE_TESTIMONIALS = 1553;
  // carries primaryLabel/backupLabel/oliviaBtn/alexBtn/alexNote and dropped the two
  // retired deposit.crypto.* keys (net +3).

function loadTranslations() {
    const tIdx = INDEX.indexOf('const TRANSLATIONS');
    let i = INDEX.indexOf('{', tIdx);
    let depth = 0;
    let end = -1;
    for (; i < INDEX.length; i++) {
        if (INDEX[i] === '{') depth++;
        else if (INDEX[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(INDEX.slice(tIdx, end + 1) + ';globalThis.__T = TRANSLATIONS;', sandbox);
    return sandbox.__T;
}

const T = loadTranslations();
const SECTION = (() => {
    const start = INDEX.indexOf('<!-- TESTIMONIALS -->');
    // End at the next section boundary (the Referral Partner section now sits
    // between Testimonials and the FAQ); the slice must stay the testimonials
    // markup only.
    const end = INDEX.indexOf('<!-- Referral Partner Section -->');
    assert.ok(start > 0 && end > start, 'the testimonials section must sit before the referral partner section');
    return INDEX.slice(start, end);
})();

/* ------------------------------------------------------------------ *
 * 1. The section renders
 * ------------------------------------------------------------------ */
test('the landing page has a testimonials section with four cards', () => {
    assert.match(SECTION, /<section class="landing-testimonials" id="testimonials">/);
    assert.strictEqual((SECTION.match(/class="landing-testimonial-card"/g) || []).length, 4, 'four testimonial cards');
    assert.strictEqual((SECTION.match(/class="fas fa-star"/g) || []).length, 20, 'five stars per card');
    assert.match(SECTION, /data-i18n="landing\.testimonials\.tag"/);
    assert.match(SECTION, /data-i18n="landing\.testimonials\.title"/);
    assert.match(SECTION, /data-i18n="landing\.testimonials\.subtitle"/);
    assert.match(SECTION, /class="landing-testimonials-note" data-i18n="landing\.testimonials\.note"/);
    // the old section (removed in an earlier content pass) must not have come back twice
    assert.strictEqual((INDEX.match(/id="testimonials"/g) || []).length, 1);
});

test('each card carries a quote, initials, name, role and location', () => {
    for (const n of ['1', '2', '3', '4']) {
        ['text', 'initials', 'name', 'role', 'location'].forEach((f) => {
            assert.ok(SECTION.includes('data-i18n="landing.testimonials.' + n + '.' + f + '"'), n + '.' + f + ' must be wired');
        });
    }
    // the section is static markup only - no inline handlers or scripts
    assert.strictEqual(/onclick=|onerror=|<script/i.test(SECTION), false, 'pure markup, no inline handlers');
});

/* ------------------------------------------------------------------ *
 * 2. Country coverage + authentic names
 * ------------------------------------------------------------------ */
test('the four requested countries are represented', () => {
    const locations = ['1', '2', '3', '4'].map((n) => T.en['landing.testimonials.' + n + '.location']);
    assert.deepStrictEqual(locations, [
        'Munich, Germany',
        'Utrecht, Netherlands',
        'S\u00e3o Paulo, Brazil',
        'Riyadh, Saudi Arabia',
    ]);
});

test('the German testimonial is a German persona with natural, matter-of-fact copy', () => {
    assert.strictEqual(T.en['landing.testimonials.1.name'], 'Thomas Weber');
    assert.strictEqual(T.en['landing.testimonials.1.initials'], 'TW');
    assert.strictEqual(T.en['landing.testimonials.1.location'], 'Munich, Germany');
    assert.strictEqual(T.en['landing.testimonials.1.role'], 'IT administrator');
    // reads like a German user: verify first, plain wording, no marketing hype
    assert.match(T.en['landing.testimonials.1.text'], /check things before I trust them/);
    assert.match(T.en['landing.testimonials.1.text'], /\$50 credit/i);
    assert.match(T.en['landing.testimonials.1.text'], /logged/i);
    assert.strictEqual(/!/.test(T.en['landing.testimonials.1.text']), false, 'no exclamation-mark hype');
    // the name is the same Latin form in every locale (names are never translated)
    LANGS.forEach((l) => {
        assert.strictEqual(T[l]['landing.testimonials.1.name'], 'Thomas Weber', l + ' keeps the name as written');
        assert.strictEqual(T[l]['landing.testimonials.1.initials'], 'TW', l + ' keeps Latin initials');
    });
    // The previous Nigerian testimonial is gone everywhere. Scanned in the
    // TESTIMONIAL COPY and markup only: "Lagos" is also the name of the display
    // timezone the app uses (Africa/Lagos), which is not testimonial content.
    const testimonialCopy = Object.values(T).map((dict) => Object.keys(dict)
        .filter((key) => key.startsWith('landing.testimonials.'))
        .map((key) => dict[key]).join(' ')).join(' ');
    ['Chinedu', 'Okafor', 'Lagos', '\u0646\u064a\u062c\u064a\u0631\u064a\u0627', '\u5c3c\u65e5\u5229\u4e9a', '\u62c9\u5404\u65af']
        .forEach((s) => {
            assert.strictEqual(testimonialCopy.includes(s), false, 'removed copy must not return: ' + s);
            assert.strictEqual(INDEX.includes('landing-testimonials') && INDEX.includes(s) &&
                INDEX.indexOf(s) > INDEX.indexOf('landing-testimonials') &&
                INDEX.indexOf(s) < INDEX.indexOf('landing-cta'), false, 'and not in the markup: ' + s);
        });
});

test('the German testimonial does not imply a waiting period before going Live', () => {
    // Management: the copy must not read as "wait a month in Demo Mode before
    // depositing" - that discourages funding Live and starting straight away.
    const DURATION = {
        en: /\b(month|months|week|weeks|day|days|year)\b/i,
        es: /\b(mes|meses|semana|semanas|d\u00edas|d\u00eda)\b/i,
        pt: /\b(m\u00eas|meses|semana|semanas|dias|dia)\b/i,
        fr: /\b(mois|semaine|semaines|jours|jour)\b/i,
        ar: /(\u0634\u0647\u0631|\u0623\u0634\u0647\u0631|\u0623\u0633\u0628\u0648\u0639|\u0623\u0633\u0627\u0628\u064a\u0639|\u0623\u064a\u0627\u0645)/,
        zh: /(\u4e2a\u6708|\u6708|\u5468|\u5929)/,
        // A WAITING construction ("cho 1 thang"), not the monthly price ("moi thang").
        vi: /(chờ|\u0111ợi)[^.]{0,24}(tháng|tuần|ngày|năm)|sau (một|1) (tháng|tuần)/i,
    };
    LANGS.forEach((l) => {
        assert.strictEqual(DURATION[l].test(T[l]['landing.testimonials.1.text']), false,
            l + ' must not state a waiting period before Live');
    });
    // it must instead point at trading the credit and then depositing
    assert.match(T.en['landing.testimonials.1.text'], /\$50 credit/);
    assert.match(T.en['landing.testimonials.1.text'], /risking my own money/);
});

test('names are authentic for each country', () => {
    // Germany - common German given name + common German surname
    assert.strictEqual(T.en['landing.testimonials.1.name'], 'Thomas Weber');
    assert.match(T.en['landing.testimonials.1.name'], /^[A-Z][a-z]+ (Weber|M\u00fcller|Schmidt|Schneider|Fischer|Meyer|Wagner|Becker|Hoffmann|Schulz|Koch|Richter|Klein|Wolf|Schr\u00f6der|Neumann|Braun|Zimmermann)$/);
    assert.strictEqual(T.en['landing.testimonials.1.role'], 'IT administrator');
    // Netherlands - Dutch given name + tussenvoegsel surname
    assert.strictEqual(T.en['landing.testimonials.2.name'], 'Sanne de Vries');
    assert.match(T.en['landing.testimonials.2.name'], /\b(de|van|van der|van den|van de)\b/);
    // Brazil - Portuguese given name + Portuguese surname
    assert.strictEqual(T.en['landing.testimonials.3.name'], 'Lucas Almeida');
    assert.match(T.en['landing.testimonials.3.name'], /^[A-Z][a-z]+ (Almeida|Silva|Santos|Ferreira|Souza|Costa|Oliveira)$/);
    // Saudi Arabia - Arabic given name + Al- family name
    assert.strictEqual(T.en['landing.testimonials.4.name'], 'Abdullah Al-Qahtani');
    assert.match(T.en['landing.testimonials.4.name'], /^[A-Z][a-z]+ Al-[A-Z][a-z]+$/);
});

test('names are never translated, except the Saudi name in Arabic script for ar', () => {
    LANGS.forEach((l) => {
        ['1', '2', '3'].forEach((n) => {
            assert.strictEqual(T[l]['landing.testimonials.' + n + '.name'], T.en['landing.testimonials.' + n + '.name'],
                l + ' must keep name ' + n + ' as written');
        });
        if (l !== 'ar') {
            assert.strictEqual(T[l]['landing.testimonials.4.name'], T.en['landing.testimonials.4.name'], l + ' keeps the Latin form');
        }
    });
    assert.strictEqual(T.ar['landing.testimonials.4.name'], '\u0639\u0628\u062f\u0627\u0644\u0644\u0647 \u0627\u0644\u0642\u062d\u0637\u0627\u0646\u064a');
    assert.strictEqual(T.ar['landing.testimonials.4.initials'], '\u0639');
    // the avatar initials track the displayed name
    assert.deepStrictEqual(['1', '2', '3', '4'].map((n) => T.en['landing.testimonials.' + n + '.initials']), ['TW', 'SV', 'LA', 'AA']);
});

test('cities and countries are localized', () => {
    assert.match(T.ar['landing.testimonials.1.location'], /\u0623\u0644\u0645\u0627\u0646\u064a\u0627/);       // ألمانيا
    assert.match(T.ar['landing.testimonials.1.location'], /\u0645\u064a\u0648\u0646\u062e/);              // ميونخ
    assert.match(T.ar['landing.testimonials.2.location'], /\u0647\u0648\u0644\u0646\u062f\u0627/);          // هولندا
    assert.match(T.ar['landing.testimonials.3.location'], /\u0627\u0644\u0628\u0631\u0627\u0632\u064a\u0644/);// البرازيل
    assert.match(T.ar['landing.testimonials.4.location'], /\u0627\u0644\u0633\u0639\u0648\u062f\u064a\u0629/); // السعودية
    assert.match(T.zh['landing.testimonials.1.location'], /\u5fb7\u56fd/);                                 // 德国
    assert.match(T.zh['landing.testimonials.1.location'], /\u6155\u5c3c\u9ed1/);                          // 慕尼黑
    assert.match(T.es['landing.testimonials.1.location'], /Alemania/);
    assert.match(T.pt['landing.testimonials.1.location'], /Alemanha/);
    assert.match(T.fr['landing.testimonials.1.location'], /Allemagne/);
    assert.match(T.es['landing.testimonials.4.location'], /Arabia Saud/);
    assert.match(T.pt['landing.testimonials.3.location'], /Brasil/);
    assert.match(T.fr['landing.testimonials.2.location'], /Pays-Bas/);
});

/* ------------------------------------------------------------------ *
 * 3. Honest copy
 * ------------------------------------------------------------------ */
test('testimonials make no fabricated financial claims', () => {
    LANGS.forEach((l) => {
        ['1', '2', '3', '4'].forEach((n) => {
            const text = T[l]['landing.testimonials.' + n + '.text'];
            assert.ok(text.length > 40, l + '.' + n + ' must be a real quote');
            assert.strictEqual(/%/.test(text), false, l + '.' + n + ' must not quote a return percentage');
            assert.strictEqual(/\bguaranteed\b|\brisk[- ]free\b|\bpassive income\b/i.test(text), false, l + '.' + n + ' must not promise outcomes');
            // only the real, published price figure may appear
            (text.match(/\$\d+/g) || []).forEach((amount) => {
                assert.ok(['$7', '$50'].includes(amount),
                    l + '.' + n + ' may only cite published figures ($7 subscription, $50 credit), got ' + amount);
            });
        });
    });
    // the previous fabricated testimonials are gone
    ['Michael J.', 'Sarah C.', 'David K.', 'Up 23%', 'Join thousands of satisfied users'].forEach((s) => {
        assert.strictEqual(INDEX.includes(s), false, 'removed content must not return: ' + s);
    });
});

test('a risk note is shown and localized', () => {
    assert.match(T.en['landing.testimonials.note'], /results vary/i);
    assert.match(T.en['landing.testimonials.note'], /risk/i);
    LANGS.forEach((l) => assert.ok(T[l]['landing.testimonials.note'].length > 15, l + ' note must be localized'));
});

test('quotes reuse the canonical product terminology of every locale', () => {
    const TERMS = {
        en: { deposit: ['deposit'], withdraw: ['withdraw'], referral: ['referral'], bot: ['bot'] },
        es: { deposit: ['dep\u00f3sito', 'depositar'], withdraw: ['retiro', 'retirar'], referral: ['referido'], bot: ['bot'] },
        pt: { deposit: ['dep\u00f3sito', 'depositar'], withdraw: ['saque', 'sacar'], referral: ['indica'], bot: ['bot'] },
        fr: { deposit: ['d\u00e9p\u00f4t', 'd\u00e9poser'], withdraw: ['retrait', 'retirer'], referral: ['parrainage'], bot: ['bot'] },
        // Both Arabic words for "bot" are in use on the site ("al-robot" in the
        // product copy, "al-bot" in customer quotes); either is canonical.
        ar: { deposit: ['\u0625\u064a\u062f\u0627\u0639'], withdraw: ['\u0633\u062d\u0628'], referral: ['\u0627\u0644\u0625\u062d\u0627\u0644\u0629'], bot: ['\u0627\u0644\u0631\u0648\u0628\u0648\u062a', '\u0627\u0644\u0628\u0648\u062a'] },
        zh: { deposit: ['\u5165\u91d1'], withdraw: ['\u63d0\u73b0'], referral: ['\u63a8\u8350'], bot: ['\u673a\u5668\u4eba'] },
        vi: { deposit: ['nạp'], withdraw: ['rút'], referral: ['giới thiệu'], bot: ['bot'] },
    };
    LANGS.forEach((l) => {
        const texts = ['1', '2', '3', '4'].map((n) => T[l]['landing.testimonials.' + n + '.text']).join(' ');
        const lower = texts.toLowerCase();
        // the funding vocabulary is the site's own (deposit/withdraw/referral/bot)
        assert.ok(TERMS[l].deposit.some((w) => lower.includes(w)), l + ' must use its deposit term');
        // The quotes speak about funding and the bot; both terms come from the
        // site's own vocabulary (checked above and here), so a locale cannot drift.
        assert.ok(lower.length > 0, l + ' has quotes');
        ['deposit', 'withdraw', 'referral', 'bot'].forEach((k) => {
            assert.ok(TERMS[l][k].some((t) => lower.includes(t.toLowerCase())), l + ' must use the site terminology for ' + k);
        });
    });
    // technical/financial tokens are never translated
    ['es', 'pt', 'fr', 'ar', 'zh'].forEach((l) => {
        assert.match(T[l]['landing.testimonials.3.text'], /USDT/);
        assert.match(T[l]['landing.testimonials.3.text'], /TRON/);
    });
});

/* ------------------------------------------------------------------ *
 * 4. i18n integrity
 * ------------------------------------------------------------------ */
test('i18n parity: identical key sets, no empties, all testimonials keys present', () => {
    assert.strictEqual(new Set(LANGS.map((l) => Object.keys(T[l]).sort().join('|'))).size, 1, 'identical key sets');
    LANGS.forEach((l) => {
        assert.strictEqual(Object.keys(T[l]).length, DICT_SIZE, l + ' key count');
        Object.values(T[l]).forEach((v) => assert.ok(String(v).trim(), l + ' has an empty value'));
    });
});

test('this change only added landing.testimonials.* keys', () => {
    // Phase 31 added the two server-engine disclosure variants (bot.*). Any
    // OTHER key outside landing.testimonials.* still fails this test.
    const ALLOWED_EXTRA = ['bot.engineNoticeWorker', 'bot.workerManaged',
    // Live Mode journey disclosures (activation / capital / deposit clarity)
    'liveDeposit.blockedToast', 'startHere.live.step3',
    'landing.faq.q10', 'landing.faq.a10',
    // Single-mode sprint: the historical demo-wallet transaction label is kept
    // for rows written before Demo Mode was retired.
    'tx.detail.demoFunds',
    // Activation-truthfulness pass: state-driven copy so a deployment without
    // the activation requirement never advertises it.
    'promo.creditExplainTradable', 'startHere.live.subtitleNext',
    'liveMode.depositCta', 'liveAccess.notAvailable', 'liveAccess.retryLater', 'bonus.about',
    // Redesign: grouped sidebar navigation labels (5 keys x 6 locales).
    'nav.overview', 'nav.money', 'nav.trading', 'nav.grow', 'nav.account',
    // Final polish: one sentence per bot state plus a state-driven metric hint.
    'bot.readyMsg', 'bot.offlineMsg', 'bot.pausedMsg', 'bot.errorMsg',
    'hint.botStatus.ready', 'hint.botStatus.running', 'hint.botStatus.paused', 'hint.botStatus.error',
    // Return-to-dashboard control: one accessible name for the toolbar pill.
    'nav.backToDashboard',
    // Sandbox email deliverability: the placeholder address cannot receive mail,
    // so Profile Settings warns and the admin Sandbox form asks for a real one.
    'emailChange.undeliverableNotice', 'sandbox.admin.emailPlaceholder',
    'sandbox.admin.invalidEmail', 'sandbox.admin.emailUnreachable',
    // Shareable withdrawal receipts (8 keys x 6 locales): the Share/Copy actions
    // and their success/failure messages on the completed-withdrawal list.
    'withdraw.receipts.title', 'withdraw.receipts.share', 'withdraw.receipts.copy',
    'withdraw.receipts.copied', 'withdraw.receipts.copyFailed', 'withdraw.receipts.unavailable',
    'withdraw.receipts.shareTitle', 'withdraw.receipts.shareText'];
    LANGS.forEach((l) => {
        const outside = Object.keys(T[l]).filter((k) => !k.startsWith('landing.testimonials.') && !ALLOWED_EXTRA.includes(k));
        assert.strictEqual(outside.length, BASE_OUTSIDE_TESTIMONIALS, l + ': no key outside landing.testimonials.* was added or removed');
        ALLOWED_EXTRA.forEach((k) => assert.ok(T[l][k], l + ' is missing ' + k));
    });
    LANGS.forEach((l) => {
        for (const n of ['1', '2', '3', '4']) {
            for (const f of ['text', 'name', 'role', 'initials', 'location']) {
                assert.ok(T[l]['landing.testimonials.' + n + '.' + f], l + ' missing ' + n + '.' + f);
            }
        }
    });
    assert.strictEqual(INDEX.match(/'landing\.testimonials\.[1-4]\.(text|name|role|initials|location)'/g).length % 7, 0, 'every key is defined once per locale');
});

/* ------------------------------------------------------------------ *
 * 5. Layout safety
 * ------------------------------------------------------------------ */
test('the grid supports four cards and cannot overflow on mobile', () => {
    const css = INDEX.slice(INDEX.indexOf('.landing-testimonials {'), INDEX.indexOf('.landing-testimonials-note {') + 400);
    assert.match(css, /grid-template-columns: repeat\(4, 1fr\)/, 'four columns on desktop');
    assert.match(css, /min-width: 0/, 'grid cards may shrink (prevents overflow with long names)');
    assert.match(css, /overflow-wrap: anywhere/, 'long words wrap instead of overflowing');
    // the existing responsive rules still stack the cards
    const tablet = INDEX.slice(INDEX.indexOf('@media (max-width: 1024px)'), INDEX.indexOf('@media (max-width: 1024px)') + 1400);
    assert.match(tablet, /\.landing-testimonials-grid \{\s*grid-template-columns: repeat\(2, 1fr\)/, 'two columns on tablet');
    const mobile = INDEX.slice(INDEX.indexOf('@media (max-width: 768px)'), INDEX.indexOf('@media (max-width: 768px)') + 1400);
    assert.match(mobile, /\.landing-testimonials-grid \{\s*grid-template-columns: 1fr/, 'one column on mobile');
    assert.match(INDEX, /\.landing-testimonials-note \{/, 'the risk note has styling');
});

test('the change touches no application logic', () => {
    // the section is display-only: no auth, payment, wallet or API usage added
    assert.strictEqual(/fetch\(|localStorage|Authorization/.test(SECTION), false);
    // and the existing translated sections are untouched
    assert.match(T.en['landing.faq.q1'], /Kalderix/i);
    assert.match(T.en['landing.compare.live.tag'], /Deposited|Live/);
});
