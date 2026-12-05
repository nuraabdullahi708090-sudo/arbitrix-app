'use strict';

/**
 * In-memory Supabase-like client for the withdrawal-email service tests.
 *
 * It models only what the service uses, with the PostgREST semantics that
 * matter for correctness:
 *   - insert honours a UNIQUE constraint on `event_key` (error code 23505);
 *   - update applies filters BEFORE writing, and a filtered update with
 *     `.select()` resolves with the rows it actually touched - which is what
 *     makes the retry claim conditional and therefore single-winner;
 *   - `lte` compares timestamps as strings (UTC ISO-8601 sorts lexicographically).
 *
 * Timestamps are stored exactly as the service writes them, so a test can
 * advance a clock and assert the sweeper's windows.
 */

function clone(row) {
  return JSON.parse(JSON.stringify(row));
}

function compareLe(left, right) {
  if (left === null || left === undefined) return false;
  return String(left) <= String(right);
}

function createStore(seed) {
    const source = seed || {};
    const db = {
        users: (source.users || []).map(clone),
        withdrawals: (source.withdrawals || []).map(clone),
        sandbox_withdrawals: (source.sandbox_withdrawals || []).map(clone),
        withdrawal_email_log: (source.withdrawal_email_log || []).map(clone)
    };
    const state = { inserts: [], queries: [] };

    function tableRows(name) {
        if (!db[name]) db[name] = [];
        return db[name];
    }

    function build(name, action) {
        const filters = [];
        const opts = { limit: null, single: false, patch: null, select: false };

        function matches(row) {
            return filters.every(function (f) {
                const value = row[f.column];
                if (f.op === 'eq') return String(value) === String(f.value);
                if (f.op === 'lte') return compareLe(value, f.value);
                if (f.op === 'in') return f.value.map(String).indexOf(String(value)) !== -1;
                return false;
            });
        }

        function run() {
            const rows = tableRows(name);
            if (action === 'insert') {
                const body = opts.patch;
                const list = Array.isArray(body) ? body : [body];
                const created = [];
                for (const raw of list) {
                    const row = Object.assign({ id: rows.length + 1000, created_at: opts.now }, clone(raw));
                    if (name === 'withdrawal_email_log' && rows.some(function (r) {
                        return String(r.event_key) === String(row.event_key);
                    })) {
                        return {
                            data: null,
                            error: {
                                code: '23505',
                                message: 'duplicate key value violates unique constraint "withdrawal_email_log_event_key_key"'
                            }
                        };
                    }
                    rows.push(row);
                    created.push(clone(row));
                    state.inserts.push({ table: name, row: clone(row) });
                }
                return { data: created, error: null };
            }

            let targets = rows.filter(matches);
            if (action === 'update') {
                targets.forEach(function (row) { Object.assign(row, opts.patch); });
            }
            let result = targets.map(clone);
            if (opts.limit) result = result.slice(0, opts.limit);
            if (opts.single) {
                if (result.length !== 1) {
                    return {
                        data: null,
                        error: result.length === 0
                            ? { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }
                            : { code: 'PGRST116', message: 'multiple rows returned' }
                    };
                }
                return { data: result[0], error: null };
            }
            return { data: result, error: null };
        }

        const builder = {
            eq: function (column, value) { filters.push({ column: column, op: 'eq', value: value }); return builder; },
            lte: function (column, value) { filters.push({ column: column, op: 'lte', value: value }); return builder; },
            in: function (column, value) { filters.push({ column: column, op: 'in', value: value }); return builder; },
            limit: function (n) { opts.limit = n; return builder; },
            select: function () { opts.select = true; return Promise.resolve(run()); },
            single: function () { opts.single = true; return Promise.resolve(run()); },
            maybeSingle: function () { opts.single = true; return Promise.resolve(run()); },
            then: function (resolve, reject) { return Promise.resolve(run()).then(resolve, reject); }
        };
        builder._opts = opts;
        return builder;
    }

    const client = {
        from: function (name) {
            return {
                select: function () { return build(name, 'select'); },
                insert: function (row) { const b = build(name, 'insert'); b._opts.patch = row; return b; },
                update: function (patch) { const b = build(name, 'update'); b._opts.patch = patch; return b; },
                delete: function () { return build(name, 'select'); }
            };
        }
    };

    return {
        client: client,
        db: db,
        rows: function (name) { return db[name] || []; },
        log: function (eventKey) {
            return (db.withdrawal_email_log || []).find(function (row) { return row.event_key === eventKey; });
        },
        inserts: state.inserts
    };
}

module.exports = { createStore };
