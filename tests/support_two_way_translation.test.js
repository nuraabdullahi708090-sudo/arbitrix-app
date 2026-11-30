'use strict';

/**
 * Two-way translation in the NATIVE (in-app) support channel.
 *
 * Before this change the in-app bridge carried no translator at all: a Vietnamese
 * customer's message reached the Telegram operator verbatim, and the operator's
 * English /kxreply reached the customer verbatim. The translator only existed on
 * the Telegram-customer path, which is why a production `/kxreply` produced
 * `lastAction=kxreply` with no translation activity anywhere in the trace.
 *
 * These tests run the REAL services/SupportInboxBridge.js, the REAL
 * services/NativeSupport.js and the REAL notification formatter; only the DATABASE
 * (an in-memory PostgREST-shaped client) and the TRANSLATOR (a deterministic double
 * standing in for the injected SupportTranslator) are simulated. The translator
 * double is never a second implementation of the rules - it only returns text.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const NS = require('../services/NativeSupport');
const { createSupportInboxBridge, formatCustomerNotification } = require('../services/SupportInboxBridge');

const ROOT = path.join(__dirname, '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'services', 'SupportInboxBridge.js'), 'utf8');
const SERVICE_SRC = fs.readFileSync(path.join(ROOT, 'services', 'NativeSupport.js'), 'utf8');

// A neutral status update: it asserts no payment outcome, so the language-aware
// safety denylist is not what these tests are measuring (case 20 measures fidelity).
const EN_REPLY = 'Thanks for reporting this. We are checking your 50 USDT ($50) deposit under transaction 0xabc123def456. Details: https://arbitrix.pro/deposit-tutorials';
const VI_REPLY = 'Cam on ban da bao cao. Chung toi dang kiem tra khoan nap 50 USDT ($50) cua ban voi ma giao dich 0xabc123def456. Chi tiet: https://arbitrix.pro/deposit-tutorials';

// ------------------------------------------------------------- fake PostgREST
// Models only the statements deliverAgentReply issues: read a conversation, insert
// a message (with the unique client_message_id), patch the conversation, append an
// audit row. Anything else would be an unused fake.
function makeDb(seed) {
    const tables = {
        support_conversations: [],
        support_messages: [],
        support_actions: []
    };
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
        function match(row) { return state.conds.every(([col, val]) => row[col] === val); }
        function run() {
            const rows = tables[table];
            if (state.op === 'insert') {
                const created = state.payload.map((row) => {
                    const next = Object.assign({}, row);
                    next.id = next.id || (seq[table] = (seq[table] || 0) + 1);
                    if (table === 'support_messages' && next.client_message_id
                        && rows.some((r) => r.conversation_id === next.conversation_id
                            && r.client_message_id === next.client_message_id)) {
                        const err = new Error('duplicate key value violates unique constraint');
                        err.code = '23505';
                        throw err;
                    }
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

    return { from: builder, tables: tables };
}

const conversationRow = (over) => Object.assign({
    id: 12,
    user_id: 7,
    category: 'deposit',
    language: 'vi',
    status: 'open',
    ai_paused: false,
    assigned_admin_id: null,
    unread_for_admin: 0,
    unread_for_customer: 0,
    created_at: '2026-11-30T07:00:00Z'
}, over || {});

// ---------------------------------------------------------- translator double
// Stands in for the injected SupportTranslator. Records the calls so a test can
// prove translation is NOT attempted for English and IS attempted once per reply.
function makeTranslator(behaviour) {
    const b = behaviour || {};
    const calls = [];
    return {
        calls,
        async toEnglish(text, language) {
            calls.push({ direction: 'to-english', text, language });
            if (b.toEnglish) return b.toEnglish(text, language);
            return { ok: true, text: 'EN<' + text + '>', reason: null };
        },
        async fromEnglish(text, language) {
            calls.push({ direction: 'from-english', text, language });
            if (b.fromEnglish) return b.fromEnglish(text, language);
            return { ok: true, text: 'TX<' + text + '>', reason: null };
        },
        describe() { return { provider: 'double' }; },
        isAvailable() { return true; }
    };
}

function makeService(opts) {
    const o = opts || {};
    const db = o.db || makeDb({ support_conversations: [conversationRow(o.conversation)] });
    const service = NS.createNativeSupportService({
        supabase: db,
        translateReply: o.translateReply,
        logger: { warn() {}, info() {} },
        now: () => new Date('2026-11-30T08:00:00Z')
    });
    return { service, db };
}

// ---------------------------------------------------------------- 1. notice

test('1. a Vietnamese customer message reaches the operator WITH the English translation and the original', async () => {
    const translator = makeTranslator({
        toEnglish: () => ({ ok: true, text: 'I sent 50 USDT but my balance has not been credited. Transaction ID: 0xabc123', reason: null })
    });
    const sent = [];
    const bridge = createSupportInboxBridge({
        getService: () => null,
        transport: { async sendMessage(chatId, text) { sent.push({ chatId, text }); return { message_id: 900 + sent.length }; } },
        config: { adminIds: ['42'], supportChatId: null },
        lookupCustomer: async () => ({ id: 7, name: 'Nguyen Van A', email: 'a@example.com' }),
        translate: translator,
        logger: { warn() {}, info() {} },
        now: () => new Date('2026-11-30T08:00:00Z')
    });

    const out = await bridge.notifyConversation(
        conversationRow({ language: 'vi' }),
        { id: 900, body: 'Toi da gui 50 USDT nhung so du chua duoc cong. Ma giao dich: 0xabc123', created_at: '2026-11-30T08:00:00Z' }
    );

    assert.strictEqual(out.sent, true);
    assert.strictEqual(sent.length, 1);
    const notice = sent[0].text;
    // Original first, labelled, verbatim (amount + hash intact).
    assert.match(notice, /Original message \(Vietnamese\):/);
    assert.match(notice, /Toi da gui 50 USDT nhung so du chua duoc cong\. Ma giao dich: 0xabc123/);
    // Then the English rendering, labelled.
    assert.match(notice, /English translation:/);
    assert.match(notice, /I sent 50 USDT but my balance has not been credited\. Transaction ID: 0xabc123/);
    // The English text appears AFTER the original, never instead of it.
    assert.ok(notice.indexOf('Toi da gui') < notice.indexOf('I sent 50 USDT'));
    // Translation was attempted exactly once, in the right direction.
    assert.deepStrictEqual(translator.calls.map((c) => c.direction), ['to-english']);
    assert.strictEqual(translator.calls[0].language, 'vi');
});

test('2. an ENGLISH customer message is untouched: no translation, no extra lines, no provider call', async () => {
    const translator = makeTranslator();
    const sent = [];
    const bridge = createSupportInboxBridge({
        getService: () => null,
        transport: { async sendMessage(chatId, text) { sent.push({ chatId, text }); return { message_id: 1 }; } },
        config: { adminIds: ['42'], supportChatId: null },
        lookupCustomer: async () => ({ id: 7, name: 'Jane Doe', email: 'jane@example.com' }),
        translate: translator,
        logger: { warn() {}, info() {} },
        now: () => new Date('2026-11-30T08:00:00Z')
    });
    await bridge.notifyConversation(
        conversationRow({ language: 'en' }),
        { id: 901, body: 'Hi, my withdrawal is still pending.', created_at: '2026-11-30T08:00:00Z' }
    );
    const notice = sent[0].text;
    assert.doesNotMatch(notice, /Original message|English translation|unavailable/);
    assert.match(notice, /"Hi, my withdrawal is still pending\."/);
    assert.strictEqual(translator.calls.length, 0, 'English needs no translation call');
    assert.strictEqual(bridge.describe().translation.translated, 0);
});

test('3. a translation FAILURE still delivers the notification, with the original and an explicit label', async () => {
    const translator = makeTranslator({ toEnglish: () => ({ ok: false, text: '', reason: 'provider-error' }) });
    const sent = [];
    const bridge = createSupportInboxBridge({
        getService: () => null,
        transport: { async sendMessage(chatId, text) { sent.push({ chatId, text }); return { message_id: 1 }; } },
        config: { adminIds: ['42'], supportChatId: null },
        lookupCustomer: async () => ({ id: 7, name: 'Nguyen Van A', email: 'a@example.com' }),
        translate: translator,
        logger: { warn() {}, info() {} },
        now: () => new Date('2026-11-30T08:00:00Z')
    });
    const out = await bridge.notifyConversation(
        conversationRow({ language: 'vi' }),
        { id: 902, body: 'Toi da gui 50 USDT nhung chua duoc cong', created_at: '2026-11-30T08:00:00Z' }
    );
    assert.strictEqual(out.sent, true, 'the notification is delivered regardless');
    assert.match(sent[0].text, /Toi da gui 50 USDT nhung chua duoc cong/);
    assert.match(sent[0].text, /English translation: unavailable/);
    const described = bridge.describe().translation;
    assert.strictEqual(described.failed, 1);
    assert.strictEqual(described.lastTranslationReason, 'provider-error');
});

test('4. a THROWING translator never blocks the notification and never leaks the message', async () => {
    const translator = makeTranslator({ toEnglish: () => { throw new Error('socket hang up'); } });
    const sent = [];
    const warnings = [];
    const bridge = createSupportInboxBridge({
        getService: () => null,
        transport: { async sendMessage(chatId, text) { sent.push({ chatId, text }); return { message_id: 1 }; } },
        config: { adminIds: ['42'], supportChatId: null },
        lookupCustomer: async () => ({ id: 7, name: 'Nguyen Van A', email: 'a@example.com' }),
        translate: translator,
        logger: { warn(m) { warnings.push(m); }, info() {} },
        now: () => new Date('2026-11-30T08:00:00Z')
    });
    const out = await bridge.notifyConversation(
        conversationRow({ language: 'vi' }),
        { id: 903, body: 'So du cua toi bi thieu', created_at: '2026-11-30T08:00:00Z' }
    );
    assert.strictEqual(out.sent, true);
    assert.match(sent[0].text, /So du cua toi bi thieu/);
    assert.match(sent[0].text, /English translation: unavailable/);
    assert.strictEqual(bridge.describe().translation.lastTranslationReason, 'error');
    // The warning names the failure, never the customer's text.
    assert.ok(warnings.length >= 1);
    assert.ok(warnings.every((w) => w.indexOf('So du cua toi') === -1));
});

test('5. the /kxreply confirmation distinguishes a TRANSLATED delivery from an English fallback', async () => {
    const route = {
        kind: 'group', chatId: '-1001234567890', chatType: 'supergroup', fromId: '42',
        isAdmin: true, messageId: '77', replyToMessageId: null, text: '/kxreply 12 Here is what happened.', command: null
    };
    const cases = [
        { reply: { ok: true, translated: true, language: 'vi' }, expect: /translated to Vietnamese/ },
        { reply: { ok: true, translated: false, language: 'vi', translationReason: 'provider-error' }, expect: /in ENGLISH - translation was unavailable \(provider-error\)/ },
        { reply: { ok: true, translated: false, language: 'en', translationReason: 'not-needed' }, expect: /^\u2705 Reply delivered to conversation #12\.$/ }
    ];
    for (const entry of cases) {
        const sent = [];
        const bridge = createSupportInboxBridge({
            getService: () => ({ async sendChannelReply(input) { return Object.assign({ conversationId: input.conversationId }, entry.reply); } }),
            transport: { async sendMessage(chatId, text) { sent.push(text); return { message_id: 1 }; } },
            config: { adminIds: ['42'], supportChatId: null },
            logger: { warn() {}, info() {} }
        });
        const out = await bridge.tryHandle(route, {});
        assert.strictEqual(out.ok, true);
        assert.match(sent[sent.length - 1], entry.expect, 'confirmation must state which text was delivered');
        assert.strictEqual(out.translated, entry.reply.translated === true);
    }
});

// ------------------------------------------------------ 6-13. reply delivery

test('6. a Telegram /kxreply in English is delivered to a Vietnamese customer in Vietnamese', async () => {
    const translator = makeTranslator({ fromEnglish: () => ({ ok: true, text: VI_REPLY, reason: null }) });
    const { service, db } = makeService({ translateReply: (t, l) => translator.fromEnglish(t, l) });

    const out = await service.sendChannelReply({
        conversationId: 12, body: EN_REPLY, clientMessageId: 'tg:-100:77'
    });

    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.translated, true);
    assert.strictEqual(out.language, 'vi');
    assert.strictEqual(out.translationReason, null);
    const stored = db.tables.support_messages.filter((m) => m.conversation_id === 12);
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(stored[0].body, VI_REPLY, 'the customer reads Vietnamese');
    assert.strictEqual(stored[0].via, 'telegram');
    assert.strictEqual(stored[0].client_message_id, 'tg:-100:77');
    // The operator's OWN words are preserved in the audit trail, not in the message.
    const action = db.tables.support_actions.filter((a) => a.action === 'message')[0];
    assert.strictEqual(action.detail.originalBody, EN_REPLY);
    assert.strictEqual(action.detail.translated, true);
    assert.strictEqual(action.detail.language, 'vi');
    assert.strictEqual(translator.calls.length, 1);
    assert.strictEqual(translator.calls[0].language, 'vi');
});

test('7. a DASHBOARD reply uses the same translation path (one implementation, both surfaces)', async () => {
    const translator = makeTranslator({ fromEnglish: () => ({ ok: true, text: VI_REPLY, reason: null }) });
    const { service, db } = makeService({ translateReply: (t, l) => translator.fromEnglish(t, l) });

    const out = await service.sendAgentMessage({ conversationId: 12, adminId: 5, body: EN_REPLY });

    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.translated, true);
    const stored = db.tables.support_messages.filter((m) => m.conversation_id === 12)[0];
    assert.strictEqual(stored.body, VI_REPLY);
    assert.strictEqual(stored.via, 'admin');
    assert.strictEqual(stored.sender_user_id, 5);
    assert.strictEqual(translator.calls.length, 1, 'exactly one translation, no duplicate logic');
});

test('8. an ENGLISH conversation is delivered byte-identically and never calls the translator', async () => {
    const translator = makeTranslator();
    const { service, db } = makeService({
        conversation: conversationRow({ language: 'en' }),
        translateReply: (t, l) => translator.fromEnglish(t, l)
    });
    const out = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY });
    assert.strictEqual(out.translated, false);
    assert.strictEqual(out.translationReason, 'not-needed');
    const stored = db.tables.support_messages.filter((m) => m.conversation_id === 12)[0];
    assert.strictEqual(stored.body, EN_REPLY);
    assert.strictEqual(translator.calls.length, 0);
    const action = db.tables.support_actions[0];
    assert.strictEqual(action.detail.translated, false);
    assert.strictEqual(action.detail.originalBody, undefined, 'nothing to preserve: body IS the original');
});

test('9. when translation is unavailable the operator text is delivered and the reason is returned', async () => {
    const translator = makeTranslator({ fromEnglish: () => ({ ok: false, text: '', reason: 'unavailable' }) });
    const { service, db } = makeService({ translateReply: (t, l) => translator.fromEnglish(t, l) });
    const out = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY });
    assert.strictEqual(out.ok, true, 'the reply is never lost');
    assert.strictEqual(out.translated, false);
    assert.strictEqual(out.translationReason, 'unavailable');
    const stored = db.tables.support_messages.filter((m) => m.conversation_id === 12)[0];
    assert.strictEqual(stored.body, EN_REPLY);
    // The warning the operator sees is produced by the bridge from these fields.
    assert.strictEqual(out.language, 'vi');
});

test('10. a THROWING translator still delivers the reply (provider outage cannot block support)', async () => {
    const { service, db } = makeService({
        translateReply: async () => { throw new Error('ETIMEDOUT'); }
    });
    const out = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.translated, false);
    assert.strictEqual(out.translationReason, 'error');
    assert.strictEqual(db.tables.support_messages.filter((m) => m.conversation_id === 12)[0].body, EN_REPLY);
});

test('11. an output that is not in the customer language is REJECTED and the original is sent', async () => {
    // Arabic is script-checked; a Latin "translation" must never reach the customer.
    const { service, db } = makeService({
        conversation: conversationRow({ language: 'ar' }),
        translateReply: async () => ({ ok: true, text: 'Still in English', reason: null })
    });
    const out = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY });
    assert.strictEqual(out.translated, false);
    assert.strictEqual(out.translationReason, 'wrong-language');
    assert.strictEqual(db.tables.support_messages.filter((m) => m.conversation_id === 12)[0].body, EN_REPLY);
});

test('12. amounts, transaction ids and URLs survive both directions unchanged', async () => {
    // Delivered translation: the provider's exact text is used (never rewritten here).
    const { service, db } = makeService({
        translateReply: async () => ({ ok: true, text: VI_REPLY, reason: null })
    });
    await service.sendChannelReply({ conversationId: 12, body: EN_REPLY });
    const delivered = db.tables.support_messages.filter((m) => m.conversation_id === 12)[0].body;
    ['$50', '50 USDT', '0xabc123def456', 'https://arbitrix.pro/deposit-tutorials'].forEach((token) => {
        assert.ok(delivered.indexOf(token) !== -1, token + ' must survive delivery');
    });
    // Fallback path: the operator's own tokens are what the customer receives.
    const fallback = makeService({ translateReply: async () => ({ ok: false, reason: 'fidelity' }) });
    await fallback.service.sendChannelReply({ conversationId: 12, body: EN_REPLY });
    const sent = fallback.db.tables.support_messages.filter((m) => m.conversation_id === 12)[0].body;
    ['$50', '0xabc123def456', 'https://arbitrix.pro/deposit-tutorials'].forEach((token) => {
        assert.ok(sent.indexOf(token) !== -1, token + ' must survive the fallback');
    });
    // And the notification keeps the ORIGINAL tokens verbatim even when translation
    // changed nothing else.
    const notice = formatCustomerNotification({
        conversation: conversationRow({ language: 'vi' }),
        message: { body: 'Ma giao dich: 0xabc123def456 - 50 USDT', created_at: '2026-11-30T08:00:00Z' },
        customer: { name: 'A', email: 'a@example.com' },
        translation: { ok: true, text: 'Transaction ID: 0xabc123def456 - 50 USDT' }
    });
    assert.match(notice, /0xabc123def456 - 50 USDT/);
    assert.match(notice, /Transaction ID: 0xabc123def456 - 50 USDT/);
});

test('13. deduplication survives translation: a redelivered reply stores one message', async () => {
    const translator = makeTranslator({ fromEnglish: () => ({ ok: true, text: VI_REPLY, reason: null }) });
    const { service, db } = makeService({ translateReply: (t, l) => translator.fromEnglish(t, l) });
    const first = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY, clientMessageId: 'tg:-100:88' });
    const second = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY, clientMessageId: 'tg:-100:88' });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.duplicate, undefined);
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.duplicate, true, 'a redelivery is reported, not re-sent');
    assert.strictEqual(db.tables.support_messages.filter((m) => m.conversation_id === 12).length, 1);
});

// --------------------------------------------------- 14. human takeover intact

test('14. human takeover is unchanged: an agent reply takes the thread over and later replies still work', async () => {
    const { service, db } = makeService({
        translateReply: async () => ({ ok: true, text: VI_REPLY, reason: null })
    });
    const first = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY, clientMessageId: 'tg:-100:90' });
    assert.strictEqual(first.ok, true);
    const conversation = db.tables.support_conversations[0];
    assert.strictEqual(conversation.ai_paused, true, 'the human owns the thread');
    assert.strictEqual(conversation.status, 'assigned');
    assert.ok(Number(conversation.unread_for_customer) >= 1);
    // A second reply (the operator following up) is not blocked by the takeover.
    const second = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY, clientMessageId: 'tg:-100:91' });
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.translated, true);
    assert.strictEqual(db.tables.support_messages.filter((m) => m.conversation_id === 12).length, 2);
});

// ------------------------------------------------------------- 15. end to end

test('15. end to end: /kxreply -> REAL bridge -> REAL service -> the customer row is Vietnamese', async () => {
    const translator = makeTranslator({
        fromEnglish: (text, language) => ({ ok: true, text: 'VI(' + language + '):' + text, reason: null })
    });
    const db = makeDb({ support_conversations: [conversationRow({ language: 'vi' })] });
    const service = NS.createNativeSupportService({
        supabase: db,
        translateReply: (t, l) => translator.fromEnglish(t, l),
        logger: { warn() {}, info() {} }
    });
    const sent = [];
    const bridge = createSupportInboxBridge({
        getService: () => service,
        transport: { async sendMessage(chatId, text) { sent.push(text); return { message_id: 1 }; } },
        config: { adminIds: ['42'], supportChatId: null },
        logger: { warn() {}, info() {} }
    });

    const out = await bridge.tryHandle({
        kind: 'group', chatId: '-1001234567890', chatType: 'supergroup', fromId: '42',
        isAdmin: true, messageId: '99', replyToMessageId: null,
        text: '/kxreply 12 Your withdrawal is on the way.', command: null
    }, {});

    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.translated, true);
    const stored = db.tables.support_messages.filter((m) => m.conversation_id === 12)[0];
    assert.strictEqual(stored.body, 'VI(vi):Your withdrawal is on the way.');
    assert.match(sent[sent.length - 1], /translated to Vietnamese/);
});

// ------------------------------------------------------- 16-17. wiring, secrets

test('16. wiring: ONE translator, injected into both surfaces (no second provider, no duplicated rules)', () => {
    assert.match(SERVER, /const supportTranslator = createSupportTranslatorSafely\(\);/);
    // The bridge gets the same object under `translate:`.
    const bridgeBlock = SERVER.slice(SERVER.indexOf('const supportInboxBridge = createSupportInboxBridge({'));
    assert.match(bridgeBlock.slice(0, 900), /translate: supportTranslator,/);
    // The in-app service gets a callback built on the same object.
    const serviceBlock = SERVER.slice(SERVER.indexOf('? createNativeSupportService({'));
    assert.match(serviceBlock.slice(0, 900), /translateReply: \(text, language\) => \(/);
    assert.match(serviceBlock.slice(0, 900), /supportTranslator\.fromEnglish\(text, language\)/);
    // Neither module builds its own provider or requires the provider registry.
    assert.doesNotMatch(BRIDGE_SRC, /require\('\.\/support\/providers'\)|require\('\.\/providers'\)|createProvider\(/);
    assert.doesNotMatch(SERVICE_SRC, /require\('\.\/support\/providers'\)|require\('\.\/providers'\)|createProvider\(/);
    assert.doesNotMatch(BRIDGE_SRC, /openai|anthropic|deepseek|SUPPORT_TRANSLATION_/i);
    assert.doesNotMatch(SERVICE_SRC, /openai|anthropic|deepseek|SUPPORT_TRANSLATION_/i);
});

test('17. observability: the bridge reports translation counts and nothing sensitive', async () => {
    const translator = makeTranslator({ toEnglish: () => ({ ok: true, text: 'English text', reason: null }) });
    const bridge = createSupportInboxBridge({
        getService: () => null,
        transport: { async sendMessage() { return { message_id: 1 }; } },
        config: { adminIds: ['42'], supportChatId: null },
        lookupCustomer: async () => ({ id: 7, name: 'A', email: 'a@example.com' }),
        translate: translator,
        logger: { warn() {}, info() {} }
    });
    await bridge.notifyConversation(
        conversationRow({ language: 'vi' }),
        { id: 1, body: 'Tin nhan bi mat: 0xdeadbeef', created_at: '2026-11-30T08:00:00Z' }
    );
    const described = bridge.describe();
    assert.strictEqual(described.translation.wired, true);
    assert.strictEqual(described.translation.notifications, 1);
    assert.strictEqual(described.translation.translated, 1);
    const flat = JSON.stringify(described);
    assert.ok(flat.indexOf('0xdeadbeef') === -1, 'no message text in telemetry');
    assert.ok(!/apiKey|secret|token/i.test(flat), 'no credential fields in telemetry');
});

test('18. the bot status route exposes the bridge translation counters', () => {
    const BOT = fs.readFileSync(path.join(ROOT, 'services', 'TelegramSupportService.js'), 'utf8');
    assert.match(BOT, /inbox: supportInbox && typeof supportInbox\.describe === 'function'/);
    assert.match(BOT, /\? supportInbox\.describe\(\)/);
});

// -------------------------------------- 19-20. the REAL translator, not a double

function realTranslator(answerText) {
    const { createSupportTranslator } = require('../services/support/SupportTranslator');
    return createSupportTranslator({
        // An explicit HTTP-capable translation provider is what turns the layer on;
        // the provider itself is injected below so no network call is possible.
        env: {
            SUPPORT_TRANSLATION_ENABLED: 'true',
            SUPPORT_TRANSLATION_PROVIDER: 'deepseek'
        },
        providerFactory: () => ({
            kind: 'http',
            available: true,
            async generate() { return { text: answerText }; }
        }),
        logger: { warn() {} }
    });
}

test('19. the REAL SupportTranslator delivers a Vietnamese reply with every value intact', async () => {
    const translator = realTranslator(VI_REPLY);
    const { service, db } = makeService({ translateReply: (t, l) => translator.fromEnglish(t, l) });
    const out = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY });
    assert.strictEqual(out.translated, true, 'the real pipeline accepted the translation');
    const delivered = db.tables.support_messages.filter((m) => m.conversation_id === 12)[0].body;
    assert.strictEqual(delivered, VI_REPLY);
    ['$50', '0xabc123def456', 'https://arbitrix.pro/deposit-tutorials'].forEach((token) => {
        assert.ok(delivered.indexOf(token) !== -1, token + ' survived the real fidelity check');
    });
});

test('20. the REAL fidelity guard blocks a translation that alters an amount', async () => {
    // A model that "helpfully" changes $50 into $500 must never reach the customer.
    const translator = realTranslator(VI_REPLY.replace('($50)', '($500)'));
    const { service, db } = makeService({ translateReply: (t, l) => translator.fromEnglish(t, l) });
    const out = await service.sendChannelReply({ conversationId: 12, body: EN_REPLY });
    assert.strictEqual(out.ok, true, 'the reply is still delivered');
    assert.strictEqual(out.translated, false);
    assert.strictEqual(out.translationReason, 'fidelity');
    const delivered = db.tables.support_messages.filter((m) => m.conversation_id === 12)[0].body;
    assert.strictEqual(delivered, EN_REPLY, 'the operator text, not the altered figure');
    assert.ok(delivered.indexOf('$500') === -1);
});

// ======================================================================
// 21-28. PRIVACY GATE: a message that looks like it carries a credential is
// never sent to the translation provider. The detector is the SAME one the AI
// layer uses (SupportGuidelines.containsLikelySecret), reused - not reimplemented.
// ======================================================================

// Records every provider call, so "was the message sent?" is observable.
function spyTranslator(answer) {
    const calls = [];
    return {
        calls,
        async toEnglish(text, language) {
            calls.push({ text, language });
            return { ok: true, text: answer || ('EN<' + text + '>'), reason: null };
        },
        async fromEnglish(text) { return { ok: true, text: text, reason: null }; },
        describe() { return { provider: 'spy' }; },
        isAvailable() { return true; }
    };
}

// The REAL bridge, a recording transport and a recording logger.
function makeBridge(opts) {
    const o = opts || {};
    const sent = [];
    const warnings = [];
    const translator = o.translator === undefined ? spyTranslator() : o.translator;
    const bridge = createSupportInboxBridge({
        getService: () => null,
        transport: { async sendMessage(chatId, text) { sent.push(text); return { message_id: 900 + sent.length }; } },
        config: { adminIds: ['42'], supportChatId: null },
        lookupCustomer: async () => ({ id: 7, name: 'Nguyen Van A', email: 'a@example.com' }),
        translate: translator || undefined,
        logger: { warn(m) { warnings.push(String(m)); }, info() {} },
        now: () => new Date('2026-11-30T08:00:00Z')
    });
    return { bridge, sent, warnings, translator };
}

const VI_CONVERSATION = conversationRow({ language: 'vi' });

async function notify(body, opts) {
    const ctx = makeBridge(opts);
    const out = await ctx.bridge.notifyConversation(
        VI_CONVERSATION,
        { id: 77, body: body, created_at: '2026-11-30T08:00:00Z' }
    );
    return Object.assign(ctx, { out, notice: ctx.sent[0] || '' });
}

test('21. a password in the message is NOT sent to the provider, and is still shown to the operator', async () => {
    const body = 'Xin chao, password: Hunter2xyz';
    const r = await notify(body);
    assert.strictEqual(r.out.sent, true, 'the notification is still delivered');
    assert.strictEqual(r.translator.calls.length, 0, 'the provider must NOT be called');
    assert.ok(r.notice.indexOf('Original message (Vietnamese):') !== -1);
    assert.ok(r.notice.indexOf(body) !== -1, 'the original reaches the operator verbatim');
    assert.ok(r.notice.indexOf('withheld for security') !== -1, 'the reason is stated');
    assert.strictEqual(r.notice.indexOf('EN<'), -1, 'no translation is shown');
    assert.strictEqual(r.bridge.describe().translation.withheld, 1);
    assert.strictEqual(r.bridge.describe().translation.translated, 0);
    assert.strictEqual(r.bridge.describe().translation.lastTranslationReason, 'withheld-secret');
});

test('22. a wallet seed phrase is withheld from the provider', async () => {
    const body = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
    const r = await notify(body);
    assert.strictEqual(r.out.sent, true);
    assert.strictEqual(r.translator.calls.length, 0, 'a seed phrase never leaves the platform');
    assert.ok(r.notice.indexOf(body) !== -1, 'the operator still sees the seed phrase to act on it');
    assert.ok(r.notice.indexOf('withheld for security') !== -1);
});

test('23. a private key (0x + 64 hex) is withheld from the provider', async () => {
    const body = 'day la vi cua toi 0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
    const r = await notify(body);
    assert.strictEqual(r.translator.calls.length, 0);
    assert.ok(r.notice.indexOf('0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318') !== -1);
    assert.ok(r.notice.indexOf('withheld for security') !== -1);
});

test('24. a SEGMENTED api key (sk_live_...) is withheld - the precision fix that made this possible', async () => {
    const body = 'my key is sk_live_51H8xQ2abcdefghijklmnop';
    const r = await notify(body);
    assert.strictEqual(r.translator.calls.length, 0, 'a segmented vendor key must not reach the provider');
    assert.ok(r.notice.indexOf('sk_live_51H8xQ2abcdefghijklmnop') !== -1);
    assert.ok(r.notice.indexOf('withheld for security') !== -1);
});

test('25. a labelled credential in another support language is withheld', async () => {
    const bodies = [
        'mật khẩu: Hunter2xyz',
        'senha: abc12345',
        'contraseña = abc12345',
        'mot de passe: abc12345',
        'كلمة المرور: abc12345',
        '密码：abc12345'
    ];
    for (const body of bodies) {
        const r = await notify(body);
        assert.strictEqual(r.translator.calls.length, 0, 'not sent to the provider: ' + body.slice(0, 12));
        assert.ok(r.notice.indexOf(body) !== -1, 'the original is preserved');
        assert.ok(r.notice.indexOf('withheld for security') !== -1, 'the reason is stated');
    }
});

test('26. ORDINARY messages still translate - the gate is not a blanket refusal', async () => {
    const bodies = [
        'i forgot my password and the reset email never arrives',
        'hello i cannot withdraw my funds because the button does not work',
        'my deposit from yesterday is still pending please check',
        'minha senha esta bloqueada e nao consigo entrar',
        'no consigo cambiar mi contrasena',
        'tôi không đăng nhập được vào tài khoản của mình',
        'xin chao toi khong the rut tien vi nut bam khong hoat dong'
    ];
    for (const body of bodies) {
        const r = await notify(body);
        assert.strictEqual(r.translator.calls.length, 1, 'ordinary message is translated: ' + body.slice(0, 24));
        assert.ok(r.notice.indexOf('English translation:') !== -1 && r.notice.indexOf('EN<') !== -1);
        assert.strictEqual(r.bridge.describe().translation.withheld, 0);
    }
});

test('27. the secret never reaches the logs or the telemetry - only the operator notice', async () => {
    const secret = 'password: Hunter2xyz';
    const r = await notify('xin chao, ' + secret);
    const telemetry = JSON.stringify(r.bridge.describe());
    assert.strictEqual(r.translator.calls.length, 0);
    assert.strictEqual(r.warnings.length, 0, 'withholding is not an error: nothing is logged');
    assert.strictEqual(telemetry.indexOf('Hunter2xyz'), -1, 'no message text in telemetry');
    // Only the fixed reason CODE may travel - never the match kind or the text.
    assert.ok(telemetry.indexOf('"lastTranslationReason":"withheld-secret"') !== -1);
    assert.ok(telemetry.indexOf('"withheld":1') !== -1, 'the count is reported');
    // The notice is the operator channel and intentionally carries the original.
    assert.ok(r.notice.indexOf(secret) !== -1);
});

test('28. translation-disabled falls back to the existing safe path, not to a false "withheld"', async () => {
    const { createSupportTranslator } = require('../services/support/SupportTranslator');
    const real = createSupportTranslator({
        env: { SUPPORT_TRANSLATION_ENABLED: 'false' },
        providerFactory: () => { throw new Error('must not be constructed'); },
        logger: { warn() {} }
    });
    assert.strictEqual(real.isAvailable(), false, 'translation is off');
    const r = await notify('toi can ho tro ve khoan nap 50 USDT', { translator: real });
    assert.strictEqual(r.out.sent, true, 'the notification still goes out');
    assert.ok(r.notice.indexOf('Original message (Vietnamese):') !== -1);
    assert.ok(r.notice.indexOf('English translation: unavailable') !== -1);
    assert.strictEqual(r.notice.indexOf('withheld for security'), -1, 'disabled is not the same as withheld');
    assert.strictEqual(r.bridge.describe().translation.lastTranslationReason, 'unavailable');
    assert.strictEqual(r.bridge.describe().translation.withheld, 0);
});

test('29. the gate REUSES the shipped detector - no second secret rule set in the bridge', () => {
    const G = require('../services/support/SupportGuidelines');
    assert.strictEqual(typeof G.containsLikelySecret, 'function');
    // The bridge calls it, and carries no credential regex of its own.
    assert.match(BRIDGE_SRC, /SupportGuidelines\.containsLikelySecret\(text\)/);
    assert.doesNotMatch(BRIDGE_SRC, /0x\[a-f0-9\]|seed_phrase|sk\|pk\|rk|private_key|passphrase/i);
    // The shared detector is the one the AI layer already used.
    const AI = fs.readFileSync(path.join(ROOT, 'services', 'support', 'SupportAIService.js'), 'utf8');
    assert.match(AI, /SupportGuidelines\.containsLikelySecret/);
    // And it still classifies the same shapes as secrets.
    ['password: abc12345', 'senha: abc12345', 'abandon ability able about above absent absorb abstract absurd abuse access accident']
        .forEach((s) => assert.ok(G.containsLikelySecret(s), 'detected: ' + s.slice(0, 12)));
    ['i forgot my password and the reset email never arrives', 'minha senha esta bloqueada']
        .forEach((s) => assert.ok(!G.containsLikelySecret(s), 'not a secret: ' + s.slice(0, 12)));
});
