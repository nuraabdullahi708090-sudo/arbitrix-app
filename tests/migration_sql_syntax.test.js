'use strict';

/**
 * SQL syntax gate for the NEWEST migration.
 *
 * WHY: migration 065 shipped `CREATE TEMP TABLE t ON COMMIT DROP ( ... )`, which
 * PostgreSQL rejects with SQLSTATE 42601 at the "(". The unit suite reads SQL as
 * text, so nothing caught it; an operator did, in production. The only check that
 * catches this class of defect is the real grammar, so the newest migration is
 * parsed with libpg_query (the actual PostgreSQL parser, `pg-query-emscripten`)
 * and every `DO $$ ... $$` body with the real PL/pgSQL parser.
 *
 * The parsing happens in `scripts/validate-migrations-syntax.js`, which runs one
 * child process per file (that WASM build degrades after ~7 parse calls in one
 * process). This file drives it for the newest migration - the one a change is
 * actually adding - and keeps the suite fast. To gate every migration:
 *
 *     npm i --no-save --no-package-lock pg-query-emscripten
 *     node scripts/validate-migrations-syntax.js
 *
 * The parser is deliberately NOT a project dependency (a WASM artefact that
 * production does not need), so CI skips these tests. The always-on guard for the
 * clause order is `every CREATE TEMP TABLE in 065 uses legal clause order` in
 * tests/support_conversations_language_vietnamese.test.js.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const MIGRATION_DIR = path.join(ROOT, 'supabase', 'migrations');
const SCRIPT = path.join(ROOT, 'scripts', 'validate-migrations-syntax.js');
const SKIP = 'pg-query-emscripten is not installed '
    + '(npm i --no-save --no-package-lock pg-query-emscripten) - SQL grammar check skipped';

function loadParser() {
    try {
        const mod = require('pg-query-emscripten');
        const factory = mod && (mod.default || mod);
        return typeof factory === 'function' ? factory : null;
    } catch (error) {
        return null;
    }
}

const parserFactory = loadParser();
const migrations = fs.readdirSync(MIGRATION_DIR).filter((f) => f.endsWith('.sql')).sort();
const newest = migrations[migrations.length - 1];

test('the newest migration parses with the PostgreSQL grammar, DO blocks included', { skip: parserFactory ? false : SKIP }, () => {
    const child = spawnSync(process.execPath, [SCRIPT, '--json', newest], { encoding: 'utf8' });
    const stdout = (child.stdout || '').trim();
    assert.ok(stdout, 'the gate produced no output (stderr: ' + (child.stderr || '').trim() + ')');

    const report = JSON.parse(stdout);
    assert.strictEqual(report.skipped, false, 'the parser must actually run, not skip');
    assert.deepStrictEqual(report.failures, [], 'the newest migration must parse: ' + JSON.stringify(report.failures));
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.checkedFiles, 1, 'exactly the newest migration is checked');

    // The gate must have checked the DO blocks it claims to check, otherwise a
    // green result would only cover the outer statements.
    const sql = fs.readFileSync(path.join(MIGRATION_DIR, newest), 'utf8');
    const declared = (sql.match(/DO\s+\$(\w*)\$/g) || []).length;
    assert.strictEqual(report.checkedBlocks, declared,
        newest + ' declares ' + declared + ' DO block(s) and all of them must be parsed');
});

test('negative control: the grammar rejects the clause order that broke production', { skip: parserFactory ? false : SKIP }, async () => {
    const pg = await parserFactory();

    const broken = pg.parse('CREATE TEMP TABLE t ON COMMIT DROP (a int);');
    assert.ok(broken.error, 'ON COMMIT before the column list must be a syntax error');
    assert.match(broken.error.message, /syntax error/);

    const valid = pg.parse('CREATE TEMP TABLE t (a int) ON COMMIT DROP;');
    assert.ok(!valid.error, 'the corrected clause order must parse: '
        + (valid.error && valid.error.message));
});

test('the gate is wired into the repository, not an ad-hoc snippet', () => {
    assert.ok(fs.existsSync(SCRIPT), 'scripts/validate-migrations-syntax.js exists');
    const source = fs.readFileSync(SCRIPT, 'utf8');
    assert.match(source, /pg-query-emscripten/, 'it uses the real PostgreSQL parser');
    assert.match(source, /parsePlpgsql/, 'and the PL\/pgSQL parser for DO blocks');
    assert.match(source, /KNOWN_UNPARSABLE/, 'non-parsing historical files are reported, never silently skipped');
    assert.strictEqual(newest, path.basename(newest), 'sanity: the newest migration is a plain file name');
});
