/**
 * Migration 070 contract: repair the financial RPC EXECUTE lockdown that 014
 * intended but could never verify.
 *
 * 014 checks its own effect with
 *   pg_get_function_identity_arguments(p.oid) = 'bigint,numeric,text,text,text,text'
 * and that helper renders the DECLARED ARGUMENT NAMES on PostgreSQL 15.18 and
 * 17.12, so the equality is always false and 014 raises. Measured consequence:
 * a single-batch client (the Supabase SQL editor) rolls the REVOKEs back, and
 * `record_trade_safe` - locked by 014 alone - stays executable with the anon key.
 *
 * These pins keep 070 forward-only, idempotent, correctly scoped, and keep 014
 * itself untouched (it is already applied; the repair is a NEW file).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const MIG_DIR = path.join(ROOT, 'supabase', 'migrations');
const FILE_070 = path.join(MIG_DIR, '070_financial_rpc_lockdown_repair.sql');
const FILE_014 = path.join(MIG_DIR, '014_financial_rpc_execute_lockdown.sql');

const SQL = fs.readFileSync(FILE_070, 'utf8');
const SQL_014 = fs.readFileSync(FILE_014, 'utf8');
const BODY = SQL.split('\n').filter(function (line) { return !line.trim().startsWith('--'); }).join('\n');
const BODY_014 = SQL_014.split('\n').filter(function (line) { return !line.trim().startsWith('--'); }).join('\n');

/** `public.name(BIGINT, DECIMAL, ...)` -> `name(bigint,numeric,...)` */
function normaliseSignature(text) {
  const match = String(text).match(/public\.([a-z0-9_]+)\s*\(([^)]*)\)/i);
  if (!match) return null;
  const types = match[2].split(',')
    .map(function (t) { return t.trim().toLowerCase().replace(/\bdecimal\b/, 'numeric').replace(/\s+/g, ''); })
    .filter(Boolean);
  return match[1].toLowerCase() + '(' + types.join(',') + ')';
}

/** Every signature 014 targets with a static REVOKE/GRANT statement. */
function signaturesIn(text) {
  const out = new Set();
  const re = /ON\s+FUNCTION\s+(public\.[a-z0-9_]+\s*\([^)]*\))/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const sig = normaliseSignature(m[1]);
    if (sig) out.add(sig);
  }
  return out;
}

test('1. the repair exists and is forward-only (privileges only)', function () {
  assert.ok(fs.existsSync(FILE_070), '070 must exist');
  // Nothing that could change a body, a signature or a schema object.
  assert.strictEqual(/\bCREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|TABLE|INDEX|POLICY|SCHEMA|TYPE|VIEW|TRIGGER)\b/i.test(BODY), false,
    'no DDL - this migration changes privileges only');
  assert.strictEqual(/\b(ALTER|DROP)\s+(FUNCTION|TABLE|POLICY|SCHEMA|TYPE|VIEW|TRIGGER|COLUMN)\b/i.test(BODY), false,
    'no ALTER/DROP of a schema object');
  assert.strictEqual(/\b(INSERT|UPDATE|DELETE|TRUNCATE|COPY)\b/i.test(BODY), false,
    'no data writes');
  // The only privilege verbs that may appear are REVOKE/GRANT.
  assert.ok(/REVOKE\s+EXECUTE/i.test(BODY) && /GRANT\s+EXECUTE/i.test(BODY), 'it revokes and grants EXECUTE');
});

test('2. it runs as ONE transaction, so a failed self-check leaves nothing half-applied', function () {
  const statements = BODY.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
  assert.strictEqual(statements[0], 'BEGIN;', 'the file opens a transaction');
  assert.strictEqual(statements[statements.length - 1], 'COMMIT;', 'and closes it');
  assert.strictEqual((BODY.match(/\bBEGIN;/g) || []).length, 1, 'exactly one BEGIN');
  assert.strictEqual((BODY.match(/\bCOMMIT;/g) || []).length, 1, 'exactly one COMMIT');
});

test('3. every signature 014 targeted is covered here', function () {
  const targets = signaturesIn(SQL_014);
  assert.ok(targets.size >= 4, 'sanity: 014 targets several signatures, found ' + targets.size);
  const explicit = signaturesIn(SQL);
  const swept = new Set();
  const sweep = BODY.match(/p\.proname\s+IN\s*\(([^)]+)\)/);
  assert.ok(sweep, 'the overload sweep is present');
  for (const name of sweep[1].split(',')) swept.add(name.trim().replace(/'/g, '').toLowerCase());

  for (const sig of targets) {
    const name = sig.slice(0, sig.indexOf('('));
    assert.ok(
      explicit.has(sig) || swept.has(name),
      'signature ' + sig + ' must be locked explicitly or by the overload sweep'
    );
  }
});

test('4. the two functions that carry money are locked EXPLICITLY, not only by a loop', function () {
  // record_trade_safe is locked by 014 alone; credit_payment_safe is the other
  // money path. Both must be readable statements a reviewer can see.
  for (const sig of [
    'record_trade_safe(bigint,numeric,text,text,text,text)',
    'credit_payment_safe(bigint,bigint,numeric,text,text,text)'
  ]) {
    const name = sig.slice(0, sig.indexOf('('));
    const args = sig.slice(sig.indexOf('(') + 1, -1).split(',');
    const re = new RegExp(
      'REVOKE\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+public\\.' + name + '\\s*\\(\\s*' +
      args.map(function (t) { return t === 'numeric' ? '(?:DECIMAL|NUMERIC)' : t; }).join('\\s*,\\s*') +
      '\\s*\\)\\s+FROM\\s+PUBLIC', 'i');
    assert.match(BODY, re, name + ' must have an explicit REVOKE ... FROM PUBLIC');
    const grant = new RegExp('GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+public\\.' + name + '\\s*\\([^)]*\\)\\s+TO\\s+service_role', 'i');
    assert.match(BODY, grant, name + ' must be granted to service_role explicitly');
  }
});

test('5. the overload sweep revokes PUBLIC first (the bug this file shipped with)', function () {
  // While proacl is NULL the DEFAULT grant to PUBLIC is what makes anon and
  // authenticated executable; revoking only the named roles materialises no ACL
  // and changes nothing. Caught by the self-check on a database that has a
  // paymento_* overload the explicit statements do not name.
  const from = BODY.indexOf('FOR r IN');
  assert.ok(from > -1, 'the overload sweep is present');
  const loop = BODY.slice(from, BODY.indexOf('END LOOP', from));
  const publicAt = loop.indexOf('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC');
  const anonAt = loop.indexOf('REVOKE EXECUTE ON FUNCTION %s FROM anon');
  assert.ok(publicAt > -1, 'the sweep revokes PUBLIC');
  assert.ok(anonAt > publicAt, 'PUBLIC is revoked before the named roles');
  assert.ok(loop.indexOf('REVOKE EXECUTE ON FUNCTION %s FROM authenticated') > publicAt,
    'and before authenticated');
});

test('6. existence and privilege are checked with the catalog, never a rendered argument list', function () {
  assert.strictEqual(/pg_get_function_identity_arguments/.test(BODY), false,
    'the helper 014 used (and that broke it) must not appear in executable text');
  assert.match(BODY, /to_regprocedure\(/, 'existence goes through to_regprocedure()');
  assert.match(BODY, /has_function_privilege\('anon'/, 'effective privilege for anon is checked');
  assert.match(BODY, /has_function_privilege\('authenticated'/, 'and for authenticated');
  assert.match(BODY, /NOT has_function_privilege\('service_role'/, 'and the server path must keep EXECUTE');
  assert.match(BODY, /proacl IS NULL/, 'a NULL acl (default PUBLIC grant) is treated as exposure');
  assert.match(BODY, /aclexplode\(COALESCE\(p\.proacl, '\{\}'::aclitem\[\]\)\)/, 'an explicit PUBLIC grant is detected too');
});

test('7. the self-check can only pass on a genuinely locked database', function () {
  for (const code of ['070 prerequisite missing:', '070 self-check failed:',
    'default-acl:', 'public-grant:', 'anon:', 'authenticated:', 'service_role-denied:']) {
    assert.ok(SQL.includes(code), 'the check reports ' + code);
  }
  // RAISE EXCEPTION must be the last word, not a warning.
  assert.match(BODY, /RAISE\s+EXCEPTION\s+'070 self-check failed/, 'a failure aborts the migration');
});

test('8. it is runnable on a vanilla PostgreSQL (roles are probed, not assumed)', function () {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    assert.match(SQL, new RegExp("FROM pg_roles WHERE rolname = '" + role + "'"), 'role ' + role + ' is probed');
  }
});

test('9. scope: only the three function families 014 named', function () {
  const sweep = SQL.match(/p\.proname\s+IN\s*\(([^)]+)\)/);
  assert.ok(sweep);
  const names = sweep[1].split(',').map(function (n) { return n.trim().replace(/'/g, ''); }).sort();
  assert.deepStrictEqual(names,
    ['credit_payment_safe', 'paymento_credit_user_safe', 'record_trade_safe'],
    'no unrelated function may be swept into the lockdown');
  // And the statements only ever name those three.
  for (const m of BODY.matchAll(/ON\s+FUNCTION\s+public\.([a-z0-9_]+)/gi)) {
    assert.ok(names.includes(m[1]), 'unexpected target ' + m[1]);
  }
});

test('10. 014 is left byte-identical (it is applied; the repair is a new file)', function () {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(FILE_014)).digest('hex');
  assert.strictEqual(hash, '703b0ca2fc787f591b637ee13686ffe4771ee9424ecad2887f3b32a4cc7f3759',
    '014 must not be edited in place - if this fails, revert the edit and put the change in a new migration');
});

test('11. the header states the measured cause, the client dependence and the rollback', function () {
  assert.match(SQL, /argument NAMES/i, 'the real cause is documented');
  assert.match(SQL, /Supabase SQL editor/i, 'the single-batch rollback path is documented');
  assert.match(SQL, /per-statement runner/i, 'and the per-statement path');
  assert.match(SQL, /ORDER: independent of 069/, 'the release order relative to 069 is stated');
  assert.ok(/ROLLBACK/.test(SQL) && /GRANT EXECUTE ON FUNCTION public\.record_trade_safe/.test(SQL),
    'a rollback is documented');
});

test('12. migration count: 070 is the only new file and no number is duplicated', function () {
  const files = fs.readdirSync(MIG_DIR).filter(function (f) { return f.endsWith('.sql'); });
  assert.strictEqual(files.filter(function (f) { return /^070_/.test(f); }).length, 1, 'exactly one 070');
  assert.strictEqual(files.filter(function (f) { return /^069_/.test(f); }).length, 1, 'exactly one 069');
  assert.strictEqual(files.filter(function (f) { return /^071_/.test(f); }).length, 1, 'exactly one 071');
  assert.strictEqual(files.length, 70, '70 migration files (through 071)');
});
