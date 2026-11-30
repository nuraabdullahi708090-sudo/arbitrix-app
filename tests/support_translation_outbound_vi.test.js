'use strict';

/**
 * English -> Vietnamese outbound translation (the production failure).
 *
 * REPORTED: a Vietnamese customer's message reached the operator with a correct
 * English translation (vi -> en worked), but an operator's `/kxreply` reached the
 * customer in ENGLISH with "translation was unavailable (no-answer)".
 *
 * ROOT CAUSE: `translate()` reports `no-answer` when the provider yields no text.
 * The only prompt defect that can cause that is the SYSTEM prompt: it told the
 * model it translates "between English, Spanish, Brazilian Portuguese, French,
 * Modern Standard Arabic and Simplified Chinese" - Vietnamese was never added when
 * the seventh language shipped. The USER prompt asks for Vietnamese, and rule 6
 * ("if you cannot translate faithfully, reply with exactly NO_ANSWER") then gives
 * the model a documented way to decline a target it was never told it supports.
 * vi -> en was unaffected because ENGLISH was in the list.
 *
 * These tests drive the REAL translator, the REAL DeepSeek adapter and the REAL
 * NativeSupport reply path; only `fetch` is faked, and it answers from the request
 * body it was actually sent.
 */

const test = require('node:test');
const assert = require('node:assert');

const { createSupportTranslator } = require('../services/support/SupportTranslator');
const SupportGuidelines = require('../services/support/SupportGuidelines');
const { createSupportInboxBridge } = require('../services/SupportInboxBridge');
const NativeSupport = require('../services/NativeSupport');

const FAKE_KEY = 'sk-test-not-a-real-key-0001';
const SOURCE = 'We are checking your deposit.';
const VI = 'Ch\u00fang t\u00f4i \u0111ang ki\u1ec3m tra kho\u1ea3n n\u1ea1p c\u1ee7a b\u1ea1n.';

function reply(content) {
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { role: 'assistant', content } }] }) };
}

function makeTranslator(handler) {
    const calls = [];
    const logs = [];
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, init, body });
        return handler(body, calls.length);
    };
    const translator = createSupportTranslator({
        env: {
            SUPPORT_TRANSLATION_ENABLED: 'true',
            SUPPORT_TRANSLATION_PROVIDER: 'deepseek',
            DEEPSEEK_API_KEY: FAKE_KEY
        },
        fetchImpl,
        logger: { warn: (message) => logs.push(String(message)) }
    });
    return { translator, calls, logs };
}

function assertNoLeak(text, extra) {
    const haystack = String(text);
    assert.strictEqual(haystack.indexOf(FAKE_KEY), -1, 'the API key must never be logged');
    assert.strictEqual(haystack.indexOf(SOURCE), -1, 'the message text must never be logged');
    (extra || []).forEach((value) => {
        assert.strictEqual(haystack.indexOf(value), -1, 'must not log: ' + value);
    });
}

// Minimal in-memory PostgREST shape for the reply path.
function makeDb() {
    const tables = {
        support_conversations: [{
            id: 12, user_id: 7, category: 'deposit', language: 'vi', status: 'open',
            ai_paused: false, assigned_admin_id: null, unread_for_admin: 0, unread_for_customer: 0,
            created_at: '2026-11-30T07:00:00Z'
        }],
        support_messages: [],
        support_actions: []
    };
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

// ---------------------------------------------------------------- 1. the defect

test('1. the translation SYSTEM prompt names every supported language, Vietnamese included', () => {
    const { translator, calls } = makeTranslator(() => reply(VI));
    return translator.fromEnglish(SOURCE, 'vi').then(() => {
        const system = calls[0].body.messages[0].content;
        const user = calls[0].body.messages[1].content;

        assert.strictEqual(calls[0].body.messages[0].role, 'system');
        assert.ok(system.indexOf('Vietnamese') !== -1, 'the system prompt must name Vietnamese');
        // The list is DERIVED from LANGUAGE_NAMES, so it can never drift again.
        Object.keys(SupportGuidelines.LANGUAGE_NAMES).forEach((code) => {
            assert.ok(system.indexOf(SupportGuidelines.LANGUAGE_NAMES[code]) !== -1,
                'the system prompt must name ' + SupportGuidelines.LANGUAGE_NAMES[code] + ' (' + code + ')');
        });
        assert.ok(user.indexOf('from English into Vietnamese') !== -1, 'the user prompt names the direction');
    });
});

// ------------------------------------------------------- 2. shape of the request

test('2. a valid DeepSeek response delivers the Vietnamese translation', async () => {
    const { translator, calls, logs } = makeTranslator(() => reply(VI));
    const result = await translator.fromEnglish(SOURCE, 'vi');

    assert.deepStrictEqual(result, { ok: true, text: VI, reason: null });
    assert.strictEqual(logs.length, 0, 'a success logs nothing');

    const sent = calls[0];
    assert.strictEqual(sent.url, 'https://api.deepseek.com/chat/completions');
    assert.strictEqual(sent.init.headers.Authorization, 'Bearer ' + FAKE_KEY);
    assert.strictEqual(sent.body.model, 'deepseek-chat');
    assert.strictEqual(sent.body.temperature, 0);
    assert.strictEqual(sent.body.stream, false);
});

// --------------------------------------------- 3-5. the ways a reply comes back empty

test('3. the model declining with NO_ANSWER is reported as no-answer (declined)', async () => {
    const { translator, logs } = makeTranslator(() => reply('NO_ANSWER'));
    const result = await translator.fromEnglish(SOURCE, 'vi');
    assert.deepStrictEqual(result, { ok: false, text: '', reason: 'no-answer' });
    assert.match(logs[0], /translation produced no usable answer \(declined\)/);
    assertNoLeak(logs.join('\n'));
});

test('4. an empty provider response is reported as no-answer (empty)', async () => {
    const { translator, logs } = makeTranslator(() => reply(''));
    assert.deepStrictEqual(await translator.fromEnglish(SOURCE, 'vi'),
        { ok: false, text: '', reason: 'no-answer' });
    assert.match(logs[0], /\(empty\)/);
});

test('5. an unexpected response shape neither throws nor invents text', async () => {
    for (const body of [{}, { choices: [] }, { choices: [{ message: {} }] }, { error: { message: 'nope' } }]) {
        const { translator, logs } = makeTranslator(() => ({ ok: true, status: 200, json: async () => body }));
        const result = await translator.fromEnglish(SOURCE, 'vi');
        assert.deepStrictEqual(result, { ok: false, text: '', reason: 'no-answer' }, JSON.stringify(body));
        assert.match(logs[0], /\(empty\)/);
    }
});

// ------------------------------------------------ 6-7. shapes the parser now accepts

test('6. a gateway that returns content as a part array is understood', async () => {
    const { translator } = makeTranslator(() => ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: [{ type: 'text', text: VI }] } }] })
    }));
    assert.deepStrictEqual(await translator.fromEnglish(SOURCE, 'vi'), { ok: true, text: VI, reason: null });
});

test('7. a gateway that returns the legacy choices[0].text is understood', async () => {
    const { translator } = makeTranslator(() => ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ text: VI }] })
    }));
    assert.deepStrictEqual(await translator.fromEnglish(SOURCE, 'vi'), { ok: true, text: VI, reason: null });
});

// --------------------------------------------------------- 8. reasoning-only answer

test('8. reasoning-only content is reported, and the chain of thought never leaks', async () => {
    const thought = 'internal reasoning about the deposit that must never be sent';
    const { translator, logs } = makeTranslator(() => ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '', reasoning_content: thought } }] })
    }));
    const result = await translator.fromEnglish(SOURCE, 'vi');
    assert.deepStrictEqual(result, { ok: false, text: '', reason: 'no-answer' });
    assert.match(logs[0], /\(reasoning-only\)/);
    assert.strictEqual(logs.join('\n').indexOf(thought), -1, 'the reasoning text is never logged');
    assert.strictEqual(result.text, '', 'and never reaches the customer');
});

// ------------------------------------------------- 9-11. the protections still hold

test('9. an output in the wrong script is refused (not delivered)', async () => {
    // Not an exact echo (that is reported as 'echo' first), but still Latin text for
    // an Arabic target: the deterministic script check must refuse it.
    const { translator, logs } = makeTranslator(() => reply('We are looking into your payment now.'));
    const result = await translator.fromEnglish('We are checking your deposit.', 'ar');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'wrong-language');
    assert.match(logs.join('\n'), /not in the requested language/);
});

test('10. a safety rejection is refused', async () => {
    const { translator } = makeTranslator(() => reply(VI + ' guaranteed profit, risk-free!'));
    const result = await translator.fromEnglish(SOURCE, 'vi');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'unsafe');
    assert.ok(result.violations.length > 0);
});

test('11. a translation that changes an amount is refused (fidelity)', async () => {
    const source = 'Your deposit of $50 is being checked.';
    const { translator, logs } = makeTranslator(() => reply('Kho\u1ea3n n\u1ea1p $500 c\u1ee7a b\u1ea1n \u0111ang \u0111\u01b0\u1ee3c ki\u1ec3m tra.'));
    const result = await translator.fromEnglish(source, 'vi');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'fidelity');
    assert.match(logs.join('\n'), /changed a value/);
    assertNoLeak(logs.join('\n'), ['$500']);
});

// ------------------------------------------------------------ 12. provider errors

test('12. a provider error is reported without leaking the key or the message', async () => {
    const { translator, logs } = makeTranslator(() => ({
        ok: false,
        status: 500,
        json: async () => ({ error: { message: 'upstream rejected ' + FAKE_KEY + ' for "' + SOURCE + '"' } })
    }));
    const result = await translator.fromEnglish(SOURCE, 'vi');
    assert.deepStrictEqual(result, { ok: false, text: '', reason: 'provider-error' });
    assert.strictEqual(logs.length, 1);
    assert.match(logs[0], /translation failed: ProviderRequestError/);
    assertNoLeak(logs[0]);
});

// ---------------------------------------- 13. the real reply path delivers Vietnamese

test('13. `/kxreply` delivers Vietnamese to the customer through the real services', async () => {
    const { translator } = makeTranslator(() => reply(VI));
    const db = makeDb();
    const notified = [];
    const service = NativeSupport.createNativeSupportService({
        supabase: db,
        translateReply: (text, language) => translator.fromEnglish(text, language),
        notify: async () => { notified.push(1); },
        logger: { warn() {}, info() {} }
    });

    const sent = [];
    const bridge = createSupportInboxBridge({
        getService: () => service,
        transport: { async sendMessage(chatId, text) { sent.push({ chatId, text }); return { message_id: 700 }; } },
        config: { adminIds: ['42'], supportChatId: null },
        lookupCustomer: async () => ({ id: 7, name: 'Nguyen Van A', email: 'a@example.com' }),
        translate: translator,
        logger: { warn() {}, info() {} },
        now: () => new Date('2026-11-30T12:00:00Z')
    });

    const out = await bridge.tryHandle({
        kind: 'group', chatId: '-1001234567890', chatType: 'supergroup', fromId: '42',
        isAdmin: true, messageId: '77', replyToMessageId: null, text: '/kxreply 12 ' + SOURCE, command: null
    }, {});

    assert.strictEqual(out.handled, true);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.translated, true, 'the reply was translated');
    assert.strictEqual(out.language, 'vi');

    const stored = db.tables.support_messages[0];
    assert.strictEqual(stored.body, VI, 'the CUSTOMER receives Vietnamese, not English');
    assert.strictEqual(stored.sender_type, 'agent');
    assert.strictEqual(notified.length, 1, 'the customer is notified once');

    const confirmation = sent[sent.length - 1].text;
    assert.match(confirmation, /Reply delivered to conversation #12 \(translated to Vietnamese\)/);
    assert.doesNotMatch(confirmation, /in ENGLISH/);
});

// ------------------------------------------- 14. the inbound direction is unchanged

test('14. Vietnamese -> English still works (no regression in the inbound direction)', async () => {
    const { translator, calls } = makeTranslator(() => reply(SOURCE));
    const result = await translator.toEnglish(VI, 'vi');
    assert.deepStrictEqual(result, { ok: true, text: SOURCE, reason: null });
    assert.ok(calls[0].body.messages[1].content.indexOf('from Vietnamese into English') !== -1);
    assert.ok(calls[0].body.messages[0].content.indexOf('Vietnamese') !== -1);
});
