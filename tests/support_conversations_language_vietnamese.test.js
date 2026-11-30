'use strict';

/**
 * Native in-app support - the language vocabulary must accept Vietnamese.
 *
 * REPORTED FAILURE (production log):
 *   [native-support] POST /api/support/conversations new row for relation
 *   "support_conversations" violates check constraint
 *   "support_conversations_language_check"
 *
 * ROOT CAUSE
 *   public/native-support.js posts the widget's current UI language with the
 *   conversation; services/NativeSupport.js already lists 'vi' in LANGUAGES, so
 *   normalizeLanguage('vi') stays 'vi' and the INSERT carries it. Migration 063
 *   widened telegram_support_conversations only, so the native table still had
 *   059's six-language CHECK and every Vietnamese thread failed with SQLSTATE
 *   23514 -> the route's wrap() answered 500.
 *
 * WHAT THIS SUITE DOES
 *   It never trusts a hand-written vocabulary: the allowed values are PARSED OUT
 *   OF THE MIGRATIONS, newest definition wins, and that parsed set is what the
 *   database double enforces. So
 *     * truncating the chain at 064 reproduces the production failure (23514/500),
 *     * including 065 makes the same request succeed (201, row.language === 'vi'),
 *   and a future migration that drops a language, adds a data rewrite or touches
 *   an unrelated constraint fails these tests instead of production.
 *
 * The service, the route module and the migration files are the shipped code.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const NS = require('../services/NativeSupport');
const { registerNativeSupportRoutes } = require('../services/nativeSupportRoutes');

const ROOT = path.join(__dirname, '..');
const MIGRATION_DIR = path.join(ROOT, 'supabase', 'migrations');
const NEW_MIGRATION = '065_support_conversations_language_vietnamese.sql';
const CLIENT_WIDGET = fs.readFileSync(path.join(ROOT, 'public', 'native-support.js'), 'utf8');
const ROUTES = fs.readFileSync(path.join(ROOT, 'services', 'nativeSupportRoutes.js'), 'utf8');

const PREVIOUSLY_SUPPORTED = ['en', 'es', 'pt', 'fr', 'ar', 'zh'];
const CONVERSATION_FK = 7;

const migrations = fs.readdirSync(MIGRATION_DIR).filter((f) => f.endsWith('.sql')).sort();
const readMigration = (file) => fs.readFileSync(path.join(MIGRATION_DIR, file), 'utf8');

/** Remove -- comments (literals kept: shape assertions need 'en'). */
function stripComments(sql) {
    return sql.split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');
}

/** Remove comments AND single-quoted literals, so keyword scans cannot lie. */
function sqlStatements(sql) {
    return stripComments(sql).replace(/'(?:[^']|'')*'/g, "''");
}

/**
 * The vocabulary of support_conversations_language_check after applying every
 * migration up to and including `lastFile` (sorted filename order). Multiple
 * ADD CONSTRAINT statements exist (059 + 065); the last one wins, exactly as in
 * Postgres where the later migration drops and replaces the constraint.
 */
function vocabularyAfter(lastFile) {
    let vocabulary = null;
    for (const file of migrations) {
        if (lastFile && file > lastFile) break;
        const sql = readMigration(file);
        const re = /ADD CONSTRAINT\s+support_conversations_language_check\s+CHECK\s*\(\s*language\s+IN\s*\(([^)]*)\)\s*\)/gi;
        let match;
        while ((match = re.exec(sql)) !== null) {
            vocabulary = match[1]
                .split(',')
                .map((part) => part.trim().replace(/^'/, '').replace(/'$/, ''))
                .filter(Boolean);
        }
    }
    return vocabulary;
}

/**
 * Every `<name> ... CHECK (<body>)` pair the file declares, normalised to single
 * spaces so 059's formatting and 065's harness formatting can be compared as
 * content. Constraint names are unique per table, so a plain map is enough.
 */
function constraintDefinitions(sql) {
    const out = {};
    const re = /ADD CONSTRAINT\s+(support_conversations_[a-z_]+_check)\s+CHECK\s*\(([\s\S]*?)\)\s*[,;]/g;
    let match;
    while ((match = re.exec(stripComments(sql))) !== null) {
        out[match[1]] = match[2].replace(/\s+/g, ' ').trim();
    }
    return out;
}

const UNRELATED_CONSTRAINTS = [
    'support_conversations_category_check',
    'support_conversations_status_check',
    'support_conversations_context_check',
    'support_conversations_unread_check'
];

const EXPECTED_LANGUAGE_VALUES = ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'];

// ------------------------------------------------------- the database double

/**
 * In-memory support_conversations enforcing the CHECK parsed from the
 * migrations. An out-of-vocabulary INSERT throws the same SQLSTATE and the same
 * message Postgres produces, which is what makes the pre-065 failure visible.
 */
function createConversationClient(vocabulary) {
    const rows = [];
    let nextId = 500;

    function builder() {
        const state = { conds: [], order: null, limit: null, op: 'select', payload: null, single: false };
        const api = {
            select() { if (state.op !== 'insert' && state.op !== 'update') state.op = 'select'; return api; },
            insert(payload) { state.op = 'insert'; state.payload = payload; return api; },
            update(patch) { state.op = 'update'; state.payload = patch; return api; },
            eq(col, val) { state.conds.push((row) => row[col] === val); return api; },
            neq(col, val) { state.conds.push((row) => row[col] !== val); return api; },
            order(col, opts) { state.order = { col, ascending: !opts || opts.ascending !== false }; return api; },
            limit(n) { state.limit = n; return api; },
            single() { state.single = true; return api; },
            maybeSingle() { state.single = true; return api; },
            then(resolve, reject) {
                try { resolve({ data: execute(), error: null }); } catch (err) { reject(err); }
            }
        };

        function execute() {
            if (state.op === 'insert') {
                const row = state.payload;
                if (vocabulary.indexOf(row.language) === -1) {
                    // Exactly what Postgres reports for a failed CHECK.
                    const err = new Error('new row for relation "support_conversations" violates check constraint "support_conversations_language_check"');
                    err.code = '23514';
                    throw err;
                }
                const clash = rows.some((r) => r.user_id === row.user_id && r.status !== 'resolved');
                if (clash) {
                    const err = new Error('duplicate key value violates unique constraint "support_conversations_one_active"');
                    err.code = '23505';
                    throw err;
                }
                const copy = Object.assign({
                    id: ++nextId,
                    status: 'open',
                    unread_for_customer: 0,
                    unread_for_admin: 0,
                    context: {}
                }, row);
                rows.push(copy);
                return state.single ? JSON.parse(JSON.stringify(copy)) : [JSON.parse(JSON.stringify(copy))];
            }

            let found = rows.filter((row) => state.conds.every((cond) => cond(row)));
            if (state.op === 'update') {
                found.forEach((row) => Object.assign(row, state.payload));
                return state.single ? Object.assign({}, found[0]) : found.map((r) => Object.assign({}, r));
            }
            if (state.order) {
                found = found.slice().sort((a, b) => {
                    const av = a[state.order.col];
                    const bv = b[state.order.col];
                    if (av === bv) return 0;
                    if (av == null) return 1;
                    if (bv == null) return -1;
                    return (av < bv ? -1 : 1) * (state.order.ascending ? 1 : -1);
                });
            }
            if (state.limit) found = found.slice(0, state.limit);
            const plain = found.map((row) => JSON.parse(JSON.stringify(row)));
            if (!state.single) return plain;
            return plain[0] || null;
        }

        return api;
    }

    return {
        from(table) {
            assert.strictEqual(table, 'support_conversations', 'this double only models the conversations table');
            return builder();
        },
        _rows: rows
    };
}

function createService(client) {
    return NS.createNativeSupportService({
        supabase: client,
        notify: async function () {},
        notifyAdmins: async function () {},
        logger: { warn: function () {}, info: function () {} }
    });
}

/** Boot the REAL route module on a real HTTP server, like server.js mounts it. */
async function withApp(vocabulary, run) {
    const client = createConversationClient(vocabulary);
    const service = createService(client);
    const app = express();
    app.use(express.json());
    registerNativeSupportRoutes(app, {
        support: service,
        authMiddleware: function (req, res, next) { req.user = { id: CONVERSATION_FK }; next(); },
        adminMiddleware: function (req, res, next) { next(); },
        supabaseAdmin: null,
        isEnabled: function () { return true; }
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
        return await run({ base, client, service });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

/** Capture what the route's wrap() logs (the production log line under test). */
async function captureErrors(run) {
    const original = console.error;
    const lines = [];
    console.error = function () {
        lines.push(Array.prototype.slice.call(arguments).map(String).join(' '));
    };
    try {
        const result = await run();
        return { result, lines };
    } finally {
        console.error = original;
    }
}

// ------------------------------------------------------------- 1. the history

test('the chain defines support_conversations.language in 059 and widens it in 065', () => {
    const defining = migrations.filter((f) => /ADD CONSTRAINT\s+support_conversations_language_check/.test(readMigration(f)));
    assert.deepStrictEqual(defining, [
        '059_native_support.sql',
        NEW_MIGRATION
    ], 'the vocabulary is introduced by 059 and changed only by 065');
});

test('059 shipped six languages and NO Vietnamese - that is the bug', () => {
    const vocabulary = vocabularyAfter('064_telegram_support_language_source.sql');
    assert.deepStrictEqual(vocabulary, PREVIOUSLY_SUPPORTED,
        'before 065 the native table accepts exactly the six UI languages');
    assert.ok(vocabulary.indexOf('vi') === -1,
        'and therefore rejects the vi the widget already sends');
});

test('after 065 the vocabulary is the previous six plus vi, and nothing is lost', () => {
    const vocabulary = vocabularyAfter(NEW_MIGRATION);
    assert.deepStrictEqual(vocabulary, PREVIOUSLY_SUPPORTED.concat(['vi']),
        'one added language, order preserved');
    for (const lang of PREVIOUSLY_SUPPORTED) {
        assert.ok(vocabulary.indexOf(lang) !== -1, 'previously supported language kept: ' + lang);
    }
    assert.ok(vocabulary.indexOf('vi') !== -1, 'Vietnamese is now storable');
});

test('065 is forward-only: it never rewrites data, drops a column or touches another table', () => {
    const sql = readMigration(NEW_MIGRATION);
    const statements = sqlStatements(sql);

    assert.ok(!/\bINSERT\s+INTO\b/i.test(statements), 'no INSERT: existing rows are never created');
    assert.ok(!/\bUPDATE\s+public\./i.test(statements), 'no UPDATE: no stored language is rewritten');
    assert.ok(!/\bDELETE\s+FROM\b/i.test(statements), 'no DELETE');
    assert.ok(!/\bTRUNCATE\b/i.test(statements), 'no TRUNCATE');
    assert.ok(!/\bDROP\s+TABLE\b/i.test(statements), 'no table is dropped');
    assert.ok(!/\bDROP\s+COLUMN\b/i.test(statements), 'no column is dropped');

    const altered = statements.match(/ALTER TABLE\s+[a-z0-9_.]+/gi) || [];
    assert.ok(altered.length > 0, 'the migration does alter the conversations table');
    for (const statement of altered) {
        assert.ok([
            'alter table public.support_conversations',
            'alter table mig065_expected'
        ].indexOf(statement.toLowerCase()) !== -1,
        'ALTERs are limited to the real table and the transaction-local assertion harness, found: ' + statement);
    }
    assert.strictEqual(altered.filter((s) => /support_conversations/i.test(s)).length,
        altered.length - 1, 'exactly one ALTER targets the assertion harness, the rest the real table');
    assert.ok(altered.some((s) => /public\.support_conversations/i.test(s)), 'the real table is altered');
    assert.ok(!/support_messages|telegram_support_conversations|public\.users/.test(statements),
        'the message store, the Telegram store and the account language are untouched');
});

test('065 keeps the column shape and only replaces the language CHECK', () => {
    const sql = readMigration(NEW_MIGRATION);
    const statements = stripComments(sql);

    // Shape re-asserted, not changed.
    assert.match(statements, /ALTER COLUMN language SET DEFAULT 'en'/);
    assert.match(statements, /ALTER COLUMN language SET NOT NULL/);
    assert.ok(!/ALTER COLUMN language (DROP|TYPE)/i.test(statements), 'the column is never retyped or made nullable');

    // Exactly the language constraint is dropped.
    const dropped = statements.match(/DROP CONSTRAINT IF EXISTS\s+([a-z_]+)/gi) || [];
    assert.deepStrictEqual(dropped.map((s) => s.replace(/DROP CONSTRAINT IF EXISTS\s+/i, '')),
        ['support_conversations_language_check'],
        'only the language constraint is replaced; the four others are left alone');

    const declared = constraintDefinitions(sql);
    for (const other of UNRELATED_CONSTRAINTS) {
        assert.ok(!new RegExp('DROP CONSTRAINT[^;]*' + other).test(statements),
            '065 must not drop ' + other);
        assert.ok(Object.prototype.hasOwnProperty.call(declared, other),
            '065 re-declares ' + other + ' on the assertion harness, which is how its definition is compared');
    }
});

test('065 is idempotent, transactional and self-checking', () => {
    const sql = readMigration(NEW_MIGRATION);
    const statements = sqlStatements(sql);

    assert.match(statements, /DROP CONSTRAINT IF EXISTS support_conversations_language_check/,
        're-running is a no-op because the drop tolerates an absent constraint');
    assert.strictEqual((statements.match(/^\s*BEGIN;/gm) || []).length, 1, 'one transaction');
    assert.strictEqual((statements.match(/^\s*COMMIT;/gm) || []).length, 1, 'one commit');
    assert.strictEqual(sql.split('$$').length % 2, 1, 'dollar-quoted blocks are balanced');

    // Pre-flight refuses to continue on data it cannot widen.
    assert.match(sql, /WHERE language IS NULL/);
    assert.match(sql, /WHERE language NOT IN \('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'\)/);
    assert.match(sql, /RAISE EXCEPTION/, 'it fails loudly instead of guessing');

    // The self-check proves the target state and that nothing else moved.
    assert.match(sql, /information_schema\.columns/);
    assert.match(sql, /pg_get_constraintdef/);
    assert.match(sql, /is_nullable/);
    assert.match(sql, /column_default/);
    assert.match(sql, /CREATE TEMP TABLE mig065_rows_before/);
    assert.match(sql, /IF v_rows <> v_rows_before THEN/, 'the row count is proven unchanged');
    assert.match(sql, /065 self-check passed/);
});

test('the self-check compares COMPLETE definitions compiled on the server - no substring matching', () => {
    const sql = readMigration(NEW_MIGRATION);

    // The four unrelated constraints are no longer "checked" by looking for a
    // word inside the definition. Every substring probe is gone.
    for (const probe of ['%deposit%', '%general%', '%assigned%', '%resolved%',
        '%jsonb_typeof%', '%unread_for_customer%', '%unread_for_admin%']) {
        assert.strictEqual(sql.indexOf(probe), -1,
            'no substring probe for ' + probe + ' may remain in the self-check');
    }
    assert.ok(!/v_(other|definition)\s+(NOT\s+)?LIKE/i.test(sql),
        'the constraint definitions are compared by equality, never with LIKE');

    // The expected shape is COMPILED by the server: a transaction-local table
    // with the same columns carries the same constraint text, so
    // pg_get_constraintdef() renders both sides identically on any PostgreSQL
    // version (a hard-coded string would encode one version's parenthesisation).
    assert.match(sql, /CREATE TEMP TABLE mig065_expected \(\n[\s\S]*?\n\) ON COMMIT DROP;/,
        'the column list comes first, then ON COMMIT DROP (see the clause-order test)');
    assert.match(sql, /c\.conrelid = 'mig065_expected'::regclass/);
    assert.match(sql, /c\.conrelid = 'public\.support_conversations'::regclass/);

    // ... and the comparison is a complete-string equality on every one of them.
    assert.match(sql, /IF v_actual IS DISTINCT FROM v_expected THEN/);
    assert.match(sql, /does not match the expected definition\. Expected: % \| actual: %/,
        'the failure prints both complete definitions');
    assert.match(sql, /is missing from public\.support_conversations/,
        'a vanished constraint is named');

    // The harness declares the same column types the real constraints depend on.
    const harness = sql.slice(sql.indexOf('CREATE TEMP TABLE mig065_expected'),
        sql.indexOf('ALTER TABLE mig065_expected'));
    assert.match(harness, /category\s+TEXT\s+NOT NULL/);
    assert.match(harness, /status\s+TEXT\s+NOT NULL/);
    assert.match(harness, /language\s+TEXT\s+NOT NULL/);
    assert.match(harness, /context\s+JSONB\s+NOT NULL/);
    assert.match(harness, /unread_for_customer\s+INTEGER\s+NOT NULL/);
    assert.match(harness, /unread_for_admin\s+INTEGER\s+NOT NULL/);
});

test('every CREATE TEMP TABLE in 065 uses legal clause order', () => {
    const sql = readMigration(NEW_MIGRATION);
    // Comment lines mention the illegal form while explaining it, so the
    // structural scan runs on the executable text.
    const code = sql.replace(/--[^\n]*/g, '');

    // Production regression (SQLSTATE 42601 at the "("): in the column-list form
    // the grammar is `CREATE TEMP TABLE name ( ... ) ON COMMIT DROP`, so ON COMMIT
    // must follow the closing parenthesis. Before it is only legal in the
    // `CREATE TABLE ... AS` form, where it sits between the name and AS.
    assert.strictEqual(sql.indexOf('CREATE TEMP TABLE mig065_expected ON COMMIT DROP ('), -1,
        'ON COMMIT DROP must not precede the column list');
    assert.match(code, /CREATE TEMP TABLE mig065_expected \(\n[\s\S]*?\n\) ON COMMIT DROP;/,
        'the harness declares its columns first, then ON COMMIT DROP');
    assert.match(code, /CREATE TEMP TABLE mig065_rows_before ON COMMIT DROP AS\nSELECT COUNT\(\*\)::BIGINT AS row_count FROM public\.support_conversations;/,
        'the snapshot uses the CREATE TABLE ... AS form, where ON COMMIT precedes AS');

    const creates = code.match(/CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE[\s\S]*?;/gi) || [];
    assert.strictEqual(creates.length, 2, '065 declares exactly two transaction-local tables');
    for (const statement of creates) {
        const at = statement.search(/ON\s+COMMIT/i);
        if (at === -1) continue;
        const before = statement.slice(0, at);
        const after = statement.slice(at);
        assert.ok(/\)\s*$/.test(before)
            || /^ON\s+COMMIT\s+(?:DROP|DELETE\s+ROWS|PRESERVE\s+ROWS)\s+AS\b/i.test(after),
        'ON COMMIT must follow the ")" (column-list form) or precede AS (CREATE TABLE ... AS form), '
            + 'found: ' + statement.replace(/\s+/g, ' ').slice(0, 90));
    }

    // Both tables are transaction-local, so nothing outlives the migration.
    assert.strictEqual((code.match(/ON COMMIT DROP/g) || []).length, 2,
        'both temp tables are dropped on commit');
});

test('the assertion harness mirrors the constraint definitions 059 declared', () => {
    const from059 = constraintDefinitions(readMigration('059_native_support.sql'));
    const from065 = constraintDefinitions(readMigration(NEW_MIGRATION));

    for (const name of UNRELATED_CONSTRAINTS) {
        assert.ok(from059[name], '059 declares ' + name);
        assert.ok(from065[name], '065 re-declares ' + name + ' on the assertion harness');
        assert.strictEqual(from065[name], from059[name],
            name + ' must carry exactly the rule 059 declared, otherwise the comparison would '
            + 'validate the wrong thing');
    }

    // The one definition that intentionally changes: the language vocabulary.
    assert.strictEqual(from059.support_conversations_language_check,
        "language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh')");
    assert.strictEqual(from065.support_conversations_language_check,
        "language IN ('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi')");

    // Five constraints are compiled and compared; adding a sixth is a review event.
    assert.deepStrictEqual(Object.keys(from065).sort(),
        UNRELATED_CONSTRAINTS.concat(['support_conversations_language_check']).sort());
});

test('the language check pins the exact seven values and rejects anything extra', () => {
    const sql = readMigration(NEW_MIGRATION);

    assert.ok(sql.indexOf("regexp_matches(v_actual, $re$'([^']*)'$re$, 'g')") !== -1,
        'every quoted literal of the live definition is extracted, in order');
    assert.match(sql, /v_values IS DISTINCT FROM ARRAY\['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'\]::TEXT\[\]/,
        'the extracted list is compared with the exact seven values');
    assert.match(sql, /IF v_values IS DISTINCT FROM/, 'array equality, not a containment test');
    assert.match(sql, /found % value\(s\) \[%\] in %/, 'the failure names the values it found');
    assert.match(sql, /array_to_string\(v_values, ', '\)/);
});

test('mirror: the value rule accepts exactly seven values and rejects additions, gaps and duplicates', () => {
    // The authoritative checks are 6b (exact value array) and 6c (complete
    // definition equality). This mirror executes the RULE of 6b so the accept /
    // reject matrix is visible in CI without a database.
    function valuesOf(definition) {
        const found = [];
        const re = /'([^']*)'/g;
        let match;
        while ((match = re.exec(definition)) !== null) found.push(match[1]);
        return found;
    }
    function verdict(definition) {
        const values = valuesOf(definition);
        if (values.length !== EXPECTED_LANGUAGE_VALUES.length) return 'wrong-values';
        if (values.some((value, index) => value !== EXPECTED_LANGUAGE_VALUES[index])) return 'wrong-values';
        return 'ok';
    }

    const pg12 = "CHECK ((language = ANY (ARRAY['en'::text, 'es'::text, 'pt'::text, 'fr'::text, "
        + "'ar'::text, 'zh'::text, 'vi'::text])))";
    const legacy = "CHECK ((((language)::text = ANY ((ARRAY['en'::character varying, "
        + "'es'::character varying, 'pt'::character varying, 'fr'::character varying, "
        + "'ar'::character varying, 'zh'::character varying, 'vi'::character varying])::text[]))))";

    assert.strictEqual(verdict(pg12), 'ok');
    assert.strictEqual(verdict(legacy), 'ok',
        'a different deparse style must still pass the value rule (that is why 6c compiles both sides)');

    assert.strictEqual(verdict(pg12.replace("'vi'::text", "'vi'::text, 'de'::text")), 'wrong-values',
        'an ADDED language is rejected');
    assert.strictEqual(verdict(pg12.replace(", 'vi'::text", '')), 'wrong-values',
        'a missing language is rejected');
    assert.strictEqual(verdict(pg12.replace("'vi'::text", "'en'::text")), 'wrong-values',
        'a duplicated value is rejected');
    assert.strictEqual(verdict(pg12.replace("'en'::text", "'EN'::text")), 'wrong-values',
        'the comparison is case-sensitive');
    assert.strictEqual(verdict("CHECK ((language <> 'en'::text))"), 'wrong-values');
    assert.strictEqual(verdict('CHECK ((language IS NOT NULL))'), 'wrong-values',
        'a definition with no literals at all cannot pass');

    // An inverted operator keeps the same seven literals, so 6b alone cannot see
    // it - which is precisely why 6c compares the complete definition string.
    const inverted = "CHECK ((language <> ALL (ARRAY['en'::text, 'es'::text, 'pt'::text, "
        + "'fr'::text, 'ar'::text, 'zh'::text, 'vi'::text])))";
    assert.strictEqual(verdict(inverted), 'ok',
        'the value rule is blind to the operator; the definition comparison is not');
    assert.notStrictEqual(inverted.replace(/\s+/g, ' '), pg12.replace(/\s+/g, ' '),
        'the complete-definition comparison does distinguish the inverted form');
});

test('065 is ordered after every existing migration and uses the next free number', () => {
    assert.ok(migrations.indexOf(NEW_MIGRATION) !== -1, 'the migration exists with the pinned name');
    const previous = migrations[migrations.indexOf(NEW_MIGRATION) - 1];
    assert.match(previous, /^064_/, 'it sorts directly after 064');
    const prefixes = migrations.map((f) => f.slice(0, 3));
    assert.strictEqual(new Set(prefixes).size, prefixes.length, 'no duplicate migration number');
    assert.strictEqual(migrations.filter((f) => f === NEW_MIGRATION).length, 1);
});

test('the runtime already supports vi - only the SQL was behind', () => {
    assert.ok(NS.LANGUAGES.indexOf('vi') !== -1, 'the service lists Vietnamese');
    assert.strictEqual(NS.normalizeLanguage('vi'), 'vi');
    assert.strictEqual(NS.normalizeLanguage('VI'), 'vi', 'case is normalized');
    assert.strictEqual(NS.normalizeLanguage('vi-VN'), 'vi', 'a regional tag keeps its base language');
    assert.strictEqual(NS.normalizeLanguage('xx'), 'en', 'an unknown value still falls back to en');
    assert.ok(NS.SERVICE_COPY.vi && NS.SERVICE_COPY.vi.received, 'the Vietnamese copy exists');
});

test('the widget sends the UI language and the route forwards it verbatim', () => {
    assert.match(CLIENT_WIDGET, /language:\s*\(typeof currentLang === 'string' \? currentLang : 'en'\)/,
        'the widget posts the active UI language');
    assert.match(ROUTES, /language:\s*body\.language/, 'the route passes it through to the service');
    assert.match(ROUTES, /console\.error\('\[native-support\]', req\.method, req\.path/,
        'and a rejected insert is logged exactly as production reported it');
});

// ---------------------------------------------- 2. behaviour before the change

test('BEFORE 065: a Vietnamese conversation is rejected with 23514 and the route answers 500', async () => {
    const before = vocabularyAfter('064_telegram_support_language_source.sql');
    const { result, lines } = await captureErrors(() => withApp(before, async ({ base }) => {
        const res = await fetch(base + '/api/support/conversations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ category: 'deposit', language: 'vi' })
        });
        return { status: res.status, body: await res.json() };
    }));

    assert.strictEqual(result.status, 500, 'the customer got a server error, not a thread');
    assert.deepStrictEqual(result.body, { ok: false, error: 'Server error' });
    assert.ok(lines.some((line) => line.indexOf('violates check constraint "support_conversations_language_check"') !== -1),
        'and the log line matches the production report: ' + lines.join(' | '));
});

// ----------------------------------------------- 3. behaviour after the change

test('AFTER 065: a Vietnamese conversation is created (201) and stored as vi', async () => {
    const after = vocabularyAfter(NEW_MIGRATION);
    await withApp(after, async ({ base, client }) => {
        const res = await fetch(base + '/api/support/conversations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ category: 'deposit', language: 'vi' })
        });
        assert.strictEqual(res.status, 201);
        const body = await res.json();
        assert.strictEqual(body.ok, true);
        assert.strictEqual(body.created, true);
        assert.strictEqual(body.conversation.language, 'vi', 'the thread remembers Vietnamese');
        assert.strictEqual(body.conversation.category, 'deposit', 'and the arrival context');
        assert.strictEqual(client._rows.length, 1);
        assert.strictEqual(client._rows[0].language, 'vi');
    });
});

test('AFTER 065: every previously supported language still creates a conversation', async () => {
    const after = vocabularyAfter(NEW_MIGRATION);
    for (const language of PREVIOUSLY_SUPPORTED) {
        await withApp(after, async ({ base }) => {
            const res = await fetch(base + '/api/support/conversations', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ language })
            });
            assert.strictEqual(res.status, 201, language + ' must still work');
            const body = await res.json();
            assert.strictEqual(body.conversation.language, language);
        });
    }
});

test('AFTER 065: the second request resumes the existing thread instead of duplicating it', async () => {
    const after = vocabularyAfter(NEW_MIGRATION);
    await withApp(after, async ({ base, client }) => {
        const post = () => fetch(base + '/api/support/conversations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ language: 'vi' })
        });
        assert.strictEqual((await post()).status, 201);
        const second = await post();
        assert.strictEqual(second.status, 201);
        const body = await second.json();
        assert.strictEqual(body.created, false, 'the active thread is reused');
        assert.strictEqual(client._rows.length, 1, 'one thread per customer, as 059 requires');
    });
});

test('AFTER 065: an unknown language is still coerced to en, so the CHECK is not widened to anything', async () => {
    const after = vocabularyAfter(NEW_MIGRATION);
    await withApp(after, async ({ base }) => {
        const res = await fetch(base + '/api/support/conversations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ language: 'de' })
        });
        assert.strictEqual(res.status, 201);
        const body = await res.json();
        assert.strictEqual(body.conversation.language, 'en', 'de is not supported, so en is stored');
    });
    assert.deepStrictEqual(vocabularyAfter(NEW_MIGRATION), PREVIOUSLY_SUPPORTED.concat(['vi']),
        'the vocabulary is a fixed list, never "anything"');
});

test('AFTER 065: existing rows are preserved - their stored values stay valid', () => {
    const before = vocabularyAfter('064_telegram_support_language_source.sql');
    const after = vocabularyAfter(NEW_MIGRATION);

    // A row that satisfied the old predicate must satisfy the new one: this is
    // the set property behind "preserves existing rows", checked for every value
    // the old constraint allowed rather than for a sample.
    for (const language of before) {
        assert.ok(after.indexOf(language) !== -1,
            'a conversation stored as ' + language + ' stays valid after 065');
    }

    // And the migration itself cannot touch those rows (asserted over the SQL).
    const statements = sqlStatements(readMigration(NEW_MIGRATION));
    assert.ok(!/\b(UPDATE|DELETE|INSERT)\b/i.test(statements.replace(/RAISE (NOTICE|EXCEPTION)[^;]*/gi, '')),
        'no data-modifying statement exists in 065');
});

// ------------------------------------------------- 4. neighbouring constraints

test('the other language-enabled support tables are already current', () => {
    // Telegram support conversations: widened to seven languages by 063.
    const telegram = readMigration('063_telegram_support_language_vietnamese.sql');
    assert.match(telegram, /CHECK \(language IN \('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'\)\)/);

    // Account UI preference: created with seven languages by 062.
    const account = readMigration('062_users_preferred_language.sql');
    assert.match(account, /CHECK \(preferred_language IS NULL OR preferred_language IN \('en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'\)\)/);

    // Marketing content locales stay en/pt/ar by design (services/MarketingContent.js
    // ships exactly those three templates); they are not support languages.
    const marketing = readMigration('038_marketing_broadcast.sql');
    assert.match(marketing, /CHECK \(locale IN \('en', 'pt', 'ar'\)\)/);
});
