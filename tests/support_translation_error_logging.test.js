'use strict';

/**
 * Provider-generated translation errors must never put customer text - or a
 * credential - into the application log.
 *
 * `translate()` used to log `error.message` verbatim. The HTTP client only scrubs
 * the API key, so a provider that echoes the request in its error (some do) would
 * have written the customer's message to the log. The log line now carries a
 * sanitised error NAME plus a redacted, length-capped detail produced from the
 * existing `SupportGuidelines.redactSecrets()`.
 *
 * Both translation channels run through this one module: the Telegram reply path
 * (`fromEnglish`) and the in-app operator notice (`toEnglish`).
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createSupportTranslator } = require('../services/support/SupportTranslator');
const NativeSupport = require('../services/NativeSupport');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'services', 'support', 'SupportTranslator.js'), 'utf8');

const CONTRACT = { ok: false, text: '', reason: 'provider-error' };

function translatorThrowing(makeError, logger) {
    const warns = [];
    const translator = createSupportTranslator({
        env: { SUPPORT_TRANSLATION_ENABLED: 'true', SUPPORT_TRANSLATION_PROVIDER: 'deepseek' },
        providerFactory: () => ({
            kind: 'http',
            available: true,
            async generate() { throw makeError(); }
        }),
        logger: logger === undefined ? { warn: (message) => warns.push(String(message)) } : logger
    });
    return { translator, warns };
}

// Minimal in-memory PostgREST shape for the one reply path exercised below.
function makeDb(seed) {
    const tables = { support_conversations: [], support_messages: [], support_actions: [] };
    Object.keys(seed || {}).forEach((t) => { tables[t] = (seed[t] || []).map((r) => Object.assign({}, r)); });
    const seq = { support_messages: 1000, support_actions: 5000 };
    function builder(table) {
        const state = { op: 'select', conds: [], limit: null, payload: null, single: false };
        const api = {
            select() { return api; },
            insert(rows) { state.op = 'insert'; state.payload = Array.isArray(rows) ? rows : [rows]; return api; },
            update(patch) { state.op = 'update'; state.payload = patch; return api; },
            eq(col, val) { state.conds.push([col, val]); return api; },
            is(col, val) { state.conds.push([col, val]); return api; },
            order() { return api; },
            limit(n) { state.limit = n; return api; },
            single() { state.single = true; return api; },
            maybeSingle() { state.single = true; return api; },
            then(resolve, reject) {
                try { resolve({ data: run(), error: null }); } catch (e) { reject(e); }
            }
        };
        function run() {
            const rows = tables[table];
            const match = (row) => state.conds.every(([c, v]) => row[c] === v);
            if (state.op === 'insert') {
                const created = state.payload.map((row) => {
                    const next = Object.assign({}, row);
                    next.id = next.id || (seq[table] = (seq[table] || 0) + 1);
                    rows.push(next);
                    return next;
                });
                return state.single ? created[0] : created;
            }
            if (state.op === 'update') {
                const hit = rows.filter(match);
                hit.forEach((row) => Object.assign(row, state.payload));
                return state.single ? hit[0] : hit;
            }
            let out = rows.filter(match);
            if (state.limit) out = out.slice(0, state.limit);
            return state.single ? out[0] : out;
        }
        return api;
    }
    return { from: builder, tables };
}

test('1. a password in a provider error never appears in the log', async () => {
    const { translator, warns } = translatorThrowing(() => {
        const error = new Error('Invalid request: text "password: Hunter2xyz" rejected');
        error.name = 'ProviderRequestError';
        return error;
    });
    const result = await translator.toEnglish('xin chao, toi can ho tro', 'vi');

    assert.deepStrictEqual(result, CONTRACT, 'the return contract is unchanged');
    assert.strictEqual(warns.length, 1);
    assert.ok(warns[0].indexOf('Hunter2xyz') === -1, 'the password must not be logged');
    assert.ok(warns[0].indexOf('[redacted]') !== -1, 'it is redacted in place');
    assert.ok(warns[0].indexOf('ProviderRequestError') !== -1, 'the sanitised name is kept');
    assert.ok(warns[0].indexOf('Invalid request') !== -1, 'the useful part of the diagnostic survives');
});

test('2. API-key and private-key shaped values are sanitised', async () => {
    const { translator, warns } = translatorThrowing(() => new Error(
        'auth failed for sk_live_51H8xQ2abcdefghijklmnop and 0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
    ));
    await translator.toEnglish('hola', 'es');
    const line = warns.join('\n');
    assert.ok(line.indexOf('sk_live_51H8xQ2') === -1, 'no api key');
    assert.ok(line.indexOf('0x4c0883a6') === -1, 'no private key');
    assert.ok(line.indexOf('[redacted]') !== -1);
});

test('3. a very long provider error is truncated', async () => {
    const { translator, warns } = translatorThrowing(() => new Error('x'.repeat(5000)));
    await translator.toEnglish('olá', 'pt');
    assert.strictEqual(warns.length, 1);
    const xs = (warns[0].match(/x/g) || []).length;
    assert.strictEqual(xs, 200, 'the detail is capped at 200 characters');
    assert.ok(warns[0].length < 300, 'the whole line stays small: ' + warns[0].length);
});

test('4. an ordinary diagnostic stays useful', async () => {
    const { translator, warns } = translatorThrowing(() => {
        const error = new Error('HTTP 401: authentication failed');
        error.name = 'ProviderRequestError';
        return error;
    });
    await translator.toEnglish('bonjour', 'fr');
    assert.strictEqual(warns[0], '[SupportTranslator] translation failed: ProviderRequestError: HTTP 401: authentication failed');
    assert.ok(warns[0].indexOf('[redacted]') === -1, 'nothing ordinary is redacted away');
});

test('5. a logging failure cannot interrupt the fallback', async () => {
    // A logger that throws on every call: the soft fallback must still be returned.
    const throwingLogger = { warn() { throw new Error('logger down'); }, log() { throw new Error('logger down'); } };
    const { translator } = translatorThrowing(() => new Error('boom'), throwingLogger);
    const result = await translator.toEnglish('xin chao', 'vi');
    assert.deepStrictEqual(result, CONTRACT, 'provider-error, not an exception');

    // And on a WARN-bearing success path (a withheld translation) the answer still
    // comes back as data rather than throwing out of the logger.
    const unsafe = createSupportTranslator({
        env: { SUPPORT_TRANSLATION_ENABLED: 'true', SUPPORT_TRANSLATION_PROVIDER: 'deepseek' },
        providerFactory: () => ({ kind: 'http', available: true, async generate() { return { text: 'Guaranteed profit, risk-free!' }; } }),
        logger: throwingLogger
    });
    const withheld = await unsafe.fromEnglish('We are checking your deposit.', 'vi');
    assert.strictEqual(withheld.ok, false);
    assert.strictEqual(withheld.reason, 'unsafe', 'the safety decision still comes back as data');
});

test('6. both channels keep their behaviour and their logs stay clean', async () => {
    const secret = 'so du cua toi bi thieu';
    const { translator, warns } = translatorThrowing(() => new Error('provider said: ' + secret));

    // In-app: customer message -> English for the operator notice.
    const toOperator = await translator.toEnglish(secret, 'vi');
    assert.deepStrictEqual(toOperator, CONTRACT);

    // Telegram: operator reply -> the customer's language.
    const toCustomer = await translator.fromEnglish('We are checking your deposit.', 'vi');
    assert.deepStrictEqual(toCustomer, CONTRACT);

    assert.ok(warns.join('\n').indexOf(secret) === -1, 'neither channel logs the message');

    // The REAL in-app service still delivers the operator's English text when the
    // provider fails - behaviour is unchanged, only the log line changed.
    const db = makeDb({
        support_conversations: [{
            id: 12, user_id: 7, category: 'deposit', language: 'vi', status: 'open',
            ai_paused: false, assigned_admin_id: null, unread_for_admin: 0, unread_for_customer: 0,
            created_at: '2026-11-30T07:00:00Z'
        }]
    });
    const service = NativeSupport.createNativeSupportService({
        supabase: db,
        translateReply: (text, language) => translator.fromEnglish(text, language),
        logger: { warn() {}, info() {} }
    });
    const reply = await service.sendChannelReply({ conversationId: 12, body: 'We are checking your deposit.', clientMessageId: 'tg:-100:77' });
    assert.strictEqual(reply.ok, true);
    assert.strictEqual(reply.translated, false);
    assert.strictEqual(reply.translationReason, 'provider-error');
    const stored = db.tables.support_messages.filter((m) => m.conversation_id === 12)[0];
    assert.strictEqual(stored.body, 'We are checking your deposit.', 'the operator text is delivered unchanged');
    assert.strictEqual(stored.via, 'telegram');
});

test('7. the raw provider message is never concatenated into a log line', () => {
    // Structural pins: the sanitiser is the only way provider errors reach the log.
    assert.match(SRC, /function describeError\(error, sourceText\)/);
    assert.match(SRC, /SupportGuidelines\.redactSecrets\(String\(rawMessage\)\)/);
    assert.match(SRC, /\.slice\(0, MAX_ERROR_DETAIL\)/);
    assert.strictEqual(SRC.match(/\+ describeError\(error, /g).length, 2, 'both provider-error sites use it');
    assert.match(SRC, /function scrubEcho\(detail, sourceText\)/, 'an echoed request is removed too');
    assert.doesNotMatch(SRC, /warn\([^)]*error\.message/, 'no warn call concatenates error.message');
    assert.doesNotMatch(SRC, /warn\([^)]*error && error\.message/, 'not even the old guarded form');
});
