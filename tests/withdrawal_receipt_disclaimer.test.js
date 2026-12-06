'use strict';

/**
 * The customer-facing disclaimer on a withdrawal receipt.
 *
 * WHY: the page and the downloadable PDF used to say the receipt "is not a proof
 * of payment to a third party", which reads defensively on a record the platform
 * itself issues for a COMPLETED withdrawal. Management asked for wording that
 * states what the receipt actually is (a record of the status Kalderix recorded)
 * while keeping the privacy reassurance and NOT claiming independent verification.
 *
 * TWO RENDER SITES, ONE SENTENCE:
 *   - services/WithdrawalReceipts.js  -> the public /receipt/<token> page (served
 *     for production AND sandbox tokens);
 *   - public/index.html               -> renderReceiptCanvas(), which paints the
 *     PNG / JPG, and buildReceiptPdf() embeds that same JPEG, so the download and
 *     the PDF carry exactly the text verified here.
 *
 * The canvas checks execute the REAL renderer against a recording 2D context, so
 * this pins what is drawn rather than what a string looks like.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const RECEIPTS = require('../services/WithdrawalReceipts');

const EXPECTED_NOTE = 'This receipt confirms the withdrawal status recorded by Kalderix at the time of issuance. '
    + 'It serves as a record of the withdrawal transaction and its status within the platform, and does not '
    + 'disclose account, wallet or personal details.';

const RETIRED_SENTENCE = 'not a proof of payment to a third party';

function pageRecord(overrides) {
    return Object.assign({
        amount: 150,
        currency: 'USDT',
        network: 'TRC20',
        reference: 'KX-8F2C41',
        recordedAt: '2026-12-06T14:07:04.751Z',
        simulated: false
    }, overrides || {});
}

/** The rendered <p class="note"> text, with whitespace collapsed. */
function noteFromPage(html) {
    const match = /<p class="note">([\s\S]*?)<\/p>/.exec(html);
    assert.ok(match, 'the receipt page must still render a .note paragraph');
    return match[1].replace(/\s+/g, ' ').trim();
}

function extractFunction(src, name) {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' must exist in public/index.html');
    if (src.slice(start - 6, start) === 'async ') start -= 6;
    let i = src.indexOf('{', start);
    let depth = 0;
    for (; i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
    }
    throw new Error(name + ' is not brace-matched');
}

/**
 * Run the real renderReceiptCanvas() against a 2D context that records every
 * fillText call, so the assertion is about pixels-to-be, not source text.
 */
function renderCanvasText(record) {
    const drawn = [];
    const context = {
        fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left',
        fillRect() {}, beginPath() {}, roundRect() {}, rect() {}, fill() {}, stroke() {},
        moveTo() {}, lineTo() {},
        measureText(text) { return { width: String(text).length * 10 }; },
        fillText(text, x, y) { drawn.push({ text: String(text), x, y }); }
    };
    const canvas = {
        width: 0, height: 0,
        getContext() { return context; }
    };
    const sandbox = {
        document: { createElement() { return canvas; } },
        BRAND: { name: 'Kalderix' },
        receiptDateLabel: vm.runInNewContext(
            extractFunction(INDEX, 'receiptDateLabel') + '\n;receiptDateLabel;',
            { displayDateTime: require('../services/KxTime').formatDisplayDateTime, APP: {} }
        ),
        console
    };
    vm.createContext(sandbox);
    vm.runInContext(extractFunction(INDEX, 'renderReceiptCanvas') + '\nthis.__render = renderReceiptCanvas;', sandbox);
    sandbox.__render(record);
    return { drawn, canvas };
}

/** The note lines the renderer painted: from its first word up to the footer. */
function canvasNote(drawn) {
    const start = drawn.findIndex(entry => entry.text.indexOf('This receipt confirms') === 0);
    assert.ok(start >= 0, 'the renderer must draw the note');
    const end = drawn.findIndex(entry => entry.text.indexOf('Withdrawal receipt') !== -1 && entry.text.indexOf('\u00b7') !== -1);
    const noteLines = drawn.slice(start, end === -1 ? undefined : end);
    return { lines: noteLines, text: noteLines.map(entry => entry.text).join(' ').replace(/\s+/g, ' ').trim() };
}

test('the public receipt page states the new disclaimer verbatim', () => {
    const html = RECEIPTS.renderReceiptPage(pageRecord());
    assert.strictEqual(noteFromPage(html), EXPECTED_NOTE);
});

test('the sandbox receipt page carries the identical sentence (one wording, both environments)', () => {
    const production = noteFromPage(RECEIPTS.renderReceiptPage(pageRecord()));
    const sandbox = noteFromPage(RECEIPTS.renderReceiptPage(pageRecord({ simulated: true })));
    assert.strictEqual(sandbox, production);
    assert.strictEqual(sandbox, EXPECTED_NOTE);
});

test('the retired "not proof of payment" sentence is gone from the page', () => {
    const html = RECEIPTS.renderReceiptPage(pageRecord());
    assert.ok(!new RegExp(RETIRED_SENTENCE, 'i').test(html), 'the defensive sentence must not render');
    assert.ok(!/proof of payment/i.test(noteFromPage(html)), 'the note must not mention proof of payment');
});

test('the privacy reassurance is kept and reads as part of the same sentence', () => {
    const note = noteFromPage(RECEIPTS.renderReceiptPage(pageRecord()));
    assert.match(note, /does not disclose account, wallet or personal details\.$/);
    // It is integrated: the clause sits inside the second sentence, not as a
    // dangling fragment of the removed wording.
    const second = note.split('. ')[1];
    assert.ok(second.indexOf('platform, and does not disclose') !== -1, 'expected the clause to complete the second sentence');
});

test('the receipt still ASKS nothing of a third party and claims no independent verification', () => {
    const note = noteFromPage(RECEIPTS.renderReceiptPage(pageRecord()));
    ['third party', 'third-party', 'bank transfer', 'verified by', 'confirmed by', 'independently',
        'proof', 'guarantee'].forEach(function (phrase) {
        assert.ok(note.toLowerCase().indexOf(phrase) === -1, 'the note must not claim: ' + phrase);
    });
    assert.match(note, /confirms the withdrawal status recorded by Kalderix at the time of issuance/);
});

test('the sentence is built from BRAND.name so a rename cannot leave it stale', () => {
    const source = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalReceipts.js'), 'utf8');
    assert.ok(source.indexOf("escapeHtml(BRAND.name) + ' at the time of issuance") !== -1,
        'the server note must interpolate the brand, not a literal');
    assert.ok(/const note = 'This receipt confirms the withdrawal status recorded by ' \+ BRAND\.name/.test(INDEX),
        'the canvas note must interpolate the brand, not a literal');
});

test('the canvas renderer (PNG / JPG / PDF source) paints the same sentence', () => {
    const { drawn } = renderCanvasText({
        amount: 150, currency: 'USDT', network: 'TRC20', reference: 'KX-8F2C41',
        recordedAt: '2026-12-06T14:07:04.751Z'
    });
    const note = canvasNote(drawn);
    assert.strictEqual(note.text, EXPECTED_NOTE, 'the downloadable receipt must carry the same wording');
    assert.ok(note.lines.length >= 2, 'the note must wrap rather than run off the card');
});

test('the canvas note stays inside the receipt card and cannot be clipped', () => {
    const { drawn } = renderCanvasText({
        amount: 150, currency: 'USDT', network: 'TRC20', reference: 'KX-8F2C41',
        recordedAt: '2026-12-06T14:07:04.751Z'
    });
    const note = canvasNote(drawn);
    const CARD_BOTTOM = 150 + 890; // y + h in renderReceiptCanvas
    note.lines.forEach(function (line) {
        assert.ok(line.y < CARD_BOTTOM - 20, 'note line at y=' + line.y + ' would collide with the card edge');
    });
    const footer = drawn[drawn.length - 1];
    assert.strictEqual(footer.text, 'Kalderix \u00b7 Withdrawal receipt', 'the footer must still be the last thing drawn');
});

test('the downloadable receipt carries no remnant of the retired sentence', () => {
    const { drawn } = renderCanvasText({
        amount: 150, currency: 'USDT', network: 'TRC20', reference: 'KX-8F2C41',
        recordedAt: '2026-12-06T14:07:04.751Z'
    });
    const all = drawn.map(entry => entry.text).join(' ').toLowerCase();
    assert.ok(all.indexOf('proof of payment') === -1);
    assert.ok(all.indexOf('third party') === -1);
});

test('no shipped file still renders the retired sentence', () => {
    const files = ['services/WithdrawalReceipts.js', 'public/index.html'];
    files.forEach(function (file) {
        const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
        assert.ok(!new RegExp(RETIRED_SENTENCE, 'i').test(text), file + ' still contains the retired sentence');
    });
});

test('the receipt layout hooks are untouched (the change is text only)', () => {
    const html = RECEIPTS.renderReceiptPage(pageRecord());
    ['class="note"', 'class="amount"', 'class="pill"', 'class="eyebrow"', 'class="row"', 'class="actions"']
        .forEach(function (hook) {
            assert.ok(html.indexOf(hook) !== -1, 'layout hook missing: ' + hook);
        });
    // The .note rule itself (typography / spacing) must still be in the stylesheet.
    const style = RECEIPTS.receiptScriptHash ? fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalReceipts.js'), 'utf8') : '';
    assert.match(style, /\.note \{/);
    assert.match(style, /\.note \{[^}]*font-size/);
});

test('the change is display-only: nothing in the money path was touched', () => {
    const source = fs.readFileSync(path.join(ROOT, 'services', 'WithdrawalReceipts.js'), 'utf8');
    assert.ok(source.indexOf("rpc('ensure_withdrawal_receipt'") !== -1);
    assert.ok(source.indexOf("rpc('get_withdrawal_receipt'") !== -1);
    // The module never writes money: no balance/ledger vocabulary in executable code.
    const code = source.split('\n').filter(line => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
    assert.ok(!/live_balance|bonus_balance|record_trade_safe|credit_payment_safe/.test(code),
        'the receipt module must stay read-only with respect to money');
});
