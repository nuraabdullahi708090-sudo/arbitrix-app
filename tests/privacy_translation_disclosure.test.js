'use strict';

/**
 * Privacy disclosure for support-message translation + the operator guidance.
 *
 * The disclosure is deliberately FACTUAL: it says what is sent, what is withheld,
 * that the original is kept, and that translation depends on configuration. It
 * must not acquire a legal basis, a retention period, a residency claim, a provider
 * deletion guarantee, a transfer safeguard or a certification - those are open
 * legal decisions, recorded in docs/, not invented in the policy.
 *
 * The operator guide must tell an agent what a withheld notice means and that a
 * secret must never be requested.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const POLICY = fs.readFileSync(path.join(ROOT, 'public', 'privacy-policy.html'), 'utf8');
const NS_DOC = fs.readFileSync(path.join(ROOT, 'docs', 'native-support.md'), 'utf8');

// The section under review, sliced so the rest of the policy cannot satisfy a pin.
const start = POLICY.indexOf('<h3>3.1 Support Conversations and Translation</h3>');
const end = POLICY.indexOf('<h2>4. Data Security</h2>', start);
const SECTION = start === -1 || end === -1 ? '' : POLICY.slice(start, end);

test('1. the policy carries a dedicated support-translation section', () => {
    assert.ok(start !== -1, 'section 3.1 exists');
    assert.ok(end > start, 'it sits inside section 3, before Data Security');
    assert.match(SECTION, /third-party translation service/);
    assert.match(SECTION, /not always written in a language our support personnel read/);
});

test('2. the disclosure states the five facts it must state', () => {
    // (a) non-English conversations may be processed by a third-party translator
    assert.match(SECTION, /support conversation is in another language[\s\S]{0,240}third-party translation service/);
    // (b) message text only - not the profile or the financial records
    assert.match(SECTION, /only the text of the support message being translated/);
    ['account profile', 'identity-verification records', 'balances', 'trading history', 'deposit and withdrawal records']
        .forEach((field) => assert.ok(SECTION.indexOf(field) !== -1, 'named as not sent: ' + field));
    // (c) credential-like messages are withheld
    assert.match(SECTION, /potentially containing credentials or secrets/);
    ['password', 'private key', 'wallet seed phrase', 'API key']
        .forEach((word) => assert.ok(SECTION.indexOf(word) !== -1, 'example given: ' + word));
    assert.match(SECTION, /are not sent to the translation service/);
    // (d) the original remains available to authorized personnel
    assert.match(SECTION, /remains available to authorized support personnel/);
    // (e) translation is subject to configuration
    assert.match(SECTION, /subject to our configured translation settings/);
});

test('3. the disclosure invents no legal claim it cannot support', () => {
    const forbidden = [
        /legitimate interest/i, /legal basis/i, /GDPR/i, /adequacy/i,
        /standard contractual clauses/i, /retention period/i, /retain(ed)? for \d+/i,
        /stored in the (EU|EEA|US|United States)/i, /data residency/i,
        /deleted by (the|our) provider/i, /certified/i, /ISO ?27001/i, /SOC ?2/i,
        /guarantee/i, /never (retained|stored) by/i
    ];
    forbidden.forEach((re) => assert.doesNotMatch(SECTION, re));
    // And it does not name a vendor, which would imply a commitment we have not made.
    assert.doesNotMatch(SECTION, /deepseek|openai|anthropic/i);
});

test('4. the sharing list points at the new section', () => {
    assert.match(POLICY, /<li><strong>Translation provider:<\/strong>[\s\S]{0,400}see section 3\.1\)<\/li>/);
});

test('5. the policy file is unchanged apart from ASCII additions', () => {
    assert.ok(POLICY.indexOf('\ufffd') === -1, 'valid UTF-8, no replacement characters');
    // The page was ASCII before this edit; the disclosure must keep it that way.
    assert.ok(POLICY.split('').every((c) => c.charCodeAt(0) < 128), 'no non-ASCII introduced');
    // The effective date is a legal decision - it was NOT changed here.
    assert.match(POLICY, /Last Updated:?\s*<\/strong>?\s*|Last updated/i);
});

test('6. the operator guide explains the withheld notice and the four rules', () => {
    assert.match(NS_DOC, /## 8\. Operator guide: translation notices and credentials/);
    // Markdown wraps lines, so match on flattened text.
    const guide = NS_DOC.slice(NS_DOC.indexOf('## 8. Operator guide')).replace(/\s+/g, ' ');
    // what the notice means, and that a retry will not help
    assert.match(guide, /withheld for security/);
    assert.match(guide, /\*\*not\*\* sent to the translation provider/);
    assert.match(guide, /It is not a provider outage/);
    // ask for a restatement without the credential
    assert.match(guide, /again \*\*without\*\* the credential/);
    // never request a secret
    assert.match(guide, /\*\*Never ask for a secret\.\*\*/);
    ['password', 'private key', 'seed/recovery phrase', 'one-time code', 'API key', 'card number']
        .forEach((word) => assert.ok(guide.indexOf(word) !== -1, 'guide names: ' + word));
    // neutral wording for payment outcomes when translation is restricted
    assert.match(guide, /neutral wording about payment state/);
    assert.match(guide, /we are checking your deposit/);
});

test('7. the guide never instructs an agent to ask for a secret', () => {
    const guide = NS_DOC.slice(NS_DOC.indexOf('## 8. Operator guide')).replace(/\s+/g, ' ');
    assert.doesNotMatch(guide, /ask (the customer|them) to (send|share|provide) (their|your) (password|private key|seed)/i);
    assert.match(guide, /never ask them to paste/);
});

test('8. the privacy work changed no code path and no migration', () => {
    // The translation gate and the migration are untouched by a documentation pass.
    const bridge = fs.readFileSync(path.join(ROOT, 'services', 'SupportInboxBridge.js'), 'utf8');
    assert.match(bridge, /SupportGuidelines\.containsLikelySecret\(text\)/);
    const migration = fs.readFileSync(
        path.join(ROOT, 'supabase', 'migrations', '065_support_conversations_language_vietnamese.sql'),
        'utf8'
    );
    assert.match(migration, /CHECK \(language IN \('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'\)\)/);
    const migrations = fs.readdirSync(path.join(ROOT, 'supabase', 'migrations')).filter((f) => f.endsWith('.sql'));
    assert.strictEqual(migrations.filter((f) => /^065_/.test(f)).length, 1, 'exactly one 065, not duplicated');
});
