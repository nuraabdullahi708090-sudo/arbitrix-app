/**
 * Transactional email identity.
 *
 * Gmail showed "Arbitrix AI" as the sender of the verification email while the
 * subject and the body were already Kalderix-branded. The application has ONE
 * place that builds the From header for every email type; these tests pin it, so
 * the retired product name cannot come back and the sending ADDRESS is never
 * rewritten.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const BRAND_SRC = fs.readFileSync(path.join(ROOT, 'services', 'brand.js'), 'utf8');
const ENV_EXAMPLE = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');

const brand = require('../services/brand');
const { BRAND, resolveEmailSender, emailSender } = brand;

const RETIRED = 'Arbitrix AI';

// The checks below are about shipped BEHAVIOUR. A comment may name the retired
// sender (it is documentation for the next maintainer), so comments are removed
// before scanning - otherwise the tests would forbid explaining the defect.
function stripComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/\s\/\/.*$/gm, '');
}
const SERVER_CODE = stripComments(SERVER);

/* ------------------------------------------------------------------ *
 * 1. The resolver
 * ------------------------------------------------------------------ */

test('1. no EMAIL_FROM -> the brand name on the verified mail domain', () => {
    const expected = BRAND.name + ' <noreply@' + BRAND.mailDomain + '>';
    [undefined, null, '', '   '].forEach((raw) => {
        assert.strictEqual(resolveEmailSender(raw), expected, 'raw=' + JSON.stringify(raw));
    });
    assert.strictEqual(emailSender(), expected, 'emailSender() stays the same default');
});

test('2. a stale "Arbitrix AI" display name becomes the brand, address untouched', () => {
    const cases = [
        'Arbitrix AI <noreply@arbitrix.ai>',
        'Arbitrix AI<noreply@arbitrix.ai>',
        'arbitrix ai <noreply@arbitrix.ai>',
        '"Arbitrix AI" <noreply@arbitrix.ai>',
        'Arbitrix <noreply@arbitrix.ai>'
    ];
    cases.forEach((raw) => {
        const out = resolveEmailSender(raw);
        assert.strictEqual(out, BRAND.name + ' <noreply@arbitrix.ai>', raw);
        assert.ok(out.indexOf(RETIRED) === -1, 'the retired name is gone: ' + raw);
    });
});

test('3. the sending ADDRESS is never rewritten, in any case', () => {
    assert.strictEqual(resolveEmailSender('Arbitrix AI <NoReply@Arbitrix.AI>'),
        BRAND.name + ' <NoReply@Arbitrix.AI>', 'case and formatting of the address survive');
    assert.strictEqual(resolveEmailSender('noreply@arbitrix.ai'),
        BRAND.name + ' <noreply@arbitrix.ai>', 'a bare address gains the brand as display name');
    assert.strictEqual(resolveEmailSender('Kalderix Billing <billing@arbitrix.ai>'),
        'Kalderix Billing <billing@arbitrix.ai>', 'an operator-chosen brand-consistent name is kept');
});

test('4. the LEGAL entity survives: "Arbitrix Trading" is not a product name', () => {
    assert.strictEqual(resolveEmailSender('Arbitrix Trading <legal@arbitrix.ai>'),
        'Arbitrix Trading <legal@arbitrix.ai>');
});

test('5. a name without an address falls back to the default sender', () => {
    assert.strictEqual(resolveEmailSender('Arbitrix AI'),
        BRAND.name + ' <noreply@' + BRAND.mailDomain + '>');
    assert.strictEqual(resolveEmailSender('Kalderix'),
        BRAND.name + ' <noreply@' + BRAND.mailDomain + '>');
});

test('6. the resolver is the only place that builds the header', () => {
    assert.match(BRAND_SRC, /function resolveEmailSender\(/);
    assert.match(BRAND_SRC, /module\.exports = \{[^}]*resolveEmailSender/);
    assert.strictEqual((SERVER.match(/from:\s*EMAIL_CONFIG\.from/g) || []).length, 7,
        'every send site uses the single EMAIL_CONFIG.from value');
    assert.match(SERVER, /from: resolveEmailSender\(process\.env\.EMAIL_FROM\)/);
    // No send site may build its own From string.
    assert.ok(!/from:\s*['"`]/.test(SERVER_CODE), 'no hardcoded From header');
});

/* ------------------------------------------------------------------ *
 * 2. Every transactional email type
 * ------------------------------------------------------------------ */

test('7. all subjects derive from BRAND, never a literal product name', () => {
    const subjects = SERVER.match(/subject:\s*[^,\n]+/g) || [];
    assert.ok(subjects.length >= 6, 'the six transactional subjects are present');
    subjects.forEach((line) => {
        // A subject is either built inline from BRAND.name or comes from the KYC
        // template module (`subject: mail.subject`), whose subjects are checked
        // below. Neither may carry a literal product name.
        assert.ok(
            line.includes('BRAND.name') || /subject:\s*mail\.subject/.test(line),
            'a subject is not brand-derived: ' + line.trim());
        assert.ok(!/Arbitrix AI/.test(line), 'no retired product name in a subject');
    });

    // The four KYC subjects moved into services/kycEmails.js (the reason is
    // escaped there); they must still derive from BRAND.
    const KYC_EMAILS = fs.readFileSync(path.join(ROOT, 'services', 'kycEmails.js'), 'utf8');
    for (const prefix of ['KYC Verification Submitted', 'KYC Verification Approved',
        'KYC Verification Rejected', 'KYC Resubmission Required']) {
        assert.ok(KYC_EMAILS.includes("'" + prefix + " - ' + BRAND.name"),
            'KYC subject must be brand-derived: ' + prefix);
    }
});

test('8. the templates carry the brand in the wordmark, the footer and the sign-off', () => {
    // Wordmark + title use ${BRAND.name}; the sign-off and footer no longer ship a
    // hardcoded product name (a future rename would leave them behind).
    assert.ok(!/Best regards,<br>Kalderix Team/.test(SERVER), 'sign-off is brand-derived');
    // The KYC templates (which carry the sign-off) live in services/kycEmails.js.
    const KYC_EMAILS = fs.readFileSync(path.join(ROOT, 'services', 'kycEmails.js'), 'utf8');
    assert.ok(!/Best regards,<br>Kalderix Team/.test(KYC_EMAILS), 'KYC sign-off is brand-derived');
    assert.match(KYC_EMAILS, /Best regards,<br>\$\{escapeHtml\(BRAND\.name\)\} Team/);
    assert.ok(!/automated message from Kalderix/.test(SERVER), 'footer is brand-derived');
    assert.match(SERVER, /automated message from \$\{BRAND\.name\}/);
    assert.ok(!/© \$\{new Date\(\)\.getFullYear\(\)\} Kalderix\./.test(SERVER), 'copyright is brand-derived');
    assert.match(SERVER, /© \$\{new Date\(\)\.getFullYear\(\)\} \$\{BRAND\.name\}\./);
});

test('9. the retired sender name appears nowhere in shipped code', () => {
    const shipped = [
        'server.js', 'productionGuard.js', 'worker.js', 'marketing-worker.js', 'conversion-worker.js',
        path.join('services', 'brand.js'), path.join('services', 'Email2FAService.js')
    ].map((f) => path.join(ROOT, f)).filter((f) => fs.existsSync(f));
    shipped.forEach((file) => {
        const code = stripComments(fs.readFileSync(file, 'utf8'));
        assert.ok(code.indexOf(RETIRED) === -1, 'retired sender name in code: ' + path.basename(file));
    });
    // The rebrand SCRIPT may mention it (it rewrites it), and the docs record the
    // history - neither is shipped to a customer.
    assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'rebrand.js')));
});

test('10. the address keeps the verified mail domain', () => {
    assert.strictEqual(BRAND.mailDomain, 'arbitrix.ai',
        'the mail domain is not part of the product rename');
    assert.match(emailSender(), new RegExp('<' + 'noreply@' + BRAND.mailDomain + '>$'));
});

/* ------------------------------------------------------------------ *
 * 3. Delivery configuration preserved
 * ------------------------------------------------------------------ */

test('11. the provider configuration is untouched', () => {
    assert.match(SERVER, /apiKey: process\.env\.RESEND_API_KEY \|\| ''/);
    assert.match(SERVER, /function getResendClient\(/);
    // No SMTP/nodemailer path was introduced, and no second provider.
    assert.ok(!/nodemailer/.test(SERVER), 'no SMTP dependency was added');
    assert.strictEqual((SERVER.match(/new Resend\(/g) || []).length, 1, 'one provider client');
});

test('12. .env.example documents the display-name rule', () => {
    assert.match(ENV_EXAMPLE, /EMAIL_FROM=/);
    assert.match(ENV_EXAMPLE, /DISPLAY NAME is normalised to the brand/);
    assert.ok(ENV_EXAMPLE.includes('"Arbitrix AI <noreply@arbitrix.ai>"'),
        'the stale value is named so an operator recognises it');
    assert.match(ENV_EXAMPLE, /Transactional sender/,
        'the startup log line is documented');
});

test('13. the resolved header is logged once, without secrets', () => {
    const line = SERVER.slice(SERVER.indexOf('[Email] Transactional sender:') - 200,
        SERVER.indexOf('[Email] Transactional sender:') + 200);
    assert.match(line, /EMAIL_CONFIG\.from/);
    assert.ok(!/apiKey/.test(line), 'the log line never mentions the API key');
    assert.strictEqual((SERVER.match(/\[Email\] Transactional sender/g) || []).length, 1);
});
