'use strict';
/**
 * SQL syntax gate for `supabase/migrations/*.sql`.
 *
 * WHY THIS EXISTS: a migration once shipped
 *   CREATE TEMP TABLE t ON COMMIT DROP ( ... )
 * which PostgreSQL rejects with SQLSTATE 42601 at the "(" - `ON COMMIT` is only
 * legal BEFORE the column list in the `CREATE TABLE ... AS` form, and only AFTER
 * it in the column-list form. No unit test saw it (the suite reads SQL as text)
 * and review read it as a comment; an operator found it. Parsing with the real
 * grammar is the only check that catches this class of defect.
 *
 * HOW: libpg_query (the `pg-query-emscripten` WASM build - the actual PostgreSQL
 * parser) parses every migration, and the real PL/pgSQL parser parses every
 * `DO $$ ... $$` body.
 *
 * WHY ONE CHILD PROCESS PER FILE: the 5.1.0 WASM build degrades after roughly
 * seven parse calls inside one process ("offset is out of bounds"), so each file
 * is parsed in a fresh process and each DO block there gets a fresh instance.
 * That keeps the gate reliable; it costs a fraction of a second per file.
 *
 * The parser is OPTIONAL: it is not a project dependency, so when it is absent
 * this script prints SKIP and succeeds instead of failing an install that comes
 * from package.json. Install it locally with
 *
 *     npm i --no-save --no-package-lock pg-query-emscripten
 *
 * USAGE
 *     node scripts/validate-migrations-syntax.js              # every migration
 *     node scripts/validate-migrations-syntax.js 065_x.sql    # selected files
 *     node scripts/validate-migrations-syntax.js --json       # machine output
 * Exit codes: 0 all good (or parser absent), 1 syntax errors, 2 bad usage.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const MIGRATION_DIR = path.join(ROOT, 'supabase', 'migrations');
const SELF = __filename;

/**
 * Files that do NOT parse, with the reason. They are pre-existing and applied
 * historically, so they are reported instead of rewritten here. An entry that
 * starts parsing again is reported as STALE, so this list cannot rot.
 *
 * 019 line 19 is ` no` with no `--` prefix: a comment continuation lost its
 * marker, so the line is parsed as SQL. The minimal fix is `-- no`; it is left
 * for a separate decision because that migration is already applied.
 */
const KNOWN_UNPARSABLE = {
    '019_meta_event_claims.sql': 'stray " no" line 19 without a comment marker (pre-existing)'
};

function loadParser() {
    try {
        const mod = require('pg-query-emscripten');
        const factory = mod && (mod.default || mod);
        return typeof factory === 'function' ? factory : null;
    } catch (error) {
        return null;
    }
}

function lineOf(text, cursor) {
    return text.slice(0, cursor || 0).split('\n').length;
}

function doBlocks(sql) {
    return [...sql.matchAll(/DO\s+\$(\w*)\$([\s\S]*?)\$\1\$/g)];
}

/** Parse ONE migration file. Runs inside a child process. */
async function parseOneFile(factory, file) {
    const sql = fs.readFileSync(path.join(MIGRATION_DIR, file), 'utf8');
    const failures = [];

    let pg = await factory();
    const whole = pg.parse(sql);
    if (whole && whole.error) {
        failures.push({
            file,
            line: lineOf(sql, whole.error.cursorpos),
            kind: 'statement',
            message: whole.error.message
        });
    }

    const blocks = doBlocks(sql);
    for (const block of blocks) {
        // A fresh instance per call: one instance cannot take many calls in a row.
        pg = await factory();
        const wrapped = 'CREATE FUNCTION mig_probe() RETURNS void AS $body$'
            + block[2] + '$body$ LANGUAGE plpgsql;';
        const result = pg.parsePlpgsql(wrapped);
        if (result && result.error) {
            failures.push({
                file,
                line: lineOf(sql, block.index),
                kind: 'do-block',
                message: result.error.message
            });
        }
    }

    return { file, blocks: blocks.length, failures };
}

function runChild(file) {
    const child = spawnSync(process.execPath, [SELF, '--child', file], { encoding: 'utf8' });
    const line = (child.stdout || '').trim().split('\n').filter(Boolean).pop();
    try {
        return JSON.parse(line);
    } catch (error) {
        const stderr = (child.stderr || '').trim().split('\n').filter(Boolean).pop() || 'no output';
        return { file, blocks: 0, failures: [{ file, line: 0, kind: 'child', message: stderr }] };
    }
}

async function main() {
    const args = process.argv.slice(2);

    // ------------------------------------------------ child mode
    if (args[0] === '--child') {
        const factory = loadParser();
        if (!factory) {
            console.log(JSON.stringify({ file: args[1], blocks: 0, failures: [], skipped: true }));
            return;
        }
        console.log(JSON.stringify(await parseOneFile(factory, args[1])));
        return;
    }

    // ------------------------------------------------ parent mode
    const json = args.includes('--json');
    const selected = args.filter((a) => !a.startsWith('--'));
    const all = fs.readdirSync(MIGRATION_DIR).filter((f) => f.endsWith('.sql')).sort();
    const files = selected.length ? selected.map((f) => path.basename(f)) : all;

    const unknown = files.filter((f) => all.indexOf(f) === -1);
    if (unknown.length) {
        console.error('not a migration: ' + unknown.join(', '));
        process.exit(2);
    }

    if (!loadParser()) {
        const reason = 'pg-query-emscripten is not installed '
            + '(npm i --no-save --no-package-lock pg-query-emscripten)';
        if (json) {
            console.log(JSON.stringify({
                ok: true, skipped: true, reason, checkedFiles: 0, checkedBlocks: 0, failures: []
            }, null, 2));
        } else {
            console.log('SKIP: ' + reason);
        }
        return;
    }

    const failures = [];
    const stale = [];
    let checkedFiles = 0;
    let checkedBlocks = 0;

    for (const file of files) {
        const result = runChild(file);

        if (KNOWN_UNPARSABLE[file]) {
            const stillFailing = result.failures.length > 0;
            if (!stillFailing) stale.push(file);
            if (!json) {
                console.log('allow-listed: ' + file + ' - ' + KNOWN_UNPARSABLE[file]);
                if (!stillFailing) console.log('  STALE: parses again - remove it from KNOWN_UNPARSABLE');
            }
            continue;
        }

        checkedFiles += 1;
        checkedBlocks += result.blocks;
        failures.push(...result.failures);
    }

    const ok = failures.length === 0 && stale.length === 0;

    if (json) {
        console.log(JSON.stringify({
            ok, skipped: false, checkedFiles, checkedBlocks, failures, staleAllowList: stale
        }, null, 2));
    } else {
        for (const failure of failures) {
            console.log('FAIL ' + failure.file + ':' + failure.line + ' (' + failure.kind + '): ' + failure.message);
        }
        console.log(checkedFiles + ' file(s), ' + checkedBlocks + ' DO block(s) parsed with the PostgreSQL grammar');
        console.log(ok ? 'RESULT: ALL STATEMENTS PARSE' : 'RESULT: SYNTAX ERRORS PRESENT');
    }
    process.exitCode = ok ? 0 : 1;
}

main().catch((error) => {
    console.error(error && error.stack ? error.stack : String(error));
    process.exitCode = 1;
});
