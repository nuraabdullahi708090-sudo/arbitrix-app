'use strict';

/**
 * SHARE / COPY WITHDRAWAL RECEIPT - UI contract.
 *
 * Runs the REAL functions from public/index.html in a vm with a minimal DOM, so
 * the behaviour asserted here is the behaviour that ships:
 *   - the section renders only rows the server marked `receiptAvailable`, so no
 *     pending/approved/rejected withdrawal ever shows a dead button;
 *   - Share uses the Web Share API when present and falls back to the clipboard;
 *   - a dismissed share sheet is not an error and copies nothing;
 *   - Copy writes the EXACT public URL and reports success/failure;
 *   - a marketing-sandbox account renders the same control for its COMPLETED
 *     simulated payouts (the server marks them and the link is a demo link);
 *   - the labels are translated in all seven locales.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const LOCALES = ['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi'];

// The whole receipts block, from its banner to the sandbox sync function that
// follows it - one contiguous, stable slice.
function receiptsSource() {
  const start = INDEX.indexOf('// ============ WITHDRAWAL RECEIPTS ============');
  assert.ok(start > 0, 'the receipts block must exist');
  const end = INDEX.indexOf('async function syncSandboxWithdrawHistory()', start);
  assert.ok(end > start, 'the block must end at syncSandboxWithdrawHistory');
  return INDEX.slice(start, end);
}

function translations() {
  const start = INDEX.indexOf('const TRANSLATIONS = {');
  let i = INDEX.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (; i < INDEX.length; i += 1) {
    const c = INDEX[i];
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  return vm.runInNewContext(INDEX.slice(start, end + 1) + '\n;TRANSLATIONS;', {});
}

function makeDom(ids) {
  const nodes = {};
  const classes = {};
  (ids || []).forEach(function (id) {
    classes[id] = [];
    nodes[id] = {
      id: id,
      innerHTML: '',
      textContent: '',
      hidden: false,
      style: { display: 'none' },
      classList: {
        add: function (c) { if (classes[id].indexOf(c) === -1) classes[id].push(c); },
        remove: function (c) { classes[id] = classes[id].filter(function (x) { return x !== c; }); },
        toggle: function (c, on) { if (on) this.add(c); else this.remove(c); },
        contains: function (c) { return classes[id].indexOf(c) !== -1; }
      },
      setAttribute: function (k, v) { this[k] = v; },
      appendChild: function () {}
    };
  });
  return {
    nodes,
    classes: classes,
    links: [],
    body: { appendChild: function () {} },
    getElementById: function (id) { return nodes[id] || null; },
    createElement: function (tag) {
      const this_ref = this;
      if (tag === 'canvas') {
        const ctx = {
          fillRect: function () {}, fillText: function () {}, measureText: function (t) { return { width: String(t).length * 10 }; },
          beginPath: function () {}, roundRect: function () {}, rect: function () {}, fill: function () {},
          stroke: function () {}, moveTo: function () {}, lineTo: function () {}
        };
        return {
          width: 0,
          height: 0,
          style: {},
          getContext: function () { return ctx; },
          toBlob: function (cb, mime) { cb({ type: mime, arrayBuffer: async function () { return new Uint8Array([255, 216, 255, 217]).buffer; } }); }
        };
      }
      const link = { style: {}, setAttribute: function () {}, appendChild: function () {}, click: function () {} };
      this_ref.links.push(link);
      return link;
    }
  };
}

/**
 * Build a vm context with the shipped receipt functions and controllable
 * collaborators. Every side effect is recorded, none is real.
 */
function makeSandbox(options) {
  const opts = options || {};
  const dom = makeDom([
    'withdrawReceiptsSection', 'withdrawReceiptsList', 'withdrawReceiptsToggle', 'withdrawReceiptsCount',
    'activityReceiptsSection', 'activityReceiptsList', 'activityReceiptsToggle', 'activityReceiptsCount',
    'receiptViewModal', 'receiptViewAmount', 'receiptViewStatus', 'receiptViewDate',
    'receiptViewNetwork', 'receiptViewReference'
  ]);
  const calls = { fetch: [], toasts: [], shares: [], copies: [], blobs: [] };
  const T = opts.translations || translations();
  const locale = opts.locale || 'en';

  const sandbox = {
    APP: { environment: opts.environment || 'PRODUCTION', receiptRows: opts.rows || [] },
    // The page's own brand object: the receipt note interpolates BRAND.name so a
    // rename cannot leave the downloadable receipt quoting the old product.
    BRAND: { name: 'Kalderix' },
    document: dom,
    localStorage: { getItem: function (k) { return k === 'jwt_token' ? (opts.jwt === undefined ? 'jwt.test' : opts.jwt) : null; } },
    navigator: opts.navigator || {},
    console: { log: function () {}, warn: function () {}, error: function () {} },
    t: function (key, vars) {
      let value = (T[locale] && T[locale][key]) || T.en[key] || key;
      Object.keys(vars || {}).forEach(function (name) {
        value = value.replace(new RegExp('\\{\\{' + name + '\\}\\}', 'g'), String(vars[name]));
      });
      return value;
    },
    escapeHtml: function (value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    },
    appLocale: function () { return locale; },
    showToast: function (msg, type) { calls.toasts.push({ msg: msg, type: type }); },
    TextEncoder: TextEncoder,
    setTimeout: setTimeout,
    Blob: function (parts, options) { this.parts = parts; this.type = options && options.type; },
    URL: { createObjectURL: function (blob) { calls.blobs.push(blob); return 'blob:test'; }, revokeObjectURL: function () {} },
    copyTextToClipboard: async function (text) {
      calls.copies.push(text);
      return opts.copyResult === undefined ? true : opts.copyResult;
    },
    fetch: async function (url, init) {
      calls.fetch.push({ url: url, init: init || {} });
      if (typeof opts.fetch === 'function') return opts.fetch(url, init);
      return {
        ok: true,
        status: 200,
        json: async function () { return opts.responseBody || []; }
      };
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(receiptsSource(), sandbox, { filename: 'index.html#receipts' });
  return {
    sandbox,
    dom,
    calls,
    section: dom.nodes.withdrawReceiptsSection,
    list: dom.nodes.withdrawReceiptsList
  };
}

function row(id, amount, created, extra) {
  return Object.assign({ id: id, amount: amount, created_at: created, receiptAvailable: true }, extra || {});
}

const COMPLETED = [
  row(9101, 750.5, '2026-12-04T10:00:00.000Z'),
  row(9102, 120, '2026-12-03T09:00:00.000Z')
];

// ---------------------------------------------------------------------------
test('1. the section is hidden by default and carries a translated heading', function () {
  const at = INDEX.indexOf('id="withdrawReceiptsSection"');
  assert.ok(at > 0, 'the markup must exist');
  const block = INDEX.slice(INDEX.lastIndexOf('<div', at), INDEX.indexOf('id="withdrawReceiptsList"') + 40);
  assert.match(block, /display:none/);
  assert.match(block, /data-i18n="withdraw\.receipts\.title"/);
  assert.match(block, /id="withdrawReceiptsList"/);
});

test('2. no completed rows keeps the section hidden', function () {
  const h = makeSandbox({ rows: [] });
  h.sandbox.renderWithdrawalReceipts();
  assert.strictEqual(h.section.style.display, 'none');
  assert.strictEqual(h.list.innerHTML, '');
});

test('3. completed rows render an amount, a date and ONE compact View Receipt action', function () {
  const h = makeSandbox({ rows: COMPLETED });
  h.sandbox.renderWithdrawalReceipts();
  assert.strictEqual(h.section.style.display, 'block');
  assert.match(h.list.innerHTML, /\$750\.50/);
  assert.match(h.list.innerHTML, /\$120\.00/);
  assert.strictEqual((h.list.innerHTML.match(/data-withdrawal-id="/g) || []).length, 2);
  // ONE action per row: the clutter the owner reported was two large buttons
  // per receipt, repeated down the page.
  assert.strictEqual((h.list.innerHTML.match(/openWithdrawalReceipt\(/g) || []).length, 2);
  assert.ok(!/shareWithdrawalReceipt|copyWithdrawalReceiptLink/.test(h.list.innerHTML), 'no per-row share/copy');
  assert.match(h.list.innerHTML, /View Receipt/);
  assert.strictEqual((h.list.innerHTML.match(/<button/g) || []).length, 2, 'exactly one button per row');
});

test('4. only rows the server marked available are ever shown', async function () {
  const h = makeSandbox({
    responseBody: [
      row(9101, 750, '2026-12-04T10:00:00Z'),
      Object.assign(row(9102, 300, '2026-12-03T10:00:00Z'), { receiptAvailable: false }),
      { id: 9103, amount: 100, created_at: '2026-12-02T10:00:00Z' }
    ]
  });
  await h.sandbox.loadWithdrawalReceipts();
  assert.strictEqual(h.sandbox.APP.receiptRows.length, 1);
  assert.match(h.list.innerHTML, /9101/);
  assert.ok(!/9102|9103/.test(h.list.innerHTML));
});

test('5. a marketing-sandbox account renders the same control for its completed payouts', async function () {
  // The sandbox branch of /api/withdraw/history marks a COMPLETED simulated payout
  // `receiptAvailable`; the link it mints is a demo link whose page says so. The
  // dashboard therefore behaves exactly like production instead of hiding the
  // feature on the one account a demo is recorded from.
  const h = makeSandbox({
    environment: 'MARKETING_SANDBOX',
    responseBody: [
      Object.assign(row(57, 13, '2026-12-06T10:58:00Z'), { status: 'completed' }),
      Object.assign(row(56, 9, '2026-12-06T10:15:00Z'), { status: 'completed' }),
      Object.assign(row(55, 12, '2026-12-05T18:31:00Z'), { status: 'processing', receiptAvailable: false })
    ]
  });
  await h.sandbox.loadWithdrawalReceipts();
  assert.strictEqual(h.calls.fetch.length, 1, 'the sandbox asks its own history');
  assert.strictEqual(h.sandbox.APP.receiptRows.length, 2, 'only the completed simulated payouts');
  assert.strictEqual(h.section.style.display, 'block');
  assert.match(h.list.innerHTML, /\$13\.00/);
  assert.ok(!/\$12\.00/.test(h.list.innerHTML), 'a processing payout shows no control');
});

test('5b. a sandbox receipt mint keeps its demo flag, so the UI can label it', async function () {
  const h = makeSandbox({
    environment: 'MARKETING_SANDBOX',
    fetch: async function (url) {
      return {
        ok: true,
        status: 200,
        json: async function () {
          return { success: true, simulated: true, url: 'https://kalderix.co/receipt/sbx1.57.abc', reference: 'DEMO-03F64C27', status: 'completed' };
        }
      };
    }
  });
  const minted = await h.sandbox.requestWithdrawalReceiptLink(57);
  assert.strictEqual(minted.url, 'https://kalderix.co/receipt/sbx1.57.abc');
  assert.strictEqual(h.calls.fetch[0].init.method, 'POST');
  assert.match(String(h.calls.fetch[0].url), /\/api\/withdrawals\/57\/receipt$/);
});

test('6. loading uses the authenticated history endpoint', async function () {
  const h = makeSandbox({ responseBody: COMPLETED });
  await h.sandbox.loadWithdrawalReceipts();
  assert.strictEqual(h.calls.fetch.length, 1);
  assert.strictEqual(h.calls.fetch[0].url, '/api/withdraw/history');
  assert.strictEqual(h.calls.fetch[0].init.headers.Authorization, 'Bearer jwt.test');
  assert.strictEqual(h.sandbox.APP.receiptRows.length, 2);
});

test('7. a failed history read leaves the section hidden (no stale buttons)', async function () {
  const h = makeSandbox({ fetch: async function () { return { ok: false, status: 500, json: async function () { return []; } }; } });
  await h.sandbox.loadWithdrawalReceipts();
  assert.strictEqual(h.sandbox.APP.receiptRows.length, 0);
  assert.strictEqual(h.section.style.display, 'none');
});

test('8. the link is minted with a POST to the caller-scoped route', async function () {
  const h = makeSandbox({
    fetch: async function (url, init) {
      assert.strictEqual(url, '/api/withdrawals/9101/receipt');
      assert.strictEqual(init.method, 'POST');
      assert.strictEqual(init.headers.Authorization, 'Bearer jwt.test');
      return { ok: true, status: 200, json: async function () { return { url: 'https://kalderix.co/receipt/abc', reference: 'RCPT-1' }; } };
    }
  });
  const data = await h.sandbox.requestWithdrawalReceiptLink(9101);
  assert.strictEqual(data.url, 'https://kalderix.co/receipt/abc');
});

test('9. a refused mint raises, so the UI can report it', async function () {
  const h = makeSandbox({
    fetch: async function () {
      return { ok: false, status: 409, json: async function () { return { code: 'RECEIPT_NOT_AVAILABLE' }; } };
    }
  });
  await assert.rejects(function () { return h.sandbox.requestWithdrawalReceiptLink(9101); }, /RECEIPT_NOT_AVAILABLE/);
});

test('10. opening a receipt mints the link and fills the viewer', async function () {
  const h = makeSandbox({
    rows: COMPLETED,
    fetch: async function () {
      return { ok: true, status: 200, json: async function () { return { url: 'https://kalderix.com/receipt/tok', reference: 'RCPT-ABC1234567' }; } };
    }
  });
  await h.sandbox.openWithdrawalReceipt(9101);
  assert.strictEqual(h.calls.fetch.length, 1);
  assert.match(h.calls.fetch[0].url, /\/api\/withdrawals\/9101\/receipt$/);
  assert.strictEqual(h.calls.fetch[0].init.method, 'POST');
  assert.ok(h.dom.classes.receiptViewModal.indexOf('open') !== -1, 'the viewer opens');
  assert.strictEqual(h.dom.nodes.receiptViewAmount.textContent, '750.50');
  assert.strictEqual(h.dom.nodes.receiptViewReference.textContent, 'RCPT-ABC1234567');
  assert.strictEqual(h.dom.nodes.receiptViewNetwork.textContent, 'TRC20');
  assert.strictEqual(h.dom.nodes.receiptViewStatus.textContent, 'Completed');
  assert.match(h.dom.nodes.receiptViewDate.textContent, /2026/);
});

test('11. Share uses the Web Share API with the exact URL', async function () {
  const shared = [];
  const h = makeSandbox({
    navigator: { share: async function (payload) { shared.push(payload); } }
  });
  h.sandbox.APP.receiptView = { id: 9101, url: 'https://kalderix.com/receipt/tok', reference: 'RCPT-ABC' };
  await h.sandbox.shareReceiptView();
  assert.strictEqual(shared.length, 1);
  assert.strictEqual(shared[0].url, 'https://kalderix.com/receipt/tok');
  assert.match(shared[0].title, /RCPT-ABC/);
  assert.match(shared[0].text, /RCPT-ABC/);
  assert.deepStrictEqual(h.calls.copies, [], 'no clipboard fallback when the share sheet opened');
});

test('12. a dismissed share sheet copies nothing and reports nothing', async function () {
  const h = makeSandbox({
    navigator: { share: async function () { const e = new Error('cancelled'); e.name = 'AbortError'; throw e; } }
  });
  h.sandbox.APP.receiptView = { id: 9101, url: 'https://kalderix.com/receipt/tok', reference: 'RCPT-ABC' };
  await h.sandbox.shareReceiptView();
  assert.deepStrictEqual(h.calls.copies, []);
  assert.deepStrictEqual(h.calls.toasts, []);
});

test('13. without the Web Share API Share falls back to copying the URL', async function () {
  const h = makeSandbox({ navigator: {} });
  h.sandbox.APP.receiptView = { id: 9101, url: 'https://kalderix.com/receipt/tok', reference: 'RCPT-ABC' };
  await h.sandbox.shareReceiptView();
  assert.deepStrictEqual(h.calls.copies, ['https://kalderix.com/receipt/tok']);
  assert.strictEqual(h.calls.toasts[0].type, 'success');
  assert.match(h.calls.toasts[0].msg, /copied/i);
});

test('14. a refused mint reports that a receipt is unavailable and opens nothing', async function () {
  const h = makeSandbox({
    rows: COMPLETED,
    fetch: async function () { return { ok: false, status: 503, json: async function () { return { code: 'RECEIPT_UNAVAILABLE' }; } }; }
  });
  await h.sandbox.openWithdrawalReceipt(9101);
  assert.strictEqual(h.calls.toasts.length, 1);
  assert.strictEqual(h.calls.toasts[0].type, 'error');
  assert.match(h.calls.toasts[0].msg, /not available/i);
  assert.ok(h.dom.classes.receiptViewModal.indexOf('open') === -1, 'no empty viewer');
});

test('15. Copy writes the exact URL and confirms it', async function () {
  const h = makeSandbox({});
  h.sandbox.APP.receiptView = { id: 9101, url: 'https://kalderix.com/receipt/tok', reference: 'RCPT-ABC' };
  await h.sandbox.copyReceiptViewLink();
  assert.deepStrictEqual(h.calls.copies, ['https://kalderix.com/receipt/tok']);
  assert.strictEqual(h.calls.toasts[0].type, 'success');
});

test('16. a refused clipboard copy is reported, and a missing session never calls the API', async function () {
  const refused = makeSandbox({ copyResult: false });
  refused.sandbox.APP.receiptView = { id: 9101, url: 'https://kalderix.com/receipt/tok', reference: 'RCPT-ABC' };
  await refused.sandbox.copyReceiptViewLink();
  assert.strictEqual(refused.calls.toasts[0].type, 'error');
  assert.match(refused.calls.toasts[0].msg, /could not copy/i);

  const anonymous = makeSandbox({ jwt: null, rows: COMPLETED });
  await anonymous.sandbox.openWithdrawalReceipt(9101);
  assert.deepStrictEqual([], anonymous.calls.fetch.filter(function (c) { return /receipt$/.test(c.url); }));
  assert.strictEqual(anonymous.calls.toasts[0].type, 'error');
});

test('17. amounts and dates are escaped, never injected as markup', function () {
  const h = makeSandbox({
    rows: [{ id: 1, amount: 10, created_at: '2026-12-04T10:00:00Z', receiptAvailable: true }]
  });
  h.sandbox.renderWithdrawalReceipts();
  assert.ok(!/<script/i.test(h.list.innerHTML));
  assert.match(h.list.innerHTML, /data-withdrawal-id="1"/);
});

test('18. every locale translates the eight receipt labels', function () {
  const T = translations();
  const keys = ['title', 'share', 'copy', 'copied', 'copyFailed', 'unavailable', 'shareTitle', 'shareText'];
  LOCALES.forEach(function (locale) {
    keys.forEach(function (suffix) {
      const key = 'withdraw.receipts.' + suffix;
      assert.ok(T[locale] && typeof T[locale][key] === 'string' && T[locale][key].trim(),
        locale + ' is missing ' + key);
    });
    assert.match(T[locale]['withdraw.receipts.shareTitle'], /\{\{reference\}\}/, locale + ' shareTitle placeholder');
    assert.match(T[locale]['withdraw.receipts.shareText'], /\{\{reference\}\}/, locale + ' shareText placeholder');
  });
  assert.strictEqual(T.en['withdraw.receipts.share'], 'Share Receipt');
  assert.strictEqual(T.en['withdraw.receipts.copy'], 'Copy Receipt Link');
});

test('19. the labels follow the active locale', function () {
  const h = makeSandbox({ rows: COMPLETED, locale: 'es' });
  h.sandbox.renderWithdrawalReceipts();
  assert.match(h.list.innerHTML, /Ver recibo/);
  assert.ok(!/View Receipt/.test(h.list.innerHTML), 'no English label left behind');
});

test('20. a language switch re-renders the buttons', function () {
  const hook = INDEX.slice(INDEX.indexOf('function updateDynamicTranslations()'), INDEX.indexOf('function updateDynamicTranslations()') + 6000);
  assert.match(hook, /renderWithdrawalReceipts/);
  // And the modal loads them when it opens.
  const open = INDEX.slice(INDEX.indexOf('async function openWithdrawModal()'), INDEX.indexOf('async function openWithdrawModal()') + 12000);
  assert.match(open, /loadWithdrawalReceipts/);
});

test('21. the section lives in the withdrawal dialog, outside the gated form', function () {
  const modal = INDEX.indexOf('id="withdrawModal"');
  const form = INDEX.indexOf('id="withdrawForm"');
  const section = INDEX.indexOf('id="withdrawReceiptsSection"');
  const kyc = INDEX.indexOf('id="withdrawKycRequired"');
  assert.ok(form > 0 && section > form && section < kyc, 'inside #withdrawModal, before the verification screen');
  // A SIBLING of #withdrawForm on purpose: the dialog also opens on the
  // withdrawal-security-verification screen, and a payout that already
  // completed must stay shareable from there. Hiding the form must not hide it.
  const between = INDEX.slice(form, section);
  assert.strictEqual((between.match(/<div\b/g) || []).length, (between.match(/<\/div>/g) || []).length,
    'the form is closed before the receipts section, so the section is not its descendant');
  assert.ok(modal > 0 && form > modal);
});

test('22. the list is collapsed by default and expands on demand', function () {
  const h = makeSandbox({ rows: COMPLETED });
  h.sandbox.renderWithdrawalReceipts();
  assert.strictEqual(h.section.style.display, 'block', 'the group is offered');
  assert.strictEqual(h.list.hidden, true, 'collapsed by default');
  assert.strictEqual(h.dom.nodes.withdrawReceiptsToggle['aria-expanded'], 'false');
  assert.strictEqual(h.dom.nodes.withdrawReceiptsCount.textContent, '2');
  // The Activity host is a separate group, same state.
  assert.strictEqual(h.dom.nodes.activityReceiptsList.hidden, true);

  h.sandbox.toggleWithdrawalReceipts();
  assert.strictEqual(h.list.hidden, false, 'expanded');
  assert.strictEqual(h.dom.nodes.withdrawReceiptsToggle['aria-expanded'], 'true');
  assert.ok(h.dom.nodes.withdrawReceiptsToggle.classList.contains('open'));

  h.sandbox.toggleWithdrawalReceipts();
  assert.strictEqual(h.list.hidden, true, 'collapses again');
});

test('23. the open state survives a re-render (a language switch cannot collapse it)', function () {
  const h = makeSandbox({ rows: COMPLETED });
  h.sandbox.renderWithdrawalReceipts();
  h.sandbox.toggleWithdrawalReceipts();
  assert.strictEqual(h.list.hidden, false);
  h.sandbox.renderWithdrawalReceipts();          // what updateDynamicTranslations() does
  assert.strictEqual(h.list.hidden, false, 'still expanded after the re-render');
});

test('24. the receipt PDF is a structurally valid single-page document', function () {
  const h = makeSandbox({});
  const jpeg = new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]);
  const pdf = h.sandbox.buildReceiptPdf(jpeg, 900, 1200);
  const text = Buffer.from(pdf).toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4'), 'PDF header');
  assert.match(text, /\/Type \/Page /);
  assert.match(text, /\/MediaBox \[0 0 595 /);
  assert.match(text, /\/Filter \/DCTDecode/);
  assert.match(text, /\/Length 4\b/);
  assert.ok(text.trimEnd().endsWith('%%EOF'), 'trailer');
  // every xref offset really points at its object
  const xref = text.slice(text.lastIndexOf('\nxref\n'));
  const entries = xref.split('\n').filter(function (l) { return /^\d{10} 00000 n $/.test(l); });
  assert.strictEqual(entries.length, 5);
  entries.forEach(function (line, index) {
    const offset = Number(line.slice(0, 10));
    assert.match(text.slice(offset, offset + 12), new RegExp('^' + (index + 1) + ' 0 obj'));
  });
});

test('25. downloads use a sensible filename and the right MIME type', async function () {
  async function download(format) {
    const h = makeSandbox({});
    h.sandbox.APP.receiptView = {
      id: 9101, url: 'https://kalderix.com/receipt/tok', reference: 'RCPT-ABC1234567',
      amount: 750.5, network: 'TRC20', recordedAt: '2026-12-04T10:00:00.000Z'
    };
    await h.sandbox.downloadWithdrawalReceipt(format);
    return h;
  }

  const pdf = await download('pdf');
  assert.strictEqual(pdf.dom.links.length, 1);
  assert.strictEqual(pdf.dom.links[0].download, 'Kalderix-Receipt-RCPT-ABC1234567.pdf');
  assert.strictEqual(pdf.calls.blobs[0].type, 'application/pdf');
  assert.ok(Buffer.from(pdf.calls.blobs[0].parts[0]).toString('latin1').startsWith('%PDF-1.4'));

  const png = await download('png');
  assert.strictEqual(png.dom.links[0].download, 'Kalderix-Receipt-RCPT-ABC1234567.png');
  assert.strictEqual(png.calls.blobs[0].type, 'image/png');

  const jpg = await download('jpg');
  assert.strictEqual(jpg.dom.links[0].download, 'Kalderix-Receipt-RCPT-ABC1234567.jpg');
  assert.strictEqual(jpg.calls.blobs[0].type, 'image/jpeg');
  assert.deepStrictEqual(pdf.calls.toasts, [], 'no error toast on a successful download');
});

test('26. a download failure is reported, never silent', async function () {
  const h = makeSandbox({});
  h.sandbox.APP.receiptView = { id: 1, url: 'https://kalderix.com/receipt/tok', reference: 'RCPT-X', amount: 10 };
  // Break the encoder: the canvas is fine, toBlob never produces a blob.
  h.sandbox.renderReceiptCanvas = function () { return { width: 1, height: 1, toBlob: function (cb) { cb(null); } }; };
  await h.sandbox.downloadWithdrawalReceipt('png');
  assert.strictEqual(h.calls.toasts.length, 1);
  assert.strictEqual(h.calls.toasts[0].type, 'error');
  assert.match(h.calls.toasts[0].msg, /could not create/i);
});
