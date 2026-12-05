'use strict';

/**
 * BRAND - the single source of truth for the customer-visible product name.
 *
 * Why this file exists: the product name appeared 1741 times across the repo,
 * which made a rename a mechanical edit with 1741 chances to break something.
 * Everything customer-visible now reads from here (or from the mirroring
 * `BRAND` constant in public/index.html, which feeds the {{brand}} placeholder
 * used by all six locale dictionaries).
 *
 * DENY-LIST - these are IDENTIFIERS, not branding. They must never follow a
 * rename, because changing them breaks customers, credentials or isolation:
 *   - the legacy public hosts (arbitrix.pro) and their mailboxes (arbitrix.ai);
 *     the SENDER now lives on `domain` (kalderix.co) - see mailDomain
 *   - the Telegram handles (@ArbitrixSupportBot, @Arbitrix_CSA1,
 *     @ArbitrixAnnouncements)
 *   - "Arbitrix Trading" - the legal entity registered at KVK 72923513. A new
 *     name is a TRADING NAME of that entity; it does not change the operator.
 *   - legacy operator addresses referenced by operational docs (the automatic
 *     seeded administrator was removed; see docs/security/ADMIN_PROVISIONING.md)
 *   - localStorage keys (jwt_token, arbi_*) - renaming logs every user out
 *   - DB tables, columns and enum values (MARKETING_SANDBOX, PRODUCTION)
 *
 * STATE: the relaunch identity is APPLIED on the release branch - `name`, `mark`,
 * `appName` and `accent` above are Kalderix. `source` deliberately keeps the
 * pre-rename literal: it is what maps a transaction detail written before the
 * rename, and what the support knowledge base uses as a query alias, so both
 * spellings keep working. A FUTURE rename is still one command
 * (scripts/relaunch-brand.js) and it re-asserts `source` for exactly that reason.
 */

const BRAND = {
  /** The name the product presents to customers today. ONE line to change. */
  name: 'Kalderix',
  /** The approved identity. Compared with `name` to prove the palette and the
   *  name ship together, never one before the other. */
  candidate: 'Kalderix',
  /** The legal operator. Never changes with a rebrand. */
  legalName: 'Arbitrix Trading',
  /** Netherlands Chamber of Commerce registration of the legal operator. */
  kvk: '72923513',
  /** The public site: the canonical host this application presents to customers.
   *
   *  STATUS (2026-11-30): `kalderix.co` is the primary domain. DNS and TLS were
   *  verified and provisioned on the host, so newly generated customer-facing
   *  links point here. `arbitrix.pro` remains operational as a LEGACY
   *  compatibility host (already-sent e-mail and Telegram links, referral links,
   *  installed PWAs, provider registrations) and is listed in `legacyDomains`.
   *
   *  The value below is the SHIPPED DEFAULT only: the effective origin is
   *  resolved (and validated) by services/OriginPolicy.js from `PUBLIC_ORIGIN` ->
   *  `BASE_URL` -> this default, so an operator can point the process elsewhere
   *  without a code change. See docs/branding/DOMAIN-CUTOVER.md. */
  domain: 'kalderix.co',
  /** Hosts that served the application before the migration. Read-only history:
   *  they must keep working until the redirect is separately approved. */
  legacyDomains: ['arbitrix.pro', 'www.arbitrix.pro'],
  /** Transactional sending domain.
   *
   *  Migrated from 'arbitrix.ai' with the domain cutover: the From header must
   *  match the domain customers see, otherwise Gmail shows an unrelated host.
   *  PREREQUISITE: kalderix.co must be added and VERIFIED (SPF + DKIM) in the
   *  mail provider before the first send, or delivery fails for every type of
   *  transactional email. Set EMAIL_SENDER_LEGACY_DOMAIN_MIGRATION=false for an
   *  instant rollback while the DNS records propagate. */
  mailDomain: 'kalderix.co',
  /** The pre-rename literal. NEVER rewritten: pre-rename transaction details map
   *  through it, and the support bot accepts it as an alias of `name`. */
  source: 'Arbitrix',
  /** Monogram used by the favicon, the app icon and the sign-in mark. */
  mark: 'K',
  /** The monogram the candidate uses. */
  candidateMark: 'K',
  /**
   * The Kalderix symbol: three 45-degree flows - two markets arriving from the
   * left, one execution leaving to the upper right - converging on a single
   * node. It reads as arbitrage rather than as a chart, a coin or a letter, and
   * the geometry survives down to 16px because there are only four shapes.
   * Coordinates share the 512x512 viewBox the generated assets use.
   */
  symbol: {
    viewBox: '0 0 512 512',
    strokeWidth: 62,
    legs: ['M116 388 L246 258', 'M116 128 L246 258', 'M246 258 L398 106'],
    node: 'M248 196 L310 258 L248 320 L186 258 Z'
  },
  /** Positioning line, used in metadata and the social share card. */
  tagline: 'Automated Arbitrage. Made Simple.',
  /** The installed-app (PWA) name. Follows a rename. */
  appName: 'Kalderix',
  /** Accent colour. Follows the identity palette when one is applied. */
  accent: '#5EA0FF'
};

const { resolveOriginPolicy } = require('./OriginPolicy');

/**
 * The public ORIGIN used by every customer-facing absolute link the server or the
 * bot composes: support answers, Telegram posts, transactional e-mails, OAuth /
 * payment return URLs and the default CORS allow-list.
 *
 * One place, one value, so a domain cutover cannot leave half the platform on the
 * old host. The resolution AND validation live in services/OriginPolicy.js:
 *   1. PUBLIC_ORIGIN - explicit public site origin (preferred);
 *   2. BASE_URL      - only when it is a valid absolute https origin (dev sets
 *                      http://localhost:8080, which must never leak to a customer);
 *   3. https://<domain> - the shipped canonical default.
 * A malformed value is REJECTED (never adopted verbatim) and reported in
 * `BRAND.originPolicy.rejected`; a value that resolves to the legacy host is
 * reported as `BRAND.originPolicy.legacy` so the boot log can say so out loud.
 */
const ORIGIN_POLICY = resolveOriginPolicy(process.env, {
  defaultOrigin: 'https://' + BRAND.domain,
  // A localhost/loopback value is NEVER a valid public origin, not even in
  // development: this value is written into customer-facing links (bot replies,
  // e-mails, canonical tags). A dev machine that sets BASE_URL=http://localhost:8080
  // therefore falls back to the canonical origin for customer-facing output, which
  // is the behaviour this codebase has always had.
  allowLocalhost: false
});

/** Absolute URL for a path on the public site, e.g. BRAND.url('/how-it-works'). */
function brandUrl(pathname) {
  const p = String(pathname == null ? '' : pathname);
  if (/^https?:\/\//i.test(p)) return p;
  return BRAND.origin + (p.startsWith('/') ? p : '/' + p);
}

/**
 * The identity as data. The name and the accent above are live; these values are
 * the source the assets in public/brand/ are regenerated from, so a future
 * identity change cannot introduce a colour picked in a hurry.
 */
BRAND.origin = ORIGIN_POLICY.origin;
/** Provenance of the resolved origin: source, legacy flag, rejected values. */
BRAND.originPolicy = ORIGIN_POLICY;
/** True when the effective origin is the pre-migration host. */
BRAND.isLegacyOrigin = ORIGIN_POLICY.legacy;
BRAND.url = brandUrl;

BRAND.candidateIdentity = {
  name: 'Kalderix',
  mark: 'K',
  /** Drawn symbol shared with BRAND.symbol (see its comment). */
  symbol: BRAND.symbol,
  palette: {
    /** Primary accent; replaces the gold the current identity uses. */
    accent: '#5EA0FF',
    accentHover: '#7DB4FF',
    accentPressed: '#3F87F0',
    /** Secondary accent for "verified" and "information" highlights. */
    secondary: '#38BDF8',
    /** Neutral near-black surfaces: a brighter accent needs less blue undertone. */
    surface: '#0E141C',
    surfaceRaised: '#161E29',
    textPrimary: '#E9EFF7',
    textSecondary: '#A9B7C7'
  },
  typography: {
    display: "system-ui, 'Inter', -apple-system, 'Segoe UI', sans-serif",
    numeric: "'JetBrains Mono', 'SFMono-Regular', ui-monospace, monospace",
    note: 'No size changes: the current scale is tuned for dashboard density.'
  },
  rationale: {
    accent: 'Azure is the trust signal of finance and the only hue that cannot be '
      + 'confused with the profit/loss colours, which a green or gold brand accent '
      + 'collides with. It measures 7.00:1 on the page surface and 5.13:1 on the '
      + 'elevated dialog surface; ink #06121F on the fill measures 6.8:1.',
    secondary: '#38BDF8',
    /** Neutral near-black surfaces: a brighter accent needs less blue undertone. */
    surface: '#0E141C',
    surfaceRaised: '#161E29',
    textPrimary: '#E9EFF7',
    textSecondary: '#A9B7C7'
  },
  typography: {
    display: "system-ui, 'Inter', -apple-system, 'Segoe UI', sans-serif",
    numeric: "'JetBrains Mono', 'SFMono-Regular', ui-monospace, monospace",
    note: 'No size changes: the current scale is tuned for dashboard density.'
  },
  rationale: {
    accent: 'Emerald reads as an active, modern exchange rather than a legacy '
      + 'bank, and it measures 9.21:1 on the base surface, so unlike the violet it '
      + 'is legible as text as well as a fill. Dark ink (#06121F) on the fill '
      + 'measures 8.89:1.',
    secondary: 'A cool sky blue gives verified and informational states a signal '
      + 'that cannot be confused with the green/red profit colours next to a '
      + 'green accent.',
    surfaces: 'A slate navy ramp (#0E141C page to #232F3F dialogs) instead of flat '
      + 'black, so cards separate from the page and a dialog reads as a layer above '
      + 'it rather than as more of the same surface.',
    mark: 'One letterform works at 16px (favicon) and at 340px (app icon), so a '
      + 'single asset serves both without a second lockup.'
  }
};

/** True once the candidate name is the name in force. */
BRAND.isCandidate = BRAND.name === BRAND.candidate;

/**
 * Replace brand tokens in a server-authored string.
 * `{{brand}}` and `{{legalName}}` keep message templates free of the literal
 * name, so a rename does not require editing every email body.
 */
function brandize(text) {
  if (typeof text !== 'string') return text;
  return text
    .split('{{brand}}').join(BRAND.name)
    .split('{{legalName}}').join(BRAND.legalName);
}

/**
 * The transactional sender: `<brand> <noreply@mailDomain>`.
 *
 * The display name and the domain both follow the brand identity, so a rename or
 * a domain cutover cannot leave the From header on the previous host. The domain
 * must exist in the mail provider (SPF/DKIM) before it is used - see
 * `mailDomain` and EMAIL_SENDER_LEGACY_DOMAIN_MIGRATION for the rollback.
 */
function emailSender() {
  return BRAND.name + ' <noreply@' + BRAND.mailDomain + '>';
}

/**
 * Product names that must never appear as an email DISPLAY name again.
 *
 * "Arbitrix AI" was the pre-rename product name; it survived in the host's
 * EMAIL_FROM value long after the code started deriving the sender from BRAND,
 * so Gmail kept showing it in the inbox. Matching is case-insensitive and also
 * catches the bare "Arbitrix" product token, EXCEPT the LEGAL entity ("Arbitrix
 * Trading"), which is a legitimate legal reference and is left alone.
 */
const RETIRED_SENDER_NAME_RE = /\bArbitrix(?:\s+AI\b|\b(?!\s+Trading\b))/i;

/** Split "Name <addr>" (or a bare address) without touching the address. */
function splitSender(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return { name: '', address: '' };
  const angled = value.match(/^([^<>]*)<([^<>]+)>\s*$/);
  if (angled) {
    return { name: angled[1].trim().replace(/^["']|["']$/g, '').trim(), address: angled[2].trim() };
  }
  return /@/.test(value) ? { name: '', address: value } : { name: value, address: '' };
}

/**
 * Hosts that used to carry transactional mail. A no-reply mailbox on one of them
 * is still the value in production's EMAIL_FROM, which is why Gmail showed
 * `noreply@arbitrix.pro` after the product and the site were already Kalderix.
 */
const LEGACY_MAIL_DOMAINS = ['arbitrix.pro', 'www.arbitrix.pro', 'arbitrix.ai'];

/**
 * Mailboxes that may be moved onto the current mail domain.
 *
 * Deliberately limited to no-reply/system mailboxes: rewriting `legal@` or
 * `billing@` would claim an address that may not exist on the new domain, and a
 * deliberate custom sender must never be hijacked.
 */
const SYSTEM_MAILBOXES = ['noreply', 'no-reply'];

/**
 * Set to 'false' to stop the migration. It exists as a 30-second rollback: if
 * the new domain is not yet verified with the mail provider, every send fails,
 * and an operator can restore the previous address by setting this and the old
 * EMAIL_FROM - no redeploy required.
 */
const EMAIL_SENDER_MIGRATION_ENV = 'EMAIL_SENDER_LEGACY_DOMAIN_MIGRATION';

function isLegacyMailHost(host) {
  return LEGACY_MAIL_DOMAINS.indexOf(String(host || '').toLowerCase()) !== -1;
}

function legacySenderMigrationEnabled(env) {
  const source = env || process.env || {};
  const value = String(source[EMAIL_SENDER_MIGRATION_ENV] == null ? '' : source[EMAIL_SENDER_MIGRATION_ENV])
    .trim().toLowerCase();
  return value !== 'false';
}

/**
 * Resolve the transactional From header, with the reason attached.
 *
 * ONE place decides the header, so every email type (password reset,
 * email-change, KYC review outcomes, 2FA codes and the withdrawal status
 * messages) agrees:
 *   - an empty/missing value -> `<brand> <noreply@mailDomain>`;
 *   - `Name <addr>` -> the NAME is branded (an operator's custom name such as
 *     "Kalderix Billing" is kept; a retired product name is replaced with the
 *     current brand) and the ADDRESS is preserved UNLESS it is a no-reply
 *     mailbox on a legacy host, in which case the DOMAIN is moved to
 *     `mailDomain` (the brand domain customers see);
 *   - a bare address -> the brand becomes the display name.
 *
 * @returns {{from: string, name: string, address: string,
 *            rewrittenFrom: string|null, rewriteSkipped: boolean}}
 */
function resolveEmailSenderWithReason(raw, brandName, env) {
  const brand = brandName || BRAND.name;
  const fallbackAddress = 'noreply@' + BRAND.mailDomain;
  const parsed = splitSender(raw);
  if (!parsed.address) {
    return {
      from: brand + ' <' + fallbackAddress + '>',
      name: brand,
      address: fallbackAddress,
      rewrittenFrom: null,
      rewriteSkipped: false
    };
  }
  const at = parsed.address.lastIndexOf('@');
  const mailbox = at > 0 ? parsed.address.slice(0, at) : '';
  const host = at > 0 ? parsed.address.slice(at + 1) : '';
  const migratable = at > 0 && isLegacyMailHost(host) && SYSTEM_MAILBOXES.indexOf(mailbox.toLowerCase()) !== -1;
  const migrate = migratable && legacySenderMigrationEnabled(env);
  const address = migrate ? mailbox + '@' + BRAND.mailDomain : parsed.address;
  const retired = RETIRED_SENDER_NAME_RE.test(parsed.name);
  const name = (!parsed.name || retired) ? brand : parsed.name;
  return {
    from: name + ' <' + address + '>',
    name: name,
    address: address,
    rewrittenFrom: migrate ? parsed.address : null,
    rewriteSkipped: migratable && !migrate
  };
}

/** The resolved From header as a string (see resolveEmailSenderWithReason). */
function resolveEmailSender(raw, brandName, env) {
  return resolveEmailSenderWithReason(raw, brandName, env).from;
}

/**
 * The identity in force. The candidate palette/typography are returned ONLY when
 * the candidate name has actually been applied, so a half-finished rename cannot
 * ship a new colour with an old name.
 */
function activeIdentity() {
  const applied = BRAND.name === BRAND.candidate;
  if (!applied) {
    return { name: BRAND.name, mark: BRAND.mark, palette: null, typography: null, applied: false };
  }
  return {
    name: BRAND.name,
    mark: BRAND.mark,
    palette: BRAND.candidateIdentity.palette,
    typography: BRAND.candidateIdentity.typography,
    applied: true
  };
}

module.exports = { BRAND, brandize, emailSender, resolveEmailSender, resolveEmailSenderWithReason,
  EMAIL_SENDER_MIGRATION_ENV, LEGACY_MAIL_DOMAINS, activeIdentity };
