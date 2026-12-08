'use strict';

/**
 * The Verification Center used to throw before it enabled or selected any tab:
 * populateVerificationUI() referenced hasPersonalInfo, isApproved, isSubmitted,
 * hasIdentityDoc and hasSelfieDoc, none of which were declared anywhere. The
 * throw was caught by loadVerificationStatus(), so the modal rendered partially
 * and then silently stopped at the tab rules.
 *
 * These tests run the REAL function against a fake DOM that deliberately does
 * NOT provide those identifiers, so the original defect fails here and the fix
 * is what makes them pass.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

const COMPLETE = {
  status: 'not_started',
  fullLegalName: 'Ada Lovelace',
  dateOfBirth: '1990-01-01',
  country: 'NL',
  residentialAddress: 'Leenewald 144'
};

const REASON = 'The selfie is blurry <img src=x onerror="alert(1)"> - retake it.';

// ---------------------------------------------------------------------------
// Source extraction
// ---------------------------------------------------------------------------
function functionSource(name) {
  const start = INDEX.indexOf('function ' + name + '(');
  assert.ok(start !== -1, name + ' must exist');
  const bodyStart = INDEX.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < INDEX.length; i += 1) {
    if (INDEX[i] === '{') depth += 1;
    else if (INDEX[i] === '}') {
      depth -= 1;
      if (!depth) return INDEX.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced braces for ' + name);
}

// ---------------------------------------------------------------------------
// Fake DOM
// ---------------------------------------------------------------------------
function makeElement(id) {
  const el = {
    id: id,
    style: {},
    classList: { add: function () {}, remove: function () {} },
    disabled: false,
    value: '',
    src: '',
    _html: '',
    _text: ''
  };
  Object.defineProperty(el, 'innerHTML', {
    get: function () { return el._html; },
    set: function (value) { el._html = String(value); }
  });
  Object.defineProperty(el, 'textContent', {
    get: function () { return el._text; },
    set: function (value) {
      el._text = String(value);
      el._html = String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
  });
  return el;
}

/**
 * Run the real populateVerificationUI().
 *
 * The sandbox intentionally omits the five identifiers: a global would hide the
 * defect this suite exists to catch.
 */
function renderVerification(profile, options) {
  const opts = options || {};
  const docs = opts.documents || [];
  const elements = opts.elements instanceof Map ? opts.elements : new Map();
  const selected = [];
  const documentStub = {
    getElementById: function (id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    }
  };

  // A previously rendered reason, to prove a null profile clears it.
  if (opts.seedReason !== undefined) {
    elements.set('kycResubmissionReason', makeElement('kycResubmissionReason'));
    const box = elements.get('kycResubmissionReason');
    const text = makeElement('kycResubmissionReasonText');
    box.style.display = 'block';
    text.textContent = opts.seedReason;
    elements.set('kycResubmissionReasonText', text);
  }

  const sandbox = {
    KYC_DATA: {
      profile: profile,
      documents: docs,
      completion: opts.completion || { complete: docs.length >= 2 },
      history: [],
      levels: opts.levels || { progress: 50 }
    },
    document: documentStub,
    console: console,
    t: function (key) { return key; },
    escapeHtml: function (value) {
      return String(value === null || value === undefined ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    },
    updateVerificationModalHeader: function () {},
    updateVerificationReview: function () {},
    // Document slots are rendered by their own function (single renderer for the
    // preview + upload area); this suite is about the TAB rules, so it is stubbed
    // exactly like the other display collaborators above.
    renderKycDocumentSlot: function () {},
    showVerificationTab: function (tab) { selected.push(tab); }
  };
  vm.createContext(sandbox);
  vm.runInContext(
    functionSource('hasCompletePersonalInfo') + '\n' +
    functionSource('populateVerificationUI') + '\n' +
    'populateVerificationUI();',
    sandbox);

  return { elements: elements, selected: selected };
}

function element(result, id) {
  const el = result.elements.get(id);
  assert.ok(el, id + ' was never touched');
  return el;
}

// ---------------------------------------------------------------------------
// The regression itself
// ---------------------------------------------------------------------------
test('1. the tab rules are declared, not inherited from the surrounding scope', function () {
  const source = functionSource('populateVerificationUI');
  for (const name of ['hasPersonalInfo', 'isApproved', 'isSubmitted', 'hasIdentityDoc', 'hasSelfieDoc']) {
    assert.match(source, new RegExp('const\\s+' + name + '\\s*='),
      name + ' must be declared inside populateVerificationUI');
  }
});

test('2. removing those declarations reproduces the original ReferenceError', function () {
  // Same harness, same data: only the five declarations are stripped. This is
  // the deployed pre-fix state, and it must throw before reaching the tabs.
  const stripped = functionSource('populateVerificationUI')
    .replace(/^\s*const (hasPersonalInfo|isApproved|isSubmitted|hasIdentityDoc|hasSelfieDoc) = .*$/gm, '');

  const sandbox = {
    KYC_DATA: {
      profile: Object.assign({}, COMPLETE),
      documents: [],
      completion: { complete: false },
      history: [],
      levels: { progress: 50 }
    },
    document: { getElementById: function (id) { return makeElement(id); } },
    console: console,
    t: function (key) { return key; },
    escapeHtml: function (v) { return String(v == null ? '' : v); },
    updateVerificationModalHeader: function () {},
    updateVerificationReview: function () {},
    renderKycDocumentSlot: function () {},
    showVerificationTab: function () {}
  };
  vm.createContext(sandbox);
  assert.throws(
    function () {
      vm.runInContext(
        functionSource('hasCompletePersonalInfo') + '\n' + stripped + '\npopulateVerificationUI();',
        sandbox);
    },
    function (err) {
      // Errors thrown inside a vm context come from another realm, so
      // `instanceof Error` is false here; check the shape instead.
      assert.ok(err && typeof err === 'object' && typeof err.message === 'string');
      assert.strictEqual(err.name, 'ReferenceError', 'expected the historical ReferenceError, got ' + err.name);
      assert.match(err.message, /hasPersonalInfo|isApproved|isSubmitted|hasIdentityDoc|hasSelfieDoc/);
      return true;
    });
});

test('3. the Verification Center renders without throwing', function () {
  const result = renderVerification(Object.assign({}, COMPLETE), {
    documents: [{ id: 1, type: 'passport' }, { id: 2, type: 'selfie_with_id' }]
  });
  assert.ok(result.selected.length === 1, 'one tab must be selected');
});

// ---------------------------------------------------------------------------
// Personal-information completeness (mirrors /api/kyc/personal-info)
// ---------------------------------------------------------------------------
test('4. hasCompletePersonalInfo uses the endpoint thresholds', function () {
  function check(profile) {
    const sandbox = {};
    vm.createContext(sandbox);
    const value = vm.runInContext('(' + functionSource('hasCompletePersonalInfo') + ')', sandbox);
    return value(profile);
  }

  assert.strictEqual(check(null), false);
  assert.strictEqual(check({}), false);
  assert.strictEqual(check(Object.assign({}, COMPLETE)), true);
  assert.strictEqual(check(Object.assign({}, COMPLETE, { fullLegalName: 'A' })), false, 'name needs 2+ chars');
  assert.strictEqual(check(Object.assign({}, COMPLETE, { fullLegalName: '  Ada  ' })), true, 'name is trimmed');
  assert.strictEqual(check(Object.assign({}, COMPLETE, { dateOfBirth: '' })), false);
  assert.strictEqual(check(Object.assign({}, COMPLETE, { country: '' })), false);
  assert.strictEqual(check(Object.assign({}, COMPLETE, { residentialAddress: 'abcd' })), false, 'address needs 5+ chars');
  assert.strictEqual(check(Object.assign({}, COMPLETE, { residentialAddress: '  abcde  ' })), true, 'address is trimmed');
});

// ---------------------------------------------------------------------------
// Tab enabling + selection matrix
// ---------------------------------------------------------------------------
test('5. a complete profile with a document enables and selects Documents', function () {
  const result = renderVerification(Object.assign({}, COMPLETE), {
    documents: [{ id: 1, type: 'passport' }]
  });
  assert.strictEqual(element(result, 'verificationTabDocuments').disabled, false);
  assert.strictEqual(element(result, 'verificationTabReview').disabled, false);
  assert.deepStrictEqual(result.selected, ['documents']);
});

test('6. a selfie alone is enough to open Documents', function () {
  const result = renderVerification(Object.assign({}, COMPLETE), {
    documents: [{ id: 2, type: 'selfie_with_id' }]
  });
  assert.strictEqual(element(result, 'verificationTabDocuments').disabled, false);
  assert.deepStrictEqual(result.selected, ['documents']);
});

test('7. a complete profile without documents selects Personal', function () {
  const result = renderVerification(Object.assign({}, COMPLETE), { documents: [] });
  assert.strictEqual(element(result, 'verificationTabDocuments').disabled, false);
  assert.deepStrictEqual(result.selected, ['personal']);
});

test('8. an incomplete profile cannot open Documents', function () {
  const result = renderVerification(Object.assign({}, COMPLETE, { residentialAddress: 'abc' }), {
    documents: [{ id: 1, type: 'passport' }]
  });
  assert.strictEqual(element(result, 'verificationTabDocuments').disabled, true);
  assert.deepStrictEqual(result.selected, ['personal'], 'an incomplete profile falls back to Personal');
});

test('9. a profile saved with blank fields cannot open Documents', function () {
  const result = renderVerification({
    status: 'not_started',
    fullLegalName: '',
    dateOfBirth: '',
    country: '',
    residentialAddress: ''
  }, { documents: [] });
  assert.strictEqual(element(result, 'verificationTabDocuments').disabled, true);
});

test('10. pending_review keeps the profile read-only in intent but opens Review', function () {
  const result = renderVerification(Object.assign({}, COMPLETE, { status: 'pending_review' }), {
    documents: [{ id: 1, type: 'passport' }, { id: 2, type: 'selfie_with_id' }]
  });
  assert.strictEqual(element(result, 'verificationTabReview').disabled, false);
  assert.strictEqual(element(result, 'verificationTabDocuments').disabled, false);
  assert.deepStrictEqual(result.selected, ['review']);
});

test('11. approved opens Review', function () {
  const result = renderVerification(Object.assign({}, COMPLETE, { status: 'approved' }), {
    documents: [{ id: 1, type: 'passport' }]
  });
  assert.strictEqual(element(result, 'verificationTabReview').disabled, false);
  assert.deepStrictEqual(result.selected, ['review']);
});

test('12. resubmission_required opens Documents and keeps the reason', function () {
  const result = renderVerification(Object.assign({}, COMPLETE, {
    status: 'resubmission_required',
    rejectionReason: REASON,
    resubmissionReason: REASON
  }), { documents: [{ id: 1, type: 'passport' }] });

  assert.strictEqual(element(result, 'verificationTabDocuments').disabled, false);
  assert.deepStrictEqual(result.selected, ['documents']);

  const box = element(result, 'kycResubmissionReason');
  const text = element(result, 'kycResubmissionReasonText');
  assert.strictEqual(box.style.display, 'block');
  assert.strictEqual(text.textContent, REASON);
  assert.ok(text.innerHTML.indexOf('&lt;img') !== -1, 'the reason stays escaped');
});

test('13. no profile disables both guarded tabs, selects Personal and clears the reason', function () {
  const result = renderVerification(null, { seedReason: 'reason from the previous account' });
  assert.strictEqual(element(result, 'verificationTabDocuments').disabled, true);
  assert.strictEqual(element(result, 'verificationTabReview').disabled, true);
  assert.deepStrictEqual(result.selected, ['personal']);

  assert.strictEqual(element(result, 'kycResubmissionReason').style.display, 'none');
  assert.strictEqual(element(result, 'kycResubmissionReasonText').textContent, '');
});

test('14. a status change repaints the tabs without leaving the old selection', function () {
  const elements = new Map();
  renderVerification(Object.assign({}, COMPLETE), {
    documents: [{ id: 1, type: 'passport' }],
    elements: elements
  });

  const second = renderVerification(Object.assign({}, COMPLETE, { status: 'approved' }), {
    documents: [{ id: 1, type: 'passport' }],
    elements: elements
  });
  assert.deepStrictEqual(second.selected, ['review']);
  assert.strictEqual(element(second, 'verificationTabDocuments').disabled, false);
});

// ---------------------------------------------------------------------------
// Scope guards
// ---------------------------------------------------------------------------
test('15. the fix touches no KYC data source, endpoint or financial logic', function () {
  const source = functionSource('populateVerificationUI') + functionSource('hasCompletePersonalInfo');
  assert.strictEqual(/fetch\(|XMLHttpRequest|localStorage/.test(source), false, 'display-only');
  assert.strictEqual(/rejection_reason/.test(source), false, 'must not write the stored reason');
  assert.strictEqual(/\bstatus\s*=(?!=)/.test(source), false, 'must not assign a status');
  assert.strictEqual(/\.value\s*=\s*profile\.(status|rejectionReason)/.test(source), false);

  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(server, /const MIN_WITHDRAWAL_USD = 700;/, 'withdrawal minimum untouched');
  assert.match(server, /WITHDRAWAL_REQUIRES_VERIFICATION/, 'verification flag untouched');
  assert.match(server, /kyc-documents/, 'KYC storage bucket reference unchanged');
});
