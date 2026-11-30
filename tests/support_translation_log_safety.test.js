'use strict';

/**
 * Log safety for the two SERVICE-LEVEL translation catches, and idempotency
 * before translation.
 *
 * The translator itself was hardened earlier (see
 * tests/support_translation_error_logging.test.js). Two callers wrapped it in
 * their own try/catch and logged `error.message` if it ever threw:
 *
 *   services/SupportInboxBridge.js  -> customer message -> English (operator notice)
 *   services/NativeSupport.js       -> agent reply      -> customer language
 *
 * A provider-backed collaborator can echo the request in its error, so those two
 * lines could write a customer's message - including a password, an API key or a
 * private key - into the log. Both now log a fixed reason code (and, in the
 * bridge, a whitelisted error NAME) instead.
 *
 * Every test here drives the REAL service with a THROWING collaborator, so the
 * catch is genuinely executed - a source-only assertion would prove nothing.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { createSupportInboxBridge } = require('../services/SupportInboxBridge');
const NativeSupport = require('../services/NativeSupport');

const ROOT = path.join(__dirname, '..');
const BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'services', 'SupportInboxBridge.js'), 'utf8');
const NATIVE_SRC = fs.readFileSync(path.join(ROOT, 'services', 'NativeSupport.js'), 'utf8');

// Fake credential shapes used only to detect a leak. None is a real secret.
const FAKE = {
    password: 'password: Hunter2xyz',
    apiKey: 'sk_live_51H8xQ2abcdefghijklmnop',
    privateKey: '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
};
const ALL_FAKE = [FAKE.password, FAKE.apiKey, FAKE.privateKey];

function assertNoFakeSecret(text, where) {
    ALL_FAKE.forEach((value) => {
        assert.strictEqual(String(text).indexOf(value), -1, where + ' must not contain ' + value.slice(0, 10) + '...');
    });
}

// Minimal in-memory PostgREST shape: enough for the reply path this file walks.
function makeDb(seed) {
    const tables = { support_conversations: [], support_messages: [], support_actions: [] };
    Object.keys(seed || {}).forEach((t) => { tables[t] = (seed[t] || []).map((r) => Object.assign({}, r)); });
    const seq = { support_messages: 1000, support_actions: 5000, support_conversations: 100 };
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

const CONVERSATION = {
    id: 12, user_id: 7, category: 'deposit', language: 'vi', status: 'open',
    ai_paused: false, assigned_admin_id: null, unread_for_admin: 0, unread_for_customer: 0,
    created_at: '2026-11-30T07:00:00Z'
};

function makeService(opts) {
    const o = opts || {};
    const db = makeDb({ support_conversations: [CONVERSATION] });
    const logs = [];
    let notified = 0;
    const service = NativeSupport.createNativeSupportService({
        supabase: db,
        translateReply: o.translateReply,
        notify: async () => { notified += 1; },
        logger: { warn: (m) => logs.push(String(m)), info() {} }
    });
    return { service, db, logs, notified: () => notified };
}

// ---------------------------------------------------------------------------
// 1-2. In-app support: customer message -> English (SupportInboxBridge)
// ---------------------------------------------------------------------------

function makeBridge(throwingTranslator, lookupCustomer) {
    const sent = [];
    const logs = [];
    const bridge = createSupportInboxBridge({
        getService: () => null,
        transport: { async sendMessage(chatId, text) { sent.push(text); return { message_id: 901 }; } },
        config: { adminIds: ['42'], supportChatId: null },
        lookupCustomer: lookupCustomer
            || (async () => ({ id: 7, name: 'Nguyen Van A', email: 'a@example.com' })),
        translate: throwingTranslator,
        logger: { warn: (m) => logs.push(String(m)), info() {} },
        now: () => new Date('2026-11-30T10:00:00Z')
    });
    return { bridge, sent, logs };
}

test('1. a throwing translator never puts the customer message or a credential into the bridge log', async () => {
    const body = 'toi da gui 50 USDT nhung so du chua duoc cong';
    const { bridge, sent, logs } = makeBridge({
        async toEnglish() {
            throw new Error('provider rejected: ' + ALL_FAKE.join(' | ') + ' <- ' + body);
        }
    });

    const out = await bridge.notifyConversation(
        CONVERSATION,
        { id: 77, body: body, created_at: '2026-11-30T10:00:00Z' }
    );

    // The notification is still delivered, with the original verbatim.
    assert.strictEqual(out.sent, true, 'the operator is still alerted');
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].indexOf(body) !== -1, 'the ORIGINAL message reaches the operator');
    assert.ok(sent[0].indexOf('English translation: unavailable') !== -1, 'and is labelled untranslated');

    // Nothing sensitive in the log, and the reason is still diagnosable.
    assert.strictEqual(logs.length, 1);
    assertNoFakeSecret(logs[0], 'the bridge log line');
    assert.strictEqual(logs[0].indexOf(body), -1, 'the message text is not logged either');
    assert.match(logs[0], /translation failed \(reason=error, name=Error\)/);

    // Telemetry counts it, without content.
    const stats = bridge.describe().translation;
    assert.strictEqual(stats.failed, 1);
    assert.strictEqual(stats.lastTranslationReason, 'error');
    assertNoFakeSecret(JSON.stringify(stats), 'the telemetry');
});

test('2. a hostile error NAME cannot inject text into the bridge log', async () => {
    const { bridge, logs } = makeBridge({
        async toEnglish() {
            const error = new Error('boom');
            error.name = 'password: Hunter2xyz';
            throw error;
        }
    });
    await bridge.notifyConversation(CONVERSATION, { id: 78, body: 'hola', created_at: '2026-11-30T10:00:00Z' });
    assert.strictEqual(logs.length, 1);
    assert.match(logs[0], /name=Error\)/, 'an unknown name is replaced by a fixed one');
    assertNoFakeSecret(logs[0], 'the bridge log line');
});

// ---------------------------------------------------------------------------
// 3. Agent reply: English -> customer language (NativeSupport)
// ---------------------------------------------------------------------------

test('3. a throwing reply translator never logs the message or a credential, and the reply is still delivered', async () => {
    const reply = 'We are checking your deposit.';
    const ctx = makeService({
        translateReply: async (text) => {
            throw new Error('translator failed for "' + text + '" with ' + ALL_FAKE.join(' | '));
        }
    });

    const result = await ctx.service.sendChannelReply({
        conversationId: 12, body: reply, clientMessageId: 'tg:-100:1'
    });

    // Behaviour unchanged: the operator's English reply is delivered verbatim.
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.translated, false);
    assert.strictEqual(result.translationReason, 'error');
    const stored = ctx.db.tables.support_messages[0];
    assert.strictEqual(stored.body, reply, 'the customer receives the English text');
    assert.strictEqual(stored.via, 'telegram');
    assert.strictEqual(ctx.notified(), 1, 'the customer is still notified');

    // The log carries a fixed reason code and nothing else.
    assert.strictEqual(ctx.logs.length, 1);
    assert.match(ctx.logs[0], /\[native-support\] reply-translation-failed: reply translation failed \(reason=error\)/);
    assertNoFakeSecret(ctx.logs[0], 'the reply log line');
    assert.strictEqual(ctx.logs[0].indexOf(reply), -1, 'the reply text is not logged');

    // The audit row still records what happened, without the error text.
    const action = ctx.db.tables.support_actions[0];
    assert.strictEqual(action.detail.translated, false);
    assert.strictEqual(action.detail.translationReason, 'error');
    assertNoFakeSecret(JSON.stringify(action.detail), 'the audit detail');
});

// ---------------------------------------------------------------------------
// 4-5. Idempotency now runs BEFORE translation
// ---------------------------------------------------------------------------

test('4. a retried delivery is detected before translation, so the provider is not called twice', async () => {
    let calls = 0;
    const ctx = makeService({
        translateReply: async (text) => {
            calls += 1;
            return { ok: true, text: 'VI<' + text + '>', reason: null };
        }
    });

    const first = await ctx.service.sendChannelReply({
        conversationId: 12, body: 'We are checking your deposit.', clientMessageId: 'tg:-100:1'
    });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.translated, true, 'the first delivery is translated');
    assert.strictEqual(calls, 1);

    const second = await ctx.service.sendChannelReply({
        conversationId: 12, body: 'We are checking your deposit.', clientMessageId: 'tg:-100:1'
    });

    // The SAME response the post-insert duplicate path produced before this change.
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.duplicate, true);
    assert.strictEqual(second.conversationId, 12);
    assert.strictEqual(second.message.id, first.message.id, 'the original row is returned, not a new one');

    assert.strictEqual(calls, 1, 'the retry costs no provider call');
    assert.strictEqual(ctx.db.tables.support_messages.length, 1, 'still exactly one stored message');
    assert.strictEqual(ctx.db.tables.support_actions.length, 1, 'no second audit row');
    assert.strictEqual(ctx.notified(), 1, 'no second customer notification');
});

test('5. a message WITHOUT a clientMessageId is still translated and delivered', async () => {
    let calls = 0;
    const ctx = makeService({
        translateReply: async (text) => {
            calls += 1;
            return { ok: true, text: 'VI<' + text + '>', reason: null };
        }
    });
    const result = await ctx.service.sendAgentMessage({
        conversationId: 12, adminId: 3, body: 'We are checking your deposit.'
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.translated, true);
    assert.strictEqual(calls, 1);
    assert.strictEqual(ctx.db.tables.support_messages[0].body, 'VI<We are checking your deposit.>');
});

// ---------------------------------------------------------------------------
// 6. Structural pins: the raw message is gone from both catches
// ---------------------------------------------------------------------------

test('6. neither service catch concatenates a raw error message into its log', () => {
    assert.doesNotMatch(BRIDGE_SRC, /translation failed: ' \+ \(error && error\.message/);
    assert.match(BRIDGE_SRC, /translation failed \(reason=error, name=' \+ safeErrorName\(error\)/);
    assert.match(BRIDGE_SRC, /function safeErrorName\(error\)/);

    // Customer lookup: fixed reason code + whitelisted name, never the message.
    assert.doesNotMatch(BRIDGE_SRC, /customer lookup failed: ' \+ \(error && error\.message/);
    assert.match(BRIDGE_SRC, /customer lookup failed \(reason=error, name=' \+ safeErrorName\(error\)/);

    assert.doesNotMatch(NATIVE_SRC, /reply translation failed: ' \+ \(err && err\.message/);
    assert.match(NATIVE_SRC, /logOnce\('reply-translation-failed', 'reply translation failed \(reason=error\)'\)/);

    // Idempotency is probed before the translation call, not after it.
    const deliver = NATIVE_SRC.slice(NATIVE_SRC.indexOf('async function deliverAgentReply'));
    const probe = deliver.indexOf('findExistingMessage(conversation.id, input.clientMessageId)');
    const translate = deliver.indexOf('const localized = await localizeAgentReply(');
    assert.ok(probe !== -1 && translate !== -1 && probe < translate, 'the duplicate probe precedes translation');
    assert.match(NATIVE_SRC, /async function findExistingMessage\(conversationId, clientMessageId\)/);
});

// ---------------------------------------------------------------------------
// 7-8. Customer-lookup failure: same rule, same fallback
// ---------------------------------------------------------------------------

test('7. a failing customer lookup never leaks its error, and the notice still goes out', async () => {
    const body = 'toi can ho tro ve khoan nap tien';
    const { bridge, sent, logs } = makeBridge(
        { async toEnglish(text) { return { ok: true, text: 'EN<' + text + '>', reason: null }; } },
        async () => {
            const error = new Error('lookup failed: ' + ALL_FAKE.join(' | ') + ' for ' + body);
            error.name = 'password: Hunter2xyz';
            throw error;
        }
    );

    const out = await bridge.notifyConversation(
        CONVERSATION,
        { id: 80, body: body, created_at: '2026-11-30T11:00:00Z' }
    );

    // Behaviour unchanged: the operator is still alerted, with the fallback identity.
    assert.strictEqual(out.sent, true, 'the notification is still delivered');
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].indexOf('(no name)') !== -1, 'the name falls back');
    assert.ok(sent[0].indexOf('(no email)') !== -1, 'the e-mail falls back');
    assert.ok(sent[0].indexOf(body) !== -1, 'the customer message is still shown');
    assert.ok(sent[0].indexOf('English translation:') !== -1, 'translation is unaffected by the lookup failure');

    // Nothing sensitive logged; the hostile name is neutralised.
    assert.strictEqual(logs.length, 1);
    assert.strictEqual(logs[0], '[SupportBridge] customer lookup failed (reason=error, name=Error)');
    assertNoFakeSecret(logs[0], 'the customer-lookup log line');
    assert.strictEqual(logs[0].indexOf(body), -1, 'the customer message is not logged');
});

test('8. a normal lookup error is contained: no throw, fallback notice, no raw message in the log', async () => {
    const { bridge, sent, logs } = makeBridge(
        { async toEnglish(text) { return { ok: true, text: 'EN<' + text + '>', reason: null }; } },
        async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:5432'); }
    );

    const out = await bridge.notifyConversation(
        CONVERSATION,
        { id: 81, body: 'hola', created_at: '2026-11-30T11:00:00Z' }
    );

    assert.strictEqual(out.sent, true, 'a lookup failure never fails the notification');
    assert.ok(sent[0].indexOf('(no name)') !== -1);
    assert.strictEqual(logs.length, 1);
    assert.strictEqual(logs[0], '[SupportBridge] customer lookup failed (reason=error, name=Error)');
    assert.strictEqual(logs[0].indexOf('ECONNREFUSED'), -1, 'the raw error message is not logged');
    assert.strictEqual(logs[0].indexOf('10.0.0.5'), -1, 'nor any host/address it carried');
});
