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

test('2. a stale "Arbitrix AI" display name becomes the brand, and so does the domain', () => {
    const cases = [
        'Arbitrix AI <noreply@arbitrix.ai>',
        'Arbitrix AI<noreply@arbitrix.ai>',
        'arbitrix ai <noreply@arbitrix.ai>',
        '"Arbitrix AI" <noreply@arbitrix.ai>',
        'Arbitrix <noreply@arbitrix.ai>'
    ];
    cases.forEach((raw) => {
        const out = resolveEmailSender(raw);
        assert.strictEqual(out, BRAND.name + ' <noreply@kalderix.co>', raw);
        assert.ok(out.indexOf(RETIRED) === -1, 'the retired name is gone: ' + raw);
    });
});

test('3. a deliberate sender is never rewritten', () => {
    // Only a NO-REPLY mailbox on a retired host is migrated (test 3b). Anything
    // else is the operator's choice and is preserved byte for byte.
    assert.strictEqual(resolveEmailSender('ops@arbitrix.ai'),
        BRAND.name + ' <ops@arbitrix.ai>', 'a named mailbox on a legacy host is kept');
    assert.strictEqual(resolveEmailSender('Kalderix Billing <billing@arbitrix.ai>'),
        'Kalderix Billing <billing@arbitrix.ai>', 'an operator-chosen sender is kept');
    assert.strictEqual(resolveEmailSender('Kalderix Billing <billing@example.com>'),
        'Kalderix Billing <billing@example.com>', 'a third-party domain is never touched');
    assert.strictEqual(resolveEmailSender('Arbitrix AI <NoReply@Example.COM>'),
        BRAND.name + ' <NoReply@Example.COM>', 'case and formatting of a custom address survive');
});

test('3b. a no-reply mailbox on a retired host moves to the brand domain', () => {
    // The production EMAIL_FROM still said noreply@arbitrix.pro, which is why
    // Gmail showed the old host after the product was renamed.
    assert.strictEqual(resolveEmailSender('noreply@arbitrix.pro'),
        BRAND.name + ' <noreply@kalderix.co>');
    assert.strictEqual(resolveEmailSender('no-reply@arbitrix.pro'),
        BRAND.name + ' <no-reply@kalderix.co>', 'the no-reply spelling is recognised too');
    assert.strictEqual(resolveEmailSender('Arbitrix AI <noreply@arbitrix.ai>'),
        BRAND.name + ' <noreply@kalderix.co>');
    assert.strictEqual(resolveEmailSender('noreply@www.arbitrix.pro'),
        BRAND.name + ' <noreply@kalderix.co>');
    assert.strictEqual(resolveEmailSender('NoReply@Arbitrix.PRO'),
        BRAND.name + ' <NoReply@kalderix.co>', 'the mailbox case is preserved');
    assert.ok(BRAND.mailDomain === 'kalderix.co');
    assert.ok(brand.LEGACY_MAIL_DOMAINS.indexOf('arbitrix.pro') !== -1);
    // The reason is reported so the boot log can name the change.
    const detail = brand.resolveEmailSenderWithReason('noreply@arbitrix.pro');
    assert.strictEqual(detail.rewrittenFrom, 'noreply@arbitrix.pro');
    assert.strictEqual(detail.address, 'noreply@kalderix.co');
});

test('3c. EMAIL_SENDER_LEGACY_DOMAIN_MIGRATION=false restores the old address', () => {
    const off = { EMAIL_SENDER_LEGACY_DOMAIN_MIGRATION: 'false' };
    assert.strictEqual(resolveEmailSender('noreply@arbitrix.pro', null, off),
        BRAND.name + ' <noreply@arbitrix.pro>', 'the rollback keeps the operator address');
    const detail = brand.resolveEmailSenderWithReason('noreply@arbitrix.pro', null, off);
    assert.strictEqual(detail.rewrittenFrom, null, 'nothing was migrated');
    assert.strictEqual(detail.rewriteSkipped, true, 'the skip is reported for the boot warning');
    // Any other value (unset, '', 'true', junk) keeps the migration on.
    [undefined, '', 'true', '1', 'yes'].forEach((value) => {
        const env = value === undefined ? {} : { EMAIL_SENDER_LEGACY_DOMAIN_MIGRATION: value };
        assert.strictEqual(resolveEmailSender('noreply@arbitrix.pro', null, env),
            BRAND.name + ' <noreply@kalderix.co>', 'value=' + JSON.stringify(value));
    });
});

test('4. the LEGAL entity survives: "Arbitrix Trading" is not a product name', () => {
    assert.strictEqual(resolveEmailSender('Arbitrix Trading <legal@arbitrix.ai>'),
        'Arbitrix Trading <legal@arbitrix.ai>', 'legal@ is not a no-reply mailbox');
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
    assert.strictEqual((SERVER.match(/from:\s*EMAIL_CONFIG\.from/g) || []).length, 8,
        'every send site uses the single EMAIL_CONFIG.from value (the admin deliverability check included)');
    assert.match(SERVER, /resolveEmailSenderWithReason\(process\.env\.EMAIL_FROM\)/,
        'the header is resolved once, at module load');
    assert.match(SERVER, /from: EMAIL_SENDER\.from/, 'EMAIL_CONFIG takes that value');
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

test('10. the default sender lives on the brand mail domain', () => {
    assert.strictEqual(BRAND.mailDomain, 'kalderix.co',
        'the From header must match the domain customers use');
    assert.strictEqual(emailSender(), 'Kalderix <noreply@kalderix.co>');
    assert.match(emailSender(), new RegExp('<' + 'noreply@' + BRAND.mailDomain + '>$'));
    // No shipped default may point at a retired host.
    assert.ok(!/@arbitrix\.(?:pro|ai)>/.test(emailSender()), 'no legacy sender default');
    assert.match(BRAND_SRC, /LEGACY_MAIL_DOMAINS = \['arbitrix\.pro'/);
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

/* ------------------------------------------------------------------ *
 * 4. The same header on every transactional path
 * ------------------------------------------------------------------ */

const { resolveWithdrawalEmailConfig } = require('../services/WithdrawalEmailService');

test('14. the withdrawal emails use the same resolved header (production and sandbox)', () => {
    const env = {
        RESEND_API_KEY: 're_test_key',
        EMAIL_FROM: 'noreply@arbitrix.pro',
        SANDBOX_RESEND_API_KEY: 're_sandbox_key',
        SANDBOX_EMAIL_FROM: 'Arbitrix AI <noreply@sandbox.example.com>'
    };
    const production = resolveWithdrawalEmailConfig(env, 'PRODUCTION', BRAND.name);
    assert.strictEqual(production.from, 'Kalderix <noreply@kalderix.co>',
        'a legacy production sender is migrated for withdrawal mail too');
    const sandbox = resolveWithdrawalEmailConfig(env, 'MARKETING_SANDBOX', BRAND.name);
    assert.strictEqual(sandbox.from, 'Kalderix <noreply@sandbox.example.com>',
        'a deliberate sandbox sender is preserved (its domain is not a retired host)');
    // Without a sandbox-specific sender the sandbox falls back to the platform pair.
    const fallback = resolveWithdrawalEmailConfig(
        { RESEND_API_KEY: 're_test_key', EMAIL_FROM: 'noreply@arbitrix.pro' },
        'MARKETING_SANDBOX', BRAND.name);
    assert.strictEqual(fallback.from, 'Kalderix <noreply@kalderix.co>');
});

test('15. the boot log names a migration and a deliberate skip', () => {
    assert.match(SERVER, /\[Email\] Sender domain migrated: ' \+[\s\S]{0,160}EMAIL_SENDER\.rewrittenFrom/);
    assert.match(SERVER, /EMAIL_SENDER\.rewriteSkipped/);
    assert.match(SERVER, /verify ' \+ BRAND\.mailDomain \+ ' in the mail provider/);
    // Seed-free: the log lines must not mention the API key or the secret.
    const block = SERVER.slice(SERVER.indexOf('[Email] Transactional sender:'),
        SERVER.indexOf('[Email] Transactional sender:') + 1400);
    assert.ok(!/apiKey|RESEND_API_KEY/.test(block), 'no secret in the sender log block');
});

test('16. .env.example documents the Render value and the rollback flag', () => {
    assert.match(ENV_EXAMPLE, /EMAIL_FROM=Kalderix <noreply@kalderix\.co>/);
    assert.match(ENV_EXAMPLE, /EMAIL_SENDER_LEGACY_DOMAIN_MIGRATION/);
    assert.match(ENV_EXAMPLE, /verify kalderix\.co \(SPF \+ DKIM\) in Resend BEFORE deploying/,
        'the verification prerequisite is stated, not assumed');
});
