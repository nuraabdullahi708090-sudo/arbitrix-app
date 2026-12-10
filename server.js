const express = require('express');
const cors = require('cors');
const path = require('path');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { Resend } = require('resend');
const { createClient } = require('@supabase/supabase-js');

// Production configuration startup guard (pure, dependency-free)
const { validateProductionConfig } = require('./productionGuard');

// Payment Service Layer
const { paymentService, PaymentService } = require('./services/PaymentService');
const { nowPaymentsProvider } = require('./services/providers/nowpayments');
const { paymentoProvider, PAYMENTO_STATUS } = require('./services/providers/paymento');
const { q8qpayProvider, Q8QPAY_STATUS } = require('./services/providers/q8qpay');
const { PAYMENT_ERROR_CODES, paymentErrorHttpResponse } = require('./services/PaymentError');
const {
  createQ8qpaySettlement,
  OUTCOMES: Q8QPAY_OUTCOMES
} = require('./services/q8qpaySettlement');

// KYC Verification Service
// KYC Verification Service
const {
  KYCService, VERIFICATION_STATUS, VERIFICATION_LEVELS, resolveReviewReason, CONFIG: KYC_CONFIG
} = require('./services/KYCService');
const {
  buildResubmissionEmail,
  buildRejectionEmail,
  buildApprovedEmail,
  buildSubmittedEmail
} = require('./services/kycEmails');

// The KYC upload endpoint receives the document BASE64-encoded inside JSON, so the
// wire size is ~4/3 of the file. A 10 MB document therefore needs ~13.4 MB of body;
// the global 100kb JSON ceiling rejected every real phone photo with 413 before the
// handler ran (a re-upload could never succeed). The larger parser is applied to
// that ONE route, AFTER authMiddleware, so the memory cost is paid only for an
// authenticated request. Derived from the service limit so the two cannot drift.
const KYC_UPLOAD_BODY_LIMIT_BYTES = Math.ceil(KYC_CONFIG.MAX_FILE_SIZE * (4 / 3)) + 128 * 1024;
const KYC_UPLOAD_JSON_LIMIT = (Math.ceil(KYC_UPLOAD_BODY_LIMIT_BYTES / (1024 * 1024)) + 1) + 'mb';

// TOTP 2FA Service (RFC 6238 compliant)
// NOTE: TOTP is currently DISABLED in favor of Email 2FA
// Set feature flag '2fa_type' to 'totp' in feature_flags table to re-enable
const TOTPService = require('./services/TOTPService');

// Email 2FA Service (Primary 2FA method)
const Email2FAService = require('./services/Email2FAService');

// Server-side JWT session revocation (jti denylist) for logout
const TokenRevocation = require('./services/TokenRevocationService');

// Authentication entry-point hardening: explicit-only administrator
// provisioning and login/registration rate limiting (pure, dependency-free).
const AuthEntry = require('./services/AuthEntry');

// Trusted client IP identification (proxy trust + normalisation). The module
// never parses X-Forwarded-For itself: Express does, using ONLY the proxies we
// explicitly declare. See docs/security/ADMIN_PROVISIONING.md.
const ClientIp = require('./services/ClientIp');

// ---------- PRIMARY DOMAIN (kalderix.co) ----------
// OriginPolicy owns the ONE validated public origin (PUBLIC_ORIGIN -> BASE_URL ->
// https://kalderix.co) and the CORS allowlist. OriginTemplate puts that origin
// into the static pages (canonical / Open Graph / support links) through a single
// allowlisted token; SeoFiles generates robots.txt and sitemap.xml.
const {
  CANONICAL_ORIGIN,
  LEGACY_ORIGINS,
  parseOrigin,
  resolveAllowedOrigins,
  resolveWebhookEndpoint,
  canonicalHostFor
} = require('./services/OriginPolicy');
const OriginTemplate = require('./services/OriginTemplate');
const SeoFiles = require('./services/SeoFiles');

// Telegram support bot (@ArbitrixSupportBot). Additive: the app boots with the
// bot unconfigured and the /api/telegram/* routes fail closed until the
// TELEGRAM_* env vars are set (see .env.example).
const {
  createTelegramSupportBot,
  createTelegramTransport,
  createTelegramWebhookHandler,
  resolveTelegramConfig,
  isValidTelegramWebhookSecret
} = require('./services/TelegramSupportService');
const { createTelegramSupportStore } = require('./services/TelegramSupportStore');
// Account linking (Phase 1): one-to-one Telegram <-> Kalderix association with
// single-use, hashed, 10-minute tokens. Requires migration 039; until it is
// applied every call fails closed ("temporarily unavailable").
const { createTelegramAccountLinks } = require('./services/TelegramAccountLinks');
// Telegram marketing publisher: approved templates, content guard, durable queue
// and the join-triggered partner welcome. Publishing is OFF by default and needs
// TELEGRAM_MARKETING_ENABLED=true plus an unpaused, non-dry-run control row.
const {
  resolveMarketingConfig,
  describeMarketingConfig,
  describeQueueHealth,
  validateDestination,
  chatIdForAudience,
  workerHealth
} = require('./services/TelegramBroadcast');
const { renderTestMessage } = require('./services/MarketingContent');
const { createMarketingStore } = require('./services/MarketingStore');
const {
  createOnboarding,
  buildPostRow,
  buildCalendarRows,
  buildStartHereRow,
  buildChannelIntroRow
} = require('./services/MarketingOnboarding');
const { checkContent } = require('./services/ContentGuard');
// Withdrawal notification email: the SAME template and the SAME rules in both
// environments; only the transport (credentials) can differ. Never rewrites the
// recipient and never touches a withdrawal row.
const {
  resolveWithdrawalEmailConfig,
  createWithdrawalEmailService
} = require('./services/WithdrawalEmailService');
const { resolveStaleHeartbeatMs } = require('./services/WorkerConfig');
// BRAND: single source of the customer-visible product name (see services/brand.js
// for the deny-list of identifiers that must never follow a rename).
const {
  BRAND, emailSender, resolveEmailSender, resolveEmailSenderWithReason, EMAIL_SENDER_MIGRATION_ENV
} = require('./services/brand');
// Public withdrawal receipts: unguessable token -> six safe fields. Creates no
// money movement, writes only public.withdrawal_receipts (migration 068).
const WithdrawalReceipts = require('./services/WithdrawalReceipts');
const { displayZoneFor } = require('./services/KxTime');
// Payhip one-time Live Mode activation (Option A). Records verified sales and
// lets an account claim exactly one entitlement. Moves NO money: funding stays a
// separate Q8Pay deposit.
const {
  resolvePayhipConfig,
  describePayhipConfig,
  createPayhipEntitlements
} = require('./services/PayhipEntitlements');
// Canonical multi-asset universe (display metadata). SINGLE SOURCE OF TRUTH for
// the engine draw list; the browser keeps a parity-pinned inline copy.
const { ENGINE_ASSETS: TRADING_ASSETS } = require('./services/tradingAssets');
// Simulated, read-only arbitrage opportunities for the landing-page notification
// card. Derived from the canonical registry above; moves no money.
const { buildOpportunities: buildMarketOpportunities } = require('./services/MarketOpportunities');
// Equity Performance: derives the dashboard chart from the PERSISTED realised
// ledger plus the authoritative wallet balance. Pure + read-only - it never
// writes a wallet, a trade or a transaction.
const {
  buildEquityPerformance,
  resolveEquityPeriod,
  equityPeriodStartIso,
} = require('./services/EquityPerformance');
// Deposit-page funding options. `DepositPartners` validates/projects the
// admin-curated verified-partner directory; `CardPayments` is the
// disabled-by-default switch for card-to-crypto (no provider is approved yet).
// Neither module moves money or reaches a payment provider.
const depositPartners = require('./services/DepositPartners');
const { resolveCardPaymentConfig } = require('./services/CardPayments');
// Live Mode display state (read-only). Derives the dashboard's
// "promo credit / activation required / funding required / available" label from
// facts this file already computes; it never decides access or moves money.
const { buildLiveModeStatus } = require('./services/LiveModeStatus');
// TEMPORARY management test: platform-wide bot profit pause (see the module).
const {
  resolveProfitPauseUsd,
  createProfitPauseCheck,
  PROFIT_PAUSE_CODE,
  PROFIT_PAUSE_MESSAGE,
} = require('./services/ProfitPause');
// In-app notification feed. Event-driven + idempotent: every row is keyed by a
// business event and UNIQUE(user_id, event_key) (migration 058), so repeated
// page loads / retries can never duplicate an event. Read-only for money:
// this service only inserts and reads notification rows.
const { createNotificationsService, journeyReminders } = require('./services/Notifications');
// Native in-app support messaging (customer widget + admin Support Inbox):
// a second TRANSPORT over the SAME support brain the Telegram bot uses
// (ConversationEngine + SupportAIService). OFF unless NATIVE_SUPPORT_ENABLED=true.
const {
  isNativeSupportEnabled,
  createNativeSupportService
} = require('./services/NativeSupport');
const { registerNativeSupportRoutes } = require('./services/nativeSupportRoutes');
// Manual Vietnamese <-> English translation panel (admin-only). Reuses the
// SupportTranslator instance below; it sends nothing and answers nothing.
const { registerSupportTranslateRoutes, PAGE_ROUTE: TRANSLATE_PAGE_ROUTE } = require('./services/supportTranslateRoutes');
const { createSupportInboxBridge } = require('./services/SupportInboxBridge');
const telegramSupportI18n = require('./services/telegram-i18n');

// Stage 2: AI customer-support layer (Telegram bot + in-app widget).
// AI_SUPPORT_ENABLED=true enables EXTERNAL model answering; with the flag off
// (the default) no model is called and no AI credits are spent, but both
// surfaces still answer from the APPROVED KNOWLEDGE BASE offline, through this
// same service running its 'knowledge' provider (see services/NativeSupport.js).
// The service only READS approved knowledge and returns text - it has no
// database, trading, withdrawal or account access.
const { createSupportAIService, resolveSupportAIConfig } = require('./services/support/SupportAIService');
// Multilingual translation for the Telegram support bot (customer <-> English
// operator). Its own gate (SUPPORT_TRANSLATION_ENABLED) so the operator workflow
// keeps working when automated AI answering is off. With no provider credential
// it reports itself unavailable and every caller falls back safely.
const {
  createSupportTranslator,
  resolveTranslationConfig
} = require('./services/support/SupportTranslator');

// Feature flag cache (refreshes every 5 minutes)
let featureFlagCache = {
    '2fa_type': 'email' // Default to email 2FA
};
let featureFlagCacheTime = 0;
const FEATURE_FLAG_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// Encryption key for TOTP secrets (in production, use secure key management)
const TOTP_ENCRYPTION_KEY = process.env.TOTP_ENCRYPTION_KEY || 'default-kyc-encryption-key-change-in-prod';

const app = express();

// PROXY TRUST. Express derives req.ip from the socket address plus this setting.
// Default: trust nothing, so a direct caller cannot spoof an identity with a
// header. Behind a proxy, set TRUST_PROXY (CIDR list) or TRUST_PROXY_HOPS.
const proxyTrust = ClientIp.resolveProxyTrust(process.env);
let proxyTrustMode = proxyTrust.mode;
try {
  app.set('trust proxy', proxyTrust.value);
} catch (err) {
  // proxy-addr rejects anything it cannot compile (an exotic-but-plausible
  // string the validator let through). An operator typo must not become a crash
  // loop: fall back to trusting nothing, which is the safe direction, and say so.
  proxyTrustMode = 'none';
  proxyTrust.warning = 'TRUST_PROXY/TRUST_PROXY_HOPS was rejected by Express (' +
    ((err && err.message) || 'invalid value') + '); proxy trust disabled';
  app.set('trust proxy', false);
}

const PORT = process.env.PORT || 8080;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-in-production';
const RESET_TOKEN_EXPIRY = 3600000; // 1 hour in milliseconds

// ---------- PUBLIC ORIGIN ----------
// BRAND.origin is the ONE validated public origin (services/brand.js ->
// services/OriginPolicy.js): PUBLIC_ORIGIN, else a valid absolute https BASE_URL,
// else the shipped canonical origin (https://kalderix.co). A malformed value is
// rejected rather than adopted, and a legacy-host value is flagged.
//
// BASE_URL is kept as the name every existing call site uses (reset links,
// payment return/IPN URLs, post-payment redirects). In PRODUCTION it now falls
// back to the validated origin instead of http://localhost:8080, because a
// missing BASE_URL used to ship localhost links to real customers. Outside
// production the localhost default is unchanged.
const PUBLIC_ORIGIN = BRAND.origin;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
// www -> apex canonicalisation is OPT-IN. The host (Render / Cloudflare domain
// configuration) is expected to do it; this flag exists for a deployment where it
// does not, and stays off so the two mechanisms can never both run.
const WWW_REDIRECT = String(process.env.WWW_REDIRECT || '').trim().toLowerCase() === 'true';
const BASE_URL = (() => {
  if (process.env.BASE_URL && String(process.env.BASE_URL).trim()) {
    const parsed = parseOrigin(process.env.BASE_URL, { allowLocalhost: !IS_PRODUCTION });
    // Validated already by OriginPolicy for the origin itself; re-validate here
    // because this value builds reset links directly.
    if (parsed.ok) return parsed.origin;
  }
  return IS_PRODUCTION ? PUBLIC_ORIGIN : 'http://localhost:8080';
})();

// Email configuration (use environment variables in production)
//
// ONE place decides the From header for EVERY transactional email (password
// reset, email change, KYC review outcomes, 2FA codes and the withdrawal status
// messages). EMAIL_FROM is the operator override for the ADDRESS, but the header
// is normalised:
//   - the DISPLAY NAME is branded, so a stale "Arbitrix AI <noreply@arbitrix.ai>"
//     (the pre-rename product name Gmail kept showing) becomes Kalderix, while a
//     deliberate custom name and the LEGAL entity ("Arbitrix Trading") survive;
//   - a no-reply mailbox on a legacy host (arbitrix.pro / arbitrix.ai) has its
//     DOMAIN moved to BRAND.mailDomain, so the From header matches the domain
//     customers use. EMAIL_SENDER_LEGACY_DOMAIN_MIGRATION=false turns that off
//     (an instant rollback if the new domain is not verified yet).
// Both the boot log and `resolveEmailSenderWithReason` report what happened.
const EMAIL_SENDER = resolveEmailSenderWithReason(process.env.EMAIL_FROM);
const EMAIL_CONFIG = {
  apiKey: process.env.RESEND_API_KEY || '',
  from: EMAIL_SENDER.from
};

// ---------- PRODUCTION STARTUP GUARD ----------
// Fail fast (before any service init / port binding) if production is missing
// required configuration or is using a known development default. Secret values
// are NEVER printed — only which variable is missing/default. In non-production
// environments this always passes, preserving existing local-dev fallbacks.
const _prodConfig = validateProductionConfig(process.env);
if (!_prodConfig.ok) {
  console.error('🛑 Production configuration invalid. Refusing to start:');
  _prodConfig.errors.forEach(function (msg) { console.error('  - ' + msg); });
  process.exit(1);
}
// Secret-free: the operator can confirm which From header every email uses.
console.log('[Email] Transactional sender: ' + EMAIL_CONFIG.from +
  (process.env.EMAIL_FROM ? ' (from EMAIL_FROM, normalised)' : ' (default)'));
if (EMAIL_SENDER.rewrittenFrom) {
  // The configured address is on a host that no longer sends mail: say so, and
  // name the prerequisite (the new domain must exist in the provider).
  console.log('[Email] Sender domain migrated: ' + EMAIL_SENDER.rewrittenFrom + ' -> ' +
    EMAIL_SENDER.address + ' (verify ' + BRAND.mailDomain + ' in the mail provider)');
} else if (EMAIL_SENDER.rewriteSkipped) {
  console.warn('[Email] EMAIL_FROM still uses a retired mail domain (' + EMAIL_SENDER.address +
    '); ' + EMAIL_SENDER_MIGRATION_ENV + '=false is keeping it. Unset it once ' +
    BRAND.mailDomain + ' is verified.');
}

if (_prodConfig.warnings && _prodConfig.warnings.length > 0) {
  // Advisory: a short signing secret still works, so this must not stop the boot.
  console.warn('⚠️  Production secret strength:');
  _prodConfig.warnings.forEach(function (msg) { console.warn('  - ' + msg); });
}

// Rate limiting configuration
// Limits explain:
// - IP rate limit: 5 requests per 15 minutes per IP
//   Prevents distributed attacks from the same source
// - Email rate limit: 3 requests per hour per email
//   Prevents targeting a specific user from multiple IPs
//   A legitimate user won't need more than 3 resets in an hour
const RATE_LIMIT_CONFIG = {
  ip: {
    maxRequests: parseInt(process.env.RATE_LIMIT_IP_MAX) || 5,
    windowMs: (parseInt(process.env.RATE_LIMIT_IP_WINDOW) || 15) * 60 * 1000 // 15 minutes
  },
  email: {
    maxRequests: parseInt(process.env.RATE_LIMIT_EMAIL_MAX) || 3,
    windowMs: (parseInt(process.env.RATE_LIMIT_EMAIL_WINDOW) || 60) * 60 * 1000 // 1 hour
  }
};

// In-memory rate limit store
// In production, use Redis for distributed rate limiting
const rateLimitStore = {
  ip: new Map(),
  email: new Map()
};

// Hard ceiling per bucket. The periodic cleanup below removes expired windows,
// but that only runs every 5 minutes: within one window an attacker who can
// submit many DISTINCT addresses (or arrives from many addresses) could still
// grow a map without bound, and each key is attacker-chosen. The ceiling is
// enforced on insert, so memory is bounded regardless of the cleanup cadence.
// Real traffic is orders of magnitude below this (the per-IP budget allows 5
// reset requests per 15 minutes), so eviction can only ever hit flood keys.
const RATE_LIMIT_MAX_ENTRIES = 20000;

/**
 * Remove expired windows from a rate-limit map (full scan; timer only).
 * Returns the number of entries removed.
 */
function sweepExpiredRateLimits(map, now, windowMs) {
  let removed = 0;
  for (const [key, data] of map.entries()) {
    if (!data || now - data.windowStart > windowMs) { map.delete(key); removed += 1; }
  }
  return removed;
}

/**
 * Enforce a map's hard ceiling. Cheap on purpose (no scan): it only runs when a
 * new key pushed the map over the ceiling, which under normal traffic never
 * happens. Deletes from the front, i.e. the oldest insertions.
 */
function evictToRateLimitCeiling(map, max) {
  if (map.size <= max) return 0;
  const target = Math.floor(max * 0.9);
  let removed = 0;
  while (map.size > target) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
    removed += 1;
  }
  return removed;
}

// Cleanup old entries periodically (every 5 minutes). unref() so the timer can
// never hold the process open on its own.
setInterval(() => {
  const now = Date.now();
  // Expired windows are removed with each bucket's OWN window, then the ceiling
  // is re-applied defensively.
  sweepExpiredRateLimits(rateLimitStore.ip, now, RATE_LIMIT_CONFIG.ip.windowMs);
  sweepExpiredRateLimits(rateLimitStore.email, now, RATE_LIMIT_CONFIG.email.windowMs);
  evictToRateLimitCeiling(rateLimitStore.ip, RATE_LIMIT_MAX_ENTRIES);
  evictToRateLimitCeiling(rateLimitStore.email, RATE_LIMIT_MAX_ENTRIES);
}, 5 * 60 * 1000).unref();

/**
 * The per-address budget for a password-reset request.
 *
 * When the client address is not attributable (no trusted proxy) every visitor
 * shares the proxy's address, so 5 requests per 15 minutes would be a
 * platform-wide budget and would block password resets for everybody. In that
 * mode the wider shared budget applies unless the operator set an explicit
 * RATE_LIMIT_IP_MAX. The per-EMAIL budget (3 per hour) keeps its normal value
 * either way, so a single account cannot be flooded.
 */
function forgotPasswordIpMax() {
  const configured = RATE_LIMIT_CONFIG.ip.maxRequests;
  if (CLIENT_IP_ATTRIBUTABLE) return configured;
  const explicit = Number.isFinite(parseInt(process.env.RATE_LIMIT_IP_MAX, 10));
  if (explicit) return configured;
  return Math.max(configured, AuthEntry.SHARED_IP_DEFAULTS.passwordResetIpMax);
}

/**
 * Check rate limit for forgot password endpoint
 * @param {string} ip - Client IP address
 * @param {string} email - Email address being reset
 * @returns {object} - { allowed: boolean, remaining: number, resetIn: number }
 */
function checkForgotPasswordRateLimit(ip, email) {
  const now = Date.now();
  
  // Check IP rate limit
  let ipData = rateLimitStore.ip.get(ip);
  if (!ipData || now - ipData.windowStart > RATE_LIMIT_CONFIG.ip.windowMs) {
    // Start new window
    ipData = { count: 0, windowStart: now };
    rateLimitStore.ip.set(ip, ipData);
  }
  
  const ipMax = forgotPasswordIpMax();
  if (ipData.count >= ipMax) {
    const resetIn = Math.ceil((ipData.windowStart + RATE_LIMIT_CONFIG.ip.windowMs - now) / 1000);
    return {
      allowed: false,
      type: 'ip',
      remaining: 0,
      resetIn: resetIn
    };
  }
  
  // Check email rate limit
  let emailData = rateLimitStore.email.get(email);
  if (!emailData || now - emailData.windowStart > RATE_LIMIT_CONFIG.email.windowMs) {
    // Start new window
    emailData = { count: 0, windowStart: now };
    rateLimitStore.email.set(email, emailData);
  }
  
  if (emailData.count >= RATE_LIMIT_CONFIG.email.maxRequests) {
    const resetIn = Math.ceil((emailData.windowStart + RATE_LIMIT_CONFIG.email.windowMs - now) / 1000);
    return {
      allowed: false,
      type: 'email',
      remaining: 0,
      resetIn: resetIn
    };
  }
  
  // Increment counts
  ipData.count++;
  emailData.count++;

  // Enforce the per-bucket ceiling (a no-op unless the bucket is under a flood).
  evictToRateLimitCeiling(rateLimitStore.ip, RATE_LIMIT_MAX_ENTRIES);
  evictToRateLimitCeiling(rateLimitStore.email, RATE_LIMIT_MAX_ENTRIES);
  
  return {
    allowed: true,
    remaining: Math.min(
      ipMax - ipData.count,
      RATE_LIMIT_CONFIG.email.maxRequests - emailData.count
    ),
    resetIn: 0
  };
}

// ---------------------------------------------------------------------------
// AUTH ENTRY-POINT RATE LIMITING (login + registration)
//
// Separate from the password-reset limiter above on purpose: those windows are
// tuned for "forgot password" (5 per 15 min) and would lock normal users out of
// logging in. These counters follow the module defaults (60 login attempts per
// IP per 15 min, 10 failed logins per account per 15 min, 20 registrations per
// IP per hour) and are overridable through AUTH_RATE_LIMIT_* (see .env.example).
//
// When no proxy is trusted the address is the edge proxy for every visitor, so
// the per-IP buckets degrade to a platform-wide budget. They then use the wider
// shared-address defaults instead (see AuthEntry.SHARED_IP_DEFAULTS); the
// per-account login limiter, which needs no address, stays at full strength.
//
// Throttling answers are identical whether or not the account exists, so the
// limiter cannot be used to enumerate accounts.
// ---------------------------------------------------------------------------
const CLIENT_IP_ATTRIBUTABLE = proxyTrustMode !== 'none';
const AUTH_RATE_LIMITS = AuthEntry.resolveAuthRateLimits(process.env, { ipAttributable: CLIENT_IP_ATTRIBUTABLE });
const authRateLimiter = AuthEntry.createAuthRateLimiter(AUTH_RATE_LIMITS);
// `0` disables a bucket (the local rehearsal env file uses it). It must not fail
// the boot - an operator may need to lift limits during an incident - but in
// production it silently removes brute-force protection, so say it loudly.
const disabledLimits = AuthEntry.findDisabledLimits({
  loginIpMax: AUTH_RATE_LIMITS.loginIpMax,
  loginAccountMax: AUTH_RATE_LIMITS.loginAccountMax,
  registerIpMax: AUTH_RATE_LIMITS.registerIpMax,
  forgotPasswordIpMax: RATE_LIMIT_CONFIG.ip.maxRequests
});
if (disabledLimits.length > 0 && process.env.NODE_ENV === 'production') {
  console.warn('[rate-limit] DISABLED in production (0 = unlimited): ' + disabledLimits.join(', ') +
    '. Unset these unless the exception is deliberate; login brute-force protection is reduced.');
}

// An explicit per-IP cap plus an unattributable address is almost always a
// mistake: the operator meant "per client" but the budget is shared by every
// visitor. Do not silently override the value - say it plainly once.
if (!CLIENT_IP_ATTRIBUTABLE) {
  const explicitPerIp = ['AUTH_RATE_LIMIT_LOGIN_IP_MAX', 'AUTH_RATE_LIMIT_REGISTER_IP_MAX', 'RATE_LIMIT_IP_MAX']
    .filter(function (name) { return Number.isFinite(parseInt(process.env[name], 10)); });
  if (explicitPerIp.length > 0) {
    console.warn('[proxy] ' + explicitPerIp.join(', ') + ' set while no proxy is trusted: those caps apply to ' +
      'ALL customers combined, not per client. Configure TRUST_PROXY_HOPS / TRUST_PROXY, or unset them to use ' +
      'the shared-address defaults');
  }
}

/**
 * The client IP the server trusts, used for rate limiting and audit records.
 *
 * Delegates to services/ClientIp: `req.ip` only, never a raw header. When no
 * proxy is trusted (the default) this is the socket peer; when TRUST_PROXY /
 * TRUST_PROXY_HOPS is configured it is the address Express derives from the
 * trusted chain. A client-supplied X-Forwarded-For prefix cannot influence it.
 */
function getClientIp(req) {
  return ClientIp.getClientIp(req);
}

// One startup line so the effective trust decision is visible in the logs.
// Contains no secret and no IP: only the mode and the configured value.
if (proxyTrust.warning) {
  console.warn('[proxy] ' + proxyTrust.warning);
}
console.log('[proxy] client IP trust: ' + proxyTrustMode + ' (' + proxyTrust.source + ': ' + proxyTrust.detail + ')');
if (!CLIENT_IP_ATTRIBUTABLE) {
  // Not an error: it is the safe default. It does mean per-address budgets are
  // shared, so they use wider defaults instead of throttling every customer.
  console.warn('[proxy] per-IP auth limits run in SHARED-ADDRESS mode: no proxy is trusted, so every ' +
    'visitor appears to come from the edge address. Set TRUST_PROXY_HOPS (or TRUST_PROXY CIDRs) to get ' +
    'per-client limits; see docs/security/ADMIN_PROVISIONING.md');
}

function sendAuthRateLimited(res, retryAfter, message) {
  const seconds = Math.max(1, Math.round(Number(retryAfter) || 1));
  try { res.set('Retry-After', String(seconds)); } catch (e) { /* headers already sent */ }
  return res.status(429).json({ error: message, retryAfter: seconds });
}

const LOGIN_RATE_LIMIT_MESSAGE = 'Too many login attempts. Please try again later.';
const REGISTER_RATE_LIMIT_MESSAGE = 'Too many registration attempts. Please try again later.';

/**
 * Read a JSON request body without assuming one exists.
 *
 * `req.body` is `undefined` when the request carries no parsable body (for
 * example a POST with no Content-Type). Destructuring it directly throws a
 * TypeError, which surfaced as a 500 that echoed the internal message. A missing
 * body is a client error, so handlers get `{}` and answer 400 from their own
 * field validation.
 */
function readJsonBody(req) {
  const body = req && req.body;
  return (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
}

// Create Resend client
let resendClient = null;

// Single construction site for every Resend client (the platform one and the
// optional sandbox-credential one), so an audit only has to look here.
function createResendClient(apiKey) {
  return new Resend(apiKey);
}

function getResendClient() {
  if (!resendClient && EMAIL_CONFIG.apiKey) {
    resendClient = createResendClient(EMAIL_CONFIG.apiKey);
  }
  return resendClient;
}

// ---------- REPLACE WITH YOUR SUPABASE CREDENTIALS ----------
const supabaseUrl = 'https://gabqgewycepcyyzqkvvt.supabase.co';
const supabaseKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdhYnFnZXd5Y2VwY3l5enFrdnZ0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI3Mjk2ODAsImV4cCI6MjA5ODMwNTY4MH0.xTEZ2-5S9I1deTEJ0xWYk-_diSveYQSYFWHuvod7HWs';
// Service role key bypasses RLS - needed for password_reset_tokens table and
// for KYC operations once RLS is enabled on the KYC tables (migration 010).
// PRODUCTION: SUPABASE_SERVICE_KEY is required; if it is missing we refuse to
// start so the admin client never silently degrades to the anon key (which
// would bypass none of the RLS policies and would expose KYC ops to failure).
// NON-PRODUCTION: preserve the existing local-dev fallback to the anon key so
// development keeps working without extra setup (productionGuard also allows
// this). Note: with RLS enabled on KYC tables, KYC DB/Storage operations in dev
// additionally require SUPABASE_SERVICE_KEY to function; non-KYC admin ops are
// unaffected because their tables keep their USING(true) anon policies.
let supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY;
if (!supabaseServiceKey || supabaseServiceKey.trim() === '') {
  if (process.env.NODE_ENV === 'production') {
    console.error('🛑 SUPABASE_SERVICE_KEY is required in production. The admin Supabase client cannot fall back to the anon key in production (RLS-protected tables such as KYC would be inaccessible). Set SUPABASE_SERVICE_KEY and restart.');
    process.exit(1);
  }
  console.warn('[Server] SUPABASE_SERVICE_KEY not set; falling back to anon key for local development. KYC operations require the service key once RLS is enabled.');
  supabaseServiceKey = supabaseKey;
}
// ------------------------------------------------------------

// Anon-key client. As of Phase 2, NO server-side query uses this client:
// every table/RPC/storage access goes through supabaseAdmin below (the
// frontend never talks to Supabase directly). Retained only so the public
// anon key stays defined for any future genuinely-public access.
const supabase = createClient(supabaseUrl, supabaseKey);
// Separate client with service role for ALL server-side database access.
// service_role bypasses RLS, so this works both before and after RLS is
// enabled on the remaining tables (later phase).
const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);

// PAYHIP LIVE ACTIVATION (Option A). Inert by default: resolvePayhipConfig()
// reports usable=false until PAYHIP_ENABLED, PAYHIP_WEBHOOK_TOKEN and at least
// one PAYHIP_PRODUCTS entry are configured. Activation credits NO capital.
const PAYHIP_CONFIG = resolvePayhipConfig();
const payhipEntitlements = createPayhipEntitlements({
  admin: supabaseAdmin,
  config: PAYHIP_CONFIG
});

// Startup validation (report, never a crash): an operator who enables Payhip but
// leaves a required secret out gets ONE unambiguous line naming the reason. The
// process keeps running - taking the whole platform down for a payment
// misconfiguration would be worse - and every Payhip surface reports itself
// unusable in the meantime, so no customer can be charged against a rail that
// cannot record the sale.
if (PAYHIP_CONFIG.enabled && !PAYHIP_CONFIG.usable) {
  console.error(
    '[Payhip] CONFIGURATION ERROR: PAYHIP_ENABLED=true but the integration is unusable (' +
    PAYHIP_CONFIG.reason + '). The webhook answers 503 until this is fixed, so a ' +
    'completed purchase could not be recorded. Required: PAYHIP_PRODUCTS, ' +
    'PAYHIP_API_KEY and PAYHIP_WEBHOOK_TOKEN (>=' + 16 + ' chars, no whitespace).'
  );
}

/**
 * Is the PAYHIP ACTIVATION requirement satisfied for this account?
 *
 * ACTIVATION ONLY. This answers one question - does the account hold a paid,
 * unrevoked activation entitlement? - and it never looks at deposits. The
 * approved rule is that activation and funding are INDEPENDENT: the $50 buys
 * permission to use Live Mode and never funds the wallet, and a deposit never
 * unlocks Live Mode. The combined decision lives in getLiveModeEligibility().
 *
 * There is deliberately NO grandfathering, no deposit-based exemption and no
 * cutoff date: a confirmed deposit must never satisfy this requirement.
 *
 * Outcomes:
 *   not-required           the switch is off (PAYHIP_ACTIVATION_REQUIRED unset,
 *                          the default) - shipping this code changes access for
 *                          nobody;
 *   sandbox                MARKETING_SANDBOX accounts are simulated by design;
 *   licensed               a claimed, paid, unrevoked entitlement exists;
 *   activation-required    no entitlement;
 *   activation-unavailable the entitlement store could not be read. FAIL CLOSED:
 *                          an unproven entitlement is a refusal, reported
 *                          retryable so the UI says "try again" rather than
 *                          "buy a licence you may already own".
 */
async function getLiveActivationState(userId) {
  if (!PAYHIP_CONFIG.activationRequired) {
    return { activated: true, reason: 'not-required', activationRequired: false, exempt: true };
  }
  if (!userId) {
    return { activated: false, reason: 'not-authenticated', activationRequired: true, exempt: false };
  }
  // MARKETING_SANDBOX uses simulated accounts and is exempt by construction.
  try {
    const { data: envRow } = await supabaseAdmin
      .from('users').select('environment').eq('id', userId).single();
    if (envRow && envRow.environment === ENV_MARKETING_SANDBOX) {
      return { activated: true, reason: 'sandbox', activationRequired: true, exempt: true };
    }
  } catch (e) { /* fall through to the normal checks */ }

  const held = await payhipEntitlements.hasActivation(userId);
  if (held === true) {
    return { activated: true, reason: 'licensed', activationRequired: true, exempt: false };
  }
  if (held === null) {
    return {
      activated: false,
      reason: 'activation-unavailable',
      activationRequired: true,
      exempt: false,
      retryable: true
    };
  }
  return { activated: false, reason: 'activation-required', activationRequired: true, exempt: false };
}

/**
 * Read-only Live Mode status for the dashboard (see services/LiveModeStatus).
 *
 * Callers that already computed the facts pass them in `known` so a login does
 * not repeat the same queries. Anything missing is read here. It NEVER writes:
 * the gates stay /api/bot/start, /api/trade and /api/withdraw/request.
 */
async function getLiveModeStatus(userId, known) {
  const k = known || {};
  // One resolver decides access; the display derives from it. Callers that
  // already computed eligibility pass it in, so a login does not repeat the work.
  const eligibility = k.eligibility || await getLiveModeEligibility(userId).catch(() => null);
  const activation = eligibility ? {
    activated: eligibility.activated === true,
    reason: eligibility.reason,
    activationRequired: eligibility.activationRequired === true,
    exempt: eligibility.exempt === true,
    retryable: eligibility.retryable === true
  } : (k.activation || {
    activated: false,
    reason: 'activation-unavailable',
    activationRequired: PAYHIP_CONFIG.activationRequired,
    exempt: false,
    retryable: true
  });
  const wallet = k.wallet || await getWallet(userId).catch(() => null);
  const funded = typeof k.hasConfirmedDeposit === 'boolean'
    ? k.hasConfirmedDeposit
    : await hasConfirmedDeposit(userId).catch(() => false);
  const promoFunding = typeof k.promoFunding === 'boolean' || k.promoFunding === null
    ? k.promoFunding
    : await isPromoCreditFunded(userId, !!funded).catch(() => null);
  return buildLiveModeStatus({
    activation,
    liveBalance: wallet ? wallet.live_balance : 0,
    hasConfirmedDeposit: !!funded,
    promoFunding,
    eligible: eligibility ? eligibility.eligible : null,
    depositSatisfied: eligibility ? eligibility.depositSatisfied : null,
    depositTotal: eligibility ? eligibility.depositTotal : null,
    minDeposit: eligibility ? eligibility.minDeposit : PLATFORM_MIN_DEPOSIT
  });
}

/** Machine-readable 403 body, shared by every Live Mode gate. */
const LIVE_ACTIVATION_CODE = 'LIVE_ACTIVATION_REQUIRED';
function liveActivationBody(extra) {
  return Object.assign({
    error: 'Live Mode activation required',
    code: LIVE_ACTIVATION_CODE,
    activationRequired: true
  }, extra || {});
}

/**
 * Refuse a Live Mode action. 503 when the decision could not be MADE (retry),
 * 403 when it was made and the answer is no. Both carry the same activation
 * marker so the client renders one prompt either way.
 */
function sendActivationRefusal(res, activation) {
  const state = activation || {};
  // DEPOSIT FACTS travel with the refusal so the client can name the step that is
  // actually missing (make a deposit / deposit being confirmed) instead of a
  // generic "contact support". Purely additive metadata: the status code, the
  // code and the decision are unchanged, and the facts themselves were already
  // read to make that decision.
  const depositFacts = {};
  if (state.depositSatisfied !== undefined) depositFacts.depositSatisfied = state.depositSatisfied === true;
  if (state.depositTotal !== undefined) depositFacts.depositTotal = state.depositTotal;
  if (state.depositPending !== undefined) depositFacts.depositPending = state.depositPending;
  if (state.minDeposit !== undefined) depositFacts.minDeposit = state.minDeposit;
  if (state.depositRequired !== undefined) depositFacts.depositRequired = state.depositRequired === true;
  if (state.retryable === true) {
    return res.status(503).json(Object.assign(liveActivationBody(Object.assign({
      reason: state.reason || 'activation-unavailable',
      retryable: true
    }, depositFacts)), {
      error: 'Live Mode activation could not be verified. Please try again.',
      code: 'ACTIVATION_UNAVAILABLE'
    }));
  }
  return res.status(403).json(liveActivationBody(Object.assign({
    reason: state.reason || 'activation-required',
    retryable: false
  }, depositFacts)));
}

/**
 * THE LIVE MODE DECISION: activation AND a qualifying deposit.
 *
 * Approved commercial rule: Live Mode requires BOTH a valid Payhip activation
 * ($50, one-time) AND a confirmed deposit of at least the platform minimum
 * (see PLATFORM_MIN_DEPOSIT). Neither substitutes for the other. The fee never credits the wallet,
 * and a deposit never creates or satisfies an activation.
 *
 * Inert when PAYHIP_ACTIVATION_REQUIRED is unset: eligibility is true and the
 * deposit facts are still reported for display, so shipping this code changes
 * access for nobody until the operator turns the switch on.
 *
 * Fails CLOSED when a fact cannot be established (unreadable entitlement or
 * deposit tables): a retryable refusal, never an unlock.
 */
async function getLiveModeEligibility(userId) {
  const activation = await getLiveActivationState(userId).catch(() => ({
    activated: false,
    reason: 'activation-unavailable',
    activationRequired: true,
    exempt: false,
    retryable: true
  }));
  const minDeposit = PLATFORM_MIN_DEPOSIT;

  if (activation.activationRequired !== true) {
    return {
      eligible: true, reason: 'not-required', activationRequired: false, activated: true,
      exempt: true, depositRequired: false, depositSatisfied: true, depositTotal: null,
      minDeposit, retryable: false
    };
  }
  if (activation.reason === 'sandbox') {
    return {
      eligible: true, reason: 'sandbox', activationRequired: true, activated: true,
      exempt: true, depositRequired: false, depositSatisfied: true, depositTotal: null,
      minDeposit, retryable: false
    };
  }

  const read = await getConfirmedDepositTotal(userId);
  const depositSatisfied = read.ok && read.total >= minDeposit;
  // Only asked when the deposit is NOT satisfied: until then it is the fact that
  // words the refusal ("being confirmed" vs "make a deposit"). It never changes
  // eligibility.
  const inFlight = depositSatisfied ? { ok: true, total: 0 } : await getPendingDepositTotal(userId);
  const base = {
    activationRequired: true,
    activated: activation.activated === true,
    exempt: false,
    depositRequired: true,
    depositSatisfied,
    depositTotal: read.ok ? read.total : null,
    depositPending: inFlight.ok ? inFlight.total > 0 : null,
    minDeposit
  };
  // Activation is checked FIRST so the prompt names the step that is actually
  // missing; an unreadable entitlement is retryable, an absent one is actionable.
  if (activation.activated !== true) {
    return Object.assign(base, {
      eligible: false,
      reason: activation.reason || 'activation-required',
      retryable: activation.retryable === true
    });
  }
  if (!read.ok) {
    return Object.assign(base, { eligible: false, reason: 'deposit-check-unavailable', retryable: true });
  }
  if (!depositSatisfied) {
    return Object.assign(base, { eligible: false, reason: 'deposit-required', retryable: false });
  }
  return Object.assign(base, { eligible: true, reason: 'eligible', retryable: false });
}

/**
 * Refuse a Live Mode action, naming the requirement that is actually missing.
 * 503 when the decision could not be MADE (retry); 403 when it was made and the
 * answer is no. Every body carries a machine-readable code so the client renders
 * the right prompt without parsing prose.
 */
function sendLiveModeRefusal(res, state) {
  const s = state || {};
  if (s.retryable === true) {
    if (s.reason === 'deposit-check-unavailable') {
      return res.status(503).json({
        error: 'Your deposit status could not be verified. Please try again.',
        code: 'LIVE_DEPOSIT_CHECK_UNAVAILABLE',
        reason: s.reason,
        retryable: true
      });
    }
    return sendActivationRefusal(res, s);
  }
  if (s.activated !== true) {
    return sendActivationRefusal(res, s);
  }
  return res.status(403).json({
    error: 'A confirmed deposit of at least $' + s.minDeposit + ' is required for Live Mode.',
    code: 'LIVE_DEPOSIT_REQUIRED',
    reason: s.reason || 'deposit-required',
    depositRequired: true,
    depositSatisfied: s.depositSatisfied === true,
    depositPending: s.depositPending === undefined ? null : s.depositPending,
    minDeposit: s.minDeposit,
    depositTotal: s.depositTotal,
    activationRequired: false
  });
}

// ============================================
// TEMPORARY MANAGEMENT TEST - BOT PROFIT PAUSE
// ============================================
// Platform-wide: once an account's cumulative NET realized Live profit reaches
// BOT_PROFIT_PAUSE_USD (default 400; 0 DISABLES the rule), the bot is paused and
// trading is refused until a NEW confirmed deposit is made. Isolated in
// services/ProfitPause.js so the whole experiment can be removed or retuned via
// a single env var. Fails OPEN on any unreadable input.
const PROFIT_PAUSE_USD = resolveProfitPauseUsd();
const profitPause = createProfitPauseCheck({
    admin: supabaseAdmin,
    threshold: PROFIT_PAUSE_USD,
    log: (e) => console.log(JSON.stringify(e)),
});

// ============================================
// IN-APP NOTIFICATIONS
// ============================================
// One instance for the whole process. Fails soft: if migration 058 is not
// applied every method reports ok:false and no request path is affected.
const notifications = createNotificationsService({ supabase: supabaseAdmin });

/**
 * True when a deposit is awaiting confirmation (never counted as confirmed).
 * NULL means the state could not be established.
 *
 * supabase-js resolves with `{ data, error }` instead of throwing, so a failed
 * query looks exactly like an empty result unless `error` is inspected. Reading
 * that as "no pending deposit" would let a journey reminder fire while a
 * deposit is actually awaiting confirmation, so every failure mode - a returned
 * error, a missing response, a non-numeric count, or a thrown exception -
 * resolves to NULL and the caller then declines to send anything.
 */
async function hasPendingDeposit(userId) {
    try {
        const [legacy, invoice] = await Promise.all([
            supabaseAdmin.from('deposits').select('id', { count: 'exact', head: true })
                .eq('user_id', userId).eq('status', 'pending'),
            supabaseAdmin.from('payment_invoices').select('id', { count: 'exact', head: true })
                .eq('user_id', userId).eq('status', 'pending'),
        ]);
        if (!legacy || legacy.error || !invoice || invoice.error) {
            console.warn(JSON.stringify({
                event: 'pending_deposit_state_unknown',
                component: 'notifications',
                legacyError: (legacy && legacy.error && (legacy.error.code || legacy.error.message)) || null,
                invoiceError: (invoice && invoice.error && (invoice.error.code || invoice.error.message)) || null,
            }));
            return null;
        }
        const legacyCount = legacy.count;
        const invoiceCount = invoice.count;
        if (legacyCount === null || legacyCount === undefined
            || invoiceCount === null || invoiceCount === undefined) return null;
        const legacyTotal = Number(legacyCount);
        const invoiceTotal = Number(invoiceCount);
        if (!Number.isFinite(legacyTotal) || !Number.isFinite(invoiceTotal)) return null;
        return (legacyTotal + invoiceTotal) > 0;
    } catch (e) {
        console.warn(JSON.stringify({
            event: 'pending_deposit_state_unknown',
            component: 'notifications',
            thrown: String((e && e.message) || e).slice(0, 200),
        }));
        return null;
    }
}

/**
 * Journey reminders may only fire when a pending deposit is KNOWN to be absent.
 * `true` means one exists, `null` means unreadable - both silence the reminder.
 */
function remindersAllowed(pendingDepositState) {
    return pendingDepositState === false;
}

/**
 * Record one notification. Fail-soft and log-once: a structural failure (for
 * example migration 058 not applied) is reported a single time instead of on
 * every call, and it never propagates into the caller's request.
 */
// A WRITE failure is only permanent when the schema itself is unusable (migration
// 058 missing, grants missing). A timeout or a transient 5xx must NOT disable the
// feed for the rest of the process lifetime - the next event retries - so the two
// cases are separated here.
const NOTIFICATION_STRUCTURAL_ERROR = /does not exist|permission denied|undefined table|undefined function|schema cache|could not find the (table|function)|relation \"[a-z_.]+\" does not exist|PGRST20[25]|42P01|42501/i;
let notificationTransientWarnedAt = 0;

async function emitNotificationSafe(userId, eventKey, eventName, vars) {
    if (!notifications || notificationCatalogueMissing || !userId) return { ok: false, created: false };
    const result = await notifications.emit(userId, eventKey, eventName, vars);
    if (result && result.ok === false && result.reason !== 'unknown-event' && !notificationCatalogueMissing) {
        const detail = (result.error || '').toString().slice(0, 200);
        if (NOTIFICATION_STRUCTURAL_ERROR.test(detail) || result.reason === 'no-client') {
            notificationCatalogueMissing = true;
            console.warn('[notifications] writes disabled for this process:', result.reason, detail);
        } else {
            // Transient: stay enabled, but do not log on every trade during an outage.
            const nowMs = Date.now();
            if (nowMs - notificationTransientWarnedAt > 60000) {
                notificationTransientWarnedAt = nowMs;
                console.warn('[notifications] write failed, retrying on the next event:', result.reason, detail);
            }
        }
    }
    return result;
}

/**
 * Evaluate the state-driven reminders for one account and record whichever are
 * due. Idempotent by event key, so calling it on every session read can only
 * ever produce each event once (or once per UTC day for the reminder).
 * Never throws: notification bookkeeping must not break a dashboard load.
 */
async function evaluateJourneyNotifications(user, state) {
    try {
        if (!notifications || notificationCatalogueMissing) return;
        const opts = state || {};
        const base = {
            hasConfirmedDeposit: opts.hasConfirmedDeposit === true,
            hasTradingActivity: opts.hasTradingActivity === true,
            promoCreditFunded: opts.promoCreditFunded === true,
            accountAgeHours: accountAgeHours(user),
            now: new Date(),
        };
        // Decide first, with "no pending deposit" assumed: an empty result means
        // nothing can fire, so the extra deposit queries are not run at all (this
        // keeps the hot session read cheap for every account that is caught up).
        const candidates = journeyReminders(Object.assign({}, base, { hasPendingDeposit: false }));
        if (!candidates.length) return;
        // A deposit awaiting confirmation suppresses every reminder, and is never
        // treated as a confirmed one. An UNREADABLE state suppresses too: a failed
        // query must never be mistaken for "nothing pending".
        if (!remindersAllowed(await hasPendingDeposit(user && user.id))) return;
        for (const r of candidates) {
            await emitNotificationSafe(user && user.id, r.eventKey, r.event, r.vars);
        }
    } catch (e) {
        console.warn('[notifications] journey evaluation skipped:', e && e.message ? e.message : e);
    }
}

/** Hours since registration (0 when unknown), used by the one-time nudges. */
function accountAgeHours(user) {
    const created = user && user.created_at ? Date.parse(user.created_at) : NaN;
    if (!Number.isFinite(created)) return 0;
    return Math.max(0, (Date.now() - created) / 3600000);
}

// Set once a notification write fails for a structural reason (migration 058
// absent), so the logs carry one diagnostic instead of one per request.
let notificationCatalogueMissing = false;

// ============================================
// PAYMENT SERVICE INITIALIZATION
// ============================================
// Register payment providers and set up webhook secrets

// Register NOWPayments provider
paymentService.registerProvider('nowpayments', nowPaymentsProvider);

// Register Paymento provider
paymentService.registerProvider('paymento', paymentoProvider);

// Register Q8QPay provider (white-label USDT TRC20; additive, does not affect Paymento)
paymentService.registerProvider('q8qpay', q8qpayProvider);

// Set webhook secrets for providers
paymentService.setWebhookSecret('nowpayments', process.env.NOWPAYMENTS_IPN_SECRET || 'your-webhook-secret');
paymentService.setWebhookSecret('paymento', process.env.PAYMENTO_SECRET_KEY || '');
paymentService.setWebhookSecret('q8qpay', process.env.Q8QPAY_WEBHOOK_SECRET || '');

// Initialize providers with config if available
if (process.env.NOWPAYMENTS_API_KEY) {
    nowPaymentsProvider.initialize({
        apiKey: process.env.NOWPAYMENTS_API_KEY,
        ipnSecret: process.env.NOWPAYMENTS_IPN_SECRET,
        sandbox: process.env.NOWPAYMENTS_SANDBOX === 'true'
    });
}

if (process.env.PAYMENTO_API_KEY && process.env.PAYMENTO_SECRET_KEY) {
    paymentoProvider.initialize({
        apiKey: process.env.PAYMENTO_API_KEY,
        secretKey: process.env.PAYMENTO_SECRET_KEY,
        sandbox: process.env.PAYMENTO_SANDBOX === 'true',
        returnUrl: `${BASE_URL}/api/paymento/return`,
        ipnUrl: `${BASE_URL}/api/webhook/paymento`
    });
    console.log('[Server] Paymento provider initialized');
} else {
    console.log('[Server] Paymento provider not initialized (missing API_KEY or SECRET_KEY)');
}

// ---------- Q8QPAY CALLBACK ENDPOINT ----------
// The signed webhook URL is the one place where a stale domain is a MONEY problem:
// the customer pays, q8qpay posts to a URL we no longer serve, and nothing is
// credited. It is therefore resolved through the same validation as every other
// origin (services/OriginPolicy.js#resolveWebhookEndpoint):
//   - an explicit Q8QPAY_CALLBACK_URL must be an absolute https origin whose path
//     is exactly /api/webhook/q8qpay; anything else is rejected and the canonical
//     default is used instead;
//   - a value on the LEGACY host is honoured (payments must not break before the
//     provider registration is moved) but reported loudly below, never silently;
//   - otherwise it is ${PUBLIC_ORIGIN}/api/webhook/q8qpay.
// The path, the raw-body capture and the HMAC verification are untouched: this
// only decides which absolute URL is handed to the provider for NEW invoices.
const Q8QPAY_WEBHOOK_PATH = '/api/webhook/q8qpay';
const Q8QPAY_CALLBACK = resolveWebhookEndpoint(process.env.Q8QPAY_CALLBACK_URL, {
  origin: PUBLIC_ORIGIN,
  path: Q8QPAY_WEBHOOK_PATH,
  allowLocalhost: !IS_PRODUCTION
});
console.log('[Q8QPay] Callback endpoint: ' + JSON.stringify({
  url: Q8QPAY_CALLBACK.url,
  source: Q8QPAY_CALLBACK.source,
  legacyHost: Q8QPAY_CALLBACK.legacy,
  rejected: Q8QPAY_CALLBACK.rejected
}));
if (Q8QPAY_CALLBACK.legacy) {
  // Not fatal: the legacy host still serves this application, so live payments
  // keep working. It IS surfaced because the migration is incomplete until the
  // provider registration and this value both name the canonical host.
  console.warn('[Q8QPay] WARNING: the webhook endpoint still points at the LEGACY host ' +
    Q8QPAY_CALLBACK.url + '. Re-register ' + PUBLIC_ORIGIN + Q8QPAY_WEBHOOK_PATH +
    ' in the Q8QPay dashboard and then set Q8QPAY_CALLBACK_URL to it (or unset it).');
}

// Initialize Q8QPay provider if configured (additive; only active when PAYMENT_PROVIDER=q8qpay)
if (process.env.Q8QPAY_API_KEY) {
    q8qpayProvider.initialize({
        apiKey: process.env.Q8QPAY_API_KEY,
        webhookSecret: process.env.Q8QPAY_WEBHOOK_SECRET,
        sandbox: process.env.Q8QPAY_SANDBOX === 'true',
        returnUrl: process.env.Q8QPAY_RETURN_URL,
        callbackUrl: Q8QPAY_CALLBACK.url
    });
    console.log(`[Server] Q8QPay provider initialized (${process.env.Q8QPAY_SANDBOX === 'true' ? 'sandbox' : 'production'})`);
} else {
    console.log('[Server] Q8QPay provider not initialized (missing Q8QPAY_API_KEY)');
}

console.log('[Server] Payment Service initialized');

// ============================================
// KYC SERVICE INITIALIZATION
// ============================================
// KYC uses the service-role (admin) Supabase client for BOTH database and
// Storage operations. The KYC tables have RLS enabled with service_role-only
// policies (migration 010), so the anon client cannot read/write them. The
// kyc-documents Storage bucket is private and service-role-only, so upload /
// createSignedUrl / remove must also go through the admin client's storage.
const kycService = new KYCService(supabaseAdmin, supabaseAdmin.storage);
console.log('[Server] KYC Service initialized with Supabase Storage (service-role client)');

// CORS configuration - restrict origins in production
//
// ALLOWED_ORIGINS is an OPTIONAL narrowing override, validated entry by entry
// (services/OriginPolicy.js): every entry must be a well-formed https origin AND
// a known host of this application. A wildcard, a malformed value, plain http or
// an unknown origin is REJECTED and reported - it never widens access. In
// production the result is always an explicit list (never `true`), and if the
// override survives empty the built-in set is used.
//
// The default set contains the canonical host, its www form and the legacy
// transition hosts, so the migration cannot strand a browser on either domain.
const allowedOriginsPolicy = resolveAllowedOrigins(process.env, {
  origin: PUBLIC_ORIGIN,
  production: IS_PRODUCTION
});
const allowedOrigins = allowedOriginsPolicy.origins;

app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// ---------- ORIGIN / CORS STARTUP REPORT (secret-free) ----------
// One line so the effective domain and the accepted browser origins are
// verifiable in the host's log without reading code. A legacy origin, a rejected
// env value and a narrowed allowlist are all visible here - the migration must
// never be able to look finished while pointing at the old host.
console.log('[Origin] ' + JSON.stringify({
  origin: PUBLIC_ORIGIN,
  source: BRAND.originPolicy.source,
  legacy: BRAND.originPolicy.legacy,
  legacyOrigins: LEGACY_ORIGINS,
  canonical: CANONICAL_ORIGIN,
  baseUrl: BASE_URL,
  rejected: BRAND.originPolicy.rejected,
  corsSource: allowedOriginsPolicy.source,
  corsWildcard: allowedOrigins === true,
  corsOrigins: allowedOrigins === true ? '*' : allowedOrigins,
  corsMissingOrigin: allowedOriginsPolicy.missingOrigin === true,
  corsRejected: allowedOriginsPolicy.rejected
}));
if (allowedOrigins !== true && allowedOriginsPolicy.missingOrigin) {
  // A stale ALLOWED_ORIGINS (the .env.example used to ship the legacy pair) keeps
  // the new domain out of the allowlist: pages render, but cross-origin calls
  // from the origin we serve are refused. The app cannot fix the operator's
  // explicit choice, so it must at least say so out loud.
  console.warn('[Origin] WARNING: the public origin ' + PUBLIC_ORIGIN + ' is NOT in the CORS ' +
    'allowlist (' + allowedOrigins.join(', ') + '). Browser calls from this origin will be ' +
    'refused. Add it to ALLOWED_ORIGINS, or unset ALLOWED_ORIGINS to use the built-in set.');
}
if (BRAND.originPolicy.legacy) {
  console.warn('[Origin] WARNING: the effective public origin is the LEGACY host ' +
    PUBLIC_ORIGIN + ' (from ' + BRAND.originPolicy.source + '). Newly generated customer ' +
    'links keep using it until PUBLIC_ORIGIN=' + CANONICAL_ORIGIN + ' (or an unset ' +
    'PUBLIC_ORIGIN) is applied.');
}

// ---------- SECURITY HEADERS ----------
// Sent on every response (pages, API, static assets, 404s). Deliberately the
// headers that cannot break a feature:
//   nosniff          stops a browser from re-interpreting a JSON/asset response
//                    as script or HTML;
//   frame-ancestors  the app is never framed, so clickjacking gets no surface
//                    (X-Frame-Options is the same rule for older browsers);
//   Referrer-Policy  a full URL (which can contain an invoice id) is never sent
//                    to a third party - only the origin crosses a boundary;
//   HSTS             only over TLS, and only from a request that actually
//                    arrived over TLS, so local/dev http is never pinned.
// A full resource CSP is intentionally NOT set here: the app loads a charting
// library, Google Fonts and a QR image service, and a wrong policy would break
// them silently. Narrowing that belongs in its own change with a report-only
// rollout.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (req.secure || proto.split(',')[0].trim() === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Parse JSON bodies for all routes. The `verify` hook stashes the RAW body bytes
// on req.rawBody so webhook routes (q8qpay) can compute HMAC-SHA256 signatures
// over the exact bytes received. This is additive: req.body behaves exactly as
// before; existing routes (including Paymento) are unaffected.
const jsonBodyParser = express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
});
// The KYC document upload carries a base64 image, which cannot fit the default
// 100kb ceiling. It is parsed by its own larger parser INSIDE the route (after
// authMiddleware) so no other endpoint gains a bigger body allowance.
const kycUploadBodyParser = express.json({ limit: KYC_UPLOAD_JSON_LIMIT });
app.use((req, res, next) => {
  if (req.method === 'POST' && req.path === '/api/kyc/upload') return next();
  return jsonBodyParser(req, res, next);
});
// ---------- WWW -> APEX (opt-in, only for the canonical host) ----------
// www.<canonical> is redirected to the apex so a customer can never sit on two
// hosts for the same page (cookies and localStorage are origin-scoped). Only
// GET/HEAD, only the canonical www host, and the destination is a FIXED origin -
// the Host header can never turn this into an open redirect.
if (WWW_REDIRECT) {
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const apex = canonicalHostFor(req.hostname);
    if (!apex) return next();
    return res.redirect(301, PUBLIC_ORIGIN + req.originalUrl);
  });
}

// ---------- TEMPLATED PUBLIC PAGES ----------
// Registered BEFORE express.static: the allowlisted pages (and their .html twins,
// and the directory index) must be served with the origin token resolved, never
// as raw files. Every other path - assets, /api, the service worker, the licence
// document - falls through untouched.
const PAGE_RENDERER = OriginTemplate.createPageRenderer({
  publicDir: path.join(__dirname, 'public'),
  origin: PUBLIC_ORIGIN
});
app.use(OriginTemplate.createPageMiddleware(PAGE_RENDERER));

app.use(express.static(path.join(__dirname, 'public')));

/**
 * Serve an allowlisted page with the origin token resolved. Used by the explicit
 * page routes and by the SPA fallback, so NO path can ever hand the raw template
 * (with a literal {{CANONICAL_ORIGIN}}) to a browser.
 */
function sendTemplatedPage(req, res, file) {
  if (OriginTemplate.sendRenderedPage(PAGE_RENDERER, req, res, file)) return true;
  res.status(404).type('text/plain').send('Not found');
  return false;
}

// ---------- HELPERS ----------
// `environment` is additive and read-only here; the MARKETING_SANDBOX
// classification is enforced server-side via getUserEnvironment() branches.
async function getUser(id) {
  const { data, error } = await supabaseAdmin.from('users').select('id, name, email, referral_code, is_admin, created_at, environment').eq('id', id).single();
  if (error) throw error;
  return data;
}

/**
 * Look an account up by email.
 *
 * Account identity is CASE-INSENSITIVE (migration 056 keeps one row per
 * lower(email)), so every caller has to resolve a case variant: a customer who
 * registered as Foo@Bar.com and types foo@bar.com must be able to log in, and the
 * password-reset flow must find that same row. Before this, an exact query was
 * enough to log a customer out of their own account and to make a reset
 * impossible. See AuthEntry.findAccountByEmail.
 *
 * An ambiguous result (two rows whose addresses differ only in case, possible only
 * before the unique index exists) is reported as "no account": signing someone in
 * with an arbitrary one of them would be worse than refusing.
 */
async function getUserByEmail(email) {
  const result = await AuthEntry.findAccountByEmail(supabaseAdmin, email, {
    columns: 'id, name, email, password_hash, referral_code, is_admin, environment'
  });
  if (!result.ok) throw new Error('users lookup failed');
  if (result.ambiguous) {
    console.warn('[auth] ambiguous email lookup refused: more than one account differs only in case');
  }
  return result.account;
}

/**
 * Find an unused password-reset record by token.
 *
 * The look-up is keyed on the token HASH (the actual secret); the address is
 * compared case-insensitively in JS afterwards, so a customer who types their
 * address with different capitalisation at reset time is not stranded while a
 * LIKE pattern cannot be used to prove equality.
 *
 * @returns {Promise<object|null>}
 */
async function findResetTokenRecord(email, tokenHash) {
  const { data, error } = await supabaseAdmin
    .from('password_reset_tokens')
    .select('*')
    .eq('token_hash', tokenHash)
    .eq('used', false)
    .limit(5);
  if (error) throw error;
  const wanted = String(email == null ? '' : email).trim().toLowerCase();
  const rows = Array.isArray(data) ? data : [];
  return rows.find(function (row) {
    return row && String(row.email == null ? '' : row.email).trim().toLowerCase() === wanted;
  }) || null;
}

// ---------- REFERRAL CODE HELPERS ----------

// New codes carry the Kalderix prefix. Codes issued under the previous brand
// (ARBI-) are still accepted by isValidReferralCodeFormat below, so an existing
// customer's link or code keeps working after the rename.
const REFERRAL_CODE_PREFIX = 'KDX-';

/**
 * Generate a cryptographically secure referral code
 * Format: KDX-{6 random alphanumeric characters} (legacy ARBI- codes stay valid)
 * Uses crypto.randomBytes for secure randomness
 * @returns {string} A unique referral code
 */
function generateSecureReferralCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Excluded confusing chars: 0, O, I, 1
  const randomBytes = crypto.randomBytes(6);
  let code = REFERRAL_CODE_PREFIX;
  for (let i = 0; i < 6; i++) {
    code += chars[randomBytes[i] % chars.length];
  }
  return code;
}

/**
 * Generate a unique referral code with collision retry
 * Guarantees uniqueness by checking database and retrying if collision occurs
 * @returns {Promise<string>} A unique referral code
 */
async function generateUniqueReferralCode() {
  const MAX_ATTEMPTS = 5;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const code = generateSecureReferralCode();
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('referral_code', code)
      .single();
    
    if (error && error.code === 'PGRST116') {
      // No match found - code is unique
      return code;
    }
    if (error) {
      throw error;
    }
    // Code already exists, try again (rare)
  }
  // Fallback: build a 6-char code from the SAME allowed alphabet as the
  // normal generator (so it always conforms to isValidReferralCodeFormat),
  // salted with a timestamp to break persistent collisions.
  const allowed = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const seed = Date.now();
  const rb = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += allowed[(rb[i] ^ ((seed >> (i * 5)) & 0x1f)) % allowed.length];
  }
  return `${REFERRAL_CODE_PREFIX}${suffix}`;
}

/**
 * Validate referral code format
 * Bounded shape: KDX- or legacy ARBI- prefix + 4-8 alphanumeric chars. Accepts
 * the normal 6-char codes plus legitimate legacy/seed codes (e.g. ARBI-ADMIN).
 * Actual validity is determined by the DB lookup, self-referral check, and
 * duplicate check — this gate only rejects clearly malformed input.
 * @param {string} code - The referral code to validate
 * @returns {boolean} True if format is valid
 */
function isValidReferralCodeFormat(code) {
  if (!code || typeof code !== 'string') return false;
  const pattern = /^(?:KDX|ARBI)-[A-Z0-9]{4,8}$/;
  return pattern.test(code.toUpperCase());
}

/**
 * Assign a unique referral code to users who don't have one
 * This ensures all existing users get a proper unique code
 */
async function assignReferralCodesToExistingUsers() {
  try {
    // Find users without a valid referral code
    const { data: users, error } = await supabaseAdmin
      .from('users')
      .select('id, referral_code')
      .or('referral_code.is.null,referral_code.eq.');
    
    if (error) {
      console.log('Error finding users without referral codes:', error.message);
      return;
    }
    
    // Filter out users with valid codes
    const usersNeedingCode = (users || []).filter(u => !u.referral_code || !isValidReferralCodeFormat(u.referral_code));
    
    for (const user of usersNeedingCode) {
      const newCode = await generateUniqueReferralCode();
      const { error: updateError } = await supabaseAdmin
        .from('users')
        .update({ referral_code: newCode })
        .eq('id', user.id);
      
      if (updateError) {
        console.log(`Failed to assign referral code to user ${user.id}:`, updateError.message);
      }
    }
    
    if (usersNeedingCode.length > 0) {
      console.log(`✅ Assigned unique referral codes to ${usersNeedingCode.length} users`);
    }
  } catch (e) {
    console.log('Referral code assignment error:', e.message);
  }
}

async function getWallet(userId) {
  let { data, error } = await supabaseAdmin.from('wallets').select('*').eq('user_id', userId).single();
  if (error && error.code === 'PGRST116') {
    const { data: newWallet, error: insertError } = await supabaseAdmin.from('wallets').insert({ user_id: userId, demo_balance: 1000, live_balance: 50, bonus_balance: 0 }).select().single();
    if (insertError) throw insertError;
    return newWallet;
  }
  if (error) throw error;
  return data;
}

async function updateWallet(userId, field, amount) {
  const current = await getWallet(userId);
  const newVal = (current[field] || 0) + amount;
  await supabaseAdmin.from('wallets').update({ [field]: newVal }).eq('user_id', userId);
}

async function addTransaction(userId, type, amount, detail) {
  await supabaseAdmin.from('transactions').insert({ user_id: userId, type, amount, detail: detail || '' });
}

/**
 * Terminal approved -> completed transition (migration 069).
 *
 * `approved` authorises a payout; it does not confirm one. This records the
 * payout reference an admin was given by the payment rail, and the database
 * performs the transition in ONE locked statement, so:
 *   - a replay with the same reference returns duplicate:true (no second email,
 *     no second receipt, no second audit row);
 *   - a pending or rejected row is refused and nothing is written;
 *   - a missing function (migration 069 not applied) is reported as such so the
 *     route can answer 503 instead of pretending the payout was recorded.
 */
async function completeWithdrawalAtomic(withdrawalId, reference, adminId) {
  try {
    const { data, error } = await supabaseAdmin.rpc('complete_withdrawal_safe', {
      p_withdrawal_id: Number(withdrawalId),
      p_payout_reference: String(reference || ''),
      p_admin_id: adminId === undefined || adminId === null ? null : Number(adminId)
    });
    if (error) {
      const missing = error.code === '42883' || error.code === 'PGRST202'
        || /could not find the function/i.test(error.message || '');
      return { ok: false, missing: missing, error: error };
    }
    return { ok: true, result: data };
  } catch (error) {
    return { ok: false, error: error };
  }
}

/**
 * Reject a production withdrawal through reject_withdrawal_safe() (migration 067).
 *
 * WHY: rejecting used to be four separate round-trips (status -> wallet credit ->
 * ledger row -> compensating status restore), each its own transaction. A process
 * death between any two of them left a customer with a terminal 'rejected'
 * withdrawal and no refund - and the route refuses to reject a non-pending row,
 * so the money could only be repaired by hand. The RPC performs the credit, the
 * ledger row and the status change in ONE transaction, guarded by
 * `withdrawals.refunded_at`, so a crash rolls the whole thing back and a replay
 * is idempotent.
 *
 * `missing` marks the deploy-order case (migration 067 not applied); the caller
 * refuses the rejection rather than falling back to a non-atomic refund.
 *
 * @param {number|string} withdrawalId
 * @returns {Promise<{ok:boolean, missing?:boolean, result?:object, error?:object}>}
 */
async function rejectWithdrawalAtomic(withdrawalId) {
  try {
    const { data, error } = await supabaseAdmin.rpc('reject_withdrawal_safe', {
      p_withdrawal_id: Number(withdrawalId)
    });
    if (error) {
      // 42883 (undefined_function) / PGRST202 (schema cache) mean migration 067
      // has not been applied to this database yet.
      const missing = error.code === '42883' || error.code === 'PGRST202'
        || /could not find the function/i.test(error.message || '');
      return { ok: false, missing: missing, error: error };
    }
    return { ok: true, result: data };
  } catch (error) {
    return { ok: false, error: error };
  }
}

/**
 * Confirm a LEGACY deposit (the `deposits` table) atomically.
 *
 * WHY: the legacy paths used to write, as three separate round-trips,
 *   deposits.status = 'confirmed'  ->  wallet credit  ->  ledger row
 * so a failure or a restart between the first two left a deposit marked
 * confirmed but never credited - and the conversion trigger (migration 040) had
 * already fired on that status write, so the customer could be told their deposit
 * was added to the Live balance when it was not.
 *
 * confirm_legacy_deposit_safe() (migration 041) does all three inside ONE
 * PostgreSQL transaction and sets the credit marker LAST, so the notification
 * trigger cannot run before the money moved. It is idempotent on that marker
 * (a retry returns duplicate=true and credits nothing), and its wallet update is
 * an atomic increment, which also removes the read-modify-write lost-update race
 * the JS helper had.
 *
 * @returns {Promise<{ok:boolean, missing?:boolean, error?:string, result?:object}>}
 *   `missing` marks the deploy-order case (migration 041 not applied).
 */
async function confirmLegacyDepositAtomic(deposit) {
  try {
    const { data, error } = await supabaseAdmin.rpc('confirm_legacy_deposit_safe', {
      p_deposit_id: deposit.id,
      p_user_id: deposit.user_id
    });
    if (error) {
      // 42883 (undefined_function) / PGRST202 (schema cache) mean migration 041
      // has not been applied to this database yet.
      const missing = error.code === '42883' || error.code === 'PGRST202'
        || /could not find the function/i.test(error.message || '');
      return { ok: false, missing, error: error.message };
    }
    const result = (data && typeof data === 'object') ? data : { success: false, error: 'invalid_response' };
    return { ok: true, result };
  } catch (e) {
    return { ok: false, missing: false, error: e && e.message };
  }
}

/**
 * Confirm a legacy deposit and report exactly what happened.
 *
 * DEPLOY-ORDER SAFETY: when migration 041 is not applied yet the RPC is missing
 * and we fall back to the PREVIOUS sequence (status, then credit), with a loud
 * warning. That is never worse than the status quo, and because the fallback
 * never sets the credit marker the 041-era trigger would not notify for it
 * either. Any OTHER error (a transient database failure, a refused row) leaves
 * the deposit untouched so the caller can retry - it never marks confirmed.
 */
async function confirmLegacyDeposit(deposit) {
  const rpc = await confirmLegacyDepositAtomic(deposit);
  if (rpc.ok) {
    const r = rpc.result;
    if (r.success === true) {
      return {
        credited: r.duplicate !== true,
        duplicate: r.duplicate === true,
        status: r.status || 'confirmed',
        newBalance: typeof r.new_balance === 'number' ? r.new_balance : null,
        error: null,
        fallback: false
      };
    }
    return {
      credited: false,
      duplicate: false,
      status: r.status || null,
      newBalance: null,
      error: r.error || 'refused',
      fallback: false
    };
  }
  if (rpc.missing) {
    console.warn('[legacy deposit] confirm_legacy_deposit_safe is unavailable (migration 041 not applied) - using the previous non-atomic sequence');
    try {
      await supabaseAdmin.from('deposits').update({ status: 'confirmed' }).eq('id', deposit.id);
      await updateWallet(deposit.user_id, 'live_balance', deposit.amount);
      await addTransaction(deposit.user_id, 'Deposit', deposit.amount, 'USDT (' + deposit.network + ')');
      return { credited: true, duplicate: false, status: 'confirmed', newBalance: null, error: null, fallback: true };
    } catch (e) {
      return { credited: false, duplicate: false, status: null, newBalance: null, error: 'fallback_failed', fallback: true };
    }
  }
  return { credited: false, duplicate: false, status: null, newBalance: null, error: 'rpc_failed', fallback: false };
}

// ---------- MARKETING SANDBOX (environment classification + isolation) ----------
// A MARKETING_SANDBOX account is a marketing/demo account whose ENTIRE financial
// lifecycle is simulated. Isolation is enforced server-side and at the DB level
// (migration 013): every financial route below branches on the account's
// users.environment BEFORE touching production tables/RPCs, and DB backstop
// triggers reject sandbox writes to production financial tables. The frontend
// never has to be trusted for this.
const ENV_PRODUCTION = 'PRODUCTION';
const ENV_MARKETING_SANDBOX = 'MARKETING_SANDBOX';

// Withdrawal notification email configuration, resolved per ENVIRONMENT.
// PRODUCTION reads RESEND_API_KEY / EMAIL_FROM. MARKETING_SANDBOX prefers its
// own SANDBOX_RESEND_API_KEY / SANDBOX_EMAIL_FROM and falls back to the platform
// pair, so the sandbox delivers REAL mail with no simulation and an operator can
// still give it separate credentials. Nothing here is ever printed with a key.
const WITHDRAWAL_EMAIL_CONFIG = {
  [ENV_PRODUCTION]: resolveWithdrawalEmailConfig(process.env, ENV_PRODUCTION),
  [ENV_MARKETING_SANDBOX]: resolveWithdrawalEmailConfig(process.env, ENV_MARKETING_SANDBOX)
};
const withdrawalResendClients = {};

// One client per environment. Production reuses the shared client; the sandbox
// gets its own ONLY when SANDBOX_RESEND_API_KEY is set.
function getWithdrawalResendClient(environment) {
  const env = environment === ENV_MARKETING_SANDBOX ? ENV_MARKETING_SANDBOX : ENV_PRODUCTION;
  const cfg = WITHDRAWAL_EMAIL_CONFIG[env];
  if (!cfg || !cfg.apiKey) return null;
  if (env === ENV_PRODUCTION) return getResendClient();
  if (!withdrawalResendClients[env]) {
    withdrawalResendClients[env] = createResendClient(cfg.apiKey);
  }
  return withdrawalResendClients[env];
}

const withdrawalEmailService = createWithdrawalEmailService({
  admin: supabaseAdmin,
  configFor: function (environment) {
    return WITHDRAWAL_EMAIL_CONFIG[environment] || WITHDRAWAL_EMAIL_CONFIG[ENV_PRODUCTION];
  },
  sendEmail: async function (payload, sendOptions, environment) {
    const client = getWithdrawalResendClient(environment);
    if (!client) throw new Error('email-not-configured');
    return client.emails.send(payload, sendOptions);
  },
  // The completion email carries "View Receipt" / "Share Receipt" links. Resolution is
  // idempotent, so a retry re-uses the same token; a failure returns null and the
  // email is still sent (the link is a convenience, not a delivery dependency).
  resolveReceipt: async function (input) {
    const ctx = input || {};
    if (ctx.environment !== ENV_PRODUCTION) return null;
    if (String(ctx.status || '').trim().toLowerCase() !== 'completed') return null;
    const created = await WithdrawalReceipts.createWithdrawalReceipt({
      admin: supabaseAdmin,
      withdrawalId: ctx.withdrawalId
    });
    if (!created.ok) return null;
    return { url: created.url, reference: created.reference };
  }
});

console.log('[Email] Withdrawal notifications: production=' +
  (WITHDRAWAL_EMAIL_CONFIG[ENV_PRODUCTION].configured ? 'on' : 'off') +
  ', sandbox=' + (WITHDRAWAL_EMAIL_CONFIG[ENV_MARKETING_SANDBOX].configured
    ? 'on (' + (WITHDRAWAL_EMAIL_CONFIG[ENV_MARKETING_SANDBOX].sandboxCredentials ? 'sandbox credentials' : 'platform credentials') + ')'
    : 'off'));

// Retry sweeper: recovers a claim abandoned by a crash (a `claimed` row older
// than the lease) and retries a failed send after its backoff. `sent` is never
// retried. The first pass runs shortly after boot so a restart heals itself.
withdrawalEmailService.startRetryLoop();

/**
 * Tell the customer that a withdrawal reached a TERMINAL state.
 *
 * Callers invoke this only AFTER the status write succeeded, so the email can
 * never announce a transition that did not happen. The service takes its own
 * durable claim (keyed by kind + withdrawal id) before sending, so a repeated
 * admin action, a retried handler or a concurrent process produces exactly one
 * message per transition. Fire-and-forget: an email problem can never fail the
 * admin action or alter the withdrawal.
 *
 * @param {{id:number, user_id:number, amount:number, status:string, address?:string, created_at?:string}} withdrawal
 * @param {string} environment - ENV_PRODUCTION or ENV_MARKETING_SANDBOX
 */
function notifyWithdrawalStatusChange(withdrawal, environment) {
  if (!withdrawal || withdrawal.id === undefined || withdrawal.id === null) return;
  withdrawalEmailService.notifyWithdrawalStatus({
    userId: withdrawal.user_id,
    environment: environment,
    withdrawalId: withdrawal.id,
    status: withdrawal.status,
    withdrawal: withdrawal
  }).catch(function () { /* the service records its own errors */ });
}

// PLATFORM MINIMUM DEPOSIT (management decision): $50 for BOTH environments.
// This is the SINGLE SOURCE OF TRUTH for the platform's minimum deposit — it
// gates production invoice creation (/api/payment/create-invoice), the sandbox
// simulated deposit routes, and is the fallback for the referral qualifying
// deposit (referral_config.minimum_qualifying_deposit, whose live value is
// managed via migrations/admin config).
//
// NOT to be confused with the $50 PROMOTIONAL CREDIT (a separate new-user seed
// in wallets.live_balance / SANDBOX_PROMO_CREDIT). The promo credit is NOT a
// deposit and must never be derived from this constant.
const PLATFORM_MIN_DEPOSIT_USD = 50;

// EFFECTIVE PLATFORM MINIMUM DEPOSIT (single runtime knob).
//
// The constant above is the built-in default and the value every existing test
// pins. The EFFECTIVE value is resolved once at boot from the optional env var
// PLATFORM_MIN_DEPOSIT_USD, so the platform minimum can be changed WITHOUT a code
// change and WITHOUT a redeploy of new code (a Render env change + restart).
//
// Every runtime consumer (invoice creation, sandbox simulated deposits, the
// referral qualifying-deposit fallback, MARKETING_FACTS and the /api/auth/me
// `minDeposit` field the frontend adopts) reads PLATFORM_MIN_DEPOSIT, never the
// raw default. With the env var unset the effective value IS the default, so
// behaviour is byte-identical to before this change.
//
// CHANGING IT REQUIRES APPROVAL *and* two coordinated steps, because the
// qualifying-deposit amount also lives in the referral_config table and the
// marketing copy is interpolated from these same values:
//   1. set PLATFORM_MIN_DEPOSIT_USD=<value> on the service
//   2. apply the matching config migration (057_min_deposit_and_referral_50.sql
//      syncs referral_config.minimum_qualifying_deposit to the same value)
// Nothing is changed by shipping this code alone.
const MIN_DEPOSIT_ENV_VAR = 'PLATFORM_MIN_DEPOSIT_USD';
const MIN_DEPOSIT_FLOOR_USD = 10;
const MIN_DEPOSIT_CEILING_USD = 10000;

function resolvePlatformMinDeposit(env = process.env) {
  const raw = String((env && env[MIN_DEPOSIT_ENV_VAR]) || '').trim();
  if (!raw) return PLATFORM_MIN_DEPOSIT_USD;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) ||
      n < MIN_DEPOSIT_FLOOR_USD || n > MIN_DEPOSIT_CEILING_USD) {
    console.warn(`[Config] ${MIN_DEPOSIT_ENV_VAR}="${raw}" is invalid (expected an integer ${MIN_DEPOSIT_FLOOR_USD}-${MIN_DEPOSIT_CEILING_USD}); using $${PLATFORM_MIN_DEPOSIT_USD}`);
    return PLATFORM_MIN_DEPOSIT_USD;
  }
  if (n !== PLATFORM_MIN_DEPOSIT_USD) {
    console.log(`[Config] Platform minimum deposit overridden: $${n} (built-in default $${PLATFORM_MIN_DEPOSIT_USD})`);
  }
  return n;
}

const PLATFORM_MIN_DEPOSIT = resolvePlatformMinDeposit();

/**
 * The deposit floor lives in TWO places by necessity: this constant (used to
 * validate every invoice) and referral_config.minimum_qualifying_deposit (used
 * by the referral award helper, in SQL, since migration 021). If they disagree,
 * a deposit can succeed while the referral attached to it never qualifies - a
 * silent half-applied state.
 *
 * Migration 049 writes the row; this check PROVES the two agree at runtime
 * instead of assuming it. Read-only: it never rewrites configuration.
 */
async function checkMinDepositSync() {
  try {
    const raw = await getReferralConfig('minimum_qualifying_deposit', String(PLATFORM_MIN_DEPOSIT));
    const configured = Number(raw);
    if (!Number.isFinite(configured)) {
      return { ok: null, reason: 'unreadable', effective: PLATFORM_MIN_DEPOSIT, configured: null };
    }
    const ok = configured === PLATFORM_MIN_DEPOSIT;
    if (!ok) {
      console.warn(
        '[Config] MISMATCH: referral_config.minimum_qualifying_deposit=' + configured +
        ' but the platform minimum deposit is ' + PLATFORM_MIN_DEPOSIT +
        '. Deposits of ' + Math.min(configured, PLATFORM_MIN_DEPOSIT) + '-' +
        Math.max(configured, PLATFORM_MIN_DEPOSIT) + ' would behave inconsistently. ' +
        'Apply migration 057_min_deposit_and_referral_50.sql (it asserts the row), or set ' +
        MIN_DEPOSIT_ENV_VAR + ' to the same value as referral_config.'
      );
    }
    return { ok, effective: PLATFORM_MIN_DEPOSIT, configured };
  } catch (e) {
    return { ok: null, reason: 'unreadable', effective: PLATFORM_MIN_DEPOSIT, configured: null };
  }
}

// Conversion minimum for referral earnings into tradable Live capital. FINAL
// management model: referral earnings have NO conversion minimum — a single
// qualifying referral at the platform minimum (20% of it), and
// management requires genuinely earned referral earnings to be usable as
// tradable capital. The old $50 "bonus wallet" conversion threshold no longer
// applies to referral earnings. The conversion remains server-authoritative
// (see /api/referral/earnings/convert + migration 023), is capped by genuinely
// earned rewards, and never creates money: it only moves the referral-earnings
// bucket (wallets.bonus_balance) into wallets.live_balance. The $700 minimum
// withdrawal, security verification, address and all other withdrawal safeguards
// are unchanged.
const REFERRAL_EARNINGS_MIN_CONVERT_USD = 0;

// Platform minimum withdrawal (USD). ENFORCED SERVER-SIDE. Management decision:
// the value is $700. It is deliberately NOT advertised in the always-on UI; it
// is disclosed at the withdrawal stage (the withdraw modal) and surfaced in the
// clear error when a request falls below it. MARKETING_SANDBOX is unaffected
// (sandbox withdrawals are balance-only and never reach production validation).
const MIN_WITHDRAWAL_USD = 700;

// TEMPORARY → FINAL (management decision, 2026-11-29): account verification IS
// required to withdraw. A customer who has deposited and traded and presses
// Withdraw must see the SECURITY VERIFICATION prompt first, and only once their
// ID is approved (status `approved`) does the withdrawal flow continue to the
// remaining checks — including the $700 minimum, which is therefore disclosed
// only AFTER verification.
//
// The requirement is a single fail-safe flag: it is ON unless the environment
// explicitly says `WITHDRAWAL_REQUIRES_VERIFICATION=false` (missing, empty or
// any other value keeps it ON, so a typo can never silently disable identity
// verification). The $700 minimum, the completed-trade rule, balance/address
// validation, the first-deposit priority and duplicate/pending protections are
// all untouched, and the verification system itself (collection, review,
// storage) is unchanged.
const WITHDRAWAL_REQUIRES_VERIFICATION =
  String(process.env.WITHDRAWAL_REQUIRES_VERIFICATION ?? '').trim().toLowerCase() !== 'false';

// MINIMUM TRADING AMOUNT (MTA) — REMOVED FROM PRODUCTION (management decision).
// There is no longer any minimum live balance required to START the bot: a user
// with a confirmed deposit may start the bot with any positive balance. The
// `MTA_AMOUNT` env var, the `BOT_MIN_TRADING_BALANCE` constant and the
// `getEffectiveMta()` helper are all gone, together with the production
// /api/bot/start gate, the MTA dashboard card/badge and the MTA references in
// the withdrawal UX. The promotional-credit $30 realized-profit cap is a
// SEPARATE rule and is unchanged (see isPromoCreditFunded below). MTA was never
// a withdrawal requirement.
//
// MARKETING_SANDBOX was already MTA-free; its bot-start route had (and keeps) no
// balance gate, so nothing changes there. Its /api/auth/me response still
// reports `mta: 0` for shape compatibility, but the frontend no longer reads it.

// The MARKETING SANDBOX referral program mirrors PRODUCTION (management
// decision): a ONE-TIME reward equal to a percentage (default 20%) of the
// referred user's initial qualifying deposit at the platform minimum. The
// sandbox reads the SAME referral_config keys production uses (single source of
// truth); these constants are only the fallbacks used when the config row is
// missing/unreadable. There is NO downline commission in the final model.
const SANDBOX_REFERRAL_REWARD_PERCENT_DEFAULT = 20;
const SANDBOX_REFERRAL_MIN_DEPOSIT = PLATFORM_MIN_DEPOSIT;

// Simulated "$50 promotional credit" seed for a new MARKETING_SANDBOX wallet,
// mirroring the production new-user seed (getWallet inserts live_balance: 50).
// It is the sandbox's tradable simulated balance: usable through the existing
// trading engine and (sandbox rules unchanged) withdrawable like any other
// simulated balance.
const SANDBOX_PROMO_CREDIT = 50;

// Promotional-credit tradability. A user with NO confirmed deposit and a
// positive Live balance is trading with their own non-deposited capital — the
// $50 promotional credit OR genuine referral earnings they converted into Live
// balance. Management decision: that capital is TRADABLE through the SAME
// trading engine (/api/trade + record_trade_safe). With the MTA gate removed
// there is no bot-start threshold at all, so no exemption helper is needed.
//
// NOTE: this is NOT the promotional-credit classifier. "No deposit + positive
// balance" does NOT mean the balance IS the $50 promotional credit — it may be
// converted referral earnings. The production $30 promotional-credit trading cap
// therefore uses isPromoCreditFunded() (authoritative source-of-funds
// classification) below.
//
// PROMOTIONAL-CREDIT TRADING CAP (production-only, management decision). The
// cap targets users whose non-deposited Live capital IS the $50 promotional
// credit grant. The cumulative NET realized profit from trading that credit is
// capped at $30.00. The lock is INCLUSIVE: it applies as soon as the ledger sum
// is >= $30.00 (exactly $30.00 locks). At that point the bot is stopped and BOTH
// /api/trade and /api/bot/start refuse further trading until a confirmed deposit
// exists (the cap is computed live from hasConfirmedDeposit, so the deposit
// itself unlocks trading again).
//
// WHO IS A "PROMOTIONAL-CREDIT USER" is decided by the AUTHORITATIVE
// source-of-funds classifier isPromoCreditFunded() below — NOT by "no deposit +
// positive balance". A user who converted genuine referral earnings into Live
// balance is funded (at least partly) by real referral capital and is therefore
// NOT a promotional-credit user, even with no deposit and a positive balance.
// Deposited users are never promotional-credit users.
//
// The cap is derived from the append-only `trades` ledger (signed amounts) —
// the SAME realized-P&L source the platform already treats as authoritative —
// and is only consulted for users the classifier identifies as promotional-
// credit users. MARKETING_SANDBOX trades (sandbox_trades) can never reach it:
// sandbox routes branch before this code, the classifier returns false for
// sandbox accounts, and migration 026's trigger skips them.
const PROMO_PROFIT_CAP_USD = 30;
const PROMO_LIMIT_CODE = 'PROMO_TRADING_LIMIT_REACHED';
const PROMO_LIMIT_MESSAGE = 'You have reached the promotional trading limit. Make your first deposit to continue trading.';

// SERVER-SIDE TRADING WORKER: the machine-readable refusal returned when a bot
// session is owned by the worker and a browser-originated trade arrives.
// ONE definition, used by BOTH enforcement points so they cannot drift:
//   * the /api/trade pre-check (isWorkerOwnedSession), and
//   * the migration 031 database backstop, whose trigger raises exactly this
//     code from inside the trade transaction (record_trade_safe surfaces it as
//     `{success:false, error:'WORKER_OWNED_SESSION'}`).
// public/index.html keys its browser-loop yield off `code === 'WORKER_OWNED_SESSION'`.
const WORKER_OWNED_CODE = 'WORKER_OWNED_SESSION';
const WORKER_OWNED_MESSAGE = 'This bot session is executed by the server-side trading engine.';

/** Machine-readable "the worker owns this session" response body (409). */
function workerOwnedBody(extra = {}) {
  return { error: WORKER_OWNED_MESSAGE, code: WORKER_OWNED_CODE, executedBy: 'worker', ...extra };
}

/**
 * TRUE iff the production promotional-credit trading cap is reached.
 * @param {boolean} isPromoCreditFunded authoritative source-of-funds
 *   classification (isPromoCreditFunded()); a deposited user and a
 *   referral-funded user are NOT promotional-credit users. Sandbox: false.
 * @param {number} promoProfit cumulative NET realized profit from `trades`.
 */
function isPromoProfitCapReached(isPromoCreditFunded, promoProfit) {
  return !!isPromoCreditFunded && Number(promoProfit) >= PROMO_PROFIT_CAP_USD;
}

// Simulated Demo balance seed for MARKETING_SANDBOX accounts, matching the
// production new-user demo seed (getWallet inserts demo_balance: 1000). Purely
// a read-time response value: sandbox_wallets has no demo column by design
// (demo trading has no server ledger - demo trades are client-side only), so
// this is NOT a stored balance, NOT a deposit, and never feeds live_balance.
const SANDBOX_DEMO_BALANCE = 1000;

// users.environment is immutable once set, so a short TTL cache is safe.
const _environmentCache = new Map(); // userId -> { env, at }
const ENV_CACHE_TTL_MS = 60 * 1000;

async function getUserEnvironment(userId) {
  const cached = _environmentCache.get(userId);
  if (cached && (Date.now() - cached.at) < ENV_CACHE_TTL_MS) return cached.env;
  const { data, error } = await supabaseAdmin
    .from('users')
    .select('environment')
    .eq('id', userId)
    .single();
  if (error) return ENV_PRODUCTION; // fail closed toward production behavior
  const env = data && data.environment === ENV_MARKETING_SANDBOX ? ENV_MARKETING_SANDBOX : ENV_PRODUCTION;
  _environmentCache.set(userId, { env, at: Date.now() });
  return env;
}

async function isMarketingSandboxUser(userId) {
  return (await getUserEnvironment(userId)) === ENV_MARKETING_SANDBOX;
}

/**
 * Branch helper used at the TOP of every financial route. If the caller is a
 * MARKETING_SANDBOX account, runs the sandbox handler and returns true (the
 * production path is never executed). Otherwise returns false and the existing
 * production logic runs byte-for-byte unchanged.
 */
async function sandboxHandled(req, res, handler) {
  if (await isMarketingSandboxUser(req.user.id)) {
    await handler(req, res);
    return true;
  }
  return false;
}

// Simulated wallet read (mirrors getWallet's auto-create). Returned in the
// production wallet SHAPE ({live_balance: ...}) so read-only consumers (e.g.
// /api/auth/me) work unchanged for sandbox accounts. Never touches `wallets`.
async function getSandboxWallet(userId) {
  let { data, error } = await supabaseAdmin
    .from('sandbox_wallets')
    .select('*')
    .eq('user_id', userId)
    .single();
  if (error && error.code === 'PGRST116') {
    const { data: created, error: insertError } = await supabaseAdmin
      .from('sandbox_wallets')
      // Simulated $50 promotional credit (mirrors the production new-user
      // live_balance seed). Tradable through the existing sandbox engine.
      .insert({ user_id: userId, balance: SANDBOX_PROMO_CREDIT })
      .select()
      .single();
    if (insertError) throw insertError;
    data = created;
  } else if (error) {
    throw error;
  }
  return {
    user_id: userId,
    // Simulated demo seed (see SANDBOX_DEMO_BALANCE). Read-time constant; the
    // stored sandbox `balance` is the simulated LIVE balance only.
    demo_balance: SANDBOX_DEMO_BALANCE,
    live_balance: Number(data.balance) || 0,
    bonus_balance: 0,
    intro_day: data.intro_day,
    badge_hidden: !!data.badge_hidden,
    is_simulated: true,
  };
}

// Simulated "Today's P&L": signed sum of sandbox_trades for the current UTC day
// (mirrors getTodayRealizedPnl but on the simulated ledger).
async function getSandboxTodayRealizedPnl(userId) {
  const now = new Date();
  const startOfToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const startOfNextDay = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);
  const { data, error } = await supabaseAdmin
    .from('sandbox_trades')
    .select('amount')
    .eq('user_id', userId)
    .gte('created_at', startOfToday.toISOString())
    .lt('created_at', startOfNextDay.toISOString());
  if (error) return 0;
  return (data || []).reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
}

// ---------- MARKETING SANDBOX: simulated trading activity flag ----------
// The production helper below reads the real ledger; a sandbox account has its
// own simulated ledger, so it needs the equivalent question answered from
// sandbox_trades. Display-only.
async function hasSandboxTradingActivity(userId) {
  const { count, error } = await supabaseAdmin
    .from('sandbox_trades')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId);
  if (error) return false;
  return (Number(count) || 0) >= 1;
}

// ---------- MARKETING SANDBOX: referral program (PRODUCTION PARITY) ----------
// Management decision (final): the sandbox referral program matches production
// (one-time reward = 20% of the referred user's initial qualifying deposit at
// the platform minimum; there is NO downline commission).
// Everything below is sandbox-only: reads/writes go through sandbox_* tables and
// the sandbox RPCs from migration 022, and the reward is credited to
// the referrer's SIMULATED, TRADABLE sandbox balance (sandbox_wallets.balance) —
// the same balance the existing trading engine uses. No production table, RPC,
// config or account can be reached from here.

// Sandbox referral rows for a referrer. Returns null when migration 022 is not
// applied yet so callers can fall back to an empty (all-zero) referral view
// instead of erroring.
async function getSandboxReferralRows(referrerId) {
  const { data, error } = await supabaseAdmin
    .from('sandbox_referrals')
    .select('id, referred_id, status, bonus_earned, qualified_at, qualification_type, created_at')
    .eq('referrer_id', referrerId)
    .order('created_at', { ascending: false });
  if (error) return null;
  return data || [];
}

// Sandbox referral summary (same shape/meaning as the production endpoints).
// Referral earnings shown here are genuinely earned: the reward is only written
// once a referral is ACTIVE (qualifying deposit). The final model has no
// downline commission, so there is no commission ledger to read.
async function getSandboxReferralSummary(referrerId) {
  const [rows, rewardPercent, minDeposit] = await Promise.all([
    getSandboxReferralRows(referrerId),
    getReferralConfig('referral_reward_percent', String(SANDBOX_REFERRAL_REWARD_PERCENT_DEFAULT)),
    getReferralConfig('minimum_qualifying_deposit', String(SANDBOX_REFERRAL_MIN_DEPOSIT)),
  ]);
  const list = rows || [];
  const totalEarned = list.reduce((sum, r) => sum + (Number(r.bonus_earned) || 0), 0);
  return {
    referrals: list,
    totalReferrals: list.length,
    activeReferrals: list.filter(r => r.status === 'active').length,
    pendingReferrals: list.filter(r => r.status === 'pending').length,
    totalEarned,
    totalReferralEarnings: totalEarned,
    config: {
      rewardsEnabled: true,
      rewardPercent: Number(parseConfigValue(rewardPercent)) || SANDBOX_REFERRAL_REWARD_PERCENT_DEFAULT,
      minimumDeposit: Number(parseConfigValue(minDeposit)) || SANDBOX_REFERRAL_MIN_DEPOSIT,
    },
  };
}

// Exactly-once referral award, called AFTER a simulated sandbox deposit is
// credited. The platform minimum, the reward percentage, the exactly-once
// guarantee and the sandbox-user assertions all live in the sandbox RPC
// (migration 022). Non-fatal: a referral problem must never fail the deposit
// itself.
async function awardSandboxReferralOnDeposit(referredUserId, depositAmount) {
  try {
    const { data, error } = await supabaseAdmin.rpc('sandbox_award_referral_qualification', {
      p_referred_id: referredUserId,
      p_deposit_amount: Number(depositAmount) || 0,
    });
    if (error) {
      console.warn('[sandbox referral] award skipped:', error.message);
      return null;
    }
    return (data && typeof data === 'object') ? data : null;
  } catch (e) {
    console.warn('[sandbox referral] award error:', e.message);
    return null;
  }
}

async function hasSandboxConfirmedDeposit(userId) {
  const { count, error } = await supabaseAdmin
    .from('sandbox_deposits')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('status', 'confirmed');
  if (error) return false;
  return (count || 0) > 0;
}

// Fictional sandbox deposit address. It LOOKS like a real USDT TRC20 address
// (34-char base58, T-prefixed) for marketing screenshots, but its Base58Check
// checksum is deliberately invalid, so no wallet will accept it as a send
// destination — no funds can ever be sent to it by accident.
const SANDBOX_DEPOSIT_ADDRESS = 'TRJdD9x53p6jHGBSb8hUi5yu9xVPkCxicb';

// Lazily confirm a pending simulated deposit after a short delay (mirrors the
// legacy deposit auto-confirm UX; no blockchain/payment network involved).
const SANDBOX_DEPOSIT_CONFIRM_MS = 8 * 1000;
async function advanceSandboxDeposit(userId, invoiceId) {
  const { data: deposit } = await supabaseAdmin
    .from('sandbox_deposits')
    .select('*')
    .eq('invoice_id', invoiceId)
    .eq('user_id', userId)
    .single();
  if (!deposit) return null;
  const elapsed = Date.now() - new Date(deposit.created_at).getTime();
  if (deposit.status === 'pending' && elapsed > SANDBOX_DEPOSIT_CONFIRM_MS) {
    const { data: result } = await supabaseAdmin.rpc('sandbox_credit_deposit', {
      p_user_id: userId,
      p_invoice_id: invoiceId,
    });
    if (result && result.success) {
      deposit.status = 'confirmed';
      // Simulated referral program (production parity): a confirmed simulated
      // deposit of at least the platform minimum qualifies this account's
      // pending referral (exactly-once; enforced inside the sandbox RPC).
      await awardSandboxReferralOnDeposit(userId, deposit.amount);
    }
  }
  if (deposit.status === 'pending' && elapsed > 3600000) {
    await supabaseAdmin.from('sandbox_deposits').update({ status: 'expired' }).eq('id', deposit.id);
    deposit.status = 'expired';
  }
  return deposit;
}

// Lazily advance simulated withdrawals so the demo flow completes "within a
// few minutes" without any real transfer: pending -> processing after ~20s,
// -> completed after ~75s. Marketing controls can also set states explicitly.
async function advanceSandboxWithdrawals(userId) {
  const now = Date.now();
  const { data: rows } = await supabaseAdmin
    .from('sandbox_withdrawals')
    .select('id, user_id, amount, status, address, created_at')
    .eq('user_id', userId)
    .in('status', ['pending', 'processing']);
  for (const row of rows || []) {
    const elapsed = now - new Date(row.created_at).getTime();
    if (row.status === 'pending' && elapsed > 20 * 1000) {
      await supabaseAdmin.from('sandbox_withdrawals').update({ status: 'processing' }).eq('id', row.id);
      row.status = 'processing';
    }
    if (row.status === 'processing' && elapsed > 75 * 1000) {
      // The completion INSTANT is recorded, not derived: every customer surface
      // (message, receipt, PDF, history) prints this one value.
      const { error: completeError } = await updateSandboxWithdrawalCompleted(row.id);
      // Notify ONLY when the terminal write really committed. The completion
      // email is a separate, deduped event from the "request received" one.
      if (!completeError) {
        row.status = 'completed';
        notifyWithdrawalStatusChange(row, ENV_MARKETING_SANDBOX);
      }
    }
  }
}

/**
 * Mark a simulated withdrawal completed and stamp the instant it completed.
 * `completed_at` arrives with migration 071; on a database that does not have the
 * column yet the status change still succeeds and the surfaces fall back to
 * created_at (the pre-071 behaviour), so code and schema can be deployed in any
 * order. Returns the Supabase result of the write that actually applied.
 */
async function updateSandboxWithdrawalCompleted(withdrawalId, completedAt) {
  const instant = completedAt || new Date().toISOString();
  const { error } = await supabaseAdmin
    .from('sandbox_withdrawals')
    .update({ status: 'completed', completed_at: instant })
    .eq('id', withdrawalId);
  if (!error) return { error: null, completedAt: instant };
  if (!missingColumnError(error, 'completed_at')) return { error, completedAt: null };
  const retry = await supabaseAdmin
    .from('sandbox_withdrawals')
    .update({ status: 'completed' })
    .eq('id', withdrawalId);
  return { error: retry.error || null, completedAt: null };
}

/** True when PostgREST/Postgres reports a column the database does not have. */
function missingColumnError(error, column) {
  if (!error) return false;
  const code = String(error.code || '');
  if (code === '42703' || code === 'PGRST204') return true;
  const message = String(error.message || '');
  return message.toLowerCase().indexOf(String(column).toLowerCase()) !== -1
    && /column|schema cache/i.test(message);
}

// ---------- MARKETING SANDBOX ROUTE HANDLERS (simulated only) ----------

async function handleSandboxDepositRequest(req, res) {
  const { amount, network } = req.body;
  const userId = req.user.id;
  const amt = Number(amount);
  // Platform minimum deposit - applies to the sandbox too (management
  // decision). This is the deposit floor, NOT the $50 promotional credit.
  if (!amt || amt < PLATFORM_MIN_DEPOSIT) {
    return res.status(400).json({ error: 'Min $' + PLATFORM_MIN_DEPOSIT });
  }
  const net = network || 'TRC20';
  const invoiceId = 'sbx_inv_' + Date.now() + '_' + userId;
  const { error } = await supabaseAdmin.from('sandbox_deposits').insert({
    user_id: userId,
    amount: Math.round(amt * 100) / 100,
    network: net,
    address: SANDBOX_DEPOSIT_ADDRESS,
    invoice_id: invoiceId,
    status: 'pending',
  });
  if (error) throw error;
  res.json({
    id: invoiceId,
    address: SANDBOX_DEPOSIT_ADDRESS,
    cryptoAmount: amt.toFixed(6),
    usdValue: amt,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    network: net,
  });
}

async function handleSandboxInvoiceCreate(req, res) {
  const { amount, network } = req.body || {};
  const userId = req.user.id;
  const amt = Number(amount);
  // Platform minimum deposit - applies to the sandbox too (management
  // decision). This is the deposit floor, NOT the $50 promotional credit.
  if (!amt || amt < PLATFORM_MIN_DEPOSIT) {
    return res.status(400).json({ success: false, error: 'Min $' + PLATFORM_MIN_DEPOSIT });
  }
  const net = network || 'TRC20';
  const invoiceId = 'sbx_inv_' + Date.now() + '_' + userId;
  const { error } = await supabaseAdmin.from('sandbox_deposits').insert({
    user_id: userId,
    amount: Math.round(amt * 100) / 100,
    network: net,
    address: SANDBOX_DEPOSIT_ADDRESS,
    invoice_id: invoiceId,
    status: 'pending',
  });
  if (error) throw error;
  res.json({
    success: true,
    invoice: {
      id: invoiceId,
      address: SANDBOX_DEPOSIT_ADDRESS,
      network: net,
      amountUsd: amt,
      amount_usd: amt,
      usdValue: amt,
      status: 'pending',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
  });
}

async function handleSandboxDepositStatus(req, res) {
  const userId = req.user.id;
  const deposit = await advanceSandboxDeposit(userId, req.params.invoiceId);
  if (!deposit) return res.status(404).json({ error: 'Invoice not found' });
  const wallet = await getSandboxWallet(userId);
  res.json({
    status: deposit.status,
    newBalance: wallet.live_balance,
    creditedAmount: deposit.status === 'confirmed' ? Number(deposit.amount) : 0,
    network: deposit.network,
    referralActivated: null,
  });
}

async function handleSandboxInvoiceGet(req, res) {
  const userId = req.user.id;
  const deposit = await advanceSandboxDeposit(userId, req.params.invoiceId);
  if (!deposit) return res.status(404).json({ success: false, error: 'Invoice not found' });
  // Frontend confirmation reads `result.amountUsd || result.creditedAmount` —
  // camelCase mirrors production PaymentService.getInvoiceStatus; amount_usd
  // (snake_case) kept for backwards compatibility.
  const credited = deposit.status === 'confirmed' ? Number(deposit.amount) : 0;
  res.json({
    success: true,
    invoice: {
      id: deposit.invoice_id,
      status: deposit.status,
      amountUsd: Number(deposit.amount),
      amount_usd: Number(deposit.amount),
      creditedAmount: credited,
      credited: deposit.status === 'confirmed',
      network: deposit.network,
      address: deposit.address,
    },
  });
}

async function handleSandboxInvoiceCancel(req, res) {
  const userId = req.user.id;
  await supabaseAdmin
    .from('sandbox_deposits')
    .update({ status: 'expired' })
    .eq('invoice_id', req.params.invoiceId)
    .eq('user_id', userId)
    .eq('status', 'pending');
  res.json({ success: true, status: 'expired' });
}

async function handleSandboxPaymentHistory(req, res) {
  const { data } = await supabaseAdmin
    .from('sandbox_deposits')
    .select('invoice_id, amount, network, status, created_at')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })
    .limit(50);
  res.json({
    success: true,
    payments: (data || []).map((d) => ({
      id: d.invoice_id,
      amount_usd: Number(d.amount),
      currency: 'USDT',
      network: d.network,
      status: d.status,
      created_at: d.created_at,
    })),
  });
}

async function handleSandboxTrade(req, res) {
  try {
    const userId = req.user.id;
    const { amount, asset, detail, idempotencyKey } = req.body;
    if (typeof amount !== 'number' || !isFinite(amount) || amount === 0) {
      return res.status(400).json({ error: 'Invalid trade amount' });
    }
    const wallet = await getSandboxWallet(userId);
    const currentBalance = Number(wallet.live_balance) || 0;
    if (Math.abs(amount) > Math.max(currentBalance, 1)) {
      return res.status(400).json({ error: 'Trade amount exceeds balance' });
    }
    const amount2dp = Math.round(amount * 100) / 100;
    const key = (idempotencyKey && String(idempotencyKey).trim()) ||
      `sbx_trade_${userId}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const { data, error } = await supabaseAdmin.rpc('sandbox_record_trade', {
      p_user_id: userId,
      p_amount: amount2dp,
      p_idempotency_key: key,
      p_asset: asset || null,
      p_detail: detail || null,
    });
    if (error) throw error;
    const result = (data && typeof data === 'object') ? data : { success: false, error: 'Invalid response from sandbox_record_trade' };
    if (!result.success) {
      return res.status(400).json({ error: result.error || 'Trade recording failed' });
    }
    // The sandbox referral program mirrors production: only the one-time
    // percentage reward on the downline's initial qualifying deposit. There is
    // no downline profit-share commission, so a trade never credits a referrer.
    const todayRealizedPnl = await getSandboxTodayRealizedPnl(userId).catch(() => 0);
    res.json({
      success: true,
      duplicate: !!result.duplicate,
      tradeId: result.trade_id,
      appliedAmount: Number(result.applied_amount),
      newBalance: Number(result.new_balance),
      todayRealizedPnl: Number(todayRealizedPnl) || 0,
    });
  } catch (err) {
    console.error('[sandbox /api/trade]', err);
    res.status(500).json({ error: 'Server error recording trade' });
  }
}

async function handleSandboxTransactions(req, res) {
  const { data, error } = await supabaseAdmin
    .from('sandbox_transactions')
    .select('id, type, amount, detail, created_at')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) throw error;
  const rows = Array.isArray(data) ? data : [];
  let enriched = rows;
  try {
    enriched = await withSandboxWithdrawalCompletion(req.user.id, rows);
  } catch (e) {
    enriched = rows; // display-only enrichment; never fail the log
  }
  res.json(enriched);
}

/**
 * Project the COMPLETION instant onto simulated withdrawal rows so the customer
 * sees one time for one withdrawal everywhere (Transaction History, the success
 * email, the receipt and the PDF). The ledger row itself keeps its own
 * created_at in the database - this is a display projection only.
 *
 * The withdrawal and its ledger row are written by the same RPC transaction, so
 * their NOW() is identical; they are matched on (second, amount).
 */
async function withSandboxWithdrawalCompletion(userId, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const hasWithdraw = list.some(function (r) {
    return String((r && r.type) || '').trim().toLowerCase() === 'withdraw';
  });
  if (!hasWithdraw) return list;
  const base = 'id, amount, status, created_at';
  let { data, error } = await supabaseAdmin
    .from('sandbox_withdrawals')
    .select(base + ', completed_at')
    .eq('user_id', userId)
    .eq('status', 'completed');
  if (error && missingColumnError(error, 'completed_at')) {
    ({ data, error } = await supabaseAdmin
      .from('sandbox_withdrawals')
      .select(base)
      .eq('user_id', userId)
      .eq('status', 'completed'));
  }
  if (error || !Array.isArray(data)) return list;
  const byKey = {};
  data.forEach(function (w) {
    const when = new Date(w.created_at).getTime();
    if (!Number.isFinite(when)) return;
    byKey[Math.round(when / 1000) + '|' + Math.abs(Number(w.amount) || 0).toFixed(2)] = w.completed_at || null;
  });
  return list.map(function (row) {
    if (String((row && row.type) || '').trim().toLowerCase() !== 'withdraw') return row;
    const when = new Date(row.created_at).getTime();
    if (!Number.isFinite(when)) return row;
    const key = Math.round(when / 1000) + '|' + Math.abs(Number(row.amount) || 0).toFixed(2);
    const completedAt = byKey[key];
    return completedAt ? Object.assign({}, row, { completed_at: completedAt }) : row;
  });
}

/**
 * MARKETING_SANDBOX equity performance: the SAME derivation over the simulated
 * ledger (`sandbox_trades`), so the marketing dashboard chart cannot disagree
 * with the simulated wallet either. Read-only.
 */
async function handleSandboxEquityPerformance(req, res) {
  const period = resolveEquityPeriod(req.query.period);
  const wallet = await getSandboxWallet(req.user.id);
  // getSandboxWallet returns the production-shaped row (live_balance); reading
  // `balance` here yielded undefined, so `current` was always 0 and the chart
  // reported CHANGE -100% on every sandbox account.
  const current = Number(wallet && (wallet.live_balance != null ? wallet.live_balance : wallet.balance)) || 0;
  const rows = await readEquityRows('sandbox_trades', req.user.id, equityPeriodStartIso(period));
  res.set('Cache-Control', 'no-store');
  res.json(Object.assign({ period, simulated: true },
    buildEquityPerformance({ trades: rows, currentBalance: current, nowMs: Date.now() })));
}

async function handleSandboxBotStart(req, res) {
  const userId = req.user.id;
  const mode = 'live';
  // NO MTA / NO hidden equivalent minimum for MARKETING_SANDBOX (management
  // decision): the bot starts regardless of the simulated balance. Every other
  // sandbox behavior is unchanged.
  await supabaseAdmin.from('sandbox_bot_sessions').upsert(
    { user_id: userId, is_running: 1, mode, started_at: new Date().toISOString() },
    { onConflict: 'user_id' }
  );
  res.json({ status: 'started', mode, mta: 0 });
}

async function handleSandboxBotStop(req, res) {
  await supabaseAdmin.from('sandbox_bot_sessions').update({ is_running: 0 }).eq('user_id', req.user.id);
  res.json({ status: 'stopped' });
}

async function handleSandboxBotStatus(req, res) {
  const { data, error } = await supabaseAdmin
    .from('sandbox_bot_sessions')
    .select('*')
    .eq('user_id', req.user.id)
    .single();
  if (error && error.code !== 'PGRST116') throw error;
  res.json({
    isRunning: data ? data.is_running === 1 : false,
    mode: data ? data.mode : 'live',
    startedAt: data ? data.started_at : null,
  });
}

// ---------- MARKETING SANDBOX referral handlers (production-parity program) ----------

// Creates a SIMULATED downline referral for the given referrer and runs it
// through the SAME qualification path as a real referred sandbox account, so the
// platform minimum qualifying deposit is genuinely enforced (a below-minimum
// amount qualifies nothing). Shared by /api/referral/simulate (sandbox) and the
// marketing admin control.
async function simulateSandboxReferralDeposit(referrerId, amount) {
  const min = SANDBOX_REFERRAL_MIN_DEPOSIT;
  const amt = (amount == null) ? min : Number(amount);
  if (!isFinite(amt) || amt < 0) return { ok: false, error: 'Invalid amount' };
  // Synthetic negative referred id (unique per call), mirroring the production
  // simulated-referral convention. Real sandbox attributions use real ids.
  const syntheticId = -(Date.now() % 1000000000) - Math.floor(Math.random() * 100000) - 1;
  const { error } = await supabaseAdmin.from('sandbox_referrals').insert({
    referrer_id: referrerId,
    referred_id: syntheticId,
    status: 'pending',
    bonus_earned: 0,
  });
  if (error) return { ok: false, error: error.message };
  const award = await awardSandboxReferralOnDeposit(syntheticId, amt);
  return {
    ok: true,
    referredId: syntheticId,
    qualified: !!(award && award.success),
    reason: (award && award.reason) || null,
    bonusAdded: (award && award.success) ? Number(award.bonus_amount) : 0,
    newBalance: (award && award.success) ? Number(award.new_balance) : null,
    newEarnings: (award && award.success) ? Number(award.new_earnings) : null,
    minimumDeposit: min,
  };
}

async function handleSandboxReferralStats(req, res) {
  const summary = await getSandboxReferralSummary(req.user.id);
  res.json({
    totalReferrals: summary.totalReferrals,
    activeReferrals: summary.activeReferrals,
    pendingReferrals: summary.pendingReferrals,
    earned: summary.totalEarned,
    config: summary.config,
  });
}

async function handleSandboxReferralDetailed(req, res) {
  const summary = await getSandboxReferralSummary(req.user.id);
  const { data: user } = await supabaseAdmin
    .from('users')
    .select('referral_code')
    .eq('id', req.user.id)
    .single();
  // Resolve the display identity of REAL referred sandbox accounts (synthetic
  // simulated downlines have no user row and are shown as generic entries).
  const realIds = summary.referrals.filter(r => Number(r.referred_id) > 0).map(r => r.referred_id);
  let referredUsers = {};
  if (realIds.length) {
    const { data: rows } = await supabaseAdmin
      .from('users')
      .select('id, name, email, created_at')
      .in('id', realIds);
    referredUsers = (rows || []).reduce((acc, u) => { acc[u.id] = u; return acc; }, {});
  }
  res.json({
    referralCode: (user && user.referral_code) || null,
    totalReferrals: summary.totalReferrals,
    activeReferrals: summary.activeReferrals,
    pendingReferrals: summary.pendingReferrals,
    totalEarned: summary.totalEarned,
    totalReferralEarnings: summary.totalReferralEarnings,
    simulated: true,
    referrals: summary.referrals.map(r => {
      const u = referredUsers[r.referred_id];
      return {
        id: r.id,
        bonusEarned: Number(r.bonus_earned) || 0,
        status: r.status,
        registeredAt: r.created_at,
        qualifiedAt: r.qualified_at,
        qualificationType: r.qualification_type,
        referredUser: u ? {
          id: u.id,
          name: u.name,
          email: u.email ? u.email.replace(/(.{2}).*(@.*)/, '$1***$2') : null,
          joinedAt: u.created_at,
        } : null,
      };
    }),
  });
}

async function handleSandboxReferralSimulate(req, res) {
  const amount = (req.body && req.body.amount != null) ? req.body.amount : null;
  const out = await simulateSandboxReferralDeposit(req.user.id, amount);
  if (!out.ok) return res.status(400).json({ error: out.error || 'Simulation failed' });
  const summary = await getSandboxReferralSummary(req.user.id);
  res.json({
    success: true,
    qualified: out.qualified,
    reason: out.reason,
    bonusAdded: out.bonusAdded,
    invited: summary.totalReferrals,
    earned: summary.totalEarned,
    minimumDeposit: out.minimumDeposit,
    simulated: true,
  });
}

// ---------------------------------------------------------------------------
// SANDBOX referral-partner PAYOUTS (MARKETING_SANDBOX only)
// Simulated money: reads/writes sandbox_referral_payouts and the simulated
// referral_earnings bucket. NEVER touches public.referral_payouts, a wallet,
// a deposit, a withdrawal, or any production referral row.
// ---------------------------------------------------------------------------
async function getSandboxReferralEarnings(userId) {
  const { data, error } = await supabaseAdmin
    .from('sandbox_wallets')
    .select('referral_earnings')
    .eq('user_id', userId)
    .maybeSingle();
  if (error || !data) return 0;
  return Math.round((Number(data.referral_earnings) || 0) * 100) / 100;
}

async function getSandboxPayoutRows(userId) {
  const { data, error } = await supabaseAdmin
    .from('sandbox_referral_payouts')
    .select('id, amount, paid_amount, status, wallet_address, coin, network, tx_reference, note, created_at, reviewed_at, paid_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (error) return [];
  return data || [];
}

// GET /api/referral/partner for a sandbox account: SAME shape as production,
// every number simulated and separately sourced from sandbox_* tables.
async function handleSandboxPartnerGet(req, res) {
  const userId = req.user.id;
  const [summary, earnings, payouts] = await Promise.all([
    getSandboxReferralSummary(userId),
    getSandboxReferralEarnings(userId),
    getSandboxPayoutRows(userId),
  ]);
  const pendingPayouts = payouts.filter(p => p.status === 'PENDING' || p.status === 'UNDER_REVIEW');
  const paidPayouts = payouts.filter(p => p.status === 'PAID' || p.status === 'REJECTED');
  const rewardTotal = (summary.referrals || []).reduce((s, r) => s + (Number(r.bonus_earned) || 0), 0);
  const percent = Number(summary.config && summary.config.rewardPercent) || SANDBOX_REFERRAL_REWARD_PERCENT_DEFAULT;
  const volume = percent > 0 ? Math.round((rewardTotal * 100 / percent) * 100) / 100 : 0;
  res.json({
    sandbox: true,
    simulated: true,
    totalReferrals: summary.totalReferrals,
    qualifiedReferrals: summary.activeReferrals,
    pendingReferrals: summary.pendingReferrals,
    totalQualifyingDepositVolume: volume,
    availableEarnings: earnings,
    pendingPayouts,
    paidPayouts,
    canRequestPayout: earnings > 0 && pendingPayouts.length === 0,
    assets: PAYOUT_ASSETS,
  });
}

// POST /api/referral/payouts/request for a sandbox account. Reserves the
// requested amount from the SIMULATED earnings bucket only.
async function handleSandboxPayoutRequest(req, res) {
  const userId = req.user.id;
  try {
    const walletAddress = (req.body && typeof req.body.walletAddress === 'string')
      ? req.body.walletAddress.trim() : '';
    if (walletAddress.length < 10 || walletAddress.length > 200) {
      return res.status(400).json({ error: 'Valid payout wallet address required' });
    }
    const asset = resolvePayoutAsset(req.body && req.body.coin, req.body && req.body.network);
    if (!asset) {
      return res.status(400).json({ error: 'Unsupported payout coin or network', reason: 'invalid_asset', sandbox: true });
    }
    const rawAmount = req.body ? req.body.amount : undefined;
    const amount = (rawAmount === undefined || rawAmount === null || rawAmount === '')
      ? null : Number(rawAmount);
    if (amount !== null && (!isFinite(amount) || amount <= 0)) {
      return res.status(400).json({ error: 'Enter a valid payout amount', reason: 'invalid_amount', sandbox: true });
    }
    const rawKey = (req.body && typeof req.body.idempotencyKey === 'string') ? req.body.idempotencyKey.trim() : '';
    const idempotencyKey = (rawKey && rawKey.length <= 128)
      ? 'sbx_payout_' + userId + '_' + rawKey
      : 'sbx_payout_' + userId + '_' + Date.now() + '_' + crypto.randomBytes(8).toString('hex');

    const { data, error } = await supabaseAdmin.rpc('sandbox_request_referral_payout_safe', {
      p_user_id: userId,
      p_wallet_address: walletAddress,
      p_idempotency_key: idempotencyKey,
      p_amount: amount,
      p_coin: asset.coin,
      p_network: asset.network
    });
    if (error) throw error;

    if (!data || data.success !== true) {
      const reason = (data && (data.reason || data.error)) || 'payout_failed';
      const messages = {
        no_referral_earnings: 'No referral earnings available for payout',
        payout_already_open: 'A payout request is already in progress',
        invalid_address: 'Valid payout wallet address required',
        invalid_amount: 'Enter a valid payout amount',
        amount_exceeds_available: 'Payout amount exceeds your available referral earnings',
        invalid_asset: 'Unsupported payout coin or network'
      };
      if (messages[reason]) return res.status(400).json({ error: messages[reason], reason, sandbox: true });
      console.error('[sandbox/referral/payouts/request] rpc returned:', data);
      return res.status(400).json({ error: 'Payout request failed', reason, sandbox: true });
    }

    res.json({
      success: true,
      duplicate: !!data.duplicate,
      payoutId: data.payout_id,
      amount: Number(data.amount) || 0,
      status: data.status,
      coin: data.coin || asset.coin,
      network: data.network || asset.network,
      referralEarnings: Number(data.referral_earnings) || 0,
      sandbox: true,
      simulated: true
    });
  } catch (e) {
    console.error('[POST /api/referral/payouts/request] sandbox:', e.message);
    res.status(500).json({ error: 'Payout request failed' });
  }
}

async function handleSandboxWithdrawRequest(req, res) {
  const { amount, address } = req.body;
  const userId = req.user.id;
  const { data, error } = await supabaseAdmin.rpc('sandbox_request_withdrawal', {
    p_user_id: userId,
    p_amount: Number(amount),
    p_address: address || '',
  });
  if (error) throw error;
  const result = (data && typeof data === 'object') ? data : { success: false, error: 'Invalid response' };
  if (!result.success) return res.status(400).json({ error: result.error || 'Withdrawal failed' });

  // The withdrawal row exists now (the RPC committed it). Everything below is
  // notification only: it never throws, never touches the withdrawal and can
  // never change this response.
  const createdAt = new Date().toISOString();
  res.json({
    id: result.id,
    amount: Number(result.amount),
    address,
    status: 'pending',
    newBalance: Number(result.new_balance),
    message: 'Withdrawal submitted.',
  });

  withdrawalEmailService.notifyWithdrawal({
    userId: userId,
    environment: ENV_MARKETING_SANDBOX,
    withdrawal: {
      id: result.id,
      amount: Number(result.amount),
      status: 'pending',
      address: address || '',
      createdAt: createdAt
    }
  }).catch(function () { /* notifyWithdrawal already contains its own errors */ });
}

async function handleSandboxWithdrawHistory(req, res) {
  const userId = req.user.id;
  await advanceSandboxWithdrawals(userId);
  const { data, error } = await supabaseAdmin
    .from('sandbox_withdrawals')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) throw error;
  // Same contract as the production route: the ONLY signal the client uses to
  // decide whether a Share/Copy control belongs on a row. A simulated payout is
  // receipt-eligible once it is 'completed' (the page it opens is labelled
  // simulated), and never while it is pending/processing/rejected.
  res.set('Cache-Control', 'no-store');
  res.json((Array.isArray(data) ? data : []).map((row) => Object.assign({}, row, {
    receiptAvailable: String((row && row.status) || '').trim().toLowerCase() === 'completed'
  })));
}

/**
 * Mint the demo receipt link for a MARKETING_SANDBOX withdrawal (see
 * services/WithdrawalReceipts.js). The row is re-read and scoped to the caller,
 * and only a COMPLETED simulated payout qualifies - exactly the production rule.
 * No money moves and no production table is read or written.
 */
async function sendSandboxWithdrawalReceipt(req, res, withdrawalId) {
  const { data, error } = await supabaseAdmin
    .from('sandbox_withdrawals')
    .select('id, user_id, status, amount, created_at')
    .eq('id', withdrawalId)
    .eq('user_id', req.user.id)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    return res.status(404).json({ error: 'Not found', code: 'RECEIPT_NOT_FOUND' });
  }
  if (String(data.status || '').trim().toLowerCase() !== 'completed') {
    return res.status(409).json({
      error: 'A receipt is available only after the withdrawal is completed.',
      code: 'RECEIPT_NOT_AVAILABLE'
    });
  }
  const token = WithdrawalReceipts.signSandboxReceiptToken(withdrawalId);
  if (!token) {
    // No signing secret: fail closed rather than publish an unverifiable link.
    return res.status(503).json({ error: 'Receipt is not available.', code: 'RECEIPT_UNAVAILABLE', retryable: false });
  }
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    simulated: true,
    url: WithdrawalReceipts.sandboxReceiptUrlFor(token),
    reference: WithdrawalReceipts.sandboxReceiptReferenceFor(token),
    status: 'completed'
  });
}

/**
 * Resolve a signed sandbox receipt token into the simulated projection. Returns
 * null for a forged token, a missing row, a row that is no longer completed, or
 * an owner that is no longer a sandbox account.
 */
async function loadSandboxWithdrawalReceipt(withdrawalId) {
  const base = 'id, user_id, status, amount, created_at';
  let { data, error } = await supabaseAdmin
    .from('sandbox_withdrawals')
    .select(base + ', completed_at')
    .eq('id', withdrawalId)
    .maybeSingle();
  if (error && missingColumnError(error, 'completed_at')) {
    ({ data, error } = await supabaseAdmin
      .from('sandbox_withdrawals')
      .select(base)
      .eq('id', withdrawalId)
      .maybeSingle());
  }
  if (error || !data) return null;
  if (String(data.status || '').trim().toLowerCase() !== 'completed') return null;
  const environment = await getUserEnvironment(data.user_id);
  if (environment !== ENV_MARKETING_SANDBOX) return null;
  return {
    simulated: true,
    amount: data.amount,
    currency: 'USDT',
    network: 'TRC20',
    status: 'completed',
    reference: WithdrawalReceipts.sandboxReceiptReferenceFor(WithdrawalReceipts.signSandboxReceiptToken(withdrawalId)),
    // The completion instant when it is known (migration 071), otherwise the
    // request instant - the same fallback every other surface uses, so the page
    // and the message can never disagree.
    recordedAt: data.completed_at || data.created_at || null
  };
}

async function getSandboxSubscription(userId) {
  const { data, error } = await supabaseAdmin
    .from('sandbox_subscriptions')
    .select('*')
    .eq('user_id', userId)
    .single();
  if (error && error.code === 'PGRST116') return null;
  if (error) return null;
  return data;
}

// Simulated due-billing: mirrors processDueSubscription's decision logic but
// charges via sandbox_charge_subscription (sandbox tables only).
async function processDueSandboxSubscription(userId) {
  const price = await getSubscriptionPrice();
  const sub = await getSandboxSubscription(userId);
  if (!sub) return { price, subscription: null, result: { success: false, error: 'No subscription' } };
  if (sub.status !== 'active' && sub.status !== 'payment_due') {
    return { price, subscription: sub, result: { success: false, reason: 'not_billable', status: sub.status } };
  }
  const now = new Date();
  let due = false;
  let anchor = now;
  if (sub.status === 'active') {
    if (sub.next_billing_date && new Date(sub.next_billing_date) <= now) {
      due = true;
      anchor = new Date(sub.next_billing_date);
    }
  } else if (sub.status === 'payment_due') {
    due = true;
    anchor = sub.next_billing_date ? new Date(sub.next_billing_date) : now;
    if (anchor > now) anchor = now;
  }
  if (!due) {
    return { price, subscription: sub, result: { success: false, reason: 'not_due', status: sub.status } };
  }
  const { periodLabel, idempotencyKey } = subscriptionBillingKey(userId, anchor, 'monthly');
  const { data, error } = await supabaseAdmin.rpc('sandbox_charge_subscription', {
    p_user_id: userId,
    p_price: price,
    p_idempotency_key: idempotencyKey,
    p_period_label: periodLabel,
    p_billing_kind: 'monthly',
  });
  if (error) throw error;
  const result = (data && typeof data === 'object') ? data : { success: false, error: 'Invalid response from sandbox_charge_subscription' };
  const updated = await getSandboxSubscription(userId);
  return { price, subscription: updated, result };
}

async function handleSandboxSubscriptionGet(req, res) {
  const userId = req.user.id;
  const price = await getSubscriptionPrice();
  await processDueSandboxSubscription(userId).catch((e) => {
    console.log('[sandbox GET /api/subscription] billing check error:', e.message);
  });
  const sub = await getSandboxSubscription(userId);
  const wallet = await getSandboxWallet(userId);
  res.json({
    plan: sub ? sub.plan : 'pro',
    price: Number(price),
    status: sub ? sub.status : 'inactive',
    startedAt: sub ? sub.started_at : null,
    nextBillingDate: sub ? sub.next_billing_date : null,
    lastBillingDate: sub ? sub.last_billing_date : null,
    lastChargeAmount: sub && sub.last_charge_amount != null ? Number(sub.last_charge_amount) : null,
    introDay: wallet.intro_day,
    introActive: wallet.intro_day <= 14,
    simulated: true,
  });
}

async function handleSandboxSubscriptionActivate(req, res) {
  const userId = req.user.id;
  const price = await getSubscriptionPrice();
  let sub = await getSandboxSubscription(userId);
  if (sub && sub.status === 'active') {
    return res.json({
      success: true,
      duplicate: true,
      message: 'Subscription already active',
      price: Number(price),
      status: 'active',
      nextBillingDate: sub.next_billing_date,
      simulated: true,
    });
  }
  if (sub && sub.status === 'cancelled') {
    await supabaseAdmin.from('sandbox_subscriptions')
      .update({ status: 'payment_due', updated_at: new Date().toISOString() })
      .eq('user_id', userId);
  }
  const { periodLabel, idempotencyKey } = subscriptionBillingKey(userId, new Date(), 'activate');
  const { data, error } = await supabaseAdmin.rpc('sandbox_charge_subscription', {
    p_user_id: userId,
    p_price: price,
    p_idempotency_key: idempotencyKey,
    p_period_label: periodLabel,
    p_billing_kind: 'activate',
  });
  if (error) throw error;
  const result = (data && typeof data === 'object') ? data : { success: false, error: 'Invalid response from sandbox_charge_subscription' };
  const updated = await getSandboxSubscription(userId);
  res.json({
    success: !!result.success,
    duplicate: !!result.duplicate,
    reason: result.reason || null,
    message: result.message || null,
    price: Number(price),
    charged: !!result.success && !result.duplicate ? Number(result.price) : 0,
    newBalance: (result.new_balance != null) ? Number(result.new_balance) : null,
    status: updated ? updated.status : (result.success ? 'active' : 'payment_due'),
    nextBillingDate: updated ? updated.next_billing_date : null,
    simulated: true,
  });
}

async function handleSandboxSubscriptionCancel(req, res) {
  const userId = req.user.id;
  const sub = await getSandboxSubscription(userId);
  if (!sub) return res.status(404).json({ error: 'No subscription' });
  await supabaseAdmin.from('sandbox_subscriptions')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('user_id', userId);
  res.json({ success: true, status: 'cancelled', simulated: true });
}

// ---------- MARKETING SANDBOX: self-service + admin control helpers ----------

// Self-service middleware: only MARKETING_SANDBOX accounts may call /api/sandbox/*.
async function sandboxOnlyMiddleware(req, res, next) {
  if (!(await isMarketingSandboxUser(req.user.id))) {
    return res.status(403).json({ error: 'Marketing sandbox account required' });
  }
  next();
}

// Marketing-admin guard: the TARGET user must be a MARKETING_SANDBOX account
// (checked server-side from the DB every time). Returns the target id or null
// (after sending the error response).
async function requireSandboxTargetUser(req, res) {
  const targetId = parseInt(req.params.userId, 10);
  if (!Number.isInteger(targetId) || targetId <= 0) {
    res.status(400).json({ error: 'Invalid user id' });
    return null;
  }
  if (!(await isMarketingSandboxUser(targetId))) {
    res.status(403).json({ error: 'Target is not a MARKETING_SANDBOX account' });
    return null;
  }
  return targetId;
}


// ---------- REFERRAL ACTIVATION HELPERS ----------

// Referral reward (FINAL management model): a ONE-TIME reward equal to this
// percentage of the referred user's INITIAL QUALIFYING DEPOSIT — the platform's
// minimum required deposit (see PLATFORM_MIN_DEPOSIT). The live value is
// stored in referral_config('referral_reward_percent') and always overrides
// this default (see getReferralConfig). This constant is the fallback used only
// when the config row is missing/unreadable.
//
// There is NO fixed/flat referral reward and NO downline profit-share
// commission in the final model (both were retired; migration 024 removes the
// obsolete architecture).
const REFERRAL_REWARD_PERCENT_DEFAULT = 20;

/**
 * Get referral configuration value by key
 * @param {string} key - Configuration key
 * @param {*} defaultValue - Default value if key not found
 * @returns {Promise<*>} Configuration value or default
 */
async function getReferralConfig(key, defaultValue = null) {
  try {
    const { data, error } = await supabaseAdmin
      .from('referral_config')
      .select('config_value')
      .eq('config_key', key)
      .single();
    
    if (error && error.code !== 'PGRST116') {
      console.log('Error fetching referral config:', error.message);
      return defaultValue;
    }
    
    return data ? data.config_value : defaultValue;
  } catch (e) {
    console.log('Referral config error:', e.message);
    return defaultValue;
  }
}

/**
 * Get all referral configuration as an object
 * @returns {Promise<object>} Configuration object
 */
async function getReferralConfigAll() {
  try {
    const { data, error } = await supabaseAdmin
      .from('referral_config')
      .select('config_key, config_value, description, updated_at');
    
    if (error) {
      console.log('Error fetching referral config:', error.message);
      return getDefaultReferralConfig();
    }
    
    // Convert array to object
    const config = {};
    data.forEach(row => {
      config[row.config_key] = {
        value: row.config_value,
        description: row.description,
        updatedAt: row.updated_at
      };
    });
    
    return config;
  } catch (e) {
    console.log('Referral config error:', e.message);
    return getDefaultReferralConfig();
  }
}

/**
 * Get default referral configuration
 * @returns {object} Default configuration values
 */
function getDefaultReferralConfig() {
  return {
    rewards_enabled: { value: 'true', description: 'Enable or disable referral rewards system-wide' },
    minimum_qualifying_deposit: { value: String(PLATFORM_MIN_DEPOSIT), description: 'Minimum deposit amount required (USD)' },
    referral_reward_percent: { value: String(REFERRAL_REWARD_PERCENT_DEFAULT), description: 'Referral reward as a percentage of the referred user\'s initial qualifying deposit' },
    first_deposit_required: { value: 'true', description: 'Whether referral requires first deposit to qualify' },
    max_rewards_per_user: { value: '0', description: 'Maximum rewards per user (0 = unlimited)' }
  };
}

// ---------- Kalderix Pro Subscription ----------
// The subscription is an INTERNAL server-side debit of the user's genuinely
// available Live balance (wallets.live_balance). It is NOT a deposit/payment
// method; the deposit/q8qpay/NOWPayments/Paymento/webhook/crediting systems
// are untouched. Price is server-controlled (payment_config key
// 'subscription.pro_price', default 7) and is NEVER trusted from the client.

// Default Pro price (USD). Used only as a fallback if payment_config is unset.
const SUBSCRIPTION_PRO_DEFAULT_PRICE = 7;

/**
 * Read the server-controlled Pro price (USD) from payment_config. The frontend
 * never supplies the price; the server is the sole authority. Falls back to
 * SUBSCRIPTION_PRO_DEFAULT_PRICE if the config row is missing/invalid.
 * @returns {Promise<number>} Price as a Number.
 */
async function getSubscriptionPrice() {
  try {
    // service_role: payment_config is RLS-locked to server-only (migration 015);
    // the anon client would be denied once the lockdown is applied.
    const { data, error } = await supabaseAdmin
      .from('payment_config')
      .select('value')
      .eq('key', 'subscription.pro_price')
      .single();
    if (error && error.code !== 'PGRST116') {
      console.log('[getSubscriptionPrice] error:', error.message);
      return SUBSCRIPTION_PRO_DEFAULT_PRICE;
    }
    if (data && data.value != null && data.value !== '') {
      const n = Number(data.value);
      if (isFinite(n) && n >= 0) return Math.round(n * 100) / 100;
    }
    return SUBSCRIPTION_PRO_DEFAULT_PRICE;
  } catch (e) {
    console.log('[getSubscriptionPrice] error:', e.message);
    return SUBSCRIPTION_PRO_DEFAULT_PRICE;
  }
}

/**
 * Get the authenticated user's subscription row (or null). Read-only.
 * @param {number} userId
 * @returns {Promise<object|null>}
 */
async function getSubscription(userId) {
  const { data, error } = await supabaseAdmin
    .from('subscriptions')
    .select('*')
    .eq('user_id', userId)
    .single();
  if (error && error.code === 'PGRST116') return null;
  if (error) {
    console.log('[getSubscription] error:', error.message);
    return null;
  }
  return data;
}

/**
 * Subscription funding eligibility: the user's $50 Live promotional credit
 * (seeded into wallets.live_balance at wallet creation) must NOT count toward
 * subscription funding. Eligibility is established ONLY via a confirmed real
 * deposit record (hasConfirmedDeposit), never via the live_balance value,
 * which commingles promo and deposited funds. Server-side only; the client
 * never supplies balance/deposit/status.
 * @param {number} userId
 * @returns {Promise<boolean>}
 */
async function hasSubscriptionFundingEligibility(userId) {
  return hasConfirmedDeposit(userId);
}

/**
 * Compute a server-authoritative billing-period label + idempotency key for a
 * billing attempt. The key is derived ONLY from the user id and the target
 * billing month (UTC), so a user can never be charged twice for the same
 * billing period regardless of retries / concurrency / scheduled re-runs. The
 * client NEVER supplies this key.
 * @param {number} userId
 * @param {Date|string} anchorDate - the date the period starts/billed-from
 * @returns {{periodLabel: string, idempotencyKey: string}}
 */
function subscriptionBillingKey(userId, anchorDate, billingKind = 'monthly') {
  const d = anchorDate ? new Date(anchorDate) : new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const periodLabel = `${yyyy}-${mm}`;
  // billingKind namespace keeps activation vs recurring distinct, though the
  // period label already disambiguates monthly periods.
  const idempotencyKey = `sub_${userId}_${billingKind}_${periodLabel}`;
  return { periodLabel, idempotencyKey };
}

/**
 * Attempt to bill a due subscription. Idempotent: if a charge for the target
 * billing period already exists (UNIQUE idempotency_key), no second charge is
 * made and the existing result is returned. The server decides whether the
 * subscription is due; the client never controls billing.
 *
 * On insufficient available balance: charges $0, never creates debt / negative
 * balance, and marks the subscription 'payment_due' (existing balance preserved).
 *
 * @param {number} userId
 * @returns {Promise<object>} { price, result, subscription }
 */
async function processDueSubscription(userId) {
  const price = await getSubscriptionPrice();
  const sub = await getSubscription(userId);
  if (!sub) return { price, subscription: null, result: { success: false, error: 'No subscription' } };

  // Only 'active' or 'payment_due' subscriptions are eligible for recurring
  // billing. 'inactive' (never activated) and 'cancelled' are never billed.
  if (sub.status !== 'active' && sub.status !== 'payment_due') {
    return { price, subscription: sub, result: { success: false, reason: 'not_billable', status: sub.status } };
  }

  // Determine if billing is due: next_billing_date must exist and be <= now.
  // A 'payment_due' subscription whose next_billing_date is in the future (e.g.
  // already billed this period but still due from a prior failed attempt) is
  // NOT re-billed for the current period — its period key already exists.
  const now = new Date();
  let due = false;
  let anchor = now;
  if (sub.status === 'active') {
    if (sub.next_billing_date && new Date(sub.next_billing_date) <= now) {
      due = true;
      anchor = new Date(sub.next_billing_date);
    }
  } else if (sub.status === 'payment_due') {
    // Retry collection for the currently-due period if its key is not yet
    // charged. The idempotency key guards against double-charging even if this
    // runs many times.
    due = true;
    anchor = sub.next_billing_date ? new Date(sub.next_billing_date) : now;
    if (anchor > now) anchor = now;
  }

  if (!due) {
    return { price, subscription: sub, result: { success: false, reason: 'not_due', status: sub.status } };
  }

  // ELIGIBILITY GATE (recurring): a due subscription must NOT be collected
  // solely from the $50 Live promotional credit. If the user has no confirmed
  // real deposit, do not charge; mark payment_due (the application's existing
  // failed-collection state) and preserve the existing balance. No debt, no
  // ledger entry. A user WITH a confirmed deposit bills normally regardless of
  // any remaining promo credit (that residual limitation is inherent to the
  // commingled wallets.live_balance and is unchanged by this gate).
  if (!(await hasSubscriptionFundingEligibility(userId))) {
    await supabaseAdmin.from('subscriptions')
      .update({ status: 'payment_due', updated_at: new Date().toISOString() })
      .eq('user_id', userId);
    return {
      price,
      subscription: { ...sub, status: 'payment_due' },
      result: { success: false, reason: 'deposit_required', status: 'payment_due' },
    };
  }

  const { periodLabel, idempotencyKey } = subscriptionBillingKey(userId, anchor, 'monthly');
  const { data, error } = await supabaseAdmin.rpc('charge_subscription_safe', {
    p_user_id: userId,
    p_price: price,
    p_idempotency_key: idempotencyKey,
    p_period_label: periodLabel,
    p_billing_kind: 'monthly',
  });
  if (error) throw error;
  const result = (data && typeof data === 'object') ? data : { success: false, error: 'Invalid response from charge_subscription_safe' };

  // Re-read the (possibly updated) subscription state to return to the caller.
  const updated = await getSubscription(userId);
  return { price, subscription: updated, result };
}

/**
 * Update referral configuration
 * @param {string} key - Configuration key
 * @param {string} value - New value
 * @returns {Promise<boolean>} Success status
 */
async function setReferralConfig(key, value) {
  try {
    const { data, error } = await supabaseAdmin.rpc('update_referral_config', {
      p_key: key,
      p_value: String(value)
    });
    
    if (error) {
      // Fallback to direct update
      const { error: updateError } = await supabaseAdmin
        .from('referral_config')
        .update({ config_value: String(value), updated_at: new Date().toISOString() })
        .eq('config_key', key);
      
      if (updateError) {
        console.log('Error updating referral config:', updateError.message);
        return false;
      }
    }
    
    return true;
  } catch (e) {
    console.log('Set referral config error:', e.message);
    return false;
  }
}

/**
 * Parse configuration value to appropriate type
 * @param {string} value - String value from config
 * @returns {*} Parsed value
 */
function parseConfigValue(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (!isNaN(value) && value !== '') return Number(value);
  return value;
}

/**
 * Activate a pending referral when the referred user completes a qualifying action
 * This is called when a user makes their first successful deposit
 * 
 * Referral Lifecycle:
 * 1. PENDING - User registers with referral code, no bonus yet
 * 2. ACTIVE - Referred user completes qualification, bonus awarded to referrer
 * 
 * @param {string} userId - The user who completed the qualifying action (referred user)
 * @param {string} qualificationType - The type of action that qualified (e.g., 'first_deposit')
 * @param {object} depositInfo - Information about the deposit (amount, etc.)
 * @returns {Promise<object>} - Result of activation attempt
 */
async function activateReferralOnQualification(userId, qualificationType = 'first_deposit', depositInfo = {}) {
  try {
    // MARKETING_SANDBOX accounts never participate in the production referral
    // program (the 20%-of-initial-deposit reward is a production-only decision).
    if (await isMarketingSandboxUser(userId)) return { success: false, reason: 'sandbox' };

    // Get referral configuration
    const config = {
      rewardsEnabled: parseConfigValue(await getReferralConfig('rewards_enabled', 'true')),
      rewardPercent: parseConfigValue(await getReferralConfig('referral_reward_percent', String(REFERRAL_REWARD_PERCENT_DEFAULT))),
      minDeposit: parseConfigValue(await getReferralConfig('minimum_qualifying_deposit', String(PLATFORM_MIN_DEPOSIT))),
      firstDepositRequired: parseConfigValue(await getReferralConfig('first_deposit_required', 'true')),
      maxRewardsPerUser: parseConfigValue(await getReferralConfig('max_rewards_per_user', '0'))
    };
    
    // Check if rewards are enabled
    if (!config.rewardsEnabled) {
      console.log('Referral rewards are disabled');
      return { success: false, reason: 'rewards_disabled' };
    }
    
    // Qualification rule (management decision): a referral is QUALIFIED only
    // when the referred user makes the platform's minimum required deposit.
    // Registration / account creation / onboarding never qualify (those leave
    // the referral in 'pending' with bonus_earned = 0). This function is only
    // ever called on a CONFIRMED deposit, so the only remaining requirement is
    // the platform minimum checked below. The award stays exactly-once via the
    // pending-status + bonus_earned guards further down.
    //
    // NOTE: this intentionally does NOT require the deposit to be the literal
    // "first" confirmed deposit. The old first_deposit_required gate used
    // isFirstConfirmedDeposit(), which permanently disqualified a referral if
    // the user's first deposit happened to be below the minimum (a later
    // qualifying deposit could never activate it). The platform minimum is the
    // authoritative qualification rule; the once-only guards preserve anti-abuse.
    if (config.firstDepositRequired && !(Number(depositInfo.amount) > 0)) {
      console.log('No confirmed deposit amount supplied; referral stays pending');
      return { success: false, reason: 'no_qualifying_deposit' };
    }
    
    // Check minimum deposit requirement (existing platform minimum; unchanged).
    if (!(Number(depositInfo.amount) >= config.minDeposit)) {
      console.log(`Deposit amount ${depositInfo.amount} is below minimum ${config.minDeposit}`);
      return { success: false, reason: 'below_minimum_deposit', minimumRequired: config.minDeposit };
    }

    // FINAL MODEL: the reward is a ONE-TIME percentage of the deposit that just
    // qualified this referral (its INITIAL qualifying deposit), rounded to
    // cents. There is deliberately NO fixed amount.
    const rawPercent = Number(config.rewardPercent);
    const effectiveRewardPercent = (isFinite(rawPercent) && rawPercent > 0)
      ? Math.min(rawPercent, 100)
      : REFERRAL_REWARD_PERCENT_DEFAULT;
    const rewardAmount = Math.round(Number(depositInfo.amount) * effectiveRewardPercent) / 100;
    if (!(rewardAmount > 0)) {
      return { success: false, reason: 'no_reward_amount' };
    }
    
    // Find pending referral for this user
    const { data: referral, error: findError } = await supabaseAdmin
      .from('referrals')
      .select(`
        id,
        referrer_id,
        referred_id,
        status,
        bonus_earned,
        referrer:users!referrer_id(id, email, name)
      `)
      .eq('referred_id', userId)
      .eq('status', 'pending')
      .single();
    
    if (findError && findError.code !== 'PGRST116') {
      console.log('Error finding pending referral:', findError.message);
      return { success: false, reason: 'database_error' };
    }
    
    if (!referral) {
      // No pending referral found - user wasn't referred or already activated
      return { success: false, reason: 'no_pending_referral' };
    }
    
    // Double-check: ensure bonus hasn't been awarded yet (abuse prevention)
    if (referral.bonus_earned > 0) {
      console.log('Referral already has bonus awarded, ignoring duplicate activation attempt');
      return { success: false, reason: 'already_activated' };
    }
    
    // Check max rewards per user
    if (config.maxRewardsPerUser > 0) {
      const { count } = await supabaseAdmin
        .from('referrals')
        .select('*', { count: 'exact', head: true })
        .eq('referrer_id', referral.referrer_id)
        .eq('status', 'active');
      
      if (count >= config.maxRewardsPerUser) {
        console.log(`Referrer has reached maximum rewards limit: ${config.maxRewardsPerUser}`);
        return { success: false, reason: 'max_rewards_reached', maxRewards: config.maxRewardsPerUser };
      }
    }
    
    // Get referrer details
    const referrer = referral.referrer;
    
    // Activate the referral. The update is CONDITIONAL on the row still being
    // 'pending': only the caller that actually flips the row may credit the
    // referrer, so duplicate/concurrent deposit confirmations can never pay the
    // referral reward twice (mirrors the row-locked SQL authority in migration
    // 021). A single caller behaves exactly as before.
    const { data: activatedRows, error: updateError } = await supabaseAdmin
      .from('referrals')
      .update({
        status: 'active',
        bonus_earned: rewardAmount,
        qualified_at: new Date().toISOString(),
        qualification_type: qualificationType
      })
      .eq('id', referral.id)
      .eq('status', 'pending')
      .select('id');

    if (updateError) {
      console.log('Error activating referral:', updateError.message);
      return { success: false, reason: 'activation_failed' };
    }
    if (!activatedRows || activatedRows.length === 0) {
      console.log('Referral already activated by a concurrent request; no double award');
      return { success: false, reason: 'already_activated' };
    }
    
    // Award bonus to referrer
    await updateWallet(referrer.id, 'bonus_balance', rewardAmount);
    await addTransaction(
      referrer.id, 
      'Referral Bonus', 
      rewardAmount, 
      `Referral bonus for ${referral.referred_id} (${qualificationType})`
    );
    
    console.log(`✅ Referral activated: Referrer ${referrer.email} earned $${rewardAmount} bonus`);
    
    return {
      success: true,
      referrerId: referrer.id,
      referrerName: referrer.name,
      bonusAmount: rewardAmount,
      config: config
    };
    
  } catch (e) {
    console.log('Referral activation error:', e.message);
    return { success: false, reason: 'exception' };
  }
}

/**
 * The amount of a referrer's earnings that are GENUINELY earned referral income
 * and therefore withdrawable without first placing a trade (management
 * decision).
 *
 * Genuinely earned = real, ACTIVE referrals' reward bonuses, server-derived:
 *   - referrals.bonus_earned where referrer_id = user, status='active'
 *     and referred_id > 0. The `> 0` filter deliberately EXCLUDES the test-only
 *     "simulated referral" rows (which use referred_id = -userId), so
 *     manufactured/simulated bonuses are NOT exempt.
 *
 * The final referral model has no downline commission ledger: earnings are
 * exactly the one-time 20%-of-initial-qualifying-deposit rewards recorded in
 * referrals.bonus_earned.
 *
 * The result is capped at the user's current bonus_balance (the bucket these
 * earnings are credited to), because that bucket is debited when the earnings
 * are withdrawn or converted — so the cap can never be reused for a repeat
 * no-trade withdrawal. Never throws; returns 0 on any error.
 *
 * @param {number} referrerId
 * @returns {Promise<{ earned:number, bonusBalance:number, available:number }>}
 */
async function getGenuinelyEarnedReferralEarnings(referrerId) {
  try {
    const [wallet, refsRes] = await Promise.all([
      getWallet(referrerId),
      supabaseAdmin
        .from('referrals')
        .select('bonus_earned')
        .eq('referrer_id', referrerId)
        .eq('status', 'active')
        .gt('referred_id', 0),
    ]);
    const bonusBalance = Number(wallet?.bonus_balance) || 0;
    if (refsRes.error) {
      if (refsRes.error.code !== 'PGRST116') {
        console.log('[getGenuinelyEarnedReferralEarnings] error:', refsRes.error.message);
      }
      return { earned: 0, bonusBalance, available: 0 };
    }
    const rewardTotal = (refsRes.data || []).reduce((s, r) => s + (Number(r.bonus_earned) || 0), 0);
    const earned = Math.round(rewardTotal * 100) / 100;
    // Cap by the actual bucket: earnings already withdrawn/converted cannot be
    // reused to skip the trade requirement again.
    const available = Math.max(0, Math.min(bonusBalance, earned));
    return { earned, bonusBalance, available };
  } catch (e) {
    console.log('[getGenuinelyEarnedReferralEarnings] error:', e.message);
    return { earned: 0, bonusBalance: 0, available: 0 };
  }
}

/**
 * Check if a user has made their first deposit (for referral qualification)
 * This prevents duplicate bonus awards
 * @param {string} userId - The user to check
 * @returns {Promise<boolean>} - True if this is their first confirmed deposit
 */
async function isFirstConfirmedDeposit(userId) {
  const { count, error } = await supabaseAdmin
    .from('deposits')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('status', 'confirmed');
  
  if (error) {
    console.log('Error checking deposit count:', error.message);
    return false;
  }
  
  return count === 0;
}

/**
 * Authoritative "is this a funded account" check: true iff the user has at
 * least one confirmed deposit. Used to initialize the dashboard in LIVE mode
 * for real funded accounts (not merely balance > 50, which is unreliable).
 * Uses the service-role client to bypass any RLS.
 */
async function hasConfirmedDeposit(userId) {
  const [{ count: legacyCount, error: legacyError }, { count: providerCount, error: providerError }] = await Promise.all([
    supabaseAdmin
      .from('deposits')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'confirmed'),
    supabaseAdmin
      .from('payment_invoices')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('status', 'confirmed')
  ]);
  if (legacyError || providerError) {
    console.log('[hasConfirmedDeposit] error:', (legacyError || providerError).message);
    return false;
  }
  return ((legacyCount || 0) + (providerCount || 0)) > 0;
}

/**
 * TOTAL CONFIRMED DEPOSIT (USD) - the funding half of Live Mode eligibility.
 *
 * A provider invoice also writes a legacy `deposits` row keyed by invoice_id, so
 * one payment can appear in BOTH tables. SUM would double-count it; MAX cannot:
 * when both tables hold the same payments they agree, and a partial write leaves
 * the larger (correct) figure. Read-only - this never writes an amount.
 *
 * Returns { ok, total }. `ok:false` means the fact could not be ESTABLISHED, so
 * the caller fails closed instead of pretending the account is funded (which
 * would unlock Live Mode on a database blip) or unfunded (which would be a false
 * statement about the customer).
 */
async function getConfirmedDepositTotal(userId) {
  const [legacy, provider] = await Promise.all([
    supabaseAdmin
      .from('deposits')
      .select('amount')
      .eq('user_id', userId)
      .eq('status', 'confirmed')
      .limit(1000),
    supabaseAdmin
      .from('payment_invoices')
      .select('amount_usd')
      .eq('user_id', userId)
      .eq('status', 'confirmed')
      .limit(1000)
  ]);
  if (legacy.error || provider.error) {
    console.log('[getConfirmedDepositTotal] error:', (legacy.error || provider.error).message);
    return { ok: false, total: 0 };
  }
  const sum = (rows, field) => (rows || []).reduce((acc, row) => {
    const n = Number(row && row[field]);
    return Number.isFinite(n) && n > 0 ? acc + n : acc;
  }, 0);
  const legacyTotal = Math.round(sum(legacy.data, 'amount') * 100) / 100;
  const providerTotal = Math.round(sum(provider.data, 'amount_usd') * 100) / 100;
  return { ok: true, total: Math.max(legacyTotal, providerTotal) };
}

/**
 * IN-FLIGHT DEPOSIT (USD): money the customer has already sent but that is not
 * credited yet. Used ONLY to word a refusal accurately ("your deposit is being
 * confirmed") - it never satisfies eligibility, never credits anything and is
 * never derived from the displayed balance.
 *
 * Only states that can still reach `confirmed` count: pending (waiting for the
 * transfer), detected / confirming (seen on-chain). expired / cancelled / failed
 * are terminal and deliberately excluded, so they can never produce a "being
 * confirmed" message.
 *
 * MAX across the two tables for the same reason as getConfirmedDepositTotal: one
 * provider payment also writes a legacy row, so summing would double-count it.
 * Returns { ok, total }; `ok:false` means the fact could not be established.
 */
const PENDING_DEPOSIT_STATUSES = ['pending', 'detected', 'confirming'];
async function getPendingDepositTotal(userId) {
  const [legacy, provider] = await Promise.all([
    supabaseAdmin
      .from('deposits')
      .select('amount')
      .eq('user_id', userId)
      .in('status', PENDING_DEPOSIT_STATUSES)
      .limit(1000),
    supabaseAdmin
      .from('payment_invoices')
      .select('amount_usd')
      .eq('user_id', userId)
      .in('status', PENDING_DEPOSIT_STATUSES)
      .limit(1000)
  ]);
  if (legacy.error || provider.error) {
    console.log('[getPendingDepositTotal] error:', (legacy.error || provider.error).message);
    return { ok: false, total: 0 };
  }
  const sum = (rows, field) => (rows || []).reduce((acc, row) => {
    const n = Number(row && row[field]);
    return Number.isFinite(n) && n > 0 ? acc + n : acc;
  }, 0);
  const legacyTotal = Math.round(sum(legacy.data, 'amount') * 100) / 100;
  const providerTotal = Math.round(sum(provider.data, 'amount_usd') * 100) / 100;
  return { ok: true, total: Math.max(legacyTotal, providerTotal) };
}

/**
 * Sum of realized trading P&L actually persisted via record_trade_safe() for
 * the current UTC day. Reads the append-only `trades` ledger (signed amounts),
 * so this can NEVER include deposits, withdrawals, referral bonuses, or other
 * transaction types, and can never report a profit that was not persisted
 * server-side. Returns a Number (USD).
 */
async function getTodayRealizedPnl(userId) {
  const startOfDayUtc = new Date();
  startOfDayUtc.setUTCHours(0, 0, 0, 0);
  const endOfDayUtc = new Date(startOfDayUtc);
  endOfDayUtc.setUTCDate(startOfDayUtc.getUTCDate() + 1);
  const { data, error } = await supabaseAdmin
    .from('trades')
    .select('amount')
    .eq('user_id', userId)
    .gte('created_at', startOfDayUtc.toISOString())
    .lt('created_at', endOfDayUtc.toISOString());
  if (error) {
    console.log('[getTodayRealizedPnl] error:', error.message);
    return 0;
  }
  if (!Array.isArray(data) || !data.length) return 0;
  return data.reduce((sum, row) => sum + (Number(row && row.amount) || 0), 0);
}

/**
 * Has this user completed at least one Live trade?
 *
 * Uses EXACTLY the definition the withdrawal route enforces (a 'Trade Executed'
 * ledger row), so the dashboard's "completed trade" state and the server's
 * withdrawal gate can never disagree. Before this field existed the frontend
 * only knew about trades placed in the CURRENT browser session, so a returning
 * customer with a full trade history was told to "complete at least 1 trade"
 * and could not reach the withdrawal form.
 *
 * Read-only and additive: it grants nothing and writes nothing.
 */
async function hasTradingActivity(userId) {
  const { count, error } = await supabaseAdmin
    .from('transactions')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('type', 'Trade Executed');
  if (error) {
    console.log('[hasTradingActivity] error:', error.message);
    return false;
  }
  return (Number(count) || 0) >= 1;
}

// ---------------------------------------------------------------------------
// LANGUAGE PREFERENCE (display only)
// ---------------------------------------------------------------------------
// The languages the product ships (see public/index.html). Kept here so the
// server can refuse anything else instead of storing a value no dictionary can
// render. Order is the selector order.
const SUPPORTED_UI_LANGUAGES = Object.freeze(['en', 'es', 'pt', 'fr', 'ar', 'zh', 'vi']);

/**
 * Normalize a stored or submitted language: any regional variant resolves to
 * its base code (vi-VN -> vi, pt-BR -> pt); anything unsupported -> null.
 */
function normalizeUiLanguage(value) {
  const base = String(value == null ? '' : value).trim().toLowerCase().split(/[-_]/)[0];
  return SUPPORTED_UI_LANGUAGES.indexOf(base) !== -1 ? base : null;
}

/**
 * The account's saved language, or null.
 *
 * FAIL SAFE: `users.preferred_language` is added by migration 062. On a
 * database where that migration has not been applied the column does not exist
 * (42703 / PGRST204), which is NOT an error for this feature - the response is
 * simply null and the browser keeps choosing the language, exactly as before.
 * Any other read failure is logged once and also yields null.
 */
async function getPreferredLanguage(userId, userRow) {
  const row = userRow || await getUser(userId).catch(() => null);
  if (row && Object.prototype.hasOwnProperty.call(row, 'preferred_language')) {
    return normalizeUiLanguage(row.preferred_language);
  }
  // Fall back to a direct read (a cached user projection may omit the column).
  try {
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('preferred_language')
      .eq('id', userId)
      .maybeSingle();
    if (error) return null;
    return normalizeUiLanguage(data && data.preferred_language);
  } catch (e) {
    return null;
  }
}

/**
 * Cumulative NET realized P&L for a production user, read from the append-only
 * `trades` ledger (signed amounts). Feeds the promotional-credit trading cap.
 *
 * Scope note: this is ONLY consulted for users the authoritative source-of-funds
 * classifier (isPromoCreditFunded) identifies as promotional-credit users — no
 * confirmed deposit AND no referral-earnings conversion into Live balance. For
 * such a user every server-recorded trade is funded by the $50 promotional
 * credit, so the ledger sum is exactly the promotional realized profit. For
 * deposited users and referral-funded users the helper is not consulted by the
 * cap paths (they are never restricted), so deposited/historical production
 * profits and converted referral capital are never counted against a promotion.
 * Sandbox trades live in `sandbox_trades` and are never read here. Returns a
 * Number (USD); 0 on any error.
 */
async function getPromoRealizedProfit(userId) {
  const { data, error } = await supabaseAdmin
    .from('trades')
    .select('amount')
    .eq('user_id', userId)
    .eq('mode', 'live');
  if (error) {
    console.log('[getPromoRealizedProfit] error:', error.message);
    return 0;
  }
  if (!Array.isArray(data) || !data.length) return 0;
  const total = data.reduce((sum, row) => sum + (Number(row && row.amount) || 0), 0);
  return Math.round(total * 100) / 100;
}

/** PostgREST/PG codes for "this function does not exist" (i.e. 029 not applied). */
function isMissingFunctionError(error) {
  const code = String((error && error.code) || '');
  const message = String((error && error.message) || error || '');
  return code === 'PGRST202' || code === '42883'
    || /could not find the function|function .* does not exist/i.test(message);
}

/** The pre-029 stop: unfenced, best-effort, exactly today's behaviour. */
async function legacyStopBotSession(userId, reason) {
  try {
    const { error } = await supabaseAdmin
      .from('bot_sessions')
      .update({ is_running: 0, stopped_reason: reason })
      .eq('user_id', userId);
    if (error) {
      console.log(JSON.stringify({ event: 'legacy_session_stop_failed', userId, message: error.message }));
      return false;
    }
    return true;
  } catch (e) {
    console.log(JSON.stringify({ event: 'legacy_session_stop_failed', userId, message: (e && e.message) || String(e) }));
    return false;
  }
}

/**
 * Migration 029's fenced stop is the only stop that BUMPS the session
 * generation. That bump is what provably fences a stale executor: whatever
 * generation a worker is holding, its next renew returns GENERATION_MISMATCH (or
 * SESSION_NOT_RUNNING) and it cannot trade.
 *
 * The RPC takes the ACTOR, not a worker id or generation - deliberately. A stop
 * must always win, so it can never be vetoed by the identity or generation of the
 * executor being stopped. It returns {success, stopped, generation, requested_by,
 * server_now}:
 *   stopped=true   - the session row was stopped and the generation bumped
 *   stopped=false  - there was no session row for that user (nothing to stop).
 *                    This is NOT an error, and it can never touch another user's
 *                    row because the RPC addresses the row by user_id.
 *
 * Pre-029 databases have no such function; there we fall back to the legacy
 * unfenced update so the Stop button keeps working, and log loudly. With
 * is_running=0 the worker's next renew still returns SESSION_NOT_RUNNING, so a
 * stale executor is still refused - only the generation bump is lost.
 *
 * Never throws. Returns { stopped, generation, fenced, error }.
 */
async function stopBotSessionFenced(userId, reason = 'user_stopped', requestedBy = 'api') {
  // Real user ids are positive integers. Number(null) is 0 and Number('') is 0,
  // so a loose check would let a missing id reach the database as user 0.
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) return { stopped: false, generation: null, fenced: false, error: 'invalid user id' };
  let rpcError = null;
  try {
    const { data, error } = await supabaseAdmin.rpc('stop_bot_session_fenced', {
      p_user_id: id,
      p_reason: reason,
      p_requested_by: requestedBy,
    });
    if (!error) {
      const generation = Number(data && data.generation);
      return {
        stopped: !!(data && data.stopped === true),
        generation: Number.isFinite(generation) ? generation : null,
        fenced: true,
        error: null,
      };
    }
    rpcError = error;
  } catch (e) {
    rpcError = e;
  }
  // Fall back to the unfenced stop: stopping must always win. Loud, never silent.
  const stopped = await legacyStopBotSession(id, reason);
  console.log(JSON.stringify({
    event: 'fenced_stop_unavailable',
    userId: id,
    reason,
    missingFunction: isMissingFunctionError(rpcError),
    message: (rpcError && rpcError.message) || String(rpcError),
    legacyStopped: stopped,
  }));
  return { stopped, generation: null, fenced: false, error: (rpcError && rpcError.message) || String(rpcError) };
}

/**
 * Stop the production bot session when the promotional-credit cap is reached.
 * Routed through the fenced stop so the generation moves and a stale executor
 * cannot resume this session. Best-effort: the cap check itself is authoritative
 * and the frontend also stops its interval, so a failure here can never
 * re-enable trading.
 */
async function stopBotSessionForPromoLimit(userId) {
  await stopBotSessionFenced(userId, 'promo_trading_limit', 'system');
}

// ============================================
// TEMPORARY MANAGEMENT TEST - BOT PROFIT PAUSE
// ============================================
// Shared by /api/trade, /api/bot/start and /api/bot/status. `profitPause`
// already excludes MARKETING_SANDBOX and fails OPEN, so these wrappers only add
// belt-and-braces error isolation.

/** Fenced stop used when the profit pause is (re)detected. */
async function stopBotSessionForProfitPause(userId) {
  try {
    await stopBotSessionFenced(userId, 'profit_pause_deposit_required', 'system');
  } catch (e) { /* best effort: the refusal below still blocks trading */ }
}

/** Machine-readable profit-pause response body. */
function profitPauseBody(extra = {}) {
  return {
    error: PROFIT_PAUSE_MESSAGE,
    code: PROFIT_PAUSE_CODE,
    profitPauseReached: true,
    depositRequired: true,
    // The ACTIVE threshold, so the client can state the real figure in its prompt
    // instead of hard-coding one (it stays correct if BOT_PROFIT_PAUSE_USD moves).
    profitPauseThreshold: PROFIT_PAUSE_USD,
    ...extra,
  };
}

/** Is this account currently paused for profit? Never throws; fails open. */
async function isProfitPausedForUser(userId) {
  try {
    return (await profitPause.isPaused(userId)) === true;
  } catch (e) {
    return false;
  }
}

/** Machine-readable promotional-cap response body (production-only). */
function promoLimitBody(extra = {}) {
  return {
    error: PROMO_LIMIT_MESSAGE,
    code: PROMO_LIMIT_CODE,
    promoLimitReached: true,
    depositRequired: true,
    ...extra
  };
}

/**
 * SERVER-SIDE TRADING WORKER support (read-only status + admin kill switch).
 *
 * The production trading loop used to live in the browser, so it stopped when
 * the tab closed and `bot_sessions.is_running` could stay 1 with no executor
 * behind it. The durable executor is now the separate `worker.js` process; the
 * helpers below only REPORT its state and let an admin stop it. They never
 * execute a trade and never write a wallet.
 *
 * Fail-closed: if the control row cannot be read we report the stop as ENGAGED,
 * because we cannot prove the platform is not stopped. Requires migration 027.
 */
// SINGLE SOURCE OF TRUTH for "a heartbeat this old means no executor": resolved
// through services/WorkerConfig.js, the same module (and env var) the worker
// process uses for its own stale-session reconciliation. One default, one parse,
// so the web guard and the worker cannot silently disagree. This is NOT a
// business/financial value and never affects a trade amount or a balance.
const WORKER_STALE_HEARTBEAT_MS = resolveStaleHeartbeatMs();

async function getWorkerControl() {
  try {
    const { data, error } = await supabaseAdmin
      .from('bot_worker_control')
      .select('emergency_stop, reason, engaged_by, engaged_at, updated_at')
      .eq('id', 1)
      .single();
    if (error) throw error;
    return {
      available: true,
      emergencyStop: !!(data && data.emergency_stop),
      reason: (data && data.reason) || null,
      engagedBy: (data && data.engaged_by) || null,
      engagedAt: (data && data.engaged_at) || null,
      updatedAt: (data && data.updated_at) || null
    };
  } catch (e) {
    return { available: false, emergencyStop: true, reason: 'control_unreadable', error: e.message };
  }
}

/**
 * PURE: does this bot_sessions row currently carry a LIVE executor lease?
 *
 * `claimed_by` is written only by migration 029's lease RPCs (service_role). The
 * claimant alone is NOT enough: a crashed worker leaves `claimed_by` set until
 * the lease expires or the row is stopped/re-claimed. So an ACTIVE lease requires
 * a claimant AND an unexpired expiry. A NULL/absent expiry counts as NOT active,
 * which matches 029's own claim predicate
 * (`claimed_by IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= now()`)
 * and guarantees a stale claimant can never refuse browser trading forever.
 */
function hasActiveWorkerLease(row, nowMs = Date.now()) {
  if (!row || !row.claimed_by) return false;
  const now = Number(nowMs);
  const expiry = row.lease_expires_at ? Date.parse(row.lease_expires_at) : NaN;
  if (!Number.isFinite(now) || !Number.isFinite(expiry)) return false;
  return expiry > now;
}

/**
 * TRUE when a server-side worker currently owns this user's bot session, i.e. the
 * session is running AND either
 *   (1) it carries a LIVE EXECUTOR LEASE (migration 029), or
 *   (2) its heartbeat is fresher than WORKER_STALE_HEARTBEAT_MS.
 * Used by /api/trade as the single-engine guard: while a worker is executing a
 * session, browser-originated trades for that session are refused (409
 * WORKER_OWNED_SESSION) so the two engines can never both trade it.
 *
 * The LEASE is the primary signal. The worker takes the lease for the whole time
 * it is executing the session (029's claim RPC writes claimed_by + lease_expires_at
 * + heartbeat_at together), so checking the lease covers the window in which a
 * worker owns the session but has not yet completed a tick, and it does not fail
 * open just because a heartbeat aged out while the lease is still live.
 *
 * Deliberately FAIL-OPEN. A read error (or the migration not being applied, which
 * makes every read error) returns false and leaves the pre-worker behaviour
 * untouched, so this guard can never itself stop trading. Note this check is still
 * a read-then-write: a worker may claim the session immediately AFTER this returns
 * false. That residual race is closed authoritatively in the database by migration
 * 031's trades trigger, which is evaluated inside the trade's own transaction.
 */
async function isWorkerOwnedSession(userId) {
  try {
    const { data, error } = await supabaseAdmin
      .from('bot_sessions')
      .select('is_running, heartbeat_at, claimed_by, lease_expires_at')
      .eq('user_id', userId)
      .single();
    if (error) throw error;
    if (!data || Number(data.is_running) !== 1) return false;
    if (hasActiveWorkerLease(data)) return true;
    if (!data.heartbeat_at) return false;
    const age = Date.now() - new Date(data.heartbeat_at).getTime();
    if (!isFinite(age)) return false;
    return age >= 0 && age < WORKER_STALE_HEARTBEAT_MS;
  } catch (e) {
    console.log(JSON.stringify({
      event: 'worker_owned_check_failed',
      component: 'Server',
      userId,
      fallback: 'treat_as_browser_owned',
      message: (e && e.message) || String(e)
    }));
    return false;
  }
}

/** Worker/session insight for the admin panel (no PII beyond internal ids). */
async function getWorkerStatus() {
  const control = await getWorkerControl();
  let sessions = [];
  let error = null;
  try {
    const { data } = await supabaseAdmin
      .from('bot_sessions')
      .select('user_id, is_running, mode, started_at, heartbeat_at, last_tick_at, tick_count, consecutive_failures, stopped_reason, worker_version, claimed_by, lease_acquired_at, lease_expires_at, generation')
      .eq('is_running', 1);
    sessions = Array.isArray(data) ? data : [];
  } catch (e) {
    error = e.message;
  }
  const now = Date.now();
  const withHeartbeat = sessions.map((s) => {
    const ts = s.heartbeat_at ? Date.parse(s.heartbeat_at) : NaN;
    const ageMs = Number.isFinite(ts) ? now - ts : null;
    // EXECUTOR LEASE (migration 029). Same predicate isWorkerOwnedSession()
    // uses, so the admin view and the /api/trade guard cannot disagree about
    // who owns a session. `claimed_by` is an internal worker instance id -
    // never a token, secret, email or other credential.
    const leaseActive = hasActiveWorkerLease(s, now);
    return {
      userId: s.user_id,
      mode: s.mode,
      startedAt: s.started_at,
      heartbeatAt: s.heartbeat_at,
      heartbeatAgeMs: ageMs,
      // A running session with no fresh heartbeat has no executor behind it.
      stale: !Number.isFinite(ts) || (now - ts) > WORKER_STALE_HEARTBEAT_MS,
      tickCount: s.tick_count || 0,
      consecutiveFailures: s.consecutive_failures || 0,
      stoppedReason: s.stopped_reason || null,
      workerVersion: s.worker_version || null,
      // --- executor lease observability (migration 029) ---
      claimedBy: s.claimed_by || null,
      leaseAcquiredAt: s.lease_acquired_at || null,
      leaseExpiresAt: s.lease_expires_at || null,
      leaseActive,
      generation: Number(s.generation || 0)
    };
  });
  return {
    workerEnabled: String(process.env.TRADING_WORKER_ENABLED || '').trim().toLowerCase() === 'true',
    emergencyStop: control.emergencyStop,
    controlAvailable: control.available,
    stopReason: control.reason,
    engagedBy: control.engagedBy,
    engagedAt: control.engagedAt,
    staleHeartbeatMs: WORKER_STALE_HEARTBEAT_MS,
    runningSessions: withHeartbeat,
    runningCount: withHeartbeat.length,
    staleCount: withHeartbeat.filter((s) => s.stale).length,
    leasedCount: withHeartbeat.filter((s) => s.leaseActive).length,
    error
  };
}

/**
 * Structured observability for source-of-funds classification failures.
 *
 * Emits ONE machine-parseable JSON line so an UNDETERMINED promotion
 * classification is visible in logs/metrics rather than silently swallowed. No
 * secrets/credentials/PII are ever written — only a numeric internal user id,
 * the failing reads, error codes and a short DB error message.
 */
function logPromoClassificationUnknown(userId, fields = {}) {
  try {
    const payload = {
      event: 'promo_classification_unknown',
      severity: 'warning',
      component: 'hasConvertedReferralEarnings',
      fallback: 'treat_as_not_promo_credit',
      impact: 'production_promo_cap_not_enforced_for_this_request',
      userId: Number(userId) || null,
    };
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null) continue;
      payload[k] = (typeof v === 'string') ? v.slice(0, 200) : v;
    }
    console.warn(JSON.stringify(payload));
  } catch (_) {
    // Logging must never throw into a financial request path.
  }
}

// BUSINESS DECISION (management-approved, documented 2026-09 — REGRESSION-
// TESTED): the referral-earnings exemption is PERMANENT for the life of the
// account while it has no confirmed deposit. ANY referral-earnings conversion —
// however small — moves genuine referral capital into wallets.live_balance, so
// the account's Live balance is no longer composed solely of the $50
// promotional grant and the user must never be subject to the $30 promotional-
// credit cap again. We deliberately do NOT attempt proportional attribution of
// converted-referral capital vs promotional principal: the wallet is
// commingled, and inventing a split would risk wrongly capping genuine referral
// earnings. A confirmed qualifying deposit or a fresh no-conversion account is
// the only state in which the cap applies.
//
// Implementation consequence: hasConvertedReferralEarnings() applies NO amount
// threshold and NO time window (a $0.01 conversion counts the same as $500).

/**
 * AUTHORITATIVE source-of-funds classification for the production promotional-
 * credit trading cap.
 *
 * Returns TRUE only when the user's non-deposited Live capital IS the $50
 * promotional credit grant:
 *   - production account (MARKETING_SANDBOX is never classified here), AND
 *   - NO confirmed qualifying deposit (deposits / payment_invoices), AND
 *   - the user has NEVER converted referral earnings into Live balance
 *     (no row in referral_earning_conversions and no 'Bonus Withdrawal'
 *     transaction). A conversion means the Live balance contains genuine
 *     referral capital, so the user is NOT a promotional-credit-only user.
 *
 * It deliberately does NOT look at the balance AMOUNT: a promotional-credit user
 * who lost part of the credit is still promotional-credit funded, and a
 * referral-funded user with a positive balance is not.
 *
 * Fail-open on an UNDETERMINED conversion state: returns null (never true) so a
 * legitimate referral-funded user is never wrongly capped. The caller must treat
 * null as "not capped" AND surface it as unknown (see /api/auth/me
 * promoClassificationUnknown) — never as definitively promotional-credit
 * funded. The failure is logged (structured) by hasConvertedReferralEarnings().
 *
 * @param {number} userId
 * @param {boolean} hasConfirmedDeposit pre-computed hasConfirmedDeposit()
 * @returns {Promise<true|false|null>} true = promo-credit funded;
 *   false = definitively not; null = could not determine (fail-open).
 */
async function isPromoCreditFunded(userId, hasConfirmedDeposit) {
  if (hasConfirmedDeposit) return false;                       // rule 3: deposited users
  if (await isMarketingSandboxUser(userId)) return false;      // rule 4: sandbox exempt
  const converted = await hasConvertedReferralEarnings(userId);
  if (converted === null) return null;                         // unknown -> fail open
  return !converted;                                           // rule 2: referral-funded exempt
}

/**
 * Has this user ever converted referral earnings into Live balance?
 *
 * Authoritative sources, in order:
 *   1. `referral_earning_conversions` — the append-only ledger written by
 *      convert_referral_earnings_safe() (migration 023) for every conversion.
 *      When this ledger is READABLE it is authoritative: an empty result means
 *      "no conversion" and the marker below is not consulted.
 *   2. `transactions` type 'Bonus Withdrawal' — written ATOMICALLY with the
 *      conversion by the same RPC. Consulted only when the ledger read FAILS
 *      (e.g. a schema where migration 023 has not been applied), so an older
 *      schema still classifies correctly.
 *
 * NO minimum amount and no time window: see the BUSINESS DECISION note above —
 * ANY conversion permanently exempts the account (while it has no confirmed
 * deposit). Both a $0.01 and a $500 conversion therefore return true.
 *
 * Failures are NEVER silent: when BOTH reads fail, a structured
 * 'promo_classification_unknown' log line is emitted before returning null.
 *
 * @returns {Promise<true|false|null>} null means "could not determine".
 */
async function hasConvertedReferralEarnings(userId) {
  let ledgerError = null;
  try {
    const { data, error } = await supabaseAdmin
      .from('referral_earning_conversions')
      .select('id')
      .eq('user_id', userId)
      .limit(1);
    if (!error) return Array.isArray(data) && data.length > 0;
    if (error.code !== 'PGRST116') {
      ledgerError = { code: error.code || null, message: error.message || null };
    }
  } catch (e) {
    ledgerError = { code: 'exception', message: (e && e.message) || null };
  }
  // Fallback marker (same authoritative conversion, different table).
  let transactionsError = null;
  try {
    const { count, error } = await supabaseAdmin
      .from('transactions')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('type', 'Bonus Withdrawal');
    if (!error) return (count || 0) > 0;
    transactionsError = { code: error.code || null, message: error.message || null };
  } catch (e) {
    transactionsError = { code: 'exception', message: (e && e.message) || null };
  }
  // Neither authoritative source could be read: never swallow it.
  logPromoClassificationUnknown(userId, {
    ledgerFailed: ledgerError !== null,
    transactionsFailed: transactionsError !== null,
    ledgerErrorCode: ledgerError && ledgerError.code,
    ledgerErrorMessage: ledgerError && ledgerError.message,
    transactionsErrorCode: transactionsError && transactionsError.code,
    transactionsErrorMessage: transactionsError && transactionsError.message,
  });
  return null;
}


// ---------- PASSWORD RESET HELPERS ----------

/**
 * Generate a cryptographically secure random token
 * @returns {string} A secure random token
 */
function generateResetToken() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Hash a reset token for storage (never store plain tokens)
 * @param {string} token - The plain token
 * @returns {string} The hashed token
 */
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}


/**
 * A plain test message, sent only to the caller's own address (see the route).
 * Carries no link, no token and no account data beyond the timestamp.
 */
async function sendTestEmail(to) {
  const sentAt = new Date().toISOString();
  const resend = getResendClient();
  if (!resend) {
    console.log('[TEST EMAIL] Dev mode (no RESEND_API_KEY): a test message was not sent.');
    return { sent: true, mode: 'dev' };
  }
  try {
    const { error } = await resend.emails.send({
      from: EMAIL_CONFIG.from,
      to,
      subject: BRAND.name + ' test email',
      text: 'This is a test message from ' + BRAND.name + ', sent at ' + sentAt + '. No action is required.',
      html: '<p>This is a test message from ' + BRAND.name + ', sent at ' + sentAt + '.</p><p>No action is required.</p>'
    });
    if (error) {
      console.error('[TEST EMAIL] Delivery failed:', (error && error.message) || 'unknown error');
      return { sent: false, mode: 'resend' };
    }
    return { sent: true, mode: 'resend' };
  } catch (e) {
    console.error('[TEST EMAIL] Delivery failed:', (e && e.message) || 'unknown error');
    return { sent: false, mode: 'resend' };
  }
}

/**
 * Send password reset email
 * Uses Resend SDK to send actual emails via REST API
 * Falls back to console logging if API key is not configured
 */
async function sendResetEmail(email, token) {
  const resetLink = `${BASE_URL}/reset-password.html?token=${token}&email=${encodeURIComponent(email)}`;
  const resend = getResendClient();
  
  // If no API key configured, log to console (development mode)
  if (!resend) {
    console.log('═══════════════════════════════════════════════════════════');
    console.log('📧 PASSWORD RESET EMAIL (Development Mode - No API Key Configured)');
    console.log('═══════════════════════════════════════════════════════════');
    console.log(`To: ${email}`);
    console.log(`Subject: Password Reset Request - ${BRAND.name}`);
    console.log(`Reset Link: ${resetLink}`);
    console.log(`Token (for debugging): ${token}`);
    console.log(`Expires in: 1 hour`);
    console.log('═══════════════════════════════════════════════════════════');
    console.log('To enable real emails, configure RESEND_API_KEY in environment variables');
    console.log('═══════════════════════════════════════════════════════════');
    return true;
  }
  
  // Send actual email using Resend SDK
  try {
    const { data, error } = await resend.emails.send({
      from: EMAIL_CONFIG.from,
      to: email,
      subject: 'Password Reset Request - ' + BRAND.name,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Password Reset - ${BRAND.name}</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #f4f4f5;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
            <tr>
              <td style="background: linear-gradient(135deg, #101A26 0%, #1B2A3A 100%); border-radius: 16px 16px 0 0; padding: 40px 30px; text-align: center;">
                <h1 style="margin: 0; color: #5EA0FF; font-size: 28px; font-weight: 700;">${BRAND.name}</h1>
                <p style="margin: 8px 0 0; color: #A9B7C7; font-size: 14px;">Multi-Asset Arbitrage Platform</p>
              </td>
            </tr>
            <tr>
              <td style="background-color: #ffffff; padding: 40px 30px;">
                <h2 style="margin: 0 0 20px; color: #1f2937; font-size: 24px;">Password Reset Request</h2>
                <p style="margin: 0 0 20px; color: #4b5563; font-size: 16px; line-height: 1.6;">
                  You requested a password reset for your ${BRAND.name} account. Click the button below to reset your password:
                </p>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                  <tr>
                    <td style="text-align: center; padding: 30px 0;">
                      <a href="${resetLink}" style="display: inline-block; background: linear-gradient(135deg, #8CBBFF 0%, #3F7BE0 100%); color: #0B111A; text-decoration: none; font-weight: 600; font-size: 16px; padding: 16px 40px; border-radius: 8px; box-shadow: 0 4px 12px rgba(94, 160, 255, 0.30);">
                        Reset Password
                      </a>
                    </td>
                  </tr>
                </table>
                <p style="margin: 20px 0; color: #4b5563; font-size: 14px; line-height: 1.6;">
                  Or copy and paste this link into your browser:
                </p>
                <p style="margin: 0; word-break: break-all; font-size: 13px;">
                  <a href="${resetLink}" style="color: #2563eb;">${resetLink}</a>
                </p>
                <div style="margin-top: 30px; padding: 20px; background-color: #fef3c7; border-radius: 8px; border-left: 4px solid #f59e0b;">
                  <p style="margin: 0; color: #92400e; font-size: 14px; line-height: 1.6;">
                    <strong>⚠️ Security Notice:</strong><br>
                    This link will expire in <strong>1 hour</strong>.<br>
                    If you didn't request this password reset, please ignore this email.
                  </p>
                </div>
              </td>
            </tr>
            <tr>
              <td style="background-color: #f9fafb; border-radius: 0 0 16px 16px; padding: 30px; text-align: center; border-top: 1px solid #e5e7eb;">
                <p style="margin: 0; color: #6b7280; font-size: 12px;">
                  This is an automated message from ${BRAND.name}.<br>
                  Please do not reply to this email.
                </p>
              </td>
            </tr>
          </table>
        </body>
        </html>
      `,
      text: `Password Reset Request - ${BRAND.name}

You requested a password reset for your ${BRAND.name} account.

Click the link below to reset your password:
${resetLink}

This link will expire in 1 hour.

If you didn't request this password reset, please ignore this email.

---
This is an automated message from ${BRAND.name}.`
    });
    
    if (error) {
      console.error('═══════════════════════════════════════════════════════════');
      console.error('❌ FAILED TO SEND PASSWORD RESET EMAIL');
      console.error('═══════════════════════════════════════════════════════════');
      console.error(`To: ${email}`);
      console.error(`Error: ${error.message}`);
      console.error('═══════════════════════════════════════════════════════════');
      return false;
    }
    
    console.log('═══════════════════════════════════════════════════════════');
    console.log('📧 PASSWORD RESET EMAIL SENT SUCCESSFULLY');
    console.log('═══════════════════════════════════════════════════════════');
    console.log(`To: ${email}`);
    console.log(`Email ID: ${data?.id}`);
    console.log('═══════════════════════════════════════════════════════════');
    return true;
  } catch (err) {
    console.error('═══════════════════════════════════════════════════════════');
    console.error('❌ FAILED TO SEND PASSWORD RESET EMAIL');
    console.error('═══════════════════════════════════════════════════════════');
    console.error(`To: ${email}`);
    console.error(`Error: ${err.message}`);
    console.error('═══════════════════════════════════════════════════════════');
    return false;
  }
}

// ---------- AUTH MIDDLEWARE ----------
// Server-side session revocation store (jti denylist). Backed by the
// service-role Supabase client; table `revoked_tokens` (migration 025).
//
// The durable store is wrapped so that (a) a logout is enforced locally even if
// the write fails, (b) an unpersisted revocation is retried, (c) a failing store
// is skipped for a short cooldown instead of stalling every request, and (d) a
// "not revoked" answer is cached briefly. See
// services/TokenRevocationService.js for the full rationale and the documented
// residual risk. Options: AUTH_REVOCATION_TIMEOUT_MS, AUTH_REVOCATION_CACHE_MS,
// AUTH_REVOCATION_REQUIRE_STORE (strict = 503 instead of allow).
const sessionRevocationDurableStore = TokenRevocation.createSupabaseStore(supabaseAdmin);
const sessionRevocationStore = TokenRevocation.createResilientStore(
  sessionRevocationDurableStore,
  TokenRevocation.resolveResilientOptions(process.env, {
    onEvent: function (name, detail) {
      if (name === 'store_open') {
        console.warn('[auth] revocation store unavailable; requests are allowed without a verified ' +
          'revocation state until it recovers (local revocations are still enforced)');
      } else if (name === 'store_recovered') {
        console.log('[auth] revocation store recovered');
      } else if (name === 'pending_flushed') {
        console.log('[auth] persisted ' + Number((detail && detail.count) || 0) +
          ' queued revocation record(s) after the outage');
      } else if (name === 'pending_dropped') {
        console.warn('[auth] revocation retry queue is full; the oldest unpersisted revocation was dropped ' +
          '(it is still enforced on this instance)');
      }
    }
  })
);

// Expired revocation rows are ignored by the lookup but were never deleted, so
// `revoked_tokens` could only grow. Prune them daily (the RPC already exists in
// migration 025 and is service-role only). Best effort: an environment without
// the function keeps working, with one warning instead of a repeated one.
const REVOKED_TOKEN_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
let revocationPruneWarned = false;

function pruneRevokedTokens() {
  Promise.resolve()
    .then(function () { return TokenRevocation.pruneExpired(sessionRevocationStore); })
    .then(function (result) {
      if (result && result.ok) {
        if (Number(result.deleted) > 0) {
          console.log('[auth] pruned ' + Number(result.deleted) + ' expired revocation record(s)');
        }
        return;
      }
      if (!revocationPruneWarned) {
        revocationPruneWarned = true;
        console.warn('[auth] revocation prune unavailable (' + ((result && result.reason) || 'error') +
          '); expired rows are ignored at lookup time but will not be deleted');
      }
    })
    .catch(function () { /* pruneExpired never rejects; guarded anyway */ });
}

// First pass shortly after boot (never blocking startup), then daily. unref()
// so the timer can never hold the process open.
setTimeout(pruneRevokedTokens, 60 * 1000).unref();
setInterval(pruneRevokedTokens, REVOKED_TOKEN_PRUNE_INTERVAL_MS).unref();

// Session TTL. Kept as the single source shared by every FULL token issuer
// (register/login/2FA); partial 2FA tokens stay short-lived below.
const SESSION_TTL = '7d';

/**
 * Sign a full session token. Every full token carries a unique `jti` so logout
 * can revoke that exact session server-side (see authMiddleware / logout).
 * Only full sessions get a jti; 2FA partial tokens are intentionally not
 * revocable because they are not authenticated sessions.
 */
function signSessionToken({ id, email, isAdmin }) {
  return jwt.sign(
    { id, email, isAdmin: !!isAdmin, jti: TokenRevocation.generateJti() },
    JWT_SECRET,
    { expiresIn: SESSION_TTL }
  );
}

async function authMiddleware(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  let decoded;
  try {
    decoded = jwt.verify(auth.slice(7), JWT_SECRET);
  } catch (e) { return res.status(401).json({ error: 'Invalid token' }); }
  // A 2FA partial token is only valid as input to /api/2fa/login-verify; it
  // must never be usable as a full authenticated session.
  if (decoded && decoded._2fa_pending) return res.status(401).json({ error: 'Invalid token' });
  // Server-side revocation: a token whose jti was revoked (logout) is rejected
  // even though its signature and exp are still valid.
  if (decoded && decoded.jti) {
    try {
      if (await TokenRevocation.isTokenRevoked(sessionRevocationStore, decoded.jti)) {
        return res.status(401).json({ error: 'Session revoked' });
      }
    } catch (e) {
      // The resilient store answers "allow" on its own when the database is
      // unreachable (local revocations are still enforced), so this path only
      // runs in the operator's opt-in strict mode
      // (AUTH_REVOCATION_REQUIRE_STORE=true). Answer 503 - retryable - and never
      // 401, which would make clients discard a perfectly valid token.
      if (e && e.code === 'REVOCATION_UNAVAILABLE') {
        res.set('Retry-After', '5');
        return res.status(503).json({ error: 'Session verification unavailable', retryable: true });
      }
      console.warn('[auth] revocation check failed:', (e && e.message) || 'unknown');
    }
  }
  req.user = decoded;
  next();
}

// ---------- ADMIN AUTHORIZATION ----------
// The JWT carries an `isAdmin` claim, and until this change adminMiddleware
// trusted it for the token's whole 7-day life. Two consequences: demoting an
// administrator did not take effect until they logged in again (their token was
// minted while they were an admin), and a stolen admin token could not be
// demoted at all - only revoked. Authorization is now re-checked against the
// database, so `users.is_admin` is the source of truth and a demotion applies
// within ADMIN_STATUS_TTL_MS.
//
// The claim is still required (cheap pre-check, and a token without it can never
// gain admin), but it is no longer sufficient. A failed lookup answers 503
// "retryable" rather than allowing the request: an unverifiable claim must not be
// treated as a valid one.
const ADMIN_STATUS_TTL_MS = 60 * 1000;
const ADMIN_STATUS_CACHE_MAX = 500;
const adminStatusCache = new Map(); // userId -> { isAdmin, at }

function cacheAdminStatus(userId, isAdmin) {
  adminStatusCache.set(String(userId), { isAdmin: isAdmin === true, at: Date.now() });
  if (adminStatusCache.size > ADMIN_STATUS_CACHE_MAX) {
    // Admins are a handful of rows; this only fires if something is wrong.
    const oldest = adminStatusCache.keys().next().value;
    adminStatusCache.delete(oldest);
  }
}

/**
 * Read the CURRENT administrative status of an account.
 *
 * @returns {Promise<{ok: boolean, isAdmin?: boolean}>} ok:false means "could not
 *          verify", which callers must treat as a refusal, never as a grant.
 */
async function loadAdminStatus(userId) {
  const key = String(userId);
  const cached = adminStatusCache.get(key);
  if (cached && (Date.now() - cached.at) < ADMIN_STATUS_TTL_MS) {
    return { ok: true, isAdmin: cached.isAdmin };
  }
  try {
    const query = supabaseAdmin.from('users').select('id, is_admin').eq('id', userId);
    const single = (query && typeof query.maybeSingle === 'function') ? query.maybeSingle() : query;
    const result = await single;
    if (!result || result.error) return { ok: false };
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!row) return { ok: true, isAdmin: false };
    const isAdmin = Number(row.is_admin) === 1 || row.is_admin === true;
    cacheAdminStatus(key, isAdmin);
    return { ok: true, isAdmin: isAdmin };
  } catch (e) {
    return { ok: false };
  }
}

async function adminMiddleware(req, res, next) {
  if (!req.user || !req.user.isAdmin) return res.status(403).json({ error: 'Admin required' });
  const status = await loadAdminStatus(req.user.id);
  if (!status.ok) {
    res.set('Retry-After', '5');
    return res.status(503).json({ error: 'Authorization check unavailable', retryable: true });
  }
  if (!status.isAdmin) {
    console.warn('[auth] admin claim rejected: the account is no longer an administrator');
    return res.status(403).json({ error: 'Admin required' });
  }
  return next();
}

// ---------- ROUTES ----------
app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

// Register
app.post('/api/auth/register', async (req, res) => {
  const { name, email, password, referralCode } = readJsonBody(req);
  if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
  if (password.length < 6) return res.status(400).json({ error: 'Password min 6 chars' });

  // ACCOUNT-CREATION RATE LIMIT. Counted per client IP and applied BEFORE any
  // database read, so registration cannot be used to hammer the users table.
  // The same answer is returned regardless of the submitted address.
  const registerLimit = authRateLimiter.checkRegister(getClientIp(req));
  if (!registerLimit.allowed) {
    return sendAuthRateLimited(res, registerLimit.retryAfter, REGISTER_RATE_LIMIT_MESSAGE);
  }

  if (await getUserByEmail(email)) return res.status(400).json({ error: 'Email already registered' });
  
  const hash = bcrypt.hashSync(password, 10);
  
  // Generate unique, cryptographically secure referral code
  const userReferralCode = await generateUniqueReferralCode();
  
  const { data: user, error } = await supabaseAdmin.from('users').insert({ 
    name, 
    email, 
    password_hash: hash, 
    referral_code: userReferralCode, 
    is_admin: 0 
  }).select('id, name, email, referral_code, is_admin').single();

  if (error) {
    // 23505 = the case-insensitive uniqueness index (migration 056) rejected a
    // second row for the same address, i.e. a concurrent registration the check
    // above could not see. Answer exactly like the duplicate check, not a 500.
    if (error.code === '23505') return res.status(400).json({ error: 'Email already registered' });
    throw error;
  }
  await getWallet(user.id);
  
  // Process referral if provided
  // Referral lifecycle: pending -> active (after first deposit)
  if (referralCode) {
    const normalizedRefCode = referralCode.trim().toUpperCase();
    
    // Validate referral code format
    if (!isValidReferralCodeFormat(normalizedRefCode)) {
      // Invalid format - silently ignore (don't reveal whether code exists)
      console.log('Invalid referral code format:', normalizedRefCode);
    } else if (normalizedRefCode === userReferralCode) {
      // Self-referral prevention
      console.log('Self-referral attempt blocked for user:', email);
    } else {
      // Look up the referrer (admin client: bypasses RLS, service-role read)
      const { data: referrer, error: referrerError } = await supabaseAdmin
        .from('users')
        .select('id, email')
        .eq('referral_code', normalizedRefCode)
        .single();

      if (referrerError) {
        // PGRST116 = no matching row (code not found); not a hard failure.
        // Multi-row (also surfaced as PGRST116 under .single()) is logged but non-fatal.
        if (referrerError.code !== 'PGRST116') {
          console.error('Referral referrer lookup error:', {
            code: referrerError.code,
            message: referrerError.message,
            details: referrerError.details,
            hint: referrerError.hint
          });
        }
      }

      if (referrer) {
        // Check for duplicate referral relationship (regardless of status)
        const { data: existingReferral, error: existingError } = await supabaseAdmin
          .from('referrals')
          .select('id, status')
          .eq('referrer_id', referrer.id)
          .eq('referred_id', user.id)
          .single();

        if (existingError && existingError.code !== 'PGRST116') {
          console.error('Referral duplicate-check error:', {
            code: existingError.code,
            message: existingError.message,
            details: existingError.details,
            hint: existingError.hint
          });
        }

        if (!existingReferral) {
          // Create PENDING referral relationship (no bonus yet)
          // Bonus will be awarded when referred user makes their first deposit
          const { error: insertError } = await supabaseAdmin.from('referrals').insert({
            referrer_id: referrer.id,
            referred_id: user.id,
            bonus_earned: 0,
            status: 'pending',
            qualified_at: null,
            qualification_type: null
          });

          if (insertError) {
            // Do NOT fail registration over an optional referral insert.
            // Log a safe diagnostic (Supabase error code/message/details/hint only;
            // never credentials, JWTs, service keys, or user secrets).
            console.error('Referral INSERT failed:', {
              code: insertError.code,
              message: insertError.message,
              details: insertError.details,
              hint: insertError.hint
            });
          } else {
            console.log(`Referral pending: ${referrer.email} -> ${email} (awaiting first deposit)`);
          }
        } else if (existingReferral.status === 'pending') {
          // Already has pending referral, no action needed
          console.log('Pending referral already exists');
        } else {
          // Already activated, ignore
          console.log('Referral already activated');
        }
      }
    }
  }
  
  const token = signSessionToken({ id: user.id, email: user.email, isAdmin: user.is_admin===1 });
  // The customer's promotional credit must be visible IMMEDIATELY after
  // registration, so the account payload carries the wallet and the server-derived
  // Live Mode label instead of leaving the dashboard blank until the first
  // /api/auth/me. READ-ONLY on the balance: getWallet() seeds the new wallet
  // exactly as it would on the next request (the single $50 promotional seed),
  // and nothing here credits a second time. A failure here must never fail a
  // registration the user has already completed - the client falls back to
  // /api/auth/me.
  let wallet = null;
  let liveMode = null;
  try {
    wallet = await getWallet(user.id);
    liveMode = await getLiveModeStatus(user.id, { wallet, hasConfirmedDeposit: false });
  } catch (e) {
    console.warn('[auth/register] account payload incomplete:', e && e.message ? e.message : e);
  }

  // The ONLY place the welcome notification is created: account creation, once.
  // The event key makes it idempotent, so a retried registration (or a second
  // call through the same user id) can never produce a second welcome. Login and
  // dashboard loads never emit it.
  await emitNotificationSafe(user.id, 'welcome', 'welcome', {});
  // Public registration always creates a PRODUCTION account. MARKETING_SANDBOX
  // accounts can only be created via POST /api/admin/sandbox/accounts (admin).
  res.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, referralCode: user.referral_code, isAdmin: user.is_admin===1, environment: ENV_PRODUCTION },
    wallet,
    liveMode
  });
});

// Login
// Legacy login entry point. Kept as an alias so older clients keep a working
// URL, but it now runs the SAME flow as /api/2fa/login-initiate: a password can
// never produce a full session token while a second factor is outstanding.
// (See loginInitiateHandler below; function declarations are hoisted.)
app.post('/api/auth/login', async (req, res) => {
  return loginInitiateHandler(req, res);
});

// Logout — server-side session revocation.
// Revokes the presented token's jti so a replayed copy is rejected by
// authMiddleware even though its signature/exp remain valid. The client clears
// its local token regardless; this endpoint makes that revocation effective
// server-side. Revocation itself is idempotent: re-revoking the same jti is a
// no-op (upsert ignoreDuplicates) and never errors. (A second HTTP call with an
// already-revoked token returns 401 from authMiddleware by design, not an
// error state.)
app.post('/api/auth/logout', authMiddleware, async (req, res) => {
  try {
    const result = await TokenRevocation.revokeToken(sessionRevocationStore, req.user);
    // `revoked:false` only for legacy tokens without a jti (unrevocable) or a
    // missing store; the session is still ended client-side. The resilient store
    // records the jti locally even when the durable write fails, so the token is
    // rejected on this instance immediately and persisted once the store is back.
    if (result.revoked && result.durable === false) {
      console.warn('[auth/logout] revocation is not durable yet; it is enforced locally and queued for retry');
    }
    res.json({ success: true, revoked: result.revoked });
  } catch (err) {
    console.error('[auth/logout] (revocation store) ', err.message);
    res.status(500).json({ error: 'Logout failed' });
  }
});

// ---------- FORGOT PASSWORD ----------
/**
 * POST /api/auth/forgot-password
 * Request a password reset token
 * 
 * Security: 
 * - Rate limited to prevent abuse (5 requests/IP/15min, 3 requests/email/hour)
 * - Does NOT reveal whether an account exists with that email
 *   to prevent email enumeration attacks.
 */
app.post('/api/auth/forgot-password', async (req, res) => {
  const { email } = (req.body && typeof req.body === 'object') ? req.body : {};
  
  // Client IP for rate limiting and security auditing: the address the server
  // trusts (never a raw client-supplied header). See services/ClientIp.js.
  const clientIP = getClientIp(req);
  
  // Validate email format
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Valid email address is required' });
  }
  
  // Normalize email for consistent rate limiting
  const normalizedEmail = email.toLowerCase().trim();
  
  // Check rate limit BEFORE any database operations
  const rateLimitResult = checkForgotPasswordRateLimit(clientIP, normalizedEmail);
  
  if (!rateLimitResult.allowed) {
    // Log rate limit hit for monitoring (but don't reveal which limit was hit)
    console.log(`⚠️ Rate limit exceeded for IP: ${clientIP}, Email: ${normalizedEmail}`);
    
    // Return generic message - don't reveal which limit was hit
    // This prevents attackers from knowing if they've hit the IP or email limit
    return res.status(429).json({
      success: false,
      message: 'Too many password reset attempts. Please try again later.'
    });
  }
  
  // One uniform answer, sent BEFORE any address-dependent work. The lookup,
  // token write and email below are detached, so neither the body nor the
  // response time can reveal whether the address exists (the timing gap used to
  // be the enumeration signal even though the body was already uniform).
  res.json({
    success: true,
    message: 'If an account with that email exists, we have sent a password reset link.'
  });

  setImmediate(function () {
    // Failures are logged inside; the trailing catch is belt-and-braces so this
    // can never surface as an unhandled rejection either.
    processPasswordResetRequest(email, clientIP).catch(function () { /* logged inside */ });
  });
});

/**
 * Account-side work for a password-reset request.
 *
 * Runs DETACHED from the response on purpose: doing it inline made an existing
 * address measurably slower than an unknown one (database writes plus the mail
 * provider call), which is an account-enumeration side channel.
 *
 * Swallows every error after logging it: the caller has already answered, and
 * the client must not be able to distinguish outcomes.
 */
async function processPasswordResetRequest(typedEmail, clientIP) {
  try {
    // Case-insensitive: the address IS the identity (migration 056). The token row
    // is written against the account's STORED address, so the link works whichever
    // capitalisation the customer typed in the request form.
    const user = await getUserByEmail(typedEmail);
    if (!user) return;
    const normalizedEmail = user.email;

    // Generate a cryptographically secure token
    const resetToken = generateResetToken();
    const tokenHash = hashToken(resetToken);
    const expiresAt = new Date(Date.now() + RESET_TOKEN_EXPIRY).toISOString();

    // Invalidate any existing reset tokens for this email (use admin client for RLS)
    await supabaseAdmin
      .from('password_reset_tokens')
      .update({ used: true })
      .eq('email', normalizedEmail)
      .eq('used', false);

    // Store the hashed token with expiration and IP for auditing (use admin client for RLS)
    const { error: insertError } = await supabaseAdmin
      .from('password_reset_tokens')
      .insert({
        email: normalizedEmail,
        token_hash: tokenHash,
        expires_at: expiresAt,
        used: false,
        ip_address: clientIP
      });

    if (insertError) {
      console.error('Failed to insert reset token:', insertError);
      return;
    }

    await sendResetEmail(normalizedEmail, resetToken);
  } catch (e) {
    console.error('Forgot password error:', e && e.message);
  }
}

/**
 * POST /api/auth/reset-password
 * Reset password using a valid token
 */
app.post('/api/auth/reset-password', async (req, res) => {
  const { email, token, newPassword } = (req.body && typeof req.body === 'object') ? req.body : {};
  
  // Validate all required fields
  if (!email || !token || !newPassword) {
    return res.status(400).json({ 
      error: 'Email, token, and new password are required' 
    });
  }
  
  // Validate password strength
  if (newPassword.length < 6) {
    return res.status(400).json({ 
      error: 'Password must be at least 6 characters' 
    });
  }
  
  try {
    // Hash the provided token to compare with stored hash
    const tokenHash = hashToken(token);
    
    // Find the reset token record (case-insensitive address, exact token hash).
    const resetRecord = await findResetTokenRecord(email, tokenHash);

    if (!resetRecord) {
      return res.status(400).json({ 
        error: 'Invalid or expired reset token. Please request a new password reset.' 
      });
    }
    
    // Check if token is expired
    const expiresAt = new Date(resetRecord.expires_at);
    if (expiresAt < new Date()) {
      return res.status(400).json({ 
        error: 'This reset link has expired. Please request a new password reset.' 
      });
    }
    
    // Get the user to update password
    const user = await getUserByEmail(email);
    if (!user) {
      return res.status(400).json({ 
        error: 'Invalid reset token. Please request a new password reset.' 
      });
    }
    
    // Hash the new password
    const newPasswordHash = bcrypt.hashSync(newPassword, 10);
    
    // Update the user's password
    const { error: updateError } = await supabaseAdmin
      .from('users')
      .update({ password_hash: newPasswordHash })
      .eq('id', user.id);
    
    if (updateError) {
      console.error('Failed to update password:', updateError);
      return res.status(500).json({ 
        error: 'Failed to update password. Please try again.' 
      });
    }
    
    // Mark the token as used (single use) (use admin client for RLS)
    await supabaseAdmin
      .from('password_reset_tokens')
      .update({ used: true })
      .eq('id', resetRecord.id);
    
    console.log(`✅ Password reset successful for user: ${email}`);
    
    res.json({ 
      success: true, 
      message: 'Your password has been reset successfully. You can now login with your new password.' 
    });
    
  } catch (e) {
    console.error('Reset password error:', e.message);
    res.status(500).json({ 
      error: 'An error occurred while resetting your password. Please try again.' 
    });
  }
});

/**
 * GET /api/auth/verify-reset-token
 * Verify if a reset token is valid (for frontend validation)
 */
app.get('/api/auth/verify-reset-token', async (req, res) => {
  const { email, token } = req.query;
  
  if (!email || !token) {
    return res.status(400).json({ 
      valid: false, 
      error: 'Email and token are required' 
    });
  }
  
  try {
    const tokenHash = hashToken(token);
    
    // The address is matched case-insensitively; the TOKEN HASH is the secret and
    // is still compared exactly.
    const resetRecord = await findResetTokenRecord(email, tokenHash);

    if (!resetRecord) {
      return res.json({ 
        valid: false, 
        error: 'Invalid reset token' 
      });
    }
    
    // Check expiration
    const expiresAt = new Date(resetRecord.expires_at);
    if (expiresAt < new Date()) {
      return res.json({ 
        valid: false, 
        error: 'This reset link has expired' 
      });
    }
    
    res.json({ valid: true });
    
  } catch (e) {
    console.error('Verify token error:', e.message);
    res.json({ 
      valid: false, 
      error: 'An error occurred' 
    });
  }
});

// ---------- SECURE EMAIL CHANGE (Phase 8B) ----------
// SECURITY MODEL:
//  - Identity comes ONLY from the authenticated JWT (req.user.id). A client
//    can NEVER supply another user's id to change that user's email (no IDOR).
//  - The user's existing internal id is NEVER changed; only users.email is.
//  - users.email is NOT updated until the verification code for the NEW email
//    is successfully verified. Until then the OLD email keeps working for login.
//  - The verification code is cryptographically random, time-limited
//    (EMAIL_CHANGE_CONFIG.codeExpiryMs), single-use (used=true on success),
//    and stored ONLY as a SHA256 hash (never plaintext, never returned, never
//    logged). The plaintext is sent only to the NEW email via Resend.
//  - A new request replaces any prior pending request for the same user.
//  - Per-user rate limiting / cooldown on requests, and per-request attempt
//    throttling on verification, prevent brute force / abuse.
//  - Financial/KYC/trading/payment/subscription/2FA/referral systems are not
//    touched — only users.email + the email_change_requests table are involved.
const EMAIL_CHANGE_CONFIG = {
  codeLength: 6,
  codeExpiryMs: 10 * 60 * 1000,     // 10 minutes
  resendCooldownMs: 60 * 1000,     // 60s between request attempts per user
  maxVerifyAttempts: 5             // per pending request
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmailFormat(email) {
  return typeof email === 'string' && EMAIL_RE.test(email.trim());
}

/**
 * Domains that can never receive mail (RFC 2606 / RFC 6761 reserved names).
 *
 * Only the SANDBOX path consults this, because a sandbox account is the only
 * account created with a placeholder address. Production keeps its existing
 * behaviour untouched (see the email-change guard).
 */
const RESERVED_EMAIL_DOMAINS = ['.invalid', '.test', '.localhost', 'example.com', 'example.net', 'example.org'];

function isUndeliverableEmailDomain(email) {
  const value = String(email == null ? '' : email).trim().toLowerCase();
  const at = value.lastIndexOf('@');
  if (at < 1 || at === value.length - 1) return true;
  const domain = value.slice(at + 1);
  return RESERVED_EMAIL_DOMAINS.some(function (entry) {
    if (entry.charAt(0) === '.') return domain === entry.slice(1) || domain.endsWith(entry);
    return domain === entry;
  });
}

function hashEmailChangeCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

// Cryptographically secure 6-digit code (same algorithm as Email2FAService).
function generateEmailChangeCode() {
  const randomBytes = crypto.randomBytes(EMAIL_CHANGE_CONFIG.codeLength);
  let code = '';
  for (let i = 0; i < EMAIL_CHANGE_CONFIG.codeLength; i++) {
    code += randomBytes[i] % 10;
  }
  return code;
}

// Send the email-change verification code to the NEW email. The plaintext code
// is NEVER logged (even in dev mode) and NEVER returned to the caller.
async function sendEmailChangeCodeEmail(newEmail, code) {
  const resend = getResendClient();
  if (resend) {
    try {
      await resend.emails.send({
        from: EMAIL_CONFIG.from,
        to: newEmail,
        subject: 'Confirm your new email - ' + BRAND.name,
        html: generateEmailChangeTemplate(code)
      });
    } catch (e) {
      // Log only that sending failed (no code, no credentials).
      console.error('[EMAIL CHANGE] Failed to send verification email:', e?.message || 'unknown error');
    }
    return;
  }
  // Dev mode (no API key): a code was "sent" but the plaintext is never logged
  // to satisfy the no-code-disclosure requirement (unlike the 2FA dev log).
  console.log('[EMAIL CHANGE] Verification email queued (dev mode, no API key). Code intentionally not logged.');
}

function generateEmailChangeTemplate(code) {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Confirm your new email - ${BRAND.name}</title>
</head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;background-color:#f4f4f5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;padding:40px 20px;">
    <tr><td style="background:linear-gradient(135deg,#101A26 0%,#1B2A3A 100%);border-radius:16px 16px 0 0;padding:40px 30px;text-align:center;">
      <h1 style="margin:0;color:#5EA0FF;font-size:28px;font-weight:700;">${BRAND.name}</h1>
      <p style="margin:8px 0 0;color:#A9B7C7;font-size:14px;">Multi-Asset Arbitrage Platform</p>
    </td></tr>
    <tr><td style="background-color:#ffffff;padding:40px 30px;">
      <h2 style="margin:0 0 20px;color:#1f2937;font-size:24px;">Confirm Your New Email</h2>
      <p style="margin:0 0 20px;color:#4b5563;font-size:16px;line-height:1.6;">You requested an email change for your ${BRAND.name} account. Use the verification code below to confirm your new email address. This code expires in 10 minutes.</p>
      <div style="text-align:center;margin:30px 0;">
        <div style="display:inline-block;background:#101A26;color:#5EA0FF;font-size:32px;font-weight:700;letter-spacing:8px;padding:16px 32px;border-radius:8px;">${code}</div>
      </div>
      <p style="margin:20px 0 0;color:#6b7280;font-size:14px;line-height:1.6;">If you did not request this change, you can safely ignore this email. Your account email will not change until you complete verification.</p>
    </td></tr>
    <tr><td style="background-color:#f9fafb;padding:24px 30px;border-radius:0 0 16px 16px;text-align:center;">
      <p style="margin:0;color:#9ca3af;font-size:12px;">&copy; ${BRAND.name}. All rights reserved.</p>
    </td></tr>
  </table>
</body>
</html>`;
}

// POST /api/auth/email-change/request
// Body: { newEmail }. Identity from JWT (req.user.id). Sends a verification
// code to the NEW email. Does NOT change users.email. Never returns the code.
app.post('/api/auth/email-change/request', authMiddleware, async (req, res) => {
  const userId = req.user.id;
  const newEmail = (req.body && req.body.newEmail) ? String(req.body.newEmail).trim().toLowerCase() : '';

  if (!isValidEmailFormat(newEmail)) {
    return res.status(400).json({ error: 'Invalid email address' });
  }

  // The new email must differ from the current one.
  const currentUser = await getUser(userId);
  if (!currentUser) return res.status(404).json({ error: 'User not found' });
  if (newEmail === String(currentUser.email).toLowerCase()) {
    return res.status(400).json({ error: 'New email must be different from your current email' });
  }

  // SANDBOX ONLY. A sandbox account is created with a placeholder address
  // (…@sandbox.arbitrix.invalid) that cannot receive mail. Moving it to another
  // undeliverable domain would answer "code sent" while making verification
  // impossible, so the request is refused before a code is generated. Production
  // accounts are deliberately unaffected: their behaviour is byte-for-byte what
  // it was.
  if (currentUser.environment === ENV_MARKETING_SANDBOX && isUndeliverableEmailDomain(newEmail)) {
    return res.status(400).json({
      error: 'Enter an email address that can receive mail',
      code: 'undeliverable_email'
    });
  }

  // Per-user request cooldown (rate limiting). Fail closed on DB error for this
  // auth-critical path.
  const cooldownSince = new Date(Date.now() - EMAIL_CHANGE_CONFIG.resendCooldownMs).toISOString();
  const { data: recent, error: rlError } = await supabaseAdmin
    .from('email_change_requests')
    .select('created_at')
    .eq('user_id', userId)
    .gte('created_at', cooldownSince)
    .order('created_at', { ascending: false })
    .limit(1);
  if (rlError) {
    console.error('[EMAIL CHANGE] Rate-limit check failed:', rlError.code, rlError.message);
    return res.status(500).json({ error: 'Could not process request' });
  }
  if (recent && recent.length > 0) {
    const elapsed = Date.now() - new Date(recent[0].created_at).getTime();
    const remainingMs = EMAIL_CHANGE_CONFIG.resendCooldownMs - elapsed;
    if (remainingMs > 0) {
      return res.status(429).json({ error: 'Too many requests. Please wait before requesting another email change.', retryAfterSeconds: Math.ceil(remainingMs / 1000) });
    }
  }

  // Ensure the new email is not already associated with ANOTHER account.
  // Enumeration note: this rejects with a clear message when the email is taken,
  // matching the existing registration behavior (`Email already registered`).
  // We do not reveal WHICH account owns it, only that the email is unavailable.
  const existing = await getUserByEmail(newEmail);
  if (existing && String(existing.id) !== String(userId)) {
    return res.status(409).json({ error: 'This email is already associated with another account' });
  }

  // Replace any prior pending (unused) request for this user so only one
  // pending verification is active at a time.
  const { error: invErr } = await supabaseAdmin
    .from('email_change_requests')
    .delete()
    .eq('user_id', userId)
    .eq('used', false);
  if (invErr) {
    console.error('[EMAIL CHANGE] Could not invalidate prior pending request:', invErr.code, invErr.message);
    return res.status(500).json({ error: 'Could not process request' });
  }

  // Generate, hash, and store a single-use, time-limited verification code.
  const code = generateEmailChangeCode();
  const codeHash = hashEmailChangeCode(code);
  const expiresAt = new Date(Date.now() + EMAIL_CHANGE_CONFIG.codeExpiryMs).toISOString();
  const clientIP = getClientIp(req);

  const { error: insertErr } = await supabaseAdmin.from('email_change_requests').insert({
    user_id: userId,
    new_email: newEmail,
    code_hash: codeHash,
    expires_at: expiresAt,
    used: false,
    attempts: 0,
    ip_address: clientIP,
    user_agent: req.headers['user-agent'] || null
  });
  if (insertErr) {
    console.error('[EMAIL CHANGE] Insert failed:', insertErr.code, insertErr.message);
    return res.status(500).json({ error: 'Could not process request' });
  }

  // Send the code to the NEW email only. Never return/log the code.
  await sendEmailChangeCodeEmail(newEmail, code);

  return res.json({ message: 'A verification code has been sent to your new email address.' });
});

// GET /api/auth/email-change/status
// Returns whether a pending (unused, unexpired) request exists for the user, so
// the UI can reflect the pending-verification state. Never reveals the code.
app.get('/api/auth/email-change/status', authMiddleware, async (req, res) => {
  const userId = req.user.id;
  const { data, error } = await supabaseAdmin
    .from('email_change_requests')
    .select('new_email, expires_at, attempts')
    .eq('user_id', userId)
    .eq('used', false)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) return res.status(500).json({ error: 'Could not check status' });
  if (!data || data.length === 0) return res.json({ pending: false });
  const row = data[0];
  const expired = new Date(row.expires_at).getTime() <= Date.now();
  if (expired) return res.json({ pending: false });
  return res.json({ pending: true, newEmail: row.new_email, expiresAt: row.expires_at });
});

// POST /api/auth/email-change/verify
// Body: { code }. Identity from JWT. On success updates users.email only
// (never the id). Single-use, time-limited. Never returns the code.
app.post('/api/auth/email-change/verify', authMiddleware, async (req, res) => {
  const userId = req.user.id;
  const code = req.body && req.body.code ? String(req.body.code).trim() : '';
  if (!code) return res.status(400).json({ error: 'Verification code is required' });

  // Find the user's most recent pending request.
  const { data: rows, error } = await supabaseAdmin
    .from('email_change_requests')
    .select('id, new_email, code_hash, expires_at, used, attempts')
    .eq('user_id', userId)
    .eq('used', false)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) return res.status(500).json({ error: 'Could not verify' });
  if (!rows || rows.length === 0) {
    return res.status(400).json({ error: 'No pending email change request. Please request a new code.' });
  }

  const request = rows[0];

  // Expired -> invalidate and reject.
  if (new Date(request.expires_at).getTime() <= Date.now()) {
    await supabaseAdmin.from('email_change_requests').update({ used: true, used_at: new Date().toISOString() }).eq('id', request.id);
    return res.status(400).json({ error: 'Verification code has expired. Please request a new code.' });
  }

  // Constant-time compare of the hashed code.
  const providedHash = hashEmailChangeCode(code);
  let match = false;
  try {
    const a = Buffer.from(providedHash, 'hex');
    const b = Buffer.from(request.code_hash, 'hex');
    if (a.length === b.length) match = crypto.timingSafeEqual(a, b);
  } catch (e) {
    match = false;
  }

  if (!match) {
    const newAttempts = (request.attempts || 0) + 1;
    if (newAttempts >= EMAIL_CHANGE_CONFIG.maxVerifyAttempts) {
      // Too many failed attempts -> invalidate the pending request.
      await supabaseAdmin.from('email_change_requests').update({ used: true, attempts: newAttempts, used_at: new Date().toISOString() }).eq('id', request.id);
      return res.status(429).json({ error: 'Too many failed attempts. Please request a new code.' });
    }
    await supabaseAdmin.from('email_change_requests').update({ attempts: newAttempts }).eq('id', request.id);
    return res.status(400).json({ error: 'Invalid verification code' });
  }

  // Code is correct. Mark single-use BEFORE mutating the user, so a replay
  // can never update the email twice.
  const { error: useErr } = await supabaseAdmin.from('email_change_requests').update({ used: true, used_at: new Date().toISOString() }).eq('id', request.id);
  if (useErr) return res.status(500).json({ error: 'Could not complete verification' });

  // Re-check uniqueness at verify time (race guard): if another account took
  // the email between request and verify, do NOT change anything.
  const existing = await getUserByEmail(request.new_email);
  if (existing && String(existing.id) !== String(userId)) {
    return res.status(409).json({ error: 'This email is already associated with another account' });
  }

  // Update ONLY users.email; the id (and everything else) is untouched.
  const { data: updatedUser, error: updErr } = await supabaseAdmin
    .from('users')
    .update({ email: request.new_email })
    .eq('id', userId)
    .select('id, name, email, referral_code, is_admin, created_at')
    .single();
  if (updErr) {
    // 23505 = the case-insensitive uniqueness index (migration 056) saw another
    // account take this address after the re-check above (a race). Same answer as
    // the explicit conflict, not a 500.
    if (updErr.code === '23505') {
      return res.status(409).json({ error: 'This email is already associated with another account' });
    }
    console.error('[EMAIL CHANGE] users.email update failed:', updErr.code, updErr.message);
    return res.status(500).json({ error: 'Could not update email' });
  }

  return res.json({ success: true, message: 'Email updated successfully', user: updatedUser });
});

/**
 * PUT /api/user/language  { language: 'vi' | null }
 *
 * Stores the signed-in customer's language preference so it can follow them to
 * another device. Identity is the JWT (req.user.id); only the authenticated
 * user's own row is ever written, and only that one column.
 *
 * Degrades gracefully: without migration 062 the column does not exist, which
 * answers 503 `language-preference-unavailable` instead of failing the request
 * silently - the browser keeps its local choice either way.
 */
app.put('/api/user/language', authMiddleware, async (req, res) => {
  const raw = readJsonBody(req) || {};
  const requested = raw.language === undefined ? undefined : raw.language;
  let value = null;
  if (requested !== null && requested !== undefined && requested !== '') {
    value = normalizeUiLanguage(requested);
    if (!value) return res.status(400).json({ success: false, error: 'Unsupported language' });
  }
  const { error } = await supabaseAdmin
    .from('users')
    .update({ preferred_language: value })
    .eq('id', req.user.id);
  if (error) {
    const missing = error.code === '42703' || error.code === 'PGRST204' || /preferred_language/.test(error.message || '');
    console.log('[language] preference write failed:', missing ? 'column-missing (migration 062)' : error.message);
    return res.status(missing ? 503 : 500).json({
      success: false,
      error: missing ? 'language-preference-unavailable' : 'language-preference-write-failed'
    });
  }
  return res.json({ success: true, language: value });
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX accounts read from the sandbox tables only; the wallet
  // shape matches the production wallet so the frontend renders identically.
  if (await isMarketingSandboxUser(req.user.id)) {
    const [user, wallet] = await Promise.all([
      getUser(req.user.id),
      getSandboxWallet(req.user.id),
    ]);
    const [funded, todayPnl, hasTraded] = await Promise.all([
      hasSandboxConfirmedDeposit(user.id).catch(() => false),
      getSandboxTodayRealizedPnl(user.id).catch(() => 0),
      hasSandboxTradingActivity(user.id).catch(() => false),
    ]);
    return res.json({
      user,
      wallet,
      hasRealDeposit: !!funded,
      // The sandbox mirrors production here too: the same flag decides, so the
      // support launcher on a demo account is the same 56px green messenger the
      // customer sees. Hard-coding false made the sandbox render the retired
      // legacy launcher (a headset) and the dashboards visibly diverged.
      nativeSupport: nativeSupportEnabled,
      // Sandbox equivalent of the production flag, so the shared dashboard code
      // reads one field in both environments.
      hasTradingActivity: !!hasTraded,
      todayRealizedPnl: Number(todayPnl) || 0,
      environment: ENV_MARKETING_SANDBOX,
      // Single runtime source of the platform minimum deposit (see
      // resolvePlatformMinDeposit). Display only: the sandbox deposit routes
      // enforce the same value server-side.
      minDeposit: PLATFORM_MIN_DEPOSIT,
      introDay: wallet.intro_day,
      badgeHidden: wallet.badge_hidden,
      // MARKETING_SANDBOX has NO MTA: 0 means "no minimum trading amount", so
      // no gate is ever applied (the sandbox bot-start route has no gate at
      // all). Nothing is silently substituted for the MTA.
      mta: 0,
      // MARKETING_SANDBOX has NO promotional-credit trading cap: the sandbox
      // reports zero/never-locked so the production-only $30 rule can never be
      // surfaced for a sandbox account. It is also never classified as a
      // promotional-credit user (and never "unknown" — it is definitively exempt).
      promoCreditFunded: false,
      promoClassificationUnknown: false,
      promoRealizedProfit: 0,
      promoLimitReached: false,
      // Language preference is per ACCOUNT (not per device), so it follows a
      // signed-in customer. Display only: it changes copy, never access.
      preferredLanguage: await getPreferredLanguage(user.id, user).catch(() => null),
      // MARKETING_SANDBOX never needs a Payhip activation: the accounts are
      // simulated and must stay demonstrable without a purchase.
      activationRequired: false,
      liveActivated: true,
      activationReason: 'sandbox',
      activationPurchasable: false,
      // Simulated account: nothing is promotional credit, and Live Mode is a
      // demo of the customer experience - never gated, never real.
      liveMode: buildLiveModeStatus({
        activation: { activated: true, reason: 'sandbox', activationRequired: false, exempt: true },
        liveBalance: wallet ? wallet.live_balance : 0,
        hasConfirmedDeposit: !!funded,
        promoFunding: false
      }),
    });
  }
  // getUser and getWallet are independent (both keyed by the same user id),
  // so run them concurrently to cut this endpoint's latency by one DB round trip.
  const [user, wallet] = await Promise.all([
    getUser(req.user.id),
    getWallet(req.user.id),
  ]);
  // Authoritative signals computed from server state (not localStorage):
  //  - hasRealDeposit: at least one confirmed deposit -> funds the LIVE wallet
  //    and is used to initialize the dashboard in LIVE mode for funded accounts.
  //  - todayRealizedPnl: signed sum of trades persisted via record_trade_safe()
  //    for the current UTC day. Authoritative source for "Today's P&L" so the
  //    figure can never show a profit that was not recorded server-side.
  //  - hasTradingActivity: at least one 'Trade Executed' ledger row, i.e. the
  //    SAME test /api/withdraw/request applies. Without it the dashboard only
  //    knew about trades from the current browser session.
  const [funded, todayPnl, hasTraded] = await Promise.all([
    hasConfirmedDeposit(user.id).catch(() => false),
    getTodayRealizedPnl(user.id).catch(() => 0),
    hasTradingActivity(user.id).catch(() => false),
  ]);
  // Promotional-credit trading cap (production-only): classify by the
  // AUTHORITATIVE source of funds. Only a user whose non-deposited Live capital
  // IS the $50 promotional credit is capped — deposited users and referral-
  // funded users (who converted referral earnings into Live balance) are not,
  // so the extra ledger read is skipped for them. A null result means the
  // classification could not be determined: it is reported explicitly (never as
  // a definitive boolean) and the cap is not applied (fail open).
  const promoFunding = await isPromoCreditFunded(user.id, !!funded);
  const promoCreditFunded = promoFunding === true;
  const promoClassificationUnknown = promoFunding === null;
  const promoProfit = promoCreditFunded ? await getPromoRealizedProfit(user.id).catch(() => 0) : 0;
  // Live Mode eligibility (activation AND qualifying deposit), resolved once for
  // this response. Inert (always eligible) unless the operator turns the
  // activation requirement on; the deposit half is still reported for display.
  const _liveEligibility = await getLiveModeEligibility(user.id).catch(() => ({
    eligible: false,
    activationRequired: PAYHIP_CONFIG.activationRequired,
    activated: false,
    reason: 'activation-unavailable',
    exempt: false,
    retryable: true,
    depositRequired: true,
    depositSatisfied: false,
    depositTotal: null,
    minDeposit: PLATFORM_MIN_DEPOSIT
  }));
  // M3: the purchase button is only offered when a configured product is
  // actually ON SALE (payhip_products.is_active). Read once here so the
  // dashboard and /api/live/activation can never disagree; an unreadable
  // catalogue fails closed (no offer) rather than advertising a product whose
  // availability we cannot confirm.
  const _purchaseOnSale = PAYHIP_CONFIG.usable
    ? await payhipEntitlements.productsOnSale()
        .then((r) => r && r.onSale === true)
        .catch(() => false)
    : false;
  const _liveActivation = {
    activated: _liveEligibility.activated,
    reason: _liveEligibility.reason,
    activationRequired: _liveEligibility.activationRequired,
    exempt: _liveEligibility.exempt,
    retryable: _liveEligibility.retryable
  };
  // Read-only Live Mode display state, derived from the values above so this
  // adds no queries to the login path. The gates themselves are unchanged.
  const _liveMode = await getLiveModeStatus(user.id, {
    eligibility: _liveEligibility,
    wallet,
    hasConfirmedDeposit: !!funded,
    promoFunding
  });
  // Journey reminders are evaluated here because this endpoint is the one place
  // that already loads the authoritative account state. Every write is keyed and
  // idempotent (once ever, or once per UTC day for the reminder), so a dashboard
  // load can never duplicate an event; nothing is emitted for an account with a
  // confirmed deposit or a deposit awaiting confirmation.
  await evaluateJourneyNotifications(user, {
    hasConfirmedDeposit: !!funded,
    hasTradingActivity: !!hasTraded,
    promoCreditFunded,
  });

  res.json({
    user,
    wallet,
    hasRealDeposit: !!funded,
    // In-app support messenger availability (feature flag). Display only: the
    // routes themselves re-check the flag on every request.
    nativeSupport: nativeSupportEnabled,
    // Authoritative completed-trade flag (same definition as the withdrawal
    // gate). Display/sync only: it unlocks nothing, it only stops the UI from
    // telling a returning trader to complete a trade they already completed.
    hasTradingActivity: !!hasTraded,
    // Authoritative Live Mode label + promotional-credit amount for the
    // dashboard. Display only: nothing here can unlock trading or credit money.
    liveMode: _liveMode,
    todayRealizedPnl: Number(todayPnl) || 0,
    // Live Mode eligibility (server-authoritative; the frontend never infers it
    // from localStorage). activationRequired is false unless the operator enables
    // the requirement. Live Mode needs BOTH halves, so the deposit facts are
    // reported separately: a customer must be told which step is missing.
    activationRequired: _liveActivation.activationRequired === true,
    liveActivated: _liveActivation.activated === true,
    activationReason: _liveActivation.reason,
    liveEligible: _liveEligibility.eligible === true,
    liveDepositRequired: _liveEligibility.depositRequired === true,
    liveDepositSatisfied: _liveEligibility.depositSatisfied === true,
    liveDepositTotal: _liveEligibility.depositTotal,
    liveMinDeposit: _liveEligibility.minDeposit,
    activationPurchasable: !!(PAYHIP_CONFIG.usable && PAYHIP_CONFIG.storeUrl && _purchaseOnSale),
    activationStoreUrl: PAYHIP_CONFIG.usable ? (PAYHIP_CONFIG.storeUrl || '') : '',
    // The notification reminder state is NOT part of this payload (nothing to
    // learn from it on the client). It is evaluated just before responding.
    environment: ENV_PRODUCTION,
    // Single runtime source of the platform minimum deposit. The frontend adopts
    // this into APP.MIN_DEPOSIT so the deposit validation, the min-amount notice
    // and the onboarding copy can never disagree with the server's enforcement
    // (see resolvePlatformMinDeposit at the top of this file).
    minDeposit: PLATFORM_MIN_DEPOSIT,
    // Account-level language preference (null when never chosen). A manual
    // choice on the device always wins; the frontend only applies this when the
    // visitor has not chosen one themselves.
    preferredLanguage: await getPreferredLanguage(user.id, user).catch(() => null),
    // Server-authoritative promotional-credit cap state (frontend mirrors it
    // for display only; enforcement is server-side in /api/trade + /api/bot/start).
    promoCreditFunded,
    // True when the conversion state could not be read (structured log emitted).
    // The frontend MUST NOT present this as definitively promotional-credit.
    promoClassificationUnknown,
    promoRealizedProfit: Number(promoProfit) || 0,
    promoLimitReached: isPromoProfitCapReached(promoCreditFunded, promoProfit),
  });
});

// ---------- Marketing conversion claims (read-only, no PII) ----------
// One-shot Meta conversion event claim (currently only LiveAccountActivated).
// AUTHORITATIVE ONCE-PER-USER GUARD: a user+event can hold exactly ONE row
// in meta_event_claims. The first authenticated caller to reach here AFTER a
// server-confirmed deposit exists claims the event; every later call (page reload,
// log back in, new device, retry, localStorage cleared) collides with the
// UNIQUE(event_name, user_id) constraint (Postgres raises 23505, treated as
// a no-op claimed =>false).
//
// SECURITY (mirrors the deposit/trade model):
//   - authMiddleware: identity from the verified JWT (req.user.id), never
//     from the client body. There is NO request body at all.
//   - MARKETING_SANDBOX accounts are short-circuited before any DB write — their
//     demos never pollute real advertising measurement (claimed =>false).
//   - hasConfirmedDeposit is the funding gate (same authoritative source as
//     /api/auth/me hasRealDeposit): first confirmed real deposit. The $50
//     promo live_balance seed does NOT count, and no client-supplied
//     balance/deposit/amount/userId is ever trusted.
//   - The response leaks NO PII / amounts / balances — only a boolean claim
//     result (an event-name enum may be echoed back).
app.get('/api/tracking/claim-live-activated', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    if (await isMarketingSandboxUser(userId)) {
      return res.json({ claimed: false, event: 'LiveAccountActivated' });
    }
    if (!(await hasConfirmedDeposit(userId))) {
      // Not yet funded: nothing to claim. The event may only fire on the
      // server-confirmed first real deposit.

      return res.json({ claimed: false, event: 'LiveAccountActivated' });
    }
    const { data, error } = await supabaseAdmin
      .from('meta_event_claims')
      .insert({ event_name: 'LiveAccountActivated', user_id: userId, environment: ENV_PRODUCTION })
      .select('id');
    if (error) {
      // Unique violation = already claimed once (durable once-guard). Treat as
      // a no-op claim result (never a 500; no partial state involved).
      if (error.code === '23505') {
        return res.json({ claimed: false, event: 'LiveAccountActivated' });
      }
      throw error;
    }
    res.json({ claimed: !!data && data.length > 0, event: 'LiveAccountActivated' });
  } catch (err) {
    console.error('[GET /api/tracking/claim-live-activated]', err);
    res.status(500).json({ error: 'Server error claiming conversion event' });
  }
});

// ---------- Deposit ----------
/**
 * POST /api/deposit/request - RETIRED (security fix C1).
 *
 * WHAT IT USED TO DO: insert a `pending` row into `deposits` from a
 * CLIENT-supplied `amount` against a SHARED static receive address (the same
 * address for every user and every invoice), then return the invoice id. Two
 * properties made that dangerous: the amount was whatever the caller asked for,
 * and a shared address cannot attribute an on-chain payment to a customer, so
 * the row could never carry real payment evidence. The customer-facing status
 * endpoint then credited such a row after 15 seconds of elapsed time alone, so
 * any authenticated user could mint an arbitrary balance for free.
 *
 * WHAT IT DOES NOW: nothing financial, and no row is written. It is kept
 * (authenticated, explicit 410 Gone + machine-readable code) so an old client
 * receives a precise answer instead of a silent 404. Deposits are created and
 * credited only by the provider flow:
 *   POST /api/payment/create-invoice -> provider invoice (per-invoice address)
 *   -> verified provider webhook -> credit_payment_safe().
 * The MARKETING_SANDBOX branch stays first and is unchanged: sandbox deposits
 * are simulated and never touch production money.
 */
app.post('/api/deposit/request', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated deposit only (no real invoice/address write).
  if (await sandboxHandled(req, res, handleSandboxDepositRequest)) return;
  return res.status(410).json({
    success: false,
    code: 'LEGACY_DEPOSIT_RETIRED',
    error: 'This deposit method has been retired. Please create your deposit from the Deposit dialog, which uses a payment provider and verifies the payment before your balance is credited.',
    useEndpoint: '/api/payment/create-invoice'
  });
});

/**
 * GET /api/deposit/status/:invoiceId - READ-ONLY (security fix C1).
 *
 * WHAT IT USED TO DO: once the row was 15 seconds old it called
 * confirmLegacyDeposit(), which credits the wallet and writes the ledger row,
 * and then ran referral qualification off that unaudited credit. Elapsed time
 * is not payment evidence, so combined with the (now retired) request route
 * this endpoint was a self-service money printer: create a deposit, wait, poll,
 * get credited.
 *
 * WHAT IT DOES NOW: reports the stored state and never writes money. Nothing
 * reachable from here can credit a wallet. A legacy row can only be credited by
 * an administrator who has verified the payment, through
 * PUT /api/admin/deposits/:id/confirm or
 * POST /api/admin/payments/:invoiceId/confirm - both behind adminMiddleware and
 * both going through the atomic, idempotent confirm_legacy_deposit_safe() RPC.
 *
 * The response stays shape-compatible (`status`, `newBalance`, `creditedAmount`,
 * `network`, `referralActivated`) and now derives credit from the DB credit
 * marker instead of the status string: a bare `status='confirmed'` without
 * `credited=true` (pre-migration-041 rows) reports creditedAmount 0, which is
 * the fail-closed reading. `verified` / `requiresVerification` let a client tell
 * "waiting for verification" apart from "credited".
 */
app.get('/api/deposit/status/:invoiceId', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: reads/confirms simulated deposits only.
  if (await sandboxHandled(req, res, handleSandboxDepositStatus)) return;
  const { invoiceId } = req.params;
  // Ownership is part of the lookup: another user's invoice is indistinguishable
  // from a missing one (404), so this can never read or affect someone else's row.
  const { data: deposit, error } = await supabaseAdmin.from('deposits').select('*').eq('invoice_id', invoiceId).eq('user_id', req.user.id).single();
  if (error || !deposit) return res.status(404).json({ error: 'Invoice not found' });
  const elapsed = Date.now() - new Date(deposit.created_at).getTime();

  // The only state transition left here is the non-financial expiry of an unpaid
  // invoice. No credit, no referral, no wallet write.
  if (elapsed > 3600000 && deposit.status === 'pending') {
    await supabaseAdmin.from('deposits').update({ status: 'expired' }).eq('id', deposit.id);
    deposit.status = 'expired';
  }

  // Credit is proven by the marker the atomic credit writes - never by the
  // status string alone and never by anything the client sent.
  const isCredited = deposit.credited === true && deposit.status === 'confirmed';
  const wallet = await getWallet(req.user.id);
  res.json({
    status: deposit.status,
    newBalance: wallet.live_balance,
    creditedAmount: isCredited ? deposit.amount : 0,
    network: deposit.network,
    referralActivated: null,
    verified: isCredited,
    credited: isCredited,
    requiresVerification: deposit.status === 'pending'
  });
});

// ---------- NEW PAYMENT SERVICE ENDPOINTS ----------

// Rate limiting for payment endpoints (simple in-memory implementation)
// In production, use Redis for distributed rate limiting
const paymentRateLimitStore = new Map();
const PAYMENT_RATE_LIMIT = {
  maxRequests: 10,      // Max 10 requests
  windowMs: 60 * 1000  // Per minute
};

function checkPaymentRateLimit(ip) {
  const now = Date.now();
  let record = paymentRateLimitStore.get(ip);
  
  if (!record || now - record.windowStart > PAYMENT_RATE_LIMIT.windowMs) {
    record = { count: 0, windowStart: now };
    paymentRateLimitStore.set(ip, record);
  }
  
  record.count++;
  
  if (record.count > PAYMENT_RATE_LIMIT.maxRequests) {
    const retryAfter = Math.ceil((PAYMENT_RATE_LIMIT.windowMs - (now - record.windowStart)) / 1000);
    return { allowed: false, retryAfter };
  }
  
  return { allowed: true, remaining: PAYMENT_RATE_LIMIT.maxRequests - record.count };
}

/**
 * Create a new payment invoice using PaymentService
 * SECURITY: Rate limited, authenticated, input validated
 */
app.post('/api/payment/create-invoice', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated invoice only - never reaches PaymentService /
  // any payment provider (nowpayments/paymento/q8qpay).
  if (await sandboxHandled(req, res, handleSandboxInvoiceCreate)) return;
  // Rate limiting
  const ip = req.ip || req.connection.remoteAddress;
  const rateLimit = checkPaymentRateLimit(ip);
  
  if (!rateLimit.allowed) {
    return res.status(429).json({ 
      success: false, 
      error: 'Too many requests',
      retryAfter: rateLimit.retryAfter
    });
  }
  
  try {
    // SECURITY: Strict input validation
    const { amount, currency, network } = req.body;
    // Platform minimum deposit (single source of truth). This is the
    // deposit floor — it is NOT the $50 promotional credit.
    const MIN_DEPOSIT_AMOUNT = PLATFORM_MIN_DEPOSIT;
    
    if (!amount || typeof amount !== 'number' || !isFinite(amount) || amount < MIN_DEPOSIT_AMOUNT) {
      return res.status(400).json({
        success: false,
        error: `Invalid amount: minimum deposit is $${MIN_DEPOSIT_AMOUNT}`,
        code: PAYMENT_ERROR_CODES.INVALID_AMOUNT,
        retryable: true
      });
    }
    
    // Sanitize and validate currency/network
    const sanitizedCurrency = String(currency || 'USDT').toUpperCase().trim();
    const sanitizedNetwork = String(network || 'TRC20').toUpperCase().trim();
    
    if (!['USDT', 'BTC', 'ETH'].includes(sanitizedCurrency)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Unsupported currency', 
        code: PAYMENT_ERROR_CODES.INVALID_CURRENCY,
        retryable: false
      });
    }
    
    if (!['TRC20', 'ERC20', 'BEP20', 'BTC', 'ETH'].includes(sanitizedNetwork)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Unsupported network', 
        code: PAYMENT_ERROR_CODES.INVALID_NETWORK,
        retryable: false
      });
    }
    
    const userId = req.user.id;
    const ipAddress = req.ip || req.connection.remoteAddress;

    const invoice = await paymentService.createInvoice({
      userId,
      amount,
      currency: sanitizedCurrency,
      network: sanitizedNetwork,
      ipAddress
    });

    // Build response based on provider type
    const invoiceResponse = {
      id: invoice.id,
      amountUsd: invoice.amountUsd,
      currency: invoice.currency,
      network: invoice.network,
      expiresAt: invoice.expiresAt,
      status: invoice.status
    };

    // Add provider-specific fields
    if (invoice.provider === 'paymento') {
      // Paymento: Return gateway URL for redirection
      invoiceResponse.provider = 'paymento';
      invoiceResponse.gatewayUrl = invoice.gatewayUrl;
      invoiceResponse.token = invoice.token;
      invoiceResponse.redirectToGateway = true;
    } else if (invoice.provider === 'q8qpay') {
      // Q8QPay: white-label. Return the TRC20 payout address + exact amount.
      // The frontend renders its own UI (QR, copy, countdown). No redirect.
      invoiceResponse.provider = 'q8qpay';
      invoiceResponse.address = invoice.address;             // customer TRC20 destination
      invoiceResponse.payoutAddress = invoice.payoutAddress;
      invoiceResponse.amountCrypto = invoice.amountCrypto;
      invoiceResponse.amountUsdtExact = invoice.amountUsdtExact;
      invoiceResponse.networkLabel = invoice.networkLabel || 'Tron (TRC20)';
      invoiceResponse.qrCodeUrl = invoice.qrCodeUrl;
      invoiceResponse.qrData = invoice.qrData;
      invoiceResponse.providerInvoiceId = invoice.providerInvoiceId;
      invoiceResponse.redirectToGateway = false;
    } else {
      // NOWPayments: Return wallet address
      invoiceResponse.address = invoice.address;
      invoiceResponse.amountCrypto = invoice.amountCrypto;
      invoiceResponse.qrCodeUrl = invoice.qrCodeUrl;
    }

    // SECURITY: Don't expose internal IDs to client
    res.json({
      success: true,
      invoice: invoiceResponse
    });
  } catch (error) {
    // 400 is reserved for the customer's own input (checked above). A provider
    // refusal is 502, an unreachable/rate-limited/unauthorised provider is 503 and
    // our own unexpected failure is 500, so the UI stops calling every failure a
    // bad amount. The provider's own text never leaves the server.
    const mapped = paymentErrorHttpResponse(error);
    console.error('[API] Create invoice error:', JSON.stringify({
      code: mapped.body.code,
      status: mapped.status,
      providerStatus: error && error.providerStatus ? error.providerStatus : null,
      detail: error && error.message ? String(error.message).slice(0, 300) : null
    }));
    if (mapped.status === 503 && mapped.body.retryable) {
      res.set('Retry-After', '30');
    }
    res.status(mapped.status).json(mapped.body);
  }
});

/**
 * Get payment invoice status using PaymentService
 * SECURITY: User can only access their own invoices
 */
app.get('/api/payment/invoice/:invoiceId', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated invoice status only.
  if (await sandboxHandled(req, res, handleSandboxInvoiceGet)) return;
  try {
    // SECURITY: Validate invoice ID format
    const { invoiceId } = req.params;
    if (!invoiceId || typeof invoiceId !== 'string' || invoiceId.length > 100) {
      return res.status(400).json({ 
        success: false, 
        error: 'Invalid invoice ID' 
      });
    }
    
    const userId = req.user.id;

    const status = await paymentService.getInvoiceStatus(invoiceId, userId);

    res.json({
      success: true,
      invoice: status
    });
  } catch (error) {
    console.error('[API] Get invoice status error:', error.message);
    res.status(404).json({ 
      success: false, 
      error: 'Invoice not found' 
    });
  }
});

/**
 * Cancel a pending invoice
 */
app.post('/api/payment/cancel/:invoiceId', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: cancels a simulated invoice only.
  if (await sandboxHandled(req, res, handleSandboxInvoiceCancel)) return;
  try {
    const { invoiceId } = req.params;
    const userId = req.user.id;

    const result = await paymentService.cancelInvoice(invoiceId, userId);

    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    console.error('[API] Cancel invoice error:', error);
    res.status(400).json({ 
      success: false, 
      error: error.message || 'Failed to cancel invoice' 
    });
  }
});

/**
 * Get supported payment currencies/networks
 */
app.get('/api/payment/supported-currencies', async (req, res) => {
  try {
    const currencies = await paymentService.getSupportedCurrencies();

    res.json({
      success: true,
      currencies
    });
  } catch (error) {
    console.error('[API] Get supported currencies error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to get supported currencies' 
    });
  }
});

/**
 * Manual payment check (fallback)
 */
app.post('/api/payment/check/:invoiceId', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: advances/reads the simulated invoice only.
  if (await sandboxHandled(req, res, async (req2, res2) => {
    const deposit = await advanceSandboxDeposit(req2.user.id, req2.params.invoiceId);
    if (!deposit) return res2.status(404).json({ success: false, error: 'Invoice not found' });
    res2.json({ success: true, status: deposit.status, invoice: { id: deposit.invoice_id, status: deposit.status, amount_usd: Number(deposit.amount) } });
  })) return;
  try {
    const { invoiceId } = req.params;
    const userId = req.user.id;

    // Load the caller's OWN invoice. The owner filter is the authorization: a
    // customer can never check (or settle) somebody else's payment.
    const { data: ownInvoice, error: ownError } = await supabaseAdmin
      .from('payment_invoices')
      .select('*')
      .eq('invoice_id', invoiceId)
      .eq('user_id', userId)
      .single();

    if (ownError || !ownInvoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    if (ownInvoice.provider !== 'q8qpay') {
      // Unchanged for every other provider (historical behaviour).
      const result = await paymentService.checkAndConfirmPayment(invoiceId, userId);
      return res.json({ success: true, ...result });
    }

    // q8qpay: this is a REAL check, not the historical stub. It asks the provider
    // (authenticated GET /invoices/:id) for the invoice's own status and, when the
    // provider confirms it, runs the SAME settlement pipeline the webhook uses -
    // so a customer whose webhook was lost can be credited here, exactly once,
    // through credit_payment_safe. Being confirmed by the provider is independent
    // verification, so this is not an unverified automatic credit.
    const ip = req.ip || req.connection.remoteAddress;
    const limited = checkPaymentRateLimit(ip);
    if (!limited.allowed) {
      return res.status(429).json({ success: false, error: 'Too many requests', retryAfter: limited.retryAfter });
    }

    const settlement = await q8qpaySettlement.settle({
      invoice: ownInvoice,
      providerInvoiceId: ownInvoice.provider_invoice_ref || null,
      // No signature on this path, so no webhook hash may be trusted: the provider's
      // own record is the only source.
      webhookTxHash: null,
      webhookAttested: false,
      source: 'manual-check'
    });

    const outcome = settlement.outcome || Q8QPAY_OUTCOMES.CREDIT_FAILED;
    const details = settlement.details || {};

    // Durable trace of self-serve recoveries, same shape as the webhook record.
    // No signature exists on this path, so signature_hash stays NULL.
    await recordQ8qpayWebhookEvent({
      payload: { source: 'manual-check', invoice_reference: invoiceId, invoice_id: ownInvoice.provider_invoice_ref || null },
      signature: null,
      sourceIp: ip,
      relatedInvoiceId: ownInvoice.id,
      outcome,
      details: { ...details, invoiceId, userId }
    });

    const pendingReply = { status: 'pending', credited: false, message: 'Payment not yet detected' };
    const USER_REPLY = {
      credited: { status: 'confirmed', credited: true },
      already_credited: { status: 'confirmed', credited: true, alreadyProcessed: true },
      duplicate: { status: 'confirmed', credited: true, alreadyProcessed: true },
      provider_not_confirmed: pendingReply,
      missing_tx_hash: pendingReply,
      verify_failed: pendingReply,
      credit_failed: pendingReply
    };
    // A confirmed payment we cannot automatically tie to this invoice is reported
    // as under review (which is true - a durable record exists), never as failed.
    const reply = USER_REPLY[outcome.code] || {
      status: 'under_review',
      credited: false,
      message: 'Your payment is being reviewed by our support team'
    };

    return res.json({
      success: true,
      ...reply,
      newBalance: details.newBalance,
      isFirstDeposit: details.isFirstDeposit
    });
  } catch (error) {
    console.error('[API] Check payment error:', error);
    res.status(400).json({
      success: false,
      error: error.message || 'Failed to check payment'
    });
  }
});

/**
 * Get user's payment history
 */
app.get('/api/payment/history', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: reads simulated deposit history only.
  if (await sandboxHandled(req, res, handleSandboxPaymentHistory)) return;
  try {
    const userId = req.user.id;
    const { limit = 50, offset = 0 } = req.query;

    const { data: invoices, error } = await supabaseAdmin
      .from('payment_invoices')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);

    if (error) throw error;

    res.json({
      success: true,
      invoices
    });
  } catch (error) {
    console.error('[API] Get payment history error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to get payment history' 
    });
  }
});

/**
 * Deposit funding options for the authenticated customer.
 *
 * Returns the three funding paths the Deposit page renders:
 *   - card    : DISABLED unless an approved provider is configured (see
 *               services/CardPayments.js). Never contains a key or a URL.
 *   - partners: ACTIVE + VERIFIED human partners only, that also declare at
 *               least one service (direct_sale / guided_assistance) and an
 *               honest coverage (worldwide or an explicit country list).
 *   - crypto  : the existing deposit flow (USDT / TRC20), unchanged.
 *
 * READ-ONLY: creates no invoice, credits nothing and never contacts a provider.
 * A missing/unauthorised directory table degrades to an empty list so the
 * deposit page keeps working before migration 045 is applied.
 */
app.get('/api/deposit/options', authMiddleware, async (req, res) => {
  const cardConfig = resolveCardPaymentConfig();
  let partners = [];
  let partnersAvailable = true;
  try {
    const { data, error } = await supabaseAdmin
      .from('deposit_partners')
      .select('id, display_name, telegram_username, services, serves_worldwide, countries, payment_methods, is_active, is_verified, display_order')
      .eq('is_active', true)
      .eq('is_verified', true)
      .order('display_order', { ascending: true });
    if (error) throw error;
    partners = depositPartners.toPublicPartnerList(data || []);
  } catch (error) {
    // Directory not migrated yet (or unreadable): keep the other options.
    partnersAvailable = false;
    console.warn('[deposit/options] partner directory unavailable:', error.message);
  }

  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    // Card-to-crypto purchasing is POSTPONED. The field is kept so an approved
    // integration can be switched on server-side later, but the customer UI no
    // longer renders a card route at all, so this value can never advertise a
    // feature that is not available.
    card: {
      enabled: cardConfig.enabled,
      provider: cardConfig.provider,
      asset: cardConfig.asset,
      network: cardConfig.network,
      reason: cardConfig.reason
    },
    partners,
    partnersAvailable,
    crypto: {
      enabled: true,
      asset: 'USDT',
      network: 'TRC20',
      minDeposit: PLATFORM_MIN_DEPOSIT
    }
  });
});

// ---------- ADMIN: DEPOSIT PARTNER DIRECTORY ----------
// Every route below is authMiddleware + adminMiddleware. Authorization is
// enforced HERE (server-side); the admin UI merely reflects it. The database
// additionally denies anon/authenticated entirely (migration 045).

/**
 * Normalize an admin payload into a partial partner row.
 * @param {object} body
 * @param {boolean} partial - true for PUT (only supplied fields are updated)
 * @returns {{ok: boolean, values: object, errors: string[]}}
 */
function buildDepositPartnerPayload(body, partial) {
  const source = body && typeof body === 'object' ? body : {};
  const values = {};
  const errors = [];
  const has = (key) => Object.prototype.hasOwnProperty.call(source, key);

  if (!partial || has('displayName')) {
    const name = depositPartners.sanitizeDisplayName(source.displayName);
    if (!name.ok) errors.push('display_name');
    else values.display_name = name.value;
  }

  if (!partial || has('telegramUsername')) {
    const handle = depositPartners.normalizeTelegramUsername(source.telegramUsername);
    if (!handle.ok) errors.push('telegram_username');
    else values.telegram_username = handle.username;
  }

  if (has('services') || !partial) {
    // A partner must declare what they actually do. An unknown value is an
    // error, never a silent drop: the customer card can only describe known
    // capabilities.
    const services = depositPartners.sanitizeServices(source.services);
    if (!services.ok) errors.push('services');
    else if (services.services.length === 0) errors.push('services-required');
    else values.services = services.services;
  }

  if (has('servesWorldwide')) values.serves_worldwide = source.servesWorldwide === true;

  if (has('countries')) {
    const list = depositPartners.sanitizeList(source.countries);
    if (!list.ok) errors.push('countries');
    else values.countries = list.items;
  }

  if (has('paymentMethods')) {
    const list = depositPartners.sanitizeList(source.paymentMethods);
    if (!list.ok) errors.push('payment_methods');
    else values.payment_methods = list.items;
  }

  if (has('displayOrder')) values.display_order = depositPartners.parseDisplayOrder(source.displayOrder);
  if (has('isActive')) values.is_active = source.isActive === true;
  if (has('isVerified')) values.is_verified = source.isVerified === true;

  if (partial && Object.keys(values).length === 0) errors.push('no-fields');

  return { ok: errors.length === 0, values, errors };
}

app.get('/api/admin/deposit-partners', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('deposit_partners')
      .select('*')
      .order('display_order', { ascending: true })
      .order('display_name', { ascending: true });
    if (error) throw error;
    // The customer-visibility badge is computed HERE, with the same helper the
    // public listing uses, so the admin view can never contradict the server.
    const partners = (data || []).map((row) => Object.assign({}, row, {
      visibleToCustomers: depositPartners.isCustomerVisible(row)
    }));
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, partners });
  } catch (error) {
    // Almost always: migration 045 not applied in this environment.
    console.error('[admin/deposit-partners] read failed:', error.message);
    res.status(503).json({
      success: false,
      error: 'Partner directory unavailable',
      migrationRequired: '045_deposit_partners.sql'
    });
  }
});

app.post('/api/admin/deposit-partners', authMiddleware, adminMiddleware, async (req, res) => {
  const payload = buildDepositPartnerPayload(req.body, false);
  if (!payload.ok) {
    return res.status(400).json({ success: false, error: 'Invalid partner details', fields: payload.errors });
  }
  // A new partner is never customer-visible until an administrator explicitly
  // activates AND verifies it.
  const row = Object.assign({
    countries: [],
    serves_worldwide: false,
    payment_methods: [],
    is_active: false,
    is_verified: false,
    display_order: 100,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  }, payload.values);
  try {
    const { data, error } = await supabaseAdmin
      .from('deposit_partners')
      .insert(row)
      .select('*')
      .single();
    if (error) throw error;
    res.status(201).json({ success: true, partner: data });
  } catch (error) {
    const duplicate = error && (error.code === '23505' || /duplicate key/i.test(error.message || ''));
    console.error('[admin/deposit-partners] create failed:', error.message);
    res.status(duplicate ? 409 : 503).json({
      success: false,
      error: duplicate ? 'That Telegram username is already listed' : 'Partner directory unavailable'
    });
  }
});

app.put('/api/admin/deposit-partners/:id', authMiddleware, adminMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ success: false, error: 'Invalid partner id' });
  }
  const payload = buildDepositPartnerPayload(req.body, true);
  if (!payload.ok) {
    return res.status(400).json({ success: false, error: 'Invalid partner details', fields: payload.errors });
  }
  try {
    const { data, error } = await supabaseAdmin
      .from('deposit_partners')
      .update(Object.assign({ updated_at: new Date().toISOString() }, payload.values))
      .eq('id', id)
      .select('*')
      .single();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, error: 'Partner not found' });
    res.json({ success: true, partner: data });
  } catch (error) {
    const missing = error && (error.code === 'PGRST116' || /no rows/i.test(error.message || ''));
    const duplicate = error && (error.code === '23505' || /duplicate key/i.test(error.message || ''));
    console.error('[admin/deposit-partners] update failed:', error.message);
    res.status(missing ? 404 : (duplicate ? 409 : 503)).json({
      success: false,
      error: missing ? 'Partner not found'
        : (duplicate ? 'That Telegram username is already listed' : 'Partner directory unavailable')
    });
  }
});

app.delete('/api/admin/deposit-partners/:id', authMiddleware, adminMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ success: false, error: 'Invalid partner id' });
  }
  try {
    const { error } = await supabaseAdmin.from('deposit_partners').delete().eq('id', id);
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    console.error('[admin/deposit-partners] delete failed:', error.message);
    res.status(503).json({ success: false, error: 'Partner directory unavailable' });
  }
});

/**
 * Get payment service health status
 */
app.get('/api/payment/health', async (req, res) => {
  try {
    const providerHealth = await paymentService.getActiveProvider().healthCheck();
    
    res.json({
      success: true,
      provider: providerHealth,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'Payment service unhealthy',
      details: error.message
    });
  }
});

// ---------- WEBHOOK ENDPOINTS ----------

/**
 * Uniform webhook failure semantics.
 *
 * BEFORE: every failure path answered 200 (either `success:false` or
 * `{ error: 'Processing error' }`). Providers only retry on a non-2xx
 * response, so a transient database failure - or a genuine Paymento IPN
 * rejected because the generic handler read the wrong signature header - was
 * acknowledged for good and the deposit was never credited nor retried.
 *
 * AFTER:
 *   401  missing / invalid signature (security outcome, not a transient fault)
 *   400  malformed payload (a retry would fail identically)
 *   404  unknown provider (nothing will ever consume it)
 *   500  processing / database failure (the provider SHOULD retry)
 *
 * The body never echoes internal error text; the detail stays in the server
 * log. Replay protection is unchanged and remains the DATABASE idempotency in
 * each provider's credit path, which is what makes retries safe.
 */
function webhookFailureResponse(res, error, provider) {
  const message = String((error && error.message) || error || '');
  if (/invalid webhook signature|missing signature|invalid signature/i.test(message)) {
    console.error(`[Webhook] ${provider}: signature rejected`);
    return res.status(401).json({ ok: false, error: 'invalid_signature' });
  }
  if (/^Unknown provider/.test(message)) {
    console.error(`[Webhook] ${provider}: no such provider`);
    return res.status(404).json({ ok: false, error: 'unknown_provider' });
  }
  if (error && error.name === 'SyntaxError') {
    console.error(`[Webhook] ${provider}: malformed payload`);
    return res.status(400).json({ ok: false, error: 'malformed_payload' });
  }
  console.error(`[Webhook] ${provider}: processing failure:`, message);
  return res.status(500).json({ ok: false, error: 'processing_error' });
}

/** Parse a raw webhook body, reporting an absent/malformed payload as a 400. */
function parseWebhookBody(rawBody) {
  if (Buffer.isBuffer(rawBody)) return JSON.parse(rawBody.toString('utf8'));
  if (typeof rawBody === 'string') return JSON.parse(rawBody);
  if (rawBody && typeof rawBody === 'object') return rawBody;
  throw new SyntaxError('Empty webhook body');
}

/**
 * NOWPayments Webhook Handler
 * Handles payment confirmations and status updates
 * 
 * Security features:
 * - Signature verification (HMAC-SHA256)
 * - Idempotency via unique key tracking
 * - Replay attack protection
 * - Input validation
 */
app.post('/api/webhook/nowpayments', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = req.headers['x-signature'];
    const payload = parseWebhookBody(req.body);
    
    console.log('[Webhook] NOWPayments received:', JSON.stringify(payload).substring(0, 200));

    // Process webhook through PaymentService
    const result = await paymentService.processWebhook(
      payload, 
      signature, 
      'nowpayments'
    );

    // Log the webhook source IP
    const sourceIp = req.ip || req.connection.remoteAddress;
    console.log(`[Webhook] Source IP: ${sourceIp}`);

    res.json({
      success: true,
      message: 'Webhook processed',
      result
    });
  } catch (error) {
    return webhookFailureResponse(res, error, 'nowpayments');
  }
});

/**
 * Generic webhook endpoint for future providers
 *
 * NOTE: Dedicated routes for 'q8qpay' are registered below and MUST take
 * precedence (q8qpay uses a different signature header + dedicated verification).
 * We call next() for q8qpay so it falls through to its dedicated handler.
 * Paymento and other providers continue to be handled here (unchanged).
 */
app.post('/api/webhook/:provider', express.raw({ type: 'application/json' }), async (req, res, next) => {
  const { provider } = req.params;
  try {
    // Providers that own a DEDICATED handler below must reach it instead of
    // being consumed here. This route is registered first, so without next() it
    // shadows them - which is what silently broke Paymento: it reads
    // X-HMAC-SHA256-SIGNATURE, while this handler only looked at x-signature /
    // x-signature-256, so every genuine IPN failed verification and was
    // acknowledged with 200.
    //   q8qpay    -> X-Webhook-Signature      (dedicated route, rawBody)
    //   paymento  -> X-HMAC-SHA256-SIGNATURE  (dedicated route, rawBody)
    if (provider === 'q8qpay' || provider === 'paymento') return next();

    const signature = req.headers['x-signature'] || req.headers['x-signature-256'];
    const payload = parseWebhookBody(req.body);

    const result = await paymentService.processWebhook(payload, signature, provider);

    res.json({ success: true, message: 'Webhook processed', result });
  } catch (error) {
    // 401 invalid signature | 404 unknown provider | 400 malformed payload |
    // 500 transient failure (so a real provider retries instead of the failure
    // being acknowledged and the deposit silently dropped).
    return webhookFailureResponse(res, error, provider);
  }
});

// ============================================
// PAYMENTO WEBHOOK ENDPOINTS
// ============================================

/**
 * Paymento IPN (Instant Payment Notification) Webhook Endpoint
 * 
 * SECURITY REQUIREMENTS:
 * 1. Verify HMAC-SHA256 signature from X-HMAC-SHA256-SIGNATURE header
 * 2. Verify payment with Paymento Verify API before crediting
 * 3. Only credit on status 7 (Paid) - never on status 3 (WaitingToConfirm)
 * 4. Prevent duplicate credits using idempotency checks
 * 5. Return 200 to acknowledge receipt (prevents retries)
 */
app.post('/api/webhook/paymento', express.raw({ type: 'application/json' }), async (req, res) => {
  const sourceIp = req.ip || req.connection.remoteAddress;
  console.log(`[Paymento Webhook] Received from IP: ${sourceIp}`);

  try {
    // Get raw body for HMAC verification
    const rawBody = req.body;
    const signature = req.headers['x-hmac-sha256-signature'];

    if (!signature) {
      console.error('[Paymento Webhook] CRITICAL: Missing HMAC signature header');
      return res.status(401).json({ error: 'Missing signature' });
    }

    // Verify HMAC signature using raw body bytes
    const isValidSignature = await paymentoProvider.verifyWebhook(rawBody, signature);
    
    if (!isValidSignature) {
      console.error('[Paymento Webhook] CRITICAL: Invalid HMAC signature - possible spoofed callback!');
      console.error('[Paymento Webhook] Received signature:', signature);
      return res.status(401).json({ error: 'Invalid signature' });
    }

    console.log('[Paymento Webhook] HMAC signature verified');

    // Parse payload AFTER verification
    const payload = JSON.parse(rawBody);
    console.log('[Paymento Webhook] Payload:', JSON.stringify(payload));

    // Parse payment data
    const paymentData = paymentoProvider.parsePaymentData(payload);
    const { token, orderId, status, statusCode, providerPaymentId } = paymentData;

    console.log(`[Paymento Webhook] Token: ${token?.substring(0, 8) || 'N/A'}..., Order: ${orderId}, Status: ${statusCode} (${status})`);

    // Find the invoice in our database
    const { data: invoice, error: invoiceError } = await supabaseAdmin
      .from('payment_invoices')
      .select('*')
      .eq('invoice_id', orderId)
      .single();

    if (invoiceError || !invoice) {
      console.error(`[Paymento Webhook] Invoice not found: ${orderId}`);
      // Return 200 to prevent retries for unknown invoices
      return res.status(200).json({ error: 'Invoice not found' });
    }

    // Check if already credited (idempotency)
    if (invoice.credited) {
      console.log(`[Paymento Webhook] Invoice ${orderId} already credited, skipping`);
      return res.status(200).json({ success: true, message: 'Already processed' });
    }

    // Check if status is Paid (7) - this is the ONLY status we credit on
    if (statusCode !== PAYMENTO_STATUS.PAID) {
      console.log(`[Paymento Webhook] Invoice ${orderId} not in Paid status (${statusCode}), updating status only`);

      // Update status but don't credit
      await supabaseAdmin
        .from('payment_invoices')
        .update({
          status: status,
          provider_status_code: statusCode,
          provider_payment_id: providerPaymentId,
          updated_at: new Date().toISOString()
        })
        .eq('id', invoice.id);

      return res.status(200).json({ success: true, message: `Status updated to ${status}` });
    }

    // CRITICAL: Verify with Paymento API before crediting
    console.log(`[Paymento Webhook] Verifying payment with Paymento API...`);
    const verifyResult = await paymentoProvider.getInvoiceStatus(token);

    if (!verifyResult.success) {
      console.error(`[Paymento Webhook] Payment verification failed for ${orderId}`);
      return res.status(200).json({ error: 'Verification failed' });
    }

    // Double-check verified status is Paid (7)
    if (verifyResult.statusCode !== PAYMENTO_STATUS.PAID) {
      console.error(`[Paymento Webhook] Verified status is ${verifyResult.statusCode}, not Paid (7)`);
      return res.status(200).json({ error: 'Verification mismatch' });
    }

    console.log(`[Paymento Webhook] Payment verified! Crediting user ${invoice.user_id}...`);

    // Credit user balance using atomic function
    const creditResult = await supabaseAdmin.rpc('paymento_credit_user_safe', {
      p_invoice_id: invoice.id,
      p_user_id: invoice.user_id,
      p_amount_usd: invoice.amount_usd,
      p_provider_payment_id: providerPaymentId,
      p_provider_status_code: statusCode
    });

    if (creditResult.error) {
      console.error('[Paymento Webhook] Credit failed:', creditResult.error.message);
      return res.status(500).json({ ok: false, error: 'processing_error' });
    }

    const creditData = creditResult.data;

    if (creditData.duplicate) {
      console.log(`[Paymento Webhook] Duplicate payment detected for ${orderId}`);
      return res.status(200).json({ success: true, message: 'Duplicate payment' });
    }

    console.log(`[Paymento Webhook] SUCCESS! User ${invoice.user_id} credited $${invoice.amount_usd}`);
    console.log(`[Paymento Webhook] New balance: $${creditData.new_balance}, First deposit: ${creditData.is_first_deposit}`);

    res.status(200).json({
      success: true,
      message: 'Payment processed',
      credited: true,
      newBalance: creditData.new_balance,
      isFirstDeposit: creditData.is_first_deposit
    });

  } catch (error) {
    // 500 so Paymento retries a transient failure. The signature was already
    // verified above and the credit path is idempotent, so a retry can never
    // double-credit.
    return webhookFailureResponse(res, error, 'paymento');
  }
});

// ============================================
// Q8QPay WEBHOOK + STATUS ENDPOINTS
// ============================================

/**
 * Q8QPay Webhook Endpoint
 *
 * SECURITY REQUIREMENTS:
 * 1. Verify HMAC-SHA256 signature from X-Webhook-Signature header (raw body)
 * 2. Re-verify the invoice via GET /api/v1/invoices/:id before crediting
 * 3. Only credit on status === 'confirmed' (never on pending/expired/cancelled)
 * 4. Validate invoice reference, asset (USDT_TRC20), exact amount, and tx hash
 * 5. Idempotent: the shared atomic credit_payment_safe() prevents double-credit
 * 6. Return 200 within 30s to acknowledge receipt (q8qpay retries on non-2xx)
 */
// Q8QPay settlement pipeline (single implementation, shared with the customer's
// manual "check my payment" action). See services/q8qpaySettlement.js.
const q8qpaySettlement = createQ8qpaySettlement({ db: supabaseAdmin, provider: q8qpayProvider });

/**
 * Durable record of every q8qpay delivery that got past signature verification.
 *
 * WHY: before this, the dedicated q8qpay route wrote NOTHING to the database on
 * any of its failure branches. A rejected-but-confirmed payment left no trace at
 * all - no row, no log the admin UI could read - so "the customer paid and was
 * never credited" could not be investigated after the fact. Every outcome now
 * lands in `webhook_logs`, which already exists, is already read by
 * /api/admin/payments/webhook-logs and is already surfaced by the admin
 * reconciliation view.
 *
 * SECURITY / SAFETY:
 *   - best-effort: a logging failure NEVER changes the webhook outcome and never
 *     throws (the payment decision has already been taken by then);
 *   - no secret is stored: only a SHA-256 of the signature header;
 *   - `payload` is the signed provider body (already in our DB by design);
 *   - `result` carries a machine-readable `outcome` + `needsReview` flag, so an
 *     operator can find "confirmed but not credited" without reading prose.
 *
 * @param {object} entry
 * @returns {Promise<number|null>} webhook_logs id, or null when it could not be written
 */
async function recordQ8qpayWebhookEvent(entry) {
  try {
    const {
      payload, signature, sourceIp, relatedInvoiceId,
      outcome, details
    } = entry;

    // Map the pipeline outcome onto the webhook_logs.status domain
    // (received | processing | processed | failed | duplicate).
    let status = 'failed';
    if (outcome.code === 'credited') status = 'processed';
    else if (outcome.code === 'already_credited' || outcome.code === 'duplicate') status = 'duplicate';
    else if (outcome.needsReview) status = 'failed';

    const signatureHash = signature
      ? crypto.createHash('sha256').update(String(signature)).digest('hex')
      : null;

    const reference = (details && details.invoiceId) || (payload && (payload.invoice_reference || payload.reference)) || null;
    const providerInvoiceId = (details && details.providerInvoiceId)
      || (payload && payload.invoice_id) || null;

    const result = {
      outcome: outcome.code,
      needsReview: outcome.needsReview === true,
      transient: outcome.transient === true,
      message: outcome.message,
      httpStatus: outcome.httpStatus,
      provider: 'q8qpay',
      reference,
      providerInvoiceId,
      // What we expected vs what the provider confirmed - the two numbers an
      // operator needs to adjudicate a mismatch without guessing.
      expectedAmountCrypto: details && details.storedAmountCrypto != null ? details.storedAmountCrypto : null,
      confirmedAmountCrypto: details && details.providerAmountUsdtExact != null ? details.providerAmountUsdtExact : null,
      providerPayoutAddress: details && details.providerPayoutAddress ? details.providerPayoutAddress : null,
      storedPayoutAddress: details && details.storedWalletAddress ? details.storedWalletAddress : null,
      providerTxHash: details && details.providerTxHash ? details.providerTxHash : null,
      // Which transaction the SIGNED webhook named, and which source the hash that
      // would be (or was) credited came from: 'provider' | 'webhook-attested' |
      // 'sandbox'. A reviewer must be able to see a disagreement, not just an outcome.
      webhookTxHash: details && details.webhookTxHash ? details.webhookTxHash : null,
      hashSource: details && details.hashSource ? details.hashSource : null,
      auditError: details && details.auditError ? details.auditError : null,
      providerStatus: details && details.providerStatus ? details.providerStatus : null,
      reason: details && details.reason ? details.reason : null,
      error: details && details.error ? details.error : null,
      userId: details && details.userId != null ? details.userId : null,
      source: details && details.source ? details.source : 'webhook'
    };

    const { data, error } = await supabaseAdmin
      .from('webhook_logs')
      .insert({
        provider: 'q8qpay',
        event_type: (payload && (payload.type || (payload.status ? `invoice.${payload.status}` : null))) || 'unknown',
        payload: payload || {},
        signature_hash: signatureHash,
        idempotency_key: providerInvoiceId
          ? `q8qpay:${providerInvoiceId}:${(payload && payload.status) || 'unknown'}:${(payload && (payload.tx_hash || payload.txHash)) || 'nohash'}`
          : null,
        status,
        received_at: new Date().toISOString(),
        processed_at: new Date().toISOString(),
        result,
        related_invoice_id: relatedInvoiceId || null,
        source_ip: sourceIp && sourceIp !== 'unknown' ? sourceIp : null
      })
      .select('id')
      .single();

    if (error) {
      console.error('[Q8QPay Webhook] Could not write the durable webhook record:', error.message || error);
      return null;
    }
    return data ? data.id : null;
  } catch (e) {
    console.error('[Q8QPay Webhook] Durable webhook record threw:', (e && e.message) || e);
    return null;
  }
}

/**
 * Q8QPay Webhook Handler
 *
 * SECURITY: HMAC-SHA256 signature over the body (raw bytes AND the provider's
 * documented canonical JSON form - see Q8QPayProvider.verifyWebhook), then an
 * authenticated re-verification of the invoice with q8qpay before anything is
 * credited. The webhook body only LOCATES the invoice; it never decides a credit.
 *
 * ACKNOWLEDGEMENT POLICY (why not every branch answers 200):
 *   200  the delivery is finished - credited, already credited, a status update,
 *        or a permanent mismatch that is now durably recorded for a human;
 *   401  missing/invalid signature (nothing is persisted: an unauthenticated
 *        caller must not be able to write rows into our database);
 *   400  unparsable body;
 *   500  a retry can still succeed (provider not yet confirmed, provider lookup
 *        failed, missing tx hash, the atomic credit failed).
 * A 2xx is only returned for a failure AFTER the durable record exists, so a
 * "successful" acknowledgement never means "we dropped it".
 */
app.post('/api/webhook/q8qpay', async (req, res) => {
  const sourceIp = req.ip || req.connection.remoteAddress || 'unknown';
  console.log(`[Q8QPay Webhook] Received from IP: ${sourceIp}`);

  try {
    // req.rawBody is captured by the global express.json() verify hook (raw bytes).
    // req.body is the parsed object.
    const rawBody = req.rawBody;
    const signature = req.headers['x-webhook-signature'];

    if (!signature) {
      console.error('[Q8QPay Webhook] CRITICAL: Missing X-Webhook-Signature header');
      return res.status(401).json({ error: 'Missing signature' });
    }

    // Verify HMAC-SHA256 over the raw body bytes and over the canonical JSON the
    // provider documents. An unauthenticated request is NOT persisted.
    const isValidSignature = await q8qpayProvider.verifyWebhook(rawBody, signature, req.body);
    if (!isValidSignature) {
      console.error('[Q8QPay Webhook] CRITICAL: Invalid HMAC signature - possible spoofed callback!');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    console.log('[Q8QPay Webhook] HMAC signature verified');

    const payload = req.body || parseWebhookBody(rawBody);
    console.log('[Q8QPay Webhook] Payload:', JSON.stringify(payload).substring(0, 1000));

    const paymentData = q8qpayProvider.parsePaymentData(payload);
    const {
      invoiceId,             // our Kalderix reference (invoice_reference)
      providerInvoiceId,     // q8qpay UUID
      status,
      type
    } = paymentData;

    console.log(`[Q8QPay Webhook] Ref: ${invoiceId}, Q8QId: ${providerInvoiceId}, Status: ${status}, Type: ${type}`);

    // Locate our invoice by the Kalderix reference we passed as `reference`.
    // A read ERROR is not "not found": only a genuine empty result (PGRST116 /
    // "no rows") means the reference is unknown. Conflating the two is how a
    // database hiccup used to be acknowledged as a lost payment.
    const lookup = await supabaseAdmin
      .from('payment_invoices')
      .select('*')
      .eq('invoice_id', invoiceId)
      .single();

    const invoice = lookup.data;
    const lookupError = lookup.error;
    const noRows = !invoice && (!lookupError
      || lookupError.code === 'PGRST116'
      || /0 rows|no rows|multiple \(0\) rows|json object requested/i.test(String(lookupError.message || '')));

    if (!invoice) {
      if (!noRows) {
        console.error('[Q8QPay Webhook] Invoice lookup failed (database):', lookupError && lookupError.message);
        // No durable row: we never established which invoice this is. 500 so the
        // provider retries, and the server log carries the cause.
        return res.status(500).json({ ok: false, error: 'processing_error' });
      }

      const outcome = Q8QPAY_OUTCOMES.UNKNOWN_INVOICE;
      await recordQ8qpayWebhookEvent({
        payload, signature, sourceIp, relatedInvoiceId: null,
        outcome,
        details: { invoiceId, providerInvoiceId, reason: 'no-invoice-with-this-reference' }
      });
      console.error(`[Q8QPay Webhook] No invoice for reference: ${invoiceId} - recorded for review`);
      return res.status(outcome.httpStatus).json({ received: true, outcome: outcome.code });
    }

    // Idempotency: already credited -> ack and stop (no provider call needed).
    if (invoice.credited) {
      const outcome = Q8QPAY_OUTCOMES.ALREADY_CREDITED;
      await recordQ8qpayWebhookEvent({
        payload, signature, sourceIp, relatedInvoiceId: invoice.id,
        outcome, details: { invoiceId: invoice.invoice_id, providerInvoiceId, userId: invoice.user_id }
      });
      console.log(`[Q8QPay Webhook] Invoice ${invoiceId} already credited, skipping`);
      return res.status(200).json({ success: true, message: 'Already processed' });
    }

    // Non-confirmed statuses: update DB status only, do NOT credit
    if (status !== Q8QPAY_STATUS.CONFIRMED) {
      console.log(`[Q8QPay Webhook] Invoice ${invoiceId} status ${status} - updating status only (no credit)`);
      await supabaseAdmin
        .from('payment_invoices')
        .update({
          status: status === 'expired' ? 'expired' : (status === 'cancelled' ? 'cancelled' : invoice.status),
          updated_at: new Date().toISOString()
        })
        .eq('id', invoice.id);

      await recordQ8qpayWebhookEvent({
        payload, signature, sourceIp, relatedInvoiceId: invoice.id,
        outcome: {
          code: `status_${status || 'unknown'}`, httpStatus: 200, needsReview: false,
          transient: false, message: `Status updated to ${status}`
        },
        details: { invoiceId: invoice.invoice_id, providerInvoiceId, userId: invoice.user_id }
      });

      return res.status(200).json({ success: true, message: `Status updated to ${status}` });
    }

    // CRITICAL: server-side re-verification + validation + atomic credit.
    // One implementation, shared with the customer-initiated check.
    console.log(`[Q8QPay Webhook] Re-verifying invoice ${providerInvoiceId} with q8qpay API...`);
    const settlement = await q8qpaySettlement.settle({
      invoice,
      providerInvoiceId: providerInvoiceId || invoice.provider_invoice_ref || null,
      webhookTxHash: paymentData.transactionHash || null,
      // Only reachable after `verifyWebhook()` returned true above: the hash travels
      // inside the HMAC-signed body, so it is provider-attested. The pipeline still
      // prefers the hash from q8qpay's own invoice record and refuses to credit when
      // the two disagree.
      webhookAttested: true,
      source: 'webhook'
    });

    const outcome = settlement.outcome || Q8QPAY_OUTCOMES.CREDIT_FAILED;
    const details = settlement.details || {};
    const logId = await recordQ8qpayWebhookEvent({
      payload, signature, sourceIp, relatedInvoiceId: invoice.id,
      outcome,
      details: { ...details, invoiceId: invoice.invoice_id, userId: invoice.user_id }
    });

    if (outcome.code === 'credited') {
      console.log(`[Q8QPay Webhook] SUCCESS! User ${invoice.user_id} credited $${invoice.amount_usd} (log ${logId})`);
      console.log(`[Q8QPay Webhook] New balance: $${details.newBalance}, First deposit: ${details.isFirstDeposit}`);
      return res.status(200).json({
        success: true,
        message: 'Payment processed',
        credited: true,
        newBalance: details.newBalance,
        isFirstDeposit: details.isFirstDeposit
      });
    }

    if (outcome.code === 'already_credited' || outcome.code === 'duplicate') {
      console.log(`[Q8QPay Webhook] ${outcome.message} (ref ${invoiceId})`);
      return res.status(200).json({ success: true, message: outcome.message });
    }

    // Everything else needs a human. `needsReview` rows are visible through
    // /api/admin/payments/webhook-logs and /api/admin/deposits/reconciliation.
    if (outcome.needsReview) {
      console.error(
        `[Q8QPay Webhook] PAYMENT NEEDS REVIEW (${outcome.code}) ref=${invoiceId} ` +
        `q8q=${providerInvoiceId} expected=${details.storedAmountCrypto} ` +
        `confirmed=${details.providerAmountUsdtExact} providerStatus=${details.providerStatus} ` +
        `log=${logId}`
      );
    } else {
      console.log(`[Q8QPay Webhook] Outcome ${outcome.code} for ${invoiceId}`);
    }

    return res.status(outcome.httpStatus).json({
      received: true,
      outcome: outcome.code,
      message: outcome.message
    });

  } catch (error) {
    // 500 so q8qpay retries a transient failure. The signature was verified
    // above and credit_payment_safe() is idempotent, so a retry cannot
    // double-credit.
    return webhookFailureResponse(res, error, 'q8qpay');
  }
});

// ============================================
// TELEGRAM SUPPORT BOT (@ArbitrixSupportBot)
// ============================================
// Webhook endpoint for the support bot. Registered on its own path
// (/api/telegram/webhook) on purpose: the generic
// app.post('/api/webhook/:provider') above shadows /api/webhook/* paths, so a
// bot webhook placed under /api/webhook/telegram would never be reached.
//
// Storage uses supabaseAdmin because the telegram_support_* tables are
// RLS-restricted to service_role (migration 027).
//
// Security:
//  - The request must carry a Telegram secret token header that matches
//    TELEGRAM_WEBHOOK_SECRET (constant-time compare). No secret configured or no
//    header => rejected. Never logged.
//  - The bot token is only used inside the transport to build the Telegram API
//    URL; it is never returned or logged.
//  - We always answer 2xx for authenticated updates (even on a processing
//    error) so Telegram does not endlessly retry a poisoned update; the error is
//    logged server-side. Duplicate deliveries are absorbed by the bounded
//    update_id deduper inside the service (the applied messages table has no
//    update_id column, so this is per-process, not a DB constraint).
/**
 * Build the AI support answerer for the Telegram bot, or null to stay on the
 * human-only path.
 *
 * OFF BY DEFAULT: when AI_SUPPORT_ENABLED is not exactly "true" this returns null
 * WITHOUT loading the knowledge base or constructing a provider, so the bot's
 * customer-visible behaviour is byte-identical to before Stage 2.
 *
 * Initialisation can never break the webhook: any failure logs and degrades to
 * the standard human-support flow (the customer's message is still stored and
 * forwarded, and /escalate still works).
 */
function createSupportAIServiceSafely(translator) {
  try {
    const supportAIConfig = resolveSupportAIConfig(process.env);
    if (!supportAIConfig.enabled) return null;
    // The translator (when it is actually available) is what makes the ENGLISH
    // knowledge base answer pt/ar questions: the QUESTION is translated for
    // retrieval, while the approved answer stays English and is localized by the
    // Telegram bot. Without it the behaviour is exactly as before.
    const service = createSupportAIService({
      config: supportAIConfig,
      translator: translator || null
    });
    const meta = service.knowledgeMeta();
    console.log(`[SupportAI] enabled (provider=${service.providerName()}, knowledge v${meta.version}, ${meta.entryCount} entries); Telegram answers from approved knowledge and hands off to humans when unsure`);
    return service;
  } catch (error) {
    console.error('[SupportAI] initialisation failed; customers keep the standard human-support flow:', error && error.message ? error.message : error);
    return null;
  }
}

/**
 * Build the translation layer for the Telegram bot, or null.
 *
 * Never breaks the webhook: any failure logs and degrades to "translation
 * unavailable", in which case non-English customers still receive localized
 * fixed messages and an operator's English reply is sent as-is WITH an explicit
 * notice to the operator.
 */
function createSupportTranslatorSafely() {
  try {
    const translationConfig = resolveTranslationConfig(process.env);
    const translator = createSupportTranslator({ config: translationConfig });
    const available = translator.isAvailable();
    console.log(`[SupportTranslator] ${available ? 'enabled' : 'unavailable'} `
      + `(provider=${translationConfig.provider}, source=${translationConfig.providerSource || 'n/a'}, `
      + `answers=${translationConfig.answerProvider || 'knowledge'}, `
      + `credential=${translationConfig.apiKey ? 'set' : 'missing'}); `
      + (available
        ? 'customer messages are translated to English for operators, and operator replies into the customer language'
        : 'non-English customers get localized fixed replies; operator notifications show the original message only'));
    return translator;
  } catch (error) {
    console.error('[SupportTranslator] initialisation failed; translation stays unavailable:',
      error && error.message ? error.message : error);
    return null;
  }
}

// The webhook URL is derived from the VALIDATED public origin, not from a raw
// env string: a malformed or obsolete BASE_URL can no longer register (or re-assert)
// a webhook on a host we do not serve. Everything else about the bot is unchanged.
const telegramConfig = resolveTelegramConfig(Object.assign({}, process.env, { BASE_URL: PUBLIC_ORIGIN }));

// Facts injected into marketing copy. They come from the SAME constants the
// application enforces, so a template can never advertise a different amount.
const MARKETING_FACTS = {
  minDeposit: PLATFORM_MIN_DEPOSIT,
  referralPercent: REFERRAL_REWARD_PERCENT_DEFAULT,
  promoCredit: 50 // new-user promotional credit seeded on the Live wallet
};

const marketingConfig = Object.assign(resolveMarketingConfig(process.env), { facts: MARKETING_FACTS });
const marketingStore = createMarketingStore({ admin: supabaseAdmin });
const marketingTransport = createTelegramTransport({ token: telegramConfig.token });
const marketingOnboarding = createOnboarding({
  config: marketingConfig,
  transport: marketingTransport,
  store: marketingStore
});
// The translator is built FIRST: the AI layer uses it to make the English knowledge
// base reachable for pt/ar questions (the answer itself is localized by the bot).
// The two layers stay independent - translation keeps working with AI answering off.
const TELEGRAM_BOT_USERNAME = (process.env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, '')
  || 'ArbitrixSupportBot';
const telegramAccountLinks = createTelegramAccountLinks({
  admin: supabaseAdmin,
  botUsername: TELEGRAM_BOT_USERNAME
});
const supportTranslator = createSupportTranslatorSafely();

// ---------- HUMAN-ONLY support: Telegram <-> in-app inbox bridge ----------
// The bot is constructed BEFORE the in-app service (the service's notify hook needs
// the bot's config), so the bridge resolves the service late: `nativeSupport` is
// assigned a few lines below and is only ever read at request time.
let nativeSupport = null;

// Read-only customer lookup for the notification text. A name, an e-mail and the
// account id are what an agent needs to identify who is writing; no balance, no
// payment data, no token is ever selected here.
async function lookupSupportCustomer(userId) {
  if (!userId) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('id, name, email')
      .eq('id', userId)
      .limit(1);
    if (error || !data || !data[0]) return null;
    return { id: data[0].id, name: data[0].name || null, email: data[0].email || null };
  } catch (e) {
    return null;
  }
}

const supportInboxBridge = createSupportInboxBridge({
  getService: () => nativeSupport,
  transport: createTelegramTransport({ token: telegramConfig.token }),
  config: telegramConfig,
  lookupCustomer: lookupSupportCustomer,
  // The SAME translator the bot uses: an in-app customer's message is rendered in
  // English for the operator notice (original always shown too). Without it the
  // notice keeps the original only - the pre-translation behaviour.
  translate: supportTranslator,
  logger: { warn: (m) => console.warn(m), info: () => {} }
});

const telegramBot = createTelegramSupportBot({
  config: telegramConfig,
  store: createTelegramSupportStore(supabaseAdmin),
  transport: createTelegramTransport({ token: telegramConfig.token }),
  supportAI: createSupportAIServiceSafely(supportTranslator),
  translator: supportTranslator,
  // Optional deposit walkthrough video, sent AFTER the text answer. Disabled
  // unless TELEGRAM_DEPOSIT_TUTORIAL_URL is an absolute https URL, so an unset
  // variable keeps every reply exactly as it is today.
  depositTutorialUrl: process.env.TELEGRAM_DEPOSIT_TUTORIAL_URL || '',
  // Join-triggered partner welcome (only for the configured marketing group) and
  // the /subscribe + /unsubscribe consent store.
  onNewMembers: (event) => marketingOnboarding.handleNewMembers(event),
  marketing: marketingStore,
  // `/start lk_<token>` and `/unlink`. Both receive the Telegram-authenticated
  // chat/sender ids and never a client-supplied account id.
  linkAccount: (input) => telegramAccountLinks.consumeToken(input),
  unlinkAccount: (input) => telegramAccountLinks.unlinkByChat(input && input.chatId),
  // /kxreply, /kxresolve, /kxassign and replies to an inbox notification are
  // routed into the SAME in-app conversation the dashboard uses.
  inbox: supportInboxBridge
});
// ---------- Native in-app support ----------
// One support brain (ConversationEngine + SupportAIService above) behind a second
// transport: the in-app messenger. OFF by default - while NATIVE_SUPPORT_ENABLED
// is unset the routes answer 404 and nothing renders for customers.
const nativeSupportEnabled = isNativeSupportEnabled(process.env);

/** Administrator accounts that receive a "customer is waiting" alert. */
async function nativeSupportAdminIds() {
  try {
    let result = await supabaseAdmin.from('users').select('id').eq('is_admin', 1).limit(10);
    if (!result.error && (!result.data || !result.data.length)) {
      result = await supabaseAdmin.from('users').select('id').eq('is_admin', true).limit(10);
    }
    if (result.error || !result.data) return [];
    return result.data.map((row) => row.id).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// HUMAN-ONLY IN-APP SUPPORT. No AI collaborator is passed any more: the service
// stores the customer's message, posts one static acknowledgement and waits for an
// agent (dashboard inbox or Telegram). Nothing in this path can reach a model.
nativeSupport = nativeSupportEnabled
  ? createNativeSupportService({
      supabase: supabaseAdmin,
      // Agent replies are rendered in the customer's language. This is the SAME
      // SupportTranslator the Telegram bot uses (no second provider, no duplicated
      // rules); it only ever translates the agent's own words, it never writes
      // support content. A failure delivers the operator's English text unchanged.
      translateReply: (text, language) => (
        supportTranslator && typeof supportTranslator.fromEnglish === 'function'
          ? supportTranslator.fromEnglish(text, language)
          : Promise.resolve({ ok: false, text: '', reason: 'unavailable' })
      ),
      // Customer notification: one per agent reply, deduped by message id.
      notify: async (userId, conversation, message) => {
        if (!userId || !message) return;
        await emitNotificationSafe(userId, 'support_reply:' + message.id, 'supportReply', {
          preview: String(message.body || '').slice(0, 120)
        });
      },
      // Admin alert: the dashboard counter and the Telegram notification are the
      // two ways an agent finds out. Both are best effort - the customer's message
      // is already stored, so a failing alert can never lose it or fail the request.
      notifyAdmins: async (conversation, message) => {
        try {
          const ids = await nativeSupportAdminIds();
          const messageId = (message && message.id) || 'none';
          for (const adminId of ids) {
            await emitNotificationSafe(adminId, 'support_alert:' + messageId, 'supportMessage', {
              preview: String((message && message.body) || '').slice(0, 120),
              conversation: String((conversation && conversation.id) || '')
            });
          }
        } catch (e) {
          console.warn('[NativeSupport] admin feed notification failed:', e && e.message);
        }
        try {
          await supportInboxBridge.notifyConversation(conversation, message);
        } catch (e) {
          console.warn('[NativeSupport] telegram notification failed:', e && e.message);
        }
      }
    })
  : null;

if (nativeSupport) {
  registerNativeSupportRoutes(app, {
    support: nativeSupport,
    authMiddleware,
    adminMiddleware,
    supabaseAdmin,
    isEnabled: function () { return nativeSupportEnabled; }
  });
  console.log('[NativeSupport] enabled: in-app messenger + admin inbox routes registered');
} else {
  console.log('[NativeSupport] disabled (set NATIVE_SUPPORT_ENABLED=true to enable the in-app messenger)');
}

// Manual translation panel. Admin-only and independent of NATIVE_SUPPORT_ENABLED:
// it is an operator utility, not part of the customer messenger. The engine is the
// SAME supportTranslator instance created above, so there is one provider and one
// credential; if that instance is not usable and DEEPSEEK_API_KEY is configured,
// the panel builds its own instance from the same credential.
try {
  registerSupportTranslateRoutes(app, {
    authMiddleware,
    adminMiddleware,
    sharedTranslator: supportTranslator,
    env: process.env
  });
} catch (translateWiringError) {
  console.error('[translate-panel] routes not registered:',
    translateWiringError && translateWiringError.message ? translateWiringError.message : translateWiringError);
}


if (telegramConfig.token) {
  console.log('[Telegram] Support bot configured (webhook path /api/telegram/webhook)');
  // Said out loud at boot because this is read ONCE, at startup: a process that
  // started before the recipient list was set keeps storing customer messages
  // without notifying anyone, and nothing else would say so.
  // Customer notifications are delivered to the admins in a PRIVATE chat by
  // default; TELEGRAM_NOTIFY_TARGET=group restores the legacy support group.
  const notifyToAdmins = telegramConfig.notifyTarget !== 'group';
  const adminRecipientCount = (telegramConfig.adminIds || []).length;
  const notifySummary = notifyToAdmins
    ? `${adminRecipientCount} admin recipient(s) via TELEGRAM_ADMIN_IDS` +
      (adminRecipientCount ? '' : ' - DISABLED, no admins configured; restart after setting it')
    : 'support group ' + (telegramConfig.supportChatId
        ? 'enabled'
        : 'DISABLED - TELEGRAM_SUPPORT_CHAT_ID is not set for this process; restart after setting it');
  console.log(`[Telegram] Customer notifications: ${notifySummary}`);
  console.log('[Telegram] Customer languages: ' + telegramSupportI18n.TELEGRAM_LANGUAGES.join(', ')
    + ' (/language); operator notifications stay English');
} else {
  console.log('[Telegram] Support bot not configured; /api/telegram/* stays inert until TELEGRAM_BOT_TOKEN is set');
}

// Marketing publisher: presence booleans only, never a value.
const marketingBoot = describeMarketingConfig(marketingConfig);
console.log('[Telegram] Marketing publisher: '
  + (marketingBoot.enabled ? 'enabled' : 'DISABLED (TELEGRAM_MARKETING_ENABLED is not true)')
  + `; group=${marketingBoot.groupConfigured ? 'configured' : 'NOT CONFIGURED'}`
  + `; channel=${marketingBoot.channelConfigured ? 'configured' : 'NOT CONFIGURED'}`
  + `; locale=${marketingBoot.locale}`
  + `; envDryRun=${marketingBoot.dryRun}`
  + '; the queue is also gated by telegram_marketing_control (paused + dry_run)');

app.post('/api/telegram/webhook', createTelegramWebhookHandler({ bot: telegramBot }));

// ---------------------------------------------------------------------------
// Telegram account linking (Phase 1)
//
// All three routes use the app's own JWT middleware and derive the account from
// req.user.id ONLY. No route accepts a user id, chat id or token from the body,
// so one account can never read, create or revoke another account's link (no
// IDOR). Responses are never cached, never contain the token (except the deep
// link the owner just created) and never contain a chat id or email address.
//
// Until migration 039 is applied every call fails closed with 503.
// ---------------------------------------------------------------------------

// Mint a single-use linking token and return the official bot deep link.
app.post('/api/telegram/link/start', authMiddleware, async (req, res) => {
  // A minted deep link carries a single-use token: it must never be stored by a
  // browser, proxy or CDN. Set once, so every branch (including errors) is safe.
  res.set('Cache-Control', 'no-store');
  try {
    const result = await telegramAccountLinks.createToken(req.user.id);
    if (!result.ok) {
      if (result.reason === 'rate_limited' || result.reason === 'cooldown') {
        const retryAfter = Math.max(1, Math.ceil((result.retryAfterMs || 60000) / 1000));
        res.set('Retry-After', String(retryAfter));
        return res.status(429).json({ error: 'Too many link requests', retryAfter });
      }
      console.error('[Telegram link] token creation failed:', result.reason);
      return res.status(503).json({ error: 'Telegram linking is unavailable' });
    }
    res.json({ url: result.url, expiresAt: result.expiresAt });
  } catch (error) {
    // Never surface the internal error (and never the token) to the client.
    console.error('[Telegram link] token creation threw');
    res.status(503).json({ error: 'Telegram linking is unavailable' });
  }
});

// Connection status for the authenticated account.
app.get('/api/telegram/link', authMiddleware, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const status = await telegramAccountLinks.getStatus(req.user.id);
    if (!status.ok) return res.status(503).json({ error: 'Telegram linking is unavailable' });
    res.json({
      connected: status.connected === true,
      linkedAt: status.connected === true ? status.linkedAt : null,
      pending: status.pending || null
    });
  } catch (error) {
    console.error('[Telegram link] status read threw');
    res.status(503).json({ error: 'Telegram linking is unavailable' });
  }
});

// Disconnect. Revoking removes the association (so no future account-specific
// message can be addressed to that chat) and invalidates any pending token.
// It deliberately does NOT touch marketing consent: /unsubscribe stays the only
// thing that changes marketing subscriptions.
app.delete('/api/telegram/link', authMiddleware, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const result = await telegramAccountLinks.revoke(req.user.id);
    if (!result.ok) return res.status(503).json({ error: 'Telegram linking is unavailable' });
    res.json({ ok: true, disconnected: result.disconnected === true });
  } catch (error) {
    console.error('[Telegram link] revoke threw');
    res.status(503).json({ error: 'Telegram linking is unavailable' });
  }
});

/**
 * Telegram bot status for operators. Reports only WHETHER each piece of
 * configuration is present - never the values themselves.
 */
app.get('/api/telegram/status', authMiddleware, adminMiddleware, async (req, res) => {
  const status = telegramBot.status();
  let webhook = null;
  if (status.tokenConfigured) {
    try {
      const info = await telegramBot.getWebhookInfo();
      // getWebhookInfo returns the webhook URL but never the secret token.
      webhook = info ? {
        url: info.url || '',
        pendingUpdateCount: info.pending_update_count || 0,
        lastErrorDate: info.last_error_date || null,
        lastErrorMessage: info.last_error_message || null
      } : null;
    } catch (error) {
      webhook = { error: error && error.message ? error.message : 'getWebhookInfo failed' };
    }
  }

  // TEMPORARY delivery trace (admin-only, secret-free). It answers, in order:
  //   1 how many webhook requests arrived, 2 secret pass/reject counts,
  //   3 last update timestamp/id, 4 last routing action, 5 last processing stage,
  //   6 last HTTP status we answered with, 7 last sendMessage status + Telegram's
  //   own description, 8 what our answer means for Telegram's pending queue.
  // It never contains a token, secret, JWT, chat id or message text.
  const s = status.stats || {};
  const trace = {
    webhookRequestsReceived: s.requestsReceived,
    secretValidation: {
      passed: s.secretPassed,
      rejected: s.secretRejected,
      lastRejectedAt: s.lastSecretRejectionAt
    },
    lastUpdate: {
      at: s.lastUpdateAt,
      updateId: s.lastUpdateId,
      count: s.updatesReceived,
      duplicates: s.duplicateUpdates
    },
    lastRoutingAction: {
      action: s.lastAction,
      reason: s.lastReason,
      processed: s.processed,
      ignored: s.ignored
    },
    lastProcessingStage: s.lastStage,
    lastProcessingError: {
      stage: s.lastErrorStage,
      message: s.lastError,
      // PostgREST diagnostics: the CODE is what identifies the failure class.
      code: s.lastErrorCode,
      details: s.lastErrorDetails,
      hint: s.lastErrorHint,
      cause: s.storageCause,
      storageFailures: s.storageFailures
    },
    lastResponseSentByServer: {
      status: s.lastResponseStatus,
      at: s.lastResponseAt
    },
    lastSendMessage: status.lastApiCall,
    // Operator notification outcome (delivered / skipped / Telegram's reason).
    lastNotify: status.lastNotify,
    pendingUpdateHandling: s.lastPendingResult,
    lastWebhookRegistration: s.lastRegistration,
    repliesSent: s.repliesSent
  };

  res.json({ success: true, status, webhook, trace });
});

/**
 * Register (or refresh) the Telegram webhook from BASE_URL. Admin only.
 * Returns the public webhook URL - never the bot token or the webhook secret.
 */
app.post('/api/telegram/set-webhook', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const result = await telegramBot.setWebhook();
    res.json({ success: true, url: result.url, webhookPath: result.webhookPath });
  } catch (error) {
    res.status(400).json({ success: false, error: error && error.message ? error.message : 'Failed to set webhook' });
  }
});
// ============================================
// TELEGRAM MARKETING PUBLISHER (admin)
//
// Every route is behind authMiddleware + adminMiddleware. The publisher never
// accepts a chat id, a price, a percentage or a recipient list from the client:
// the destination is resolved from the server configuration at send time, and
// the business facts are the application constants.
//
// Publishing itself happens in marketing-worker.js (a separate process). These
// routes only prepare, preview, approve and observe the queue, so an admin
// session cannot bypass the content guard or the worker's three gates.
// ============================================

const MARKETING_TEMPLATE_KINDS = ['welcome', 'startHere', 'channelIntro', 'weekly'];
const MARKETING_AUDIENCES = ['group', 'channel'];
// Exact token required by the single-shot delivery test. It is deliberately a
// phrase an operator cannot send by accident, and it is NOT the same as
// enabling the queue.
const MARKETING_TEST_CONFIRM = 'SEND TEST';

function marketingIsoDate(value) {
  if (!value) return new Date().toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function marketingGuardReport(text, locale) {
  return checkContent(text, {
    locale,
    minDeposit: MARKETING_FACTS.minDeposit,
    referralPercent: MARKETING_FACTS.referralPercent
  });
}

app.get('/api/admin/marketing/status', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const control = await marketingStore.getControl();
    const due = await marketingStore.countDue();
    const recent = await marketingStore.listPosts({ limit: 10 });
    const counts = typeof marketingStore.countByStatus === 'function'
      ? await marketingStore.countByStatus()
      : { ok: false, reason: 'counts-unavailable' };
    // A configured destination with an empty queue is the failure mode that kept
    // the announcement channel silent while every other signal read "healthy".
    // Count what is still in the future and let describeQueueHealth turn
    // "0 channel posts scheduled" into an explicit, machine-readable warning.
    const upcoming = typeof marketingStore.countUpcomingByAudience === 'function'
      ? await marketingStore.countUpcomingByAudience()
      : { ok: false, reason: 'upcoming-unavailable' };
    // Liveness comes from the heartbeat column (migration 044). It is reported
    // even when the worker is disabled, so an operator can tell "switched off"
    // from "switched on but not running".
    const health = workerHealth(control.ok ? control.data : null);
    res.json({
      success: true,
      config: describeMarketingConfig(marketingConfig),
      facts: MARKETING_FACTS,
      control: control.ok ? { paused: control.data.paused, dryRun: control.data.dry_run } : null,
      controlError: control.ok ? null : control.reason,
      queue: counts.ok ? counts.data : null,
      upcoming: upcoming.ok ? upcoming.data : null,
      queueHealth: describeQueueHealth({
        groupConfigured: Boolean(marketingConfig.groupChatId),
        channelConfigured: Boolean(marketingConfig.channelChatId),
        groupOnly: Boolean(marketingConfig.groupOnly),
        upcoming: upcoming.ok ? upcoming.data : {}
      }),
      dueNow: due.ok ? due.count : null,
      recentPosts: recent.ok ? recent.data : [],
      worker: {
        entrypoint: 'marketing-worker.js',
        // This is THIS service's value. The Background Worker has its own
        // environment, so liveness must be read from `heartbeat`, never from
        // this flag.
        enabled: marketingConfig.enabled,
        heartbeat: health,
        // Migration 046: the destinations the WORKER process itself resolved,
        // written with its heartbeat. null = the worker has not run since 046 was
        // applied. This is what distinguishes "the worker has no channel id" from
        // "only this web service lacks it".
        destinations: control.ok ? {
          group: control.data.worker_group_configured === undefined ? null : control.data.worker_group_configured,
          channel: control.data.worker_channel_configured === undefined ? null : control.data.worker_channel_configured,
          warning: control.data.worker_config_warning || null
        } : null,
        stalled: !health.healthy,
        note: 'enabled reflects this web service only; the worker service has its own TELEGRAM_MARKETING_ENABLED. ' +
          'Use heartbeat.healthy for liveness. Publishing requires TELEGRAM_MARKETING_ENABLED=true, ' +
          'control.paused=false and control.dry_run=false.'
      },
      // A single controlled test message can be sent without enabling the queue.
      // The destination must be configured and the caller must send the exact
      // confirmation token; nothing is queued by that action.
      testSend: {
        confirmation: MARKETING_TEST_CONFIRM,
        groupConfigured: Boolean(marketingConfig.groupChatId),
        channelConfigured: Boolean(marketingConfig.channelChatId),
        channelConflictsWithGroup: Boolean(marketingConfig.channelConflictsWithGroup)
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to read marketing status' });
  }
});

/** Render a template (and run the guard) WITHOUT touching the queue or Telegram. */
app.post('/api/admin/marketing/preview', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const kind = String(body.kind || 'welcome');
    if (!MARKETING_TEMPLATE_KINDS.includes(kind)) {
      return res.status(400).json({ success: false, error: 'Unknown kind' });
    }
    const locale = body.locale || marketingConfig.locale;
    const audience = MARKETING_AUDIENCES.includes(body.audience) ? body.audience : 'group';
    const built = buildPostRow({
      kind,
      theme: body.theme,
      audience,
      locale,
      config: marketingConfig,
      scheduledFor: marketingIsoDate(body.scheduledFor),
      idempotencyKey: 'preview-' + crypto.randomBytes(6).toString('hex'),
      createdBy: req.user.id,
      name: body.name ? String(body.name).slice(0, 64) : null
    });
    res.json({
      success: true,
      kind,
      locale: built.content.locale,
      theme: built.content.theme,
      text: built.content.text,
      buttons: built.content.buttons,
      status: built.row.status,
      guard: built.guard
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error && error.message ? error.message : 'Preview failed' });
  }
});

app.get('/api/admin/marketing/posts', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const result = await marketingStore.listPosts({
      status: req.query.status ? String(req.query.status) : undefined,
      limit: req.query.limit
    });
    if (!result.ok) return res.status(503).json({ success: false, error: result.reason });
    res.json({ success: true, posts: result.data });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to list posts' });
  }
});

app.get('/api/admin/marketing/sends', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const result = await marketingStore.listSends({
      postId: req.query.postId ? Number(req.query.postId) : undefined,
      limit: req.query.limit
    });
    if (!result.ok) return res.status(503).json({ success: false, error: result.reason });
    res.json({ success: true, sends: result.data });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to list sends' });
  }
});

/**
 * Queue one post.
 *
 * body: { kind, theme?, locale?, audience?, scheduledFor?, content?, name? }
 *
 * A CUSTOM body.content is guarded like a template. It is never queued as
 * 'scheduled' unless the guard returns ok - unverified claims land in
 * 'awaiting_approval' and hard violations are rejected with 400.
 */
app.post('/api/admin/marketing/posts', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const kind = String(body.kind || '');
    const locale = body.locale || marketingConfig.locale;
    const audience = MARKETING_AUDIENCES.includes(body.audience) ? body.audience : 'group';
    const scheduledFor = marketingIsoDate(body.scheduledFor);
    let built;

    if (kind === 'custom') {
      const content = String(body.content || '').trim();
      if (!content) return res.status(400).json({ success: false, error: 'content is required' });
      if (content.length > 3900) {
        return res.status(400).json({ success: false, error: 'content is too long for Telegram' });
      }
      const guard = marketingGuardReport(content, locale);
      if (guard.blocked) {
        return res.status(400).json({ success: false, error: 'Content blocked by the safety guard', guard });
      }
      built = {
        content: { text: content, locale, buttons: [], replyMarkup: null },
        guard,
        row: {
          kind: 'custom',
          theme: null,
          locale,
          audience,
          chat_id: null,
          content,
          buttons: [],
          status: guard.ok ? 'scheduled' : 'awaiting_approval',
          idempotency_key: 'custom:' + crypto.randomBytes(8).toString('hex'),
          scheduled_for: guard.ok ? scheduledFor : null,
          guard,
          created_by: req.user.id
        }
      };
    } else if (kind === 'startHere') {
      built = buildStartHereRow({ config: marketingConfig, locale, scheduledFor, createdBy: req.user.id });
    } else if (kind === 'channelIntro') {
      built = buildChannelIntroRow({ config: marketingConfig, locale, scheduledFor, createdBy: req.user.id });
    } else if (MARKETING_TEMPLATE_KINDS.includes(kind)) {
      built = buildPostRow({
        kind,
        theme: body.theme,
        audience,
        locale,
        config: marketingConfig,
        scheduledFor,
        idempotencyKey: 'manual:' + kind + ':' + locale + ':' + crypto.randomBytes(8).toString('hex'),
        createdBy: req.user.id,
        name: body.name ? String(body.name).slice(0, 64) : null
      });
    } else {
      return res.status(400).json({ success: false, error: 'Unknown kind' });
    }

    if (built.row.status === 'blocked') {
      return res.status(400).json({
        success: false,
        error: 'Content blocked by the safety guard',
        guard: built.guard
      });
    }

    const inserted = await marketingStore.insertPost(built.row);
    if (!inserted.ok) return res.status(503).json({ success: false, error: inserted.reason });
    res.json({
      success: true,
      duplicate: Boolean(inserted.duplicate),
      post: inserted.data,
      guard: built.guard
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to queue post' });
  }
});

/**
 * Move a queued post through the approval states.
 *
 * body: { action: approve | cancel | retry | unschedule, scheduledFor? }
 *
 * `approve` re-runs the guard and refuses a blocked post - an approval can never
 * turn unsafe copy into a published message.
 */
app.patch('/api/admin/marketing/posts/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ success: false, error: 'Invalid post id' });
    const found = await marketingStore.getPost(id);
    if (!found.ok) return res.status(503).json({ success: false, error: found.reason });
    if (!found.data) return res.status(404).json({ success: false, error: 'Post not found' });

    const post = found.data;
    const action = String((req.body && req.body.action) || '');
    const when = marketingIsoDate(req.body && req.body.scheduledFor);

    // Terminal / in-flight states must never be resurrected by an admin action:
    // re-approving a published post would queue a duplicate publication.
    if (action === 'cancel') {
      const cancellable = ['draft', 'awaiting_approval', 'approved', 'scheduled', 'failed', 'blocked'];
      if (!cancellable.includes(post.status)) {
        return res.status(400).json({ success: false, error: 'A ' + post.status + ' post cannot be cancelled' });
      }
      const updated = await marketingStore.updatePost(id, {
        status: 'cancelled',
        scheduled_for: null,
        claimed_by: null,
        lease_expires_at: null
      });
      return res.json({ success: updated.ok, post: updated.data });
    }

    if (action === 'unschedule') {
      if (!['scheduled', 'approved'].includes(post.status)) {
        return res.status(400).json({ success: false, error: 'Only a scheduled or approved post can be unscheduled' });
      }
      const updated = await marketingStore.updatePost(id, {
        status: 'approved',
        scheduled_for: null,
        claimed_by: null,
        lease_expires_at: null
      });
      return res.json({ success: updated.ok, post: updated.data });
    }

    if (action === 'retry') {
      if (post.status !== 'failed' && post.status !== 'blocked') {
        return res.status(400).json({ success: false, error: 'Only a failed or blocked post can be retried' });
      }
      const guard = marketingGuardReport(post.content, post.locale);
      if (guard.blocked) {
        return res.status(400).json({ success: false, error: 'Content is still blocked', guard });
      }
      const updated = await marketingStore.updatePost(id, {
        status: 'scheduled',
        attempts: 0,
        scheduled_for: when,
        last_error: null,
        // A retry must not inherit a dead claim: a stale lease would make the
        // row look worker-owned to the claim RPC.
        claimed_by: null,
        lease_expires_at: null
      });
      return res.json({ success: updated.ok, post: updated.data });
    }

    if (action === 'approve') {
      // Only a post that has NOT been published (and is not in flight) may be
      // approved. Without this guard, approving a published row would set it
      // back to 'scheduled' and the worker would publish it a second time.
      // A failed post uses `retry` instead, which resets the attempt budget.
      const approvable = ['draft', 'awaiting_approval', 'approved', 'scheduled'];
      if (!approvable.includes(post.status)) {
        return res.status(400).json({
          success: false,
          error: 'A ' + post.status + ' post cannot be approved; use retry for a failed post'
        });
      }
      const guard = marketingGuardReport(post.content, post.locale);
      if (guard.blocked) {
        return res.status(400).json({ success: false, error: 'Content is blocked and must be rewritten', guard });
      }
      const updated = await marketingStore.updatePost(id, {
        status: 'scheduled',
        scheduled_for: post.scheduled_for || when,
        approved_by: req.user.id,
        approved_at: new Date().toISOString(),
        claimed_by: null,
        lease_expires_at: null,
        guard
      });
      return res.json({ success: updated.ok, post: updated.data, guard });
    }

    return res.status(400).json({ success: false, error: 'Unknown action' });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to update post' });
  }
});

/** Seed the weekly calendar. Idempotent: each slot has a dated key. */
app.post('/api/admin/marketing/calendar/seed', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const rows = buildCalendarRows({
      config: marketingConfig,
      weeks: (req.body && req.body.weeks) || 2,
      now: new Date(),
      createdBy: req.user.id
    });
    let inserted = 0;
    let duplicates = 0;
    let awaitingApproval = 0;
    let channelSkipped = 0;
    const created = { group: 0, channel: 0 };
    for (const built of rows) {
      if (built.row.status === 'blocked') continue;
      const audience = built.row.audience === 'channel' ? 'channel' : 'group';
      // Never queue a channel post while no channel is configured: such a row can
      // only ever end as a retried 'skipped' entry in the delivery ledger. The
      // skip is counted and returned so an operator sees it instead of guessing.
      if (audience === 'channel' && !marketingConfig.channelChatId) {
        channelSkipped += 1;
        continue;
      }
      if (built.row.status === 'awaiting_approval') awaitingApproval += 1;
      const result = await marketingStore.insertPost(built.row);
      if (!result.ok) return res.status(503).json({ success: false, error: result.reason, inserted });
      if (result.duplicate) duplicates += 1;
      else {
        inserted += 1;
        created[audience] += 1;
      }
    }
    res.json({
      success: true,
      considered: rows.length,
      inserted,
      duplicates,
      awaitingApproval,
      created,
      channelSkipped,
      channelConfigured: Boolean(marketingConfig.channelChatId)
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to seed calendar' });
  }
});

/**
 * Queue the pinned Start Here guide for the group (and, optionally, the channel
 * introduction). Publishing is still performed by the worker, subject to the
 * three gates, so this never posts during a dry run.
 */
app.post('/api/admin/marketing/start-here', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    const built = buildStartHereRow({
      config: marketingConfig,
      locale: body.locale || marketingConfig.locale,
      scheduledFor: marketingIsoDate(body.scheduledFor),
      createdBy: req.user.id
    });
    if (built.row.status === 'blocked') {
      return res.status(400).json({ success: false, error: 'Content blocked by the safety guard', guard: built.guard });
    }
    const inserted = await marketingStore.insertPost(built.row);
    if (!inserted.ok) return res.status(503).json({ success: false, error: inserted.reason });

    let intro = null;
    // Group-only mode: the channel is inactive, so an introduction for it must
    // not be queued. The caller is told why instead of silently getting nothing.
    if (body.includeChannelIntro && !marketingConfig.groupOnly) {
      const introBuilt = buildChannelIntroRow({
        config: marketingConfig,
        locale: body.locale || marketingConfig.locale,
        scheduledFor: marketingIsoDate(body.scheduledFor),
        createdBy: req.user.id
      });
      intro = await marketingStore.insertPost(introBuilt.row);
    }

    res.json({
      success: true,
      duplicate: Boolean(inserted.duplicate),
      post: inserted.data,
      channelIntro: intro && intro.ok ? intro.data : null,
      channelIntroSkipped: body.includeChannelIntro && marketingConfig.groupOnly ? 'group-only-mode' : null,
      guard: built.guard,
      pinAvailable: Boolean(marketingConfig.groupChatId)
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to queue Start Here' });
  }
});

/**
 * Pin an already-published message in the marketing group.
 * body: { postId } or { messageId }
 */
app.post('/api/admin/marketing/pin', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    let messageId = body.messageId ? Number(body.messageId) : null;
    if (!messageId && body.postId) {
      const found = await marketingStore.getPost(Number(body.postId));
      if (!found.ok || !found.data) return res.status(404).json({ success: false, error: 'Post not found' });
      messageId = found.data.telegram_message_id ? Number(found.data.telegram_message_id) : null;
    }
    if (!messageId) return res.status(400).json({ success: false, error: 'A published message id is required' });

    const destination = validateDestination(marketingConfig.groupChatId, marketingConfig);
    if (!destination.ok) {
      return res.status(400).json({
        success: false,
        error: 'Marketing group is not configured (' + destination.reason + ')'
      });
    }
    await marketingTransport.pinChatMessage(destination.chatId, messageId, { disable_notification: true });
    res.json({ success: true, chatId: destination.chatId, messageId });
  } catch (error) {
    res.status(400).json({ success: false, error: error && error.message ? error.message : 'Failed to pin message' });
  }
});

/** Pause/resume and dry-run. Requires the migration; fails closed otherwise. */
app.post('/api/admin/marketing/control', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body.paused !== 'boolean' && typeof body.dryRun !== 'boolean') {
      return res.status(400).json({ success: false, error: 'paused and/or dryRun (boolean) is required' });
    }
    const updated = await marketingStore.setControl({
      paused: typeof body.paused === 'boolean' ? body.paused : undefined,
      dryRun: typeof body.dryRun === 'boolean' ? body.dryRun : undefined,
      updatedBy: req.user.id
    });
    if (!updated.ok) return res.status(503).json({ success: false, error: updated.reason });
    res.json({
      success: true,
      control: { paused: updated.data.paused, dryRun: updated.data.dry_run }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to update control' });
  }
});


/**
 * Approved copy for the single-shot delivery test. Renders only; sends nothing.
 */
app.get('/api/admin/marketing/test-message', authMiddleware, adminMiddleware, (req, res) => {
  try {
    const audience = req.query.audience === 'channel' ? 'channel' : 'group';
    const msg = renderTestMessage(audience, req.query.locale || marketingConfig.locale, marketingConfig);
    const guard = marketingGuardReport(msg.text, msg.locale);
    const target = chatIdForAudience(audience, marketingConfig);
    res.json({
      success: true,
      audience,
      locale: msg.locale,
      text: msg.text,
      guard,
      destinationConfigured: Boolean(target.chatId),
      destinationReason: target.chatId ? null : (target.reason || 'missing-chat-id'),
      note: 'This endpoint renders the copy only. POST the same audience with confirmation "SEND TEST" to deliver it.'
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error && error.message ? error.message : 'Failed to render the test message' });
  }
});

/**
 * Send ONE approved test message to the configured group or channel.
 *
 * Deliberately independent of the publishing gates: its purpose is to prove
 * delivery BEFORE the queue is enabled. It can only send the fixed, guarded test
 * copy to the configured destination, it requires the exact confirmation token,
 * and it queues nothing - so it can never become a general broadcaster.
 */
app.post('/api/admin/marketing/test-send', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    if (String(body.confirm || '').trim().toUpperCase() !== MARKETING_TEST_CONFIRM) {
      return res.status(400).json({
        success: false,
        error: 'Set confirm to "' + MARKETING_TEST_CONFIRM + '" to send a real test message'
      });
    }
    const audience = body.audience === 'channel' ? 'channel' : 'group';
    const msg = renderTestMessage(audience, body.locale || marketingConfig.locale, marketingConfig);
    const guard = marketingGuardReport(msg.text, msg.locale);
    if (guard.blocked) {
      return res.status(400).json({ success: false, error: 'Test copy blocked by the safety guard', guard });
    }
    const target = chatIdForAudience(audience, marketingConfig);
    const valid = target.chatId
      ? validateDestination(target.chatId, marketingConfig)
      : { ok: false, chatId: '', reason: target.reason || 'missing-chat-id' };
    if (!valid.ok) {
      return res.status(400).json({
        success: false,
        error: (audience === 'channel' ? 'Announcement channel' : 'Marketing group') +
          ' is not configured (' + valid.reason + ')'
      });
    }
    try {
      const sent = await marketingTransport.sendMessage(valid.chatId, msg.text, { disable_web_page_preview: true });
      const messageId = sent && sent.message_id ? sent.message_id : null;
      await marketingStore.recordSend({
        postId: null, audience, chatId: valid.chatId, status: 'sent', attempt: 1, messageId
      });
      return res.json({
        success: true,
        audience,
        locale: msg.locale,
        messageId,
        text: msg.text,
        note: 'Single controlled test message. Queued publishing is NOT enabled by this action.'
      });
    } catch (error) {
      const message = String(error && error.message ? error.message : error).slice(0, 300);
      await marketingStore.recordSend({
        postId: null, audience, chatId: valid.chatId, status: 'failed', attempt: 1, error: message
      });
      return res.status(502).json({ success: false, error: message });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.message ? error.message : 'Failed to send the test message' });
  }
});

/**
 * Q8QPay invoice status (for frontend polling / manual check).
 * Re-verifies with q8qpay API and mirrors the local DB status.
 */
app.get('/api/q8qpay/status/:invoiceId', authMiddleware, async (req, res) => {
  try {
    const { invoiceId } = req.params;
    if (!invoiceId || typeof invoiceId !== 'string' || invoiceId.length > 100) {
      return res.status(400).json({ success: false, error: 'Invalid invoice ID' });
    }

    const userId = req.user.id;

    // Get our invoice (authorization: user can only see their own)
    const { data: invoice, error } = await supabaseAdmin
      .from('payment_invoices')
      .select('*')
      .eq('invoice_id', invoiceId)
      .eq('user_id', userId)
      .single();

    if (error || !invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    // Local DB status is source of truth for credited/confirmed (set by webhook)
    let remoteStatus = invoice.status;
    if (invoice.provider_invoice_ref && invoice.status === 'pending') {
      try {
        const v = await q8qpayProvider.getInvoiceStatus(invoice.provider_invoice_ref);
        remoteStatus = v.status;
        // Reflect non-terminal remote status locally (do NOT credit here)
        if (remoteStatus && remoteStatus !== invoice.status &&
            ['expired', 'cancelled'].includes(remoteStatus)) {
          await supabaseAdmin
            .from('payment_invoices')
            .update({ status: remoteStatus, updated_at: new Date().toISOString() })
            .eq('id', invoice.id);
        }
      } catch (e) {
        console.warn('[Q8QPay Status] remote lookup failed:', e.message);
      }
    }

    res.json({
      success: true,
      invoice: {
        id: invoice.invoice_id,
        providerInvoiceId: invoice.provider_invoice_ref,
        status: invoice.credited ? 'confirmed' : remoteStatus,
        amountUsd: invoice.amount_usd,
        amountUsdtExact: invoice.amount_crypto,
        currency: invoice.currency,
        network: invoice.network,
        payoutAddress: invoice.wallet_address,
        expiresAt: invoice.expires_at,
        credited: invoice.credited,
        confirmedAt: invoice.confirmed_at
      }
    });
  } catch (error) {
    console.error('[Q8QPay Status] Error:', error);
    res.status(500).json({ success: false, error: 'Failed to get status' });
  }
});

/**
 * Cancel a pending Q8QPay invoice (calls q8qpay cancel API + updates DB).
 */
app.post('/api/q8qpay/cancel/:invoiceId', authMiddleware, async (req, res) => {
  try {
    const { invoiceId } = req.params;
    const userId = req.user.id;

    const { data: invoice, error } = await supabaseAdmin
      .from('payment_invoices')
      .select('*')
      .eq('invoice_id', invoiceId)
      .eq('user_id', userId)
      .single();

    if (error || !invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    if (invoice.status !== 'pending') {
      return res.status(400).json({ success: false, error: `Cannot cancel invoice with status: ${invoice.status}` });
    }

    // Best-effort remote cancel
    if (invoice.provider_invoice_ref) {
      try {
        await q8qpayProvider.cancelInvoice(invoice.provider_invoice_ref);
      } catch (e) {
        console.warn('[Q8QPay Cancel] remote cancel failed:', e.message);
      }
    }

    await supabaseAdmin
      .from('payment_invoices')
      .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', invoice.id);

    console.log(`[Q8QPay Cancel] Invoice cancelled: ${invoiceId}`);
    res.json({ success: true, invoiceId });
  } catch (error) {
    console.error('[Q8QPay Cancel] Error:', error);
    res.status(400).json({ success: false, error: 'Failed to cancel invoice' });
  }
});

/**
 * Paymento Return URL Handler
 * 
 * This is where the user is redirected after completing or canceling payment.
 * IMPORTANT: This is advisory only - do NOT fulfill orders based on this.
 * Order fulfillment is handled exclusively by the webhook/IPN endpoint.
 */
app.get('/api/paymento/return', async (req, res) => {
  const { token, OrderId, OrderStatus } = req.query;
  
  console.log(`[Paymento Return] Token: ${token?.substring(0, 8) || 'N/A'}..., Status: ${OrderStatus}`);

  // Redirect to frontend with status
  // The frontend will poll the status or wait for webhook confirmation
  if (OrderStatus == 7) {
    // Payment completed
    res.redirect(`${BASE_URL}/?payment=success&order=${OrderId}`);
  } else if (OrderStatus == 5) {
    // User canceled
    res.redirect(`${BASE_URL}/?payment=cancelled&order=${OrderId}`);
  } else if (OrderStatus == 4) {
    // Timeout
    res.redirect(`${BASE_URL}/?payment=timeout&order=${OrderId}`);
  } else {
    // Other status - redirect to deposits page
    res.redirect(`${BASE_URL}/deposits?order=${OrderId}`);
  }
});

/**
 * Check Paymento payment status (for frontend polling)
 * SECURITY: Requires authentication - only user can check their own invoice
 */
app.get('/api/paymento/status/:token', authMiddleware, async (req, res) => {
  try {
    const { token } = req.params;
    
    // Verify with Paymento API
    const verifyResult = await paymentoProvider.getInvoiceStatus(token);

    if (!verifyResult.success) {
      return res.status(400).json({ error: 'Could not verify payment' });
    }

    // Find our invoice
    const { data: invoice, error: invoiceError } = await supabaseAdmin
      .from('payment_invoices')
      .select('*')
      .eq('invoice_id', verifyResult.orderId)
      .single();

    if (invoiceError || !invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    // Verify the user owns this invoice
    if (invoice.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Unauthorized' });
    }

    res.json({
      success: true,
      status: verifyResult.status,
      statusCode: verifyResult.statusCode,
      credited: invoice.credited,
      amountUsd: invoice.amount_usd,
      orderId: verifyResult.orderId
    });

  } catch (error) {
    console.error('[Paymento Status] Error:', error);
    res.status(500).json({ error: 'Status check failed' });
  }
});

// ---------- ADMIN PAYMENT ENDPOINTS ----------

/**
 * Admin: Get all invoices with filtering
 */
app.get('/api/admin/payments/invoices', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { 
      status, 
      userId, 
      provider,
      startDate, 
      endDate, 
      search,
      limit = 100, 
      offset = 0 
    } = req.query;

    let query = supabaseAdmin
      .from('payment_invoices')
      .select('*, users(name, email)', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);

    if (status) {
      query = query.eq('status', status);
    }
    if (userId) {
      query = query.eq('user_id', userId);
    }
    if (provider) {
      query = query.eq('provider', provider);
    }
    if (startDate) {
      query = query.gte('created_at', startDate);
    }
    if (endDate) {
      query = query.lte('created_at', endDate);
    }
    if (search) {
      query = query.or(`invoice_id.ilike.%${search}%,wallet_address.ilike.%${search}%,provider_invoice_id.ilike.%${search}%`);
    }

    const { data: invoices, error, count } = await query;

    if (error) throw error;

    // Format response
    const formattedInvoices = invoices.map(inv => ({
      id: inv.id,
      invoiceId: inv.invoice_id,
      userId: inv.user_id,
      userName: inv.users?.name,
      userEmail: inv.users?.email,
      amountUsd: inv.amount_usd,
      amountCrypto: inv.amount_crypto,
      currency: inv.currency,
      network: inv.network,
      walletAddress: inv.wallet_address,
      provider: inv.provider,
      status: inv.status,
      transactionHash: inv.transaction_hash,
      createdAt: inv.created_at,
      confirmedAt: inv.confirmed_at,
      expiresAt: inv.expires_at
    }));

    res.json({
      success: true,
      invoices: formattedInvoices,
      total: count,
      limit: parseInt(limit),
      offset: parseInt(offset)
    });
  } catch (error) {
    console.error('[Admin] Get invoices error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to get invoices' 
    });
  }
});

/**
 * Admin: Get webhook logs
 */
app.get('/api/admin/payments/webhook-logs', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { provider, status, limit = 100, offset = 0 } = req.query;

    let query = supabaseAdmin
      .from('webhook_logs')
      .select('*', { count: 'exact' })
      .order('received_at', { ascending: false })
      .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);

    if (provider) {
      query = query.eq('provider', provider);
    }
    if (status) {
      query = query.eq('status', status);
    }

    const { data: logs, error, count } = await query;

    if (error) throw error;

    res.json({
      success: true,
      logs,
      total: count
    });
  } catch (error) {
    console.error('[Admin] Get webhook logs error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to get webhook logs' 
    });
  }
});

/**
 * Admin: Retry a failed webhook
 */
app.post('/api/admin/payments/webhook/:id/retry', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    // Get the webhook log
    const { data: webhook, error: findError } = await supabaseAdmin
      .from('webhook_logs')
      .select('*')
      .eq('id', id)
      .single();

    if (findError || !webhook) {
      return res.status(404).json({ 
        success: false, 
        error: 'Webhook not found' 
      });
    }

    if (webhook.status !== 'failed') {
      return res.status(400).json({ 
        success: false, 
        error: 'Can only retry failed webhooks' 
      });
    }

    // Update status to processing
    await supabaseAdmin
      .from('webhook_logs')
      .update({ status: 'processing' })
      .eq('id', id);

    // Reprocess the webhook
    const result = await paymentService.processWebhook(
      webhook.payload,
      null, // No signature for retry
      webhook.provider
    );

    res.json({
      success: true,
      message: 'Webhook reprocessed',
      result
    });
  } catch (error) {
    console.error('[Admin] Retry webhook error:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message || 'Failed to retry webhook' 
    });
  }
});

/**
 * Admin: Export invoices to CSV
 */
app.get('/api/admin/payments/export', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { startDate, endDate, status } = req.query;

    let query = supabaseAdmin
      .from('payment_invoices')
      .select('*, users(name, email, referral_code)')
      .order('created_at', { ascending: false });

    if (startDate) {
      query = query.gte('created_at', startDate);
    }
    if (endDate) {
      query = query.lte('created_at', endDate);
    }
    if (status) {
      query = query.eq('status', status);
    }

    const { data: invoices, error } = await query;

    if (error) throw error;

    // Generate CSV
    const csvHeader = 'ID,Invoice ID,User ID,User Name,User Email,Amount USD,Amount Crypto,Currency,Network,Wallet Address,Provider,Status,Transaction Hash,Created At,Confirmed At\n';
    
    const csvRows = invoices.map(inv => [
      inv.id,
      inv.invoice_id,
      inv.user_id,
      inv.users?.name || '',
      inv.users?.email || '',
      inv.amount_usd,
      inv.amount_crypto || '',
      inv.currency,
      inv.network,
      inv.wallet_address || '',
      inv.provider,
      inv.status,
      inv.transaction_hash || '',
      inv.created_at,
      inv.confirmed_at || ''
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');

    const csv = csvHeader + csvRows;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="payments_${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(csv);
  } catch (error) {
    console.error('[Admin] Export error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to export payments' 
    });
  }
});

/**
 * Admin: Get payment statistics
 */
app.get('/api/admin/payments/stats', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    let invoiceQuery = supabaseAdmin
      .from('payment_invoices')
      .select('amount_usd, status, currency');

    let webhookQuery = supabaseAdmin
      .from('webhook_logs')
      .select('status, provider');

    if (startDate) {
      invoiceQuery = invoiceQuery.gte('created_at', startDate);
      webhookQuery = webhookQuery.gte('received_at', startDate);
    }
    if (endDate) {
      invoiceQuery = invoiceQuery.lte('created_at', endDate);
      webhookQuery = webhookQuery.lte('received_at', endDate);
    }

    const [invoices, webhooks] = await Promise.all([
      invoiceQuery,
      webhookQuery
    ]);

    // Calculate stats
    const confirmed = invoices.data.filter(i => i.status === 'confirmed');
    const pending = invoices.data.filter(i => i.status === 'pending');
    const expired = invoices.data.filter(i => i.status === 'expired');

    const stats = {
      totalInvoices: invoices.count || invoices.data.length,
      confirmedCount: confirmed.length,
      pendingCount: pending.length,
      expiredCount: expired.length,
      totalDepositedUsd: confirmed.reduce((sum, i) => sum + parseFloat(i.amount_usd || 0), 0),
      averageDepositUsd: confirmed.length > 0 
        ? confirmed.reduce((sum, i) => sum + parseFloat(i.amount_usd || 0), 0) / confirmed.length 
        : 0,
      currencyBreakdown: confirmed.reduce((acc, i) => {
        acc[i.currency] = (acc[i.currency] || 0) + parseFloat(i.amount_usd || 0);
        return acc;
      }, {}),
      webhookStats: {
        total: webhooks.count || webhooks.data.length,
        processed: webhooks.data.filter(w => w.status === 'processed').length,
        failed: webhooks.data.filter(w => w.status === 'failed').length,
        duplicate: webhooks.data.filter(w => w.status === 'duplicate').length
      }
    };

    res.json({
      success: true,
      stats
    });
  } catch (error) {
    console.error('[Admin] Get stats error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to get statistics' 
    });
  }
});

/**
 * Admin: Manual payment confirmation (for deposits via old table)
 */
app.post('/api/admin/payments/:invoiceId/confirm', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { invoiceId } = req.params;
    const { transactionHash } = req.body;

    // Try new payment_invoices table first
    let { data: invoice, error } = await supabaseAdmin
      .from('payment_invoices')
      .select('*')
      .eq('invoice_id', invoiceId)
      .single();

    // Fall back to old deposits table
    if (error || !invoice) {
      const { data: oldDeposit, error: oldError } = await supabaseAdmin
        .from('deposits')
        .select('*')
        .eq('invoice_id', invoiceId)
        .single();

      if (oldError || !oldDeposit) {
        return res.status(404).json({ 
          success: false, 
          error: 'Invoice not found' 
        });
      }

      // Process old deposit confirmation
      if (oldDeposit.status !== 'pending') {
        return res.status(400).json({ 
          success: false, 
          error: `Already ${oldDeposit.status}` 
        });
      }

      // Atomic confirm (wallet credit + credit marker in one transaction), then
      // attempt referral activation. Qualification is the platform minimum
      // deposit (self-guarded, exactly-once) rather than strictly the first
      // confirmed deposit.
      const confirmation = await confirmLegacyDeposit(oldDeposit);
      if (!confirmation.credited && !confirmation.duplicate) {
        console.error('[admin/payments/confirm] legacy deposit not credited:', confirmation.error);
        if (confirmation.status) {
          return res.status(400).json({ success: false, error: `Already ${confirmation.status}` });
        }
        return res.status(500).json({ success: false, error: 'Confirmation failed' });
      }

      if (confirmation.credited) {
        await activateReferralOnQualification(oldDeposit.user_id, 'first_deposit', {
          amount: oldDeposit.amount,
          network: oldDeposit.network
        });
      }

      return res.json({
        success: true,
        message: 'Old deposit confirmed',
        amount: oldDeposit.amount
      });
    }

    // Confirm new payment invoice
    if (invoice.status !== 'pending') {
      return res.status(400).json({ 
        success: false, 
        error: `Already ${invoice.status}` 
      });
    }

    // Use atomic function for confirmation
    const result = await paymentService.confirmPaymentFallback(
      invoice.id,
      invoice.user_id,
      invoice.amount_usd,
      transactionHash || `admin_${req.user.id}_${Date.now()}`
    );

    res.json({
      success: true,
      message: 'Payment confirmed',
      result
    });
  } catch (error) {
    console.error('[Admin] Confirm payment error:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message || 'Failed to confirm payment' 
    });
  }
});

// ---------- Withdraw ----------
app.post('/api/withdraw/request', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated withdrawal only - never debits a real wallet,
  // never enters the production withdrawals queue/table.
  if (await sandboxHandled(req, res, handleSandboxWithdrawRequest)) return;
  const { amount, address } = req.body;
  const userId = req.user.id;

  // PRODUCTION-ONLY Gate 1 — FIRST-DEPOSIT PRIORITY. A production account that
  // has NEVER made a real qualifying deposit must see the clear first-deposit
  // requirement FIRST — before the verification prompt, the $700 minimum, the
  // balance, the address, or the completed-trade count. This covers both a user
  // who only holds the $50 promotional credit (no trades) and one who traded
  // that credit and realised a profit. The single exception is the existing
  // referral-earnings rule: genuinely earned referral income may be withdrawn
  // without a deposit, so a request fully covered by it is not blocked here.
  //
  // MARKETING_SANDBOX never reaches this code — sandboxHandled() returned above
  // — so the sandbox's balance-only withdrawal behavior is untouched. This is
  // an ORDERING/priority change only: every existing requirement below keeps its
  // exact meaning and is still enforced.
  const hasDeposit = await hasConfirmedDeposit(userId);
  const referral = await getGenuinelyEarnedReferralEarnings(userId);
  // The referral-earnings exception requires a positive request not exceeding
  // the genuinely earned (server-derived, bucket-capped) amount.
  const requestedAmount = Number(amount) || 0;
  const referralFunded = requestedAmount > 0 && requestedAmount <= referral.available;
  if (!hasDeposit && !referralFunded) {
    return res.status(400).json({
      error: 'A qualifying first deposit is required before you can withdraw your promotional credit or trading profits.',
      depositRequired: true,
      requiresFirstDeposit: true,
      code: 'FIRST_DEPOSIT_REQUIRED'
    });
  }

  // Gate 2 — Identity Verification (KYC). REQUIRED (management decision): a
  // withdrawal needs an APPROVED verification status, so an account that has
  // deposited and traded is asked for its ID FIRST — before the minimum amount,
  // the balance, the completed-trade count or the address — and only after
  // approval does the flow reach the $700 minimum. This is the same response
  // shape the UI has always consumed (verificationRequired + redirectTo), so the
  // frontend needs no change; the flag can still disable the requirement with
  // WITHDRAWAL_REQUIRES_VERIFICATION=false.
  if (WITHDRAWAL_REQUIRES_VERIFICATION) {
    const verificationStatus = await kycService.getVerificationStatus(userId);
    if (verificationStatus !== VERIFICATION_STATUS.APPROVED) {
      return res.status(400).json({
        error: 'Identity verification required',
        verificationRequired: true,
        status: verificationStatus,
        redirectTo: '/#/verification'
      });
    }
  }

  // PRESERVED: All existing withdrawal business logic (unchanged order/meaning).
  // Minimum withdrawal is $700 (MIN_WITHDRAWAL_USD) and is enforced here — the
  // authoritative gate; the UI only surfaces it at the withdrawal stage.
  const wallet = await getWallet(userId);
  if (!amount || amount < MIN_WITHDRAWAL_USD) return res.status(400).json({ error: 'Min $' + MIN_WITHDRAWAL_USD });

  // Referral-earnings exception (management decision): genuinely earned
  // referral income must NOT require placing a trade before withdrawal. The
  // eligible amount is derived SERVER-SIDE from real referral rewards, capped by
  // the referral-earnings bucket
  // (wallets.bonus_balance), so it can never be manufactured, inflated, or
  // reused. The client cannot influence any of it.
  const liveBalance = Number(wallet.live_balance) || 0;
  const { count } = await supabaseAdmin.from('transactions').select('*', { count: 'exact', head: true }).eq('user_id', userId).eq('type', 'Trade Executed');
  const hasTrade = count >= 1;
  const requirementsMet = hasTrade && hasDeposit;

  // Decide which bucket funds the withdrawal. A fully qualified user keeps the
  // exact existing behavior (live balance first). Referral earnings held in the
  // referral bucket are always withdrawable — even before a trade/deposit.
  let fromLive = 0;
  let fromBonus = 0;
  if (requirementsMet) {
    if (amount > liveBalance + referral.available) return res.status(400).json({ error: 'Insufficient balance' });
    fromLive = Math.min(amount, liveBalance);
    fromBonus = Math.round((amount - fromLive) * 100) / 100;
  } else if (amount <= referral.available) {
    fromBonus = amount;
  } else if (amount > liveBalance) {
    // Existing balance requirement (unchanged meaning/precedence).
    return res.status(400).json({ error: 'Insufficient balance' });
  }

  if (!address || address.length < 10) return res.status(400).json({ error: 'Valid address required' });

  if (!requirementsMet && fromBonus === 0) {
    if (!hasTrade) return res.status(400).json({ error: 'Complete at least 1 trade first' });
    // Reaching here requires a confirmed deposit: the first-deposit requirement
    // is enforced as Gate 1 above (it now takes priority over the verification
    // prompt), so without a completed trade the deposit requirement is already
    // satisfied and the only unmet requirement is the completed trade.
  }

  // All existing withdrawal logic continues unchanged, except that the portion
  // covered by genuinely earned referral earnings debits the referral-earnings
  // bucket that actually holds those funds. Ordinary withdrawals debit
  // live_balance exactly as before. Deposits, promotional credit, and ordinary
  // trading profits can never take the referral path (fromBonus is only > 0 for
  // genuinely earned referral income, capped by the referral bucket).
  if (fromLive > 0) await updateWallet(userId, 'live_balance', -fromLive);
  if (fromBonus > 0) await updateWallet(userId, 'bonus_balance', -fromBonus);
  await addTransaction(userId, 'Withdraw', -amount, 'To ' + address.slice(0,6) + '...');
  const { data, error } = await supabaseAdmin.from('withdrawals').insert({ user_id: userId, amount, address, status: 'pending' }).select().single();
  if (error) throw error;
  res.json({ id: data.id, amount, address, status: 'pending', message: 'Withdrawal submitted.' });
});

app.get('/api/withdraw/history', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: reads simulated withdrawals only.
  if (await sandboxHandled(req, res, handleSandboxWithdrawHistory)) return;
  const { data, error } = await supabaseAdmin.from('withdrawals').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(20);
  if (error) throw error;
  // `receiptAvailable` is the ONLY signal the dashboard needs to decide whether to
  // show Share / Copy Receipt. The public token is never part of this response: the
  // client asks for the link (POST below) only when the customer clicks.
  const rows = Array.isArray(data) ? data : [];
  res.set('Cache-Control', 'no-store');
  res.json(rows.map((row) => Object.assign({}, row, {
    receiptAvailable: WithdrawalReceipts.isReceiptEligible(row, ENV_PRODUCTION)
  })));
});

/**
 * Create (or fetch) the shareable receipt link for one of the caller's own
 * withdrawals. Idempotent by construction, so the buttons can be clicked twice.
 *
 * Only a COMPLETED withdrawal qualifies: 'approved' is an authorisation, not a
 * payment, and publishing a receipt for it would contradict our own email.
 * Scoped to req.user.id, so it can never mint a link for someone else's row.
 */
app.post('/api/withdrawals/:id/receipt', authMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return res.status(404).json({ error: 'Not found', code: 'RECEIPT_NOT_FOUND' });
  }
  // MARKETING_SANDBOX withdrawals live in their own table and can never be keyed
  // into public.withdrawal_receipts (its ids are production ids). They get a
  // signed, clearly-simulated demo link instead - never a production receipt.
  if (await isMarketingSandboxUser(req.user.id)) {
    return sendSandboxWithdrawalReceipt(req, res, id);
  }
  const { data, error } = await supabaseAdmin.from('withdrawals')
    .select('id, user_id, status, amount, created_at')
    .eq('id', id)
    .eq('user_id', req.user.id)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    // Same answer whether the row belongs to someone else or does not exist.
    return res.status(404).json({ error: 'Not found', code: 'RECEIPT_NOT_FOUND' });
  }
  if (String(data.status || '').trim().toLowerCase() !== 'completed') {
    return res.status(409).json({
      error: 'A receipt is available only after the withdrawal is completed.',
      code: 'RECEIPT_NOT_AVAILABLE'
    });
  }
  const created = await WithdrawalReceipts.createWithdrawalReceipt({
    admin: supabaseAdmin,
    withdrawalId: id
  });
  if (!created.ok) {
    return res.status(created.missing ? 503 : 404).json({
      error: 'Receipt is not available.',
      code: 'RECEIPT_UNAVAILABLE',
      retryable: Boolean(created.missing)
    });
  }
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, url: created.url, reference: created.reference, status: 'completed' });
});

// ---------- KYC Verification ----------
// Get user's verification status with levels
app.get('/api/kyc/status', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const profile = await kycService.getVerificationProfile(userId);
    const documents = await kycService.getUserDocuments(userId);
    const completion = await kycService.checkDocumentCompletion(userId);
    const history = await kycService.getVerificationHistory(userId);
    const level = await kycService.getVerificationLevel(userId);
    // Prefer the profile column and fall back to the newest matching history
    // row, so a resubmission requested before the reason was persisted still
    // shows the reason it was sent back for.
    const reviewReason = resolveReviewReason(profile, history);
    
    res.json({
      profile: profile ? {
        id: profile.id,
        fullLegalName: profile.full_legal_name,
        dateOfBirth: profile.date_of_birth,
        country: profile.country,
        residentialAddress: profile.residential_address,
        status: profile.status,
        submittedAt: profile.submitted_at,
        reviewedAt: profile.reviewed_at,
        rejectionReason: reviewReason,
        // The same stored reason under a name that says what it is for. Populated
        // ONLY while a resubmission is outstanding, so a stale value can never be
        // rendered as an instruction for another status.
        resubmissionReason: profile.status === VERIFICATION_STATUS.RESUBMISSION_REQUIRED
          ? reviewReason : null,
        createdAt: profile.created_at,
        updatedAt: profile.updated_at
      } : null,
      documents: documents.map(d => ({
        id: d.id,
        type: d.document_type,
        originalFilename: d.original_filename,
        fileSize: d.file_size,
        mimeType: d.mime_type,
        uploadedAt: d.upload_completed_at,
        createdAt: d.created_at
      })),
      completion,
      history: history.map(h => ({
        id: h.id,
        previousStatus: h.previous_status,
        newStatus: h.new_status,
        changeSummary: h.change_summary,
        rejectionReason: h.rejection_reason,
        createdAt: h.created_at
      })),
      // Verification levels for progress display
      levels: {
        current: level.current,
        next: level.next,
        progress: level.progress,
        status: level.status,
        message: level.message || null
      }
    });
  } catch (error) {
    console.error('[KYC] Status error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Save/update personal information
// Sandbox accounts must never create real KYC records (screen-recording safety).
async function blockSandboxKyc(req, res) {
  if (await isMarketingSandboxUser(req.user.id)) {
    res.status(403).json({ error: 'Identity verification is not available for marketing sandbox accounts' });
    return true;
  }
  return false;
}

app.post('/api/kyc/personal-info', authMiddleware, async (req, res) => {
  if (await blockSandboxKyc(req, res)) return;
  try {
    const userId = req.user.id;
    const { fullLegalName, dateOfBirth, country, residentialAddress } = req.body;
    
    // Validation
    if (!fullLegalName || fullLegalName.length < 2) {
      return res.status(400).json({ error: 'Full legal name is required (min 2 characters)' });
    }
    if (!dateOfBirth) {
      return res.status(400).json({ error: 'Date of birth is required' });
    }
    if (!country) {
      return res.status(400).json({ error: 'Country is required' });
    }
    if (!residentialAddress || residentialAddress.length < 5) {
      return res.status(400).json({ error: 'Residential address is required (min 5 characters)' });
    }
    
    // Check age (must be 18+)
    const dob = new Date(dateOfBirth);
    const today = new Date();
    let age = today.getFullYear() - dob.getFullYear();
    const monthDiff = today.getMonth() - dob.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < dob.getDate())) {
      age--;
    }
    if (age < 18) {
      return res.status(400).json({ error: 'You must be at least 18 years old to verify' });
    }
    
    const profile = await kycService.upsertVerificationProfile(userId, {
      fullLegalName,
      dateOfBirth,
      country,
      residentialAddress
    });
    
    res.json({ 
      success: true, 
      message: 'Personal information saved',
      status: profile.status
    });
  } catch (error) {
    console.error('[KYC] Personal info error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Upload document
// The body parser is route-scoped (see kycUploadBodyParser) because a document is
// sent as base64 JSON: the global 100kb ceiling rejected any real photo with 413.
app.post('/api/kyc/upload', authMiddleware, kycUploadBodyParser, async (req, res) => {
  if (await blockSandboxKyc(req, res)) return;
  try {
    const userId = req.user.id;
    
    // For now, accept base64 encoded files in JSON format
    const { documentType, fileData, fileName, mimeType } = req.body || {};
    
    if (!documentType || !fileData || !fileName || !mimeType) {
      return res.status(400).json({ error: 'Missing required fields: documentType, fileData, fileName, mimeType' });
    }
    
    // Validate document type
    const validTypes = ['national_id_front', 'national_id_back', 'passport', 'drivers_license_front', 'drivers_license_back', 'selfie_with_id'];
    if (!validTypes.includes(documentType)) {
      return res.status(400).json({ error: 'Invalid document type' });
    }
    
    // Decode base64 file
    let buffer;
    try {
      buffer = Buffer.from(fileData, 'base64');
    } catch (e) {
      return res.status(400).json({ error: 'Invalid file data encoding' });
    }
    
    const file = {
      originalname: fileName,
      mimetype: mimeType,
      buffer: buffer
    };
    
    const document = await kycService.uploadDocument(userId, documentType, file);
    
    res.json({
      success: true,
      message: 'Document uploaded successfully',
      document: {
        id: document.id,
        type: document.document_type,
        originalFilename: document.original_filename,
        fileSize: document.file_size
      }
    });
  } catch (error) {
    console.error('[KYC] Upload error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Delete document
app.delete('/api/kyc/document/:documentId', authMiddleware, async (req, res) => {
  if (await blockSandboxKyc(req, res)) return;
  try {
    const userId = req.user.id;
    const { documentId } = req.params;
    
    await kycService.deleteDocument(userId, documentId);
    
    res.json({ success: true, message: 'Document deleted' });
  } catch (error) {
    console.error('[KYC] Delete document error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Submit for review
app.post('/api/kyc/submit', authMiddleware, async (req, res) => {
  if (await blockSandboxKyc(req, res)) return;
  try {
    const userId = req.user.id;
    
    const profile = await kycService.submitForReview(userId);
    
    // Send notification email
    const user = await getUser(userId);
    if (user && getResendClient()) {
      try {
        const mail = buildSubmittedEmail({ userName: user.name });
        await getResendClient().emails.send({
          from: EMAIL_CONFIG.from,
          to: user.email,
          subject: mail.subject,
          html: mail.html
        });
      } catch (emailError) {
        console.error('[KYC] Email error:', emailError);
      }
    }
    
    res.json({
      success: true,
      message: 'Verification submitted for review',
      status: profile.status
    });
  } catch (error) {
    console.error('[KYC] Submit error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get document for viewing (returns base64)
app.get('/api/kyc/document/:documentId', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const { documentId } = req.params;
    const isAdmin = req.user.is_admin;
    
    // SECURITY: Returns signed URL with expiration instead of direct file access
    const document = await kycService.getDocument(userId, documentId, isAdmin);
    
    res.json({
      id: document.id,
      type: document.document_type,
      originalFilename: document.original_filename,
      mimeType: document.mime_type,
      // Return signed URL instead of file buffer
      signedUrl: document.signed_url,
      signedUrlExpiresIn: document.signed_url_expires_in
    });
  } catch (error) {
    console.error('[KYC] Get document error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Check if user can withdraw (combined check)
app.get('/api/kyc/can-withdraw', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    // MARKETING_SANDBOX: withdrawals are simulated and skip KYC by design.
    // The sandbox withdraw route enforces its own (balance-only) rules; this
    // read-only capability check just lets the UI proceed for demos. It does
    // NOT grant any production withdrawal capability (that path still branches
    // to the simulated handler server-side).
    if (await isMarketingSandboxUser(userId)) {
      return res.json({ canWithdraw: true, verificationStatus: 'sandbox', message: 'Sandbox withdrawal (simulated)' });
    }
    const status = await kycService.getVerificationStatus(userId);
    const isVerified = status === VERIFICATION_STATUS.APPROVED;
    
    // The capability response drives the whole frontend withdrawal flow, so the
    // UI and the API can never disagree: an unverified account gets
    // canWithdraw:false and is shown the security-verification screen instead of
    // the $700 minimum. WITHDRAWAL_REQUIRES_VERIFICATION=false restores the
    // pass-through behaviour for operators who need it.
    const requiresVerification = WITHDRAWAL_REQUIRES_VERIFICATION;
    res.json({
      canWithdraw: requiresVerification ? isVerified : true,
      verificationRequired: requiresVerification && !isVerified,
      verificationStatus: status,
      message: isVerified
        ? 'Identity verified'
        : requiresVerification
          ? (status === 'pending_review' ? 'Verification pending review' : 'Identity verification required')
          : 'Verification not required for withdrawals'
    });
  } catch (error) {
    console.error('[KYC] Can withdraw error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ---------- Admin KYC Management ----------
// Get KYC verification list
app.get('/api/admin/kyc/verifications', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { status, search, limit = 50, offset = 0 } = req.query;
    
    const filters = {};
    if (status) filters.status = status;
    if (search) filters.search = search;
    filters.limit = parseInt(limit);
    filters.offset = parseInt(offset);
    
    const verifications = await kycService.searchVerifications(filters);
    
    // Get document counts for each verification
    const enrichedVerifications = await Promise.all(verifications.map(async (v) => {
      const docs = await kycService.getDocumentsByVerificationId(v.id);
      return {
        id: v.id,
        userId: v.user_id,
        userName: v.users?.name,
        userEmail: v.users?.email,
        fullLegalName: v.full_legal_name,
        country: v.country,
        status: v.status,
        submittedAt: v.submitted_at,
        createdAt: v.created_at,
        updatedAt: v.updated_at,
        documentCount: docs.length,
        documents: docs.map(d => ({
          id: d.id,
          type: d.document_type,
          originalFilename: d.original_filename,
          fileSize: d.file_size
        }))
      };
    }));
    
    res.json(enrichedVerifications);
  } catch (error) {
    console.error('[Admin KYC] List error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get KYC verification details
app.get('/api/admin/kyc/verification/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const details = await kycService.getVerificationDetails(id);
    
    res.json({
      id: details.id,
      userId: details.user_id,
      userName: details.users?.name,
      userEmail: details.users?.email,
      fullLegalName: details.full_legal_name,
      dateOfBirth: details.date_of_birth,
      country: details.country,
      residentialAddress: details.residential_address,
      status: details.status,
      submittedAt: details.submitted_at,
      reviewedAt: details.reviewed_at,
      rejectionReason: details.rejection_reason,
      documents: details.documents.map(d => ({
        id: d.id,
        type: d.document_type,
        originalFilename: d.original_filename,
        fileSize: d.file_size,
        mimeType: d.mime_type
      })),
      history: details.history.map(h => ({
        id: h.id,
        previousStatus: h.previous_status,
        newStatus: h.new_status,
        changeSummary: h.change_summary,
        rejectionReason: h.rejection_reason,
        createdAt: h.created_at
      }))
    });
  } catch (error) {
    console.error('[Admin KYC] Details error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get document for admin (returns signed URL)
app.get('/api/admin/kyc/document/:documentId', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { documentId } = req.params;
    const adminId = req.user.id;
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.headers['user-agent'];
    
    // SECURITY: Log admin access for audit trail
    await kycService.logDocumentAccess(adminId, documentId, ipAddress, userAgent);
    
    // Get document with signed URL (admin bypass)
    const document = await kycService.getDocument(null, documentId, true);
    
    res.json({
      id: document.id,
      type: document.document_type,
      originalFilename: document.original_filename,
      mimeType: document.mime_type,
      // Return signed URL instead of file buffer
      signedUrl: document.signed_url,
      signedUrlExpiresIn: document.signed_url_expires_in
    });
  } catch (error) {
    console.error('[Admin KYC] Get document error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Download a KYC document as an attachment.
//
// SECURITY:
// - admin only (authMiddleware + adminMiddleware) and ids only in the URL: the
//   browser never supplies a storage path, a filename or a MIME type;
// - the document must belong to the verification submission named in the URL,
//   so an id from another submission or another customer answers 404;
// - the bytes are streamed from the private bucket by the server (no signed URL
//   or storage path is ever returned to the client);
// - the response is an attachment with a trusted type, a sanitized filename and
//   nosniff, so a crafted document cannot execute in an admin's browser.
app.get('/api/admin/kyc/verification/:verificationId/documents/:documentId/download', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const verificationId = String(req.params.verificationId);
    const documentId = String(req.params.documentId);

    if (!/^\d{1,19}$/.test(verificationId) || !/^\d{1,19}$/.test(documentId)) {
      return res.status(400).json({ error: 'Invalid document reference' });
    }

    const adminId = req.user.id;
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.headers['user-agent'];

    const document = await kycService.getDocumentForDownload(verificationId, documentId);

    // SECURITY: audit the download before any bytes leave the server.
    await kycService.logDocumentAccess(adminId, documentId, ipAddress, userAgent);

    res.setHeader('Content-Type', document.mimeType);
    res.setHeader('Content-Disposition', document.contentDisposition);
    res.setHeader('Content-Length', String(document.buffer.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    return res.end(document.buffer);
  } catch (error) {
    const status = error && error.status ? error.status : 500;
    if (status >= 500) {
      console.error('[Admin KYC] Download error:', error && error.message);
    }
    let message = 'Failed to download document';
    if (error && error.code === 'DOCUMENT_NOT_FOUND') message = 'Document not found';
    else if (error && error.code === 'UNSUPPORTED_DOCUMENT_TYPE') message = 'Unsupported document type';
    return res.status(status).json({ error: message });
  }
});

// Approve verification
app.post('/api/admin/kyc/verification/:id/approve', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const adminId = req.user.id;
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.headers['user-agent'];
    
    const result = await kycService.adminReview(adminId, id, 'approved', '', ipAddress, userAgent);
    
    // Send notification email
    const details = await kycService.getVerificationDetails(id);
    const user = await getUser(details.user_id);
    if (user && getResendClient()) {
      try {
        const mail = buildApprovedEmail({ userName: user.name });
        await getResendClient().emails.send({
          from: EMAIL_CONFIG.from,
          to: user.email,
          subject: mail.subject,
          html: mail.html
        });
      } catch (emailError) {
        console.error('[Admin KYC] Email error:', emailError);
      }
    }
    
    res.json({ success: true, message: 'Verification approved', status: result.status });
  } catch (error) {
    console.error('[Admin KYC] Approve error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Reject verification
app.post('/api/admin/kyc/verification/:id/reject', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String((req.body && req.body.reason) || '').trim();
    const adminId = req.user.id;
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.headers['user-agent'];
    
    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ error: 'Rejection reason is required' });
    }
    
    const result = await kycService.adminReview(adminId, id, 'rejected', reason, ipAddress, userAgent);
    
    // Send notification email
    const details = await kycService.getVerificationDetails(id);
    const user = await getUser(details.user_id);
    if (user && getResendClient()) {
      try {
        const mail = buildRejectionEmail({ userName: user.name, reason: reason });
        await getResendClient().emails.send({
          from: EMAIL_CONFIG.from,
          to: user.email,
          subject: mail.subject,
          html: mail.html
        });
      } catch (emailError) {
        console.error('[Admin KYC] Email error:', emailError);
      }
    }
    
    res.json({ success: true, message: 'Verification rejected', status: result.status });
  } catch (error) {
    console.error('[Admin KYC] Reject error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Request resubmission
app.post('/api/admin/kyc/verification/:id/resubmission', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String((req.body && req.body.reason) || '').trim();
    const adminId = req.user.id;
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.headers['user-agent'];
    
    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ error: 'Reason for resubmission is required' });
    }
    
    const result = await kycService.adminReview(adminId, id, 'requested_resubmission', reason, ipAddress, userAgent);
    
    // Send notification email
    const details = await kycService.getVerificationDetails(id);
    const user = await getUser(details.user_id);
    if (user && getResendClient()) {
      try {
        const mail = buildResubmissionEmail({ userName: user.name, reason: reason });
        await getResendClient().emails.send({
          from: EMAIL_CONFIG.from,
          to: user.email,
          subject: mail.subject,
          html: mail.html
        });
      } catch (emailError) {
        console.error('[Admin KYC] Email error:', emailError);
      }
    }
    
    res.json({ success: true, message: 'Resubmission requested', status: result.status });
  } catch (error) {
    console.error('[Admin KYC] Resubmission error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get KYC statistics
app.get('/api/admin/kyc/stats', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const stats = await kycService.getAdminStats();
    res.json(stats);
  } catch (error) {
    console.error('[Admin KYC] Stats error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get KYC configuration
app.get('/api/kyc/config', async (req, res) => {
  res.json({
    maxFileSizeMB: 10,
    allowedFormats: ['image/jpeg', 'image/png', 'image/webp'],
    documentTypes: {
      national_id_front: { label: 'National ID (Front)', required: true, category: 'identity' },
      national_id_back: { label: 'National ID (Back)', required: false, category: 'identity' },
      passport: { label: 'Passport', required: true, category: 'identity' },
      drivers_license_front: { label: "Driver's License (Front)", required: true, category: 'identity' },
      drivers_license_back: { label: "Driver's License (Back)", required: false, category: 'identity' },
      selfie_with_id: { label: 'Selfie with ID', required: true, category: 'selfie' }
    }
  });
});

// ---------- Bot ----------
app.post('/api/bot/start', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated bot session only.
  if (await sandboxHandled(req, res, handleSandboxBotStart)) return;
  const userId = req.user.id;
  // SINGLE MODE: trading is Live-only. The former client-supplied 'demo' mode is
  // gone, so no request value can skip the gates below. The balance is read from
  // the server wallet, never from the request.
  const mode = 'live';   // one trading mode; kept for the session row + response
  // LIVE ELIGIBILITY GATE. Live needs BOTH a valid Payhip activation AND a
  // confirmed deposit of at least the platform minimum - neither substitutes for
  // the other, and there is no grandfathering. Runs BEFORE any session write, so
  // an ineligible account can never create a running bot row.
  const eligibility = await getLiveModeEligibility(userId);
  if (!eligibility.eligible) {
    return sendLiveModeRefusal(res, eligibility);
  }
  // FUNDING GATE. Activation buys permission; it never buys capital. A Live
  // account with nothing in it has nothing to trade, so refuse the entry with a
  // funding prompt instead of starting a session that cannot execute.
  // This is a PRESENCE check (balance > 0), not a minimum trading amount: no
  // threshold is re-introduced and the $50 promotional credit still qualifies.
  const fundingWallet = await getWallet(userId).catch(() => null);
  const liveBalance = fundingWallet ? (Number(fundingWallet.live_balance) || 0) : 0;
  if (liveBalance <= 0) {
    // Deposit facts word this refusal too: "make a qualifying deposit" and
    // "your deposit is being confirmed" must not be guessed from a balance that
    // is zero precisely because nothing has been credited yet.
    const dep = await getConfirmedDepositTotal(userId).catch(() => ({ ok: false, total: 0 }));
    const depositSatisfied = dep.ok && dep.total >= PLATFORM_MIN_DEPOSIT;
    const inFlight = depositSatisfied ? { ok: true, total: 0 } : await getPendingDepositTotal(userId).catch(() => ({ ok: false, total: 0 }));
    return res.status(403).json({
      error: 'Add funds to your Live balance before starting Live trading.',
      code: 'LIVE_FUNDING_REQUIRED',
      fundingRequired: true,
      activationRequired: false,
      depositRequired: !depositSatisfied,
      depositSatisfied,
      depositTotal: dep.ok ? dep.total : null,
      depositPending: inFlight.ok ? inFlight.total > 0 : null,
      minDeposit: PLATFORM_MIN_DEPOSIT
    });
  }
  const hasDeposit = await hasConfirmedDeposit(userId).catch(() => false);
  // PROMOTIONAL-CREDIT TRADING CAP (production-only): only a user whose
  // non-deposited Live capital IS the $50 promotional credit (authoritative
  // source-of-funds classification) may not (re)start the bot once $30.00 net
  // realized profit is reached. Referral-funded users and deposited users are
  // NOT promotional-credit users and are never blocked here. A restart is just
  // another start request, so this path closes the bot-restart bypass.
  const promoCreditFunded = await isPromoCreditFunded(userId, hasDeposit);
  if (promoCreditFunded === true) {
    const promoProfit = await getPromoRealizedProfit(userId).catch(() => 0);
    if (isPromoProfitCapReached(promoCreditFunded, promoProfit)) {
      await stopBotSessionForPromoLimit(userId);
      return res.status(403).json(promoLimitBody({ promoRealizedProfit: promoProfit }));
    }
  }
  // TEMPORARY management test: platform-wide profit pause. A restart is just
  // another start request, so this path closes the bot-restart bypass, and the
  // session is fenced stopped so nothing keeps trading in the background.
  if (await isProfitPausedForUser(userId)) {
    await stopBotSessionForProfitPause(userId);
    return res.status(403).json(profitPauseBody());
  }
  // NO minimum trading balance: the MTA gate was removed by management decision
  // (there was only ever one, and it is gone). Any positive balance may start
  // the bot; the only trading restriction that remains is the separate
  // promotional-credit $30 realized-profit cap enforced above.
  // PLATFORM EMERGENCY STOP: while the kill switch is ENGAGED no session may be
  // started. A start request would otherwise create a session that the worker
  // immediately stops, and would leave a phantom "running" row in the admin view.
  // The gate is deliberately deploy-safe: it blocks only when the control row is
  // READABLE and engaged. If the row is missing (migration 027 not yet applied)
  // this route behaves exactly as it did before the worker existed, so shipping
  // the new code can never pause trading platform-wide. The worker itself is
  // strictly fail-closed; it refuses to run at all without a readable row.
  const control = await getWorkerControl();
  if (control.available && control.emergencyStop) {
    return res.status(503).json({
      error: 'Trading is temporarily paused platform-wide. Please try again later.',
      code: 'TRADING_PAUSED',
      emergencyStop: true,
      reason: control.reason || 'emergency_stop'
    });
  }
  // Clear STALE executor state before marking the session running.
  //
  // Migration 029's executor lease (claimed_by / lease_acquired_at /
  // lease_expires_at) and migration 028's heartbeat_at OUTLIVE a previous worker
  // run - a crashed worker, the worker being disabled, or an earlier cutover
  // leaves them set. A restart must not inherit them, otherwise:
  //   * /api/trade would keep treating this session as WORKER-OWNED for up to the
  //     staleness window, refusing the browser user's own trades, and
  //   * the freshly started session would be invisible to the worker's claim RPC
  //     until the old lease expired, because 029 only claims rows whose lease is
  //     NULL or already expired.
  // Clearing them makes a user-initiated Start a clean handover.
  //
  // A LIVE lease is deliberately left ALONE. Only STALE state must not be
  // inherited: clearing an active lease would hand this session to the browser tab
  // while the worker still considers itself its executor, so the two could trade
  // until the worker's next renew fenced it. Leaving it intact keeps the worker the
  // single executor of a session it is actively driving, and the client already
  // yields to that (GET /api/bot/status reports executedBy 'worker' + leaseActive,
  // which drives adoptWorkerOwnership()). A crashed worker's lease simply expires,
  // after which the same Start clears it.
  //
  // `generation` is deliberately NOT bumped here. 029 bumps it on STOP (that bump
  // is what fences a stale executor), and simply clearing claimed_by /
  // lease_expires_at already fences one: its next lease renew returns
  // LEASE_UNCLAIMED (or LEASE_NOT_OWNED when a different instance owns it).
  // Keeping the bump exclusive to the stop path leaves the generation's
  // documented meaning ("bumped on stop/reassignment") intact and avoids an
  // unguarded read-modify-write in this route.
  let hasLiveWorkerLease = false;
  try {
    const { data: currentSession, error: readError } = await supabaseAdmin
      .from('bot_sessions')
      .select('claimed_by, lease_expires_at')
      .eq('user_id', userId)
      .maybeSingle();
    // Fail open to CLEARING: if the state cannot be read, the user must not be
    // stranded behind a lease we cannot prove is live.
    if (!readError) hasLiveWorkerLease = hasActiveWorkerLease(currentSession);
  } catch (e) {
    hasLiveWorkerLease = false;
  }
  const sessionState = {
    user_id: userId,
    is_running: 1,
    mode,
    started_at: new Date().toISOString(),
    stopped_reason: null,
  };
  if (!hasLiveWorkerLease) {
    sessionState.claimed_by = null;
    sessionState.lease_acquired_at = null;
    sessionState.lease_expires_at = null;
    sessionState.heartbeat_at = null;
  }
  const { error: sessionError } = await supabaseAdmin
    .from('bot_sessions')
    .upsert(sessionState, { onConflict: 'user_id' });
  // This write used to be fired and forgotten, so a failure (e.g. the unique
  // index on user_id missing, which makes `ON CONFLICT (user_id)` raise 42P10)
  // answered "started" while persisting nothing: the user saw a running bot and
  // nothing was running it. Surface the failure instead of hiding it. The
  // response shape is deliberately unchanged, so no client can be affected.
  if (sessionError) {
    console.error(JSON.stringify({
      event: 'bot_session_start_failed',
      component: 'Server',
      userId,
      mode,
      code: sessionError.code || null,
      message: sessionError.message
    }));
  }
  res.json({ status: 'started', mode });
});

app.post('/api/bot/stop', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated bot session only.
  if (await sandboxHandled(req, res, handleSandboxBotStop)) return;
  // The one stop path behind the Stop button, logout, the mode switch and the
  // client-side promotional-cap stop. Routed through the FENCED stop so the
  // generation bumps and a stale executor can never renew or trade this session
  // again. Addresses the caller's own session only (req.user.id) and never takes
  // a user id from the request body.
  const result = await stopBotSessionFenced(req.user.id, 'user_stopped', 'user');
  if (!result.stopped && !result.fenced) {
    // Even the fallback update failed: report it instead of claiming a stop.
    return res.status(500).json({ error: 'Failed to stop the bot session', fenced: false });
  }
  res.json({ status: 'stopped', stopped: result.stopped, fenced: result.fenced, generation: result.generation });
});

app.get('/api/bot/status', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated bot session only.
  if (await sandboxHandled(req, res, handleSandboxBotStatus)) return;
  const { data, error } = await supabaseAdmin.from('bot_sessions').select('*').eq('user_id', req.user.id).single();
  if (error && error.code !== 'PGRST116') throw error;
  // Execution truth: a session is only REALLY trading when a fresh heartbeat
  // exists (the server-side worker is the only thing that writes one). The
  // legacy browser engine never writes a heartbeat, so its sessions report
  // executedBy:'browser' and stale:true.
  const heartbeatAt = data ? data.heartbeat_at : null;
  const heartbeatAgeMs = heartbeatAt ? Date.now() - Date.parse(heartbeatAt) : null;
  const hasExecutorHeartbeat = Number.isFinite(heartbeatAgeMs) && heartbeatAgeMs <= WORKER_STALE_HEARTBEAT_MS;
  // EXECUTOR LEASE observability (migration 029): the authoritative "a worker
  // owns this session right now" signal - the same predicate the /api/trade
  // guard uses. claimedBy is an internal worker instance id, never a token,
  // secret or credential.
  const leaseActive = data ? hasActiveWorkerLease(data) : false;
  // TEMPORARY management test: platform-wide profit pause. Server-authoritative
  // and the ONLY signal the app uses to show the pop-up. Fails open.
  const profitPaused = await isProfitPausedForUser(req.user.id);
  res.json({
    isRunning: data ? data.is_running===1 : false,
    mode: (data && data.mode) || 'live',
    startedAt: data ? data.started_at : null,
    heartbeatAt,
    heartbeatAgeMs,
    tickCount: data ? (data.tick_count || 0) : 0,
    stoppedReason: data ? (data.stopped_reason || null) : null,
    // 'worker' = durable server-side executor, 'browser' = tab-bound legacy loop
    executedBy: hasExecutorHeartbeat ? 'worker' : 'browser',
    stale: !hasExecutorHeartbeat,
    // --- executor lease (migration 029) ---
    claimedBy: data ? (data.claimed_by || null) : null,
    leaseAcquiredAt: data ? (data.lease_acquired_at || null) : null,
    leaseExpiresAt: data ? (data.lease_expires_at || null) : null,
    leaseActive,
    generation: data ? Number(data.generation || 0) : 0,
    // TEMPORARY management test: true while the account is under the profit
    // pause (bot stopped until a new confirmed deposit). 0-threshold disables.
    profitPaused,
    // The active threshold (display only: the client renders it in its prompt so
    // the figure can never drift from the one the server enforces).
    profitPauseThreshold: PROFIT_PAUSE_USD
  });
});

// ---------- Admin: server-side trading worker control ----------
// Read-only status plus the platform-wide KILL SWITCH. No trade is ever
// executed here; engaging the stop also marks every running session stopped so
// nothing trades again until it is explicitly cleared.
app.get('/api/admin/bot/worker-status', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    res.json(await getWorkerStatus());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/bot/emergency-stop', authMiddleware, adminMiddleware, async (req, res) => {
  const reason = (req.body && req.body.reason) || 'manual_admin_stop';
  const engagedBy = (req.user && (req.user.email || req.user.id)) ? String(req.user.email || req.user.id) : 'admin';
  const nowIso = new Date().toISOString();
  try {
    const { error } = await supabaseAdmin
      .from('bot_worker_control')
      .upsert({ id: 1, emergency_stop: true, reason, engaged_by: engagedBy, engaged_at: nowIso, updated_at: nowIso }, { onConflict: 'id' });
    if (error) throw error;
    // Mark every running session stopped through the FENCED stop, so each
    // session's generation bumps and no stale executor can resume it. Falls back
    // to the unfenced bulk update inside stopBotSessionFenced when 029 is not
    // applied yet.
    const { data: sessions } = await supabaseAdmin.from('bot_sessions').select('user_id').eq('is_running', 1);
    const ids = (Array.isArray(sessions) ? sessions : []).map((s) => s.user_id);
    let sessionsStopped = 0;
    let sessionsStopError = null;
    let sessionsFenced = true;
    for (const id of ids) {
      const outcome = await stopBotSessionFenced(id, 'emergency_stop', engagedBy);
      if (outcome.stopped) sessionsStopped++;
      if (!outcome.fenced) sessionsFenced = false;
      if (!outcome.stopped && outcome.error) sessionsStopError = outcome.error;
    }
    // Report TRUTHFULLY: the kill switch is engaged either way (the worker
    // refuses to trade while it is), but never claim sessions were stopped
    // when the write failed.
    console.log(JSON.stringify({ event: 'emergency_stop_engaged', component: 'Server', by: engagedBy, reason, sessionsStopped, sessionsFenced, sessionsStopError }));
    res.json({ ok: true, emergencyStop: true, reason, engagedBy, sessionsStopped, sessionsFenced, sessionsStopError });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/bot/emergency-stop/clear', authMiddleware, adminMiddleware, async (req, res) => {
  const clearedBy = (req.user && (req.user.email || req.user.id)) ? String(req.user.email || req.user.id) : 'admin';
  try {
    const { error } = await supabaseAdmin
      .from('bot_worker_control')
      .upsert({ id: 1, emergency_stop: false, reason: null, engaged_by: null, engaged_at: null, updated_at: new Date().toISOString() }, { onConflict: 'id' });
    if (error) throw error;
    console.log(JSON.stringify({ event: 'emergency_stop_cleared', component: 'Server', by: clearedBy }));
    res.json({ ok: true, emergencyStop: false });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- Trade (server-authoritative realized P&L) ----------
// Records a realized trade atomically via the record_trade_safe() SECURITY
// DEFINER function (idempotency key -> FOR UPDATE wallet lock -> double-check
// -> live_balance += amount (clamped at 0) -> trades ledger + transactions
// row of type='Trade Executed'). The returned newBalance is the authoritative
// balance; clients reconcile to it. Mirrors the credit_payment_safe pattern
// used for deposits. Demo/bonus modes stay client-side (no server wallet).
app.post('/api/trade', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated trade recording only (sandbox_record_trade;
  // record_trade_safe and the production trades/wallets tables are untouched).
  if (await sandboxHandled(req, res, handleSandboxTrade)) return;
  try {
    const userId = req.user.id;
    // LIVE MODE ELIGIBILITY GATE. A trade is a Live Mode action, so it needs the
    // SAME two facts as /api/bot/start: a valid Payhip activation AND a confirmed
    // deposit of at least the platform minimum. Enforced here as well because a
    // direct API call must not be able to skip the bot screen. Checked before any
    // balance read or ledger write.
    {
      const eligibility = await getLiveModeEligibility(userId);
      if (!eligibility.eligible) {
        return sendLiveModeRefusal(res, eligibility);
      }
    }
    const { amount, asset, detail, idempotencyKey } = req.body;

    if (typeof amount !== 'number' || !isFinite(amount) || amount === 0) {
      return res.status(400).json({ error: 'Invalid trade amount' });
    }
    // Bound the magnitude: a single trade cannot move the balance by more than
    // the current balance (protects against absurd client-supplied losses).
    const wallet = await getWallet(userId);
    const currentBalance = Number(wallet.live_balance) || 0;
    if (Math.abs(amount) > Math.max(currentBalance, 1)) {
      return res.status(400).json({ error: 'Trade amount exceeds balance' });
    }
    // PROMOTIONAL-CREDIT TRADING CAP (production-only). Only a user whose
    // non-deposited Live capital IS the $50 promotional credit is restricted —
    // the classification is by AUTHORITATIVE source of funds, so deposited
    // users and referral-funded users (who converted referral earnings into
    // Live balance) are never capped. Enforced BEFORE the RPC, which blocks
    // DIRECT API calls, not just the frontend button.
    const hasDeposit = await hasConfirmedDeposit(userId).catch(() => false);
    const promoCreditFunded = await isPromoCreditFunded(userId, hasDeposit);
    if (promoCreditFunded === true) {
      const promoProfit = await getPromoRealizedProfit(userId).catch(() => 0);
      if (isPromoProfitCapReached(promoCreditFunded, promoProfit)) {
        await stopBotSessionForPromoLimit(userId);
        return res.status(403).json(promoLimitBody({ promoRealizedProfit: promoProfit }));
      }
    }
    // TEMPORARY management test: platform-wide profit pause. Applies to EVERY
    // production user (the promo cap above already covers promo-funded ones).
    // Enforced BEFORE the RPC, so it blocks direct API calls too.
    if (await isProfitPausedForUser(userId)) {
      await stopBotSessionForProfitPause(userId);
      return res.status(403).json(profitPauseBody());
    }
    // SINGLE-ENGINE GUARD (cutover safety): while a server-side worker owns this
    // session (an ACTIVE migration-029 executor lease, or a fresh heartbeat) the
    // browser tab must not drive it. This is server-enforced, so it does not
    // depend on the client cooperating, and with no worker running the lease and
    // the heartbeat are both NULL, so production behaviour is unchanged.
    //
    // This check is a read-then-write: a worker can claim the session immediately
    // AFTER it returns false. That residual race is closed authoritatively in the
    // database by migration 031's trigger on `trades`, evaluated inside the write
    // below - see the WORKER_OWNED_CODE mapping after the RPC call.
    if (await isWorkerOwnedSession(userId)) {
      return res.status(409).json(workerOwnedBody());
    }
    // 2-dp precision to match DECIMAL(18,2).
    const amount2dp = Math.round(amount * 100) / 100;
    const key = (idempotencyKey && String(idempotencyKey).trim()) ||
      `trade_${userId}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

    const { data, error } = await supabaseAdmin.rpc('record_trade_safe', {
      p_user_id: userId,
      p_amount: amount2dp,
      p_idempotency_key: key,
      p_mode: 'live',
      p_asset: asset || null,
      p_detail: detail || null,
    });
    if (error) throw error;

    const result = (data && typeof data === 'object') ? data : { success: false, error: 'Invalid response from record_trade_safe' };
    if (!result.success) {
      // Migration 026's defence-in-depth trigger raises this code when a
      // concurrent request slipped past the pre-check above; surface the same
      // machine-readable response and keep the bot stopped.
      if (String(result.error || '').includes(PROMO_LIMIT_CODE)) {
        await stopBotSessionForPromoLimit(userId);
        return res.status(403).json(promoLimitBody());
      }
      // Migration 031's defence-in-depth trigger raises this code when a worker
      // claimed the session between the guard above and this write (the residual
      // read-then-write race). Nothing was recorded; return the same 409 the
      // pre-check returns so the browser loop yields to the worker.
      if (String(result.error || '').includes(WORKER_OWNED_CODE)) {
        return res.status(409).json(workerOwnedBody());
      }
      return res.status(400).json({ error: result.error || 'Trade recording failed' });
    }
    // The referral program pays ONLY the one-time 20%-of-initial-qualifying-
    // deposit reward (on the referred user's qualifying deposit). There is no
    // downline profit-share commission: a trade never credits the referrer, so
    // this route does not touch referral wallets at all.
    // Re-read today's realized P&L from the ledger after the (idempotent) write
    // so the client can reconcile "Today's P&L" to the exact server-persisted
    // total. record_trade_safe() itself is unchanged; this is a read-only sum.
    // Event notifications, idempotent by key and fail-soft: the first completed
    // trade is recorded once ever, and a promotional-credit account that has
    // started trading (with no confirmed deposit) gets the one-time
    // "make a deposit" nudge. Neither write can affect the trade just persisted.
    if (!result.duplicate) {
      await emitNotificationSafe(userId, 'first_trade', 'firstTrade', {});
      if (promoCreditFunded === true) {
        await emitNotificationSafe(userId, 'promo_first_trade', 'promoFirstTrade', {});
      }
    }
    const todayRealizedPnl = await getTodayRealizedPnl(userId).catch(() => 0);
    // Promotional-credit cap state AFTER this (idempotent) write. When the trade
    // that reached $30.00 lands, the bot is stopped immediately and the response
    // tells the client to keep it stopped; a confirmed deposit clears it again.
    const promoProfitAfter = promoCreditFunded === true ? await getPromoRealizedProfit(userId).catch(() => 0) : 0;
    const promoLimitReached = isPromoProfitCapReached(promoCreditFunded, promoProfitAfter);
    if (promoLimitReached) await stopBotSessionForPromoLimit(userId);
    res.json({
      success: true,
      duplicate: !!result.duplicate,
      tradeId: result.trade_id,
      appliedAmount: Number(result.applied_amount),
      newBalance: Number(result.new_balance),
      todayRealizedPnl: Number(todayRealizedPnl) || 0,
      promoLimitReached,
      // Classification could not be read (structured log emitted): reported
      // explicitly so the client never treats it as definitively promo-funded.
      promoClassificationUnknown: promoCreditFunded === null,
      promoRealizedProfit: Number(promoProfitAfter) || 0,
    });
  } catch (err) {
    console.error('[POST /api/trade]', err);
    res.status(500).json({ error: 'Server error recording trade' });
  }
});

// ---------- Transactions ----------
app.get('/api/transactions', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: reads the simulated transaction log only.
  if (await sandboxHandled(req, res, handleSandboxTransactions)) return;
  const { data, error } = await supabaseAdmin.from('transactions').select('id, type, amount, detail, created_at').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(100);
  if (error) throw error;
  res.json(data);
});

// ---------- Equity Performance (read-only) ----------
// The dashboard chart must reconcile with PERSISTED records, so it is derived
// from the realised ledger plus the authoritative wallet balance instead of a
// client-side sample buffer (see services/EquityPerformance.js for the basis).
// Read-only: no wallet, trade or transaction is written by this route.
const EQUITY_MAX_ROWS = 2000;

/** Ascending realised-trade rows for the window (bounded, newest kept). */
async function readEquityRows(table, userId, sinceIso) {
  const base = () => {
    let q = supabaseAdmin
      .from(table)
      .select('amount, balance_after, created_at')
      .eq('user_id', userId);
    // Production trades carry a mode; sandbox_trades has no such column.
    if (table === 'trades') q = q.eq('mode', 'live');
    if (sinceIso) q = q.gte('created_at', sinceIso);
    return q;
  };
  const { data, error } = await base()
    .order('created_at', { ascending: true })
    .limit(EQUITY_MAX_ROWS + 1);
  if (error) throw error;
  const rows = Array.isArray(data) ? data : [];
  if (rows.length <= EQUITY_MAX_ROWS) return rows;
  // Very long history: keep the TRUE first row (it defines `starting`) plus the
  // most recent rows (they define the curve). The statistics stay exact because
  // `current` is the wallet balance and `change = current - starting`.
  const { data: recent, error: recentError } = await base()
    .order('created_at', { ascending: false })
    .limit(EQUITY_MAX_ROWS - 1);
  if (recentError) throw recentError;
  const firstAt = String(rows[0] && rows[0].created_at);
  const tail = (Array.isArray(recent) ? recent : [])
    .filter((r) => r && String(r.created_at) > firstAt)
    .reverse();
  return [rows[0]].concat(tail);
}

app.get('/api/equity/performance', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: the same derivation over the simulated ledger.
  if (await sandboxHandled(req, res, handleSandboxEquityPerformance)) return;
  try {
    const period = resolveEquityPeriod(req.query.period);
    const wallet = await getWallet(req.user.id);
    const current = wallet ? (Number(wallet.live_balance) || 0) : 0;
    const rows = await readEquityRows('trades', req.user.id, equityPeriodStartIso(period));
    res.set('Cache-Control', 'no-store');
    res.json(Object.assign({ period },
      buildEquityPerformance({ trades: rows, currentBalance: current, nowMs: Date.now() })));
  } catch (e) {
    // Fail soft: the client keeps its cached series rather than blanking.
    console.error('[GET /api/equity/performance]', e.message);
    res.status(500).json({ error: 'Equity performance unavailable', retryable: true });
  }
});

// ---------- In-app notifications ----------
// The feed is written by business events only (registration, trades, deposits,
// referral rewards - see migration 058 and services/Notifications.js). These
// routes are READ + mark/clear on the caller's own rows: the user id always
// comes from the verified JWT, so one account can never read or clear another's.
app.get('/api/notifications', authMiddleware, async (req, res) => {
  try {
    // MARKETING_SANDBOX accounts read only their simulated environment; they
    // have no production notification feed.
    if (await isMarketingSandboxUser(req.user.id)) {
      return res.json({ notifications: [], unread: 0, environment: ENV_MARKETING_SANDBOX });
    }
    const out = await notifications.list(req.user.id, req.query.limit);
    if (!out.ok) return res.status(503).json({ error: 'Notifications unavailable', notifications: [], unread: 0 });
    res.set('Cache-Control', 'no-store');
    res.json({ notifications: out.notifications, unread: out.unread });
  } catch (e) {
    console.error('[GET /api/notifications]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/notifications/read-all', authMiddleware, async (req, res) => {
  try {
    if (await isMarketingSandboxUser(req.user.id)) return res.json({ success: true, unread: 0 });
    const out = await notifications.markAllRead(req.user.id);
    if (!out.ok) return res.status(503).json({ error: 'Notifications unavailable' });
    res.json({ success: true, unread: 0 });
  } catch (e) {
    console.error('[POST /api/notifications/read-all]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/notifications/:id/read', authMiddleware, async (req, res) => {
  try {
    if (await isMarketingSandboxUser(req.user.id)) return res.json({ success: true });
    const out = await notifications.markRead(req.user.id, req.params.id);
    if (!out.ok) return res.status(400).json({ error: 'Notification not updated' });
    res.json({ success: true });
  } catch (e) {
    console.error('[POST /api/notifications/:id/read]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Clear is a SOFT clear (cleared_at). The rows keep their event keys, so a
// cleared event can never be recreated by a later trigger or session read.
app.delete('/api/notifications', authMiddleware, async (req, res) => {
  try {
    if (await isMarketingSandboxUser(req.user.id)) return res.json({ success: true, cleared: 0 });
    const out = await notifications.clearAll(req.user.id);
    if (!out.ok) return res.status(503).json({ error: 'Notifications unavailable' });
    res.json({ success: true, cleared: out.cleared });
  } catch (e) {
    console.error('[DELETE /api/notifications]', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- Kalderix Pro Subscription ----------
// All subscription endpoints derive the user id from the authenticated request
// (authMiddleware sets req.user from the verified JWT). The client NEVER
// supplies userId, price, balance, billing date, or subscription status. The
// subscription is an internal debit of wallets.live_balance only; deposit /
// payment / webhook / withdrawal / KYC / 2FA / trading / referral logic is
// untouched. Subscription status is NOT a withdrawal gate (Phase 7A gates are
// unchanged).

// GET /api/subscription — current subscription state + server price. Also
// performs an idempotent due-billing check server-side so a due subscription
// is collected (or marked payment_due) when the user views the panel. The
// response is read-only from the client's perspective.
app.get('/api/subscription', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: reads/bills the simulated subscription only.
  if (await sandboxHandled(req, res, handleSandboxSubscriptionGet)) return;
  try {
    const userId = req.user.id;
    const price = await getSubscriptionPrice();

    // Idempotent due-billing (server decides; client never triggers a charge).
    // If billing is not due this is a no-op; if due it charges once or marks
    // payment_due. Any error here is non-fatal to reading status.
    await processDueSubscription(userId).catch((e) => {
      console.log('[GET /api/subscription] billing check error:', e.message);
    });

    const sub = await getSubscription(userId);
    res.json({
      plan: sub ? sub.plan : 'pro',
      price: Number(price),
      status: sub ? sub.status : 'inactive',
      startedAt: sub ? sub.started_at : null,
      nextBillingDate: sub ? sub.next_billing_date : null,
      lastBillingDate: sub ? sub.last_billing_date : null,
      lastChargeAmount: sub && sub.last_charge_amount != null ? Number(sub.last_charge_amount) : null,
    });
  } catch (err) {
    console.error('[GET /api/subscription]', err);
    res.status(500).json({ error: 'Server error fetching subscription' });
  }
});

// POST /api/subscription/activate — explicit user action to start Pro. Does NOT
// auto-charge on registration. The user understands $7/month is deducted from
// available Live balance. Server computes price + idempotency key; client
// supplies nothing authoritative. On sufficient balance the first month is
// charged immediately and the subscription becomes 'active'; on insufficient
// balance the subscription is created as 'payment_due' with $0 charged (no debt,
// no negative balance, existing funds preserved). Any body the client sends
// (e.g. a fake price) is ignored.
app.post('/api/subscription/activate', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: simulated $7 deduction only (sandbox_charge_subscription;
  // charge_subscription_safe and the production wallet are never invoked).
  if (await sandboxHandled(req, res, handleSandboxSubscriptionActivate)) return;
  try {
    const userId = req.user.id;
    const price = await getSubscriptionPrice();

    // Ensure a subscription row exists for this user (idempotent upsert). If one
    // already exists and is active/cancelled, honor that state below.
    let sub = await getSubscription(userId);
    if (!sub) {
      const { data: created, error: createErr } = await supabaseAdmin
        .from('subscriptions')
        .insert({
          user_id: userId,
          plan: 'pro',
          price,
          status: 'inactive',
        })
        .select()
        .single();
      if (createErr) throw createErr;
      sub = created;
    }

    if (sub.status === 'active') {
      return res.json({
        success: true,
        duplicate: true,
        message: 'Subscription already active',
        price: Number(price),
        status: 'active',
        nextBillingDate: sub.next_billing_date,
      });
    }
    // ELIGIBILITY GATE: a confirmed real deposit is required before any charge.
    // The $50 Live promotional credit (seeded into wallets.live_balance) does
    // NOT qualify. Runs BEFORE any status mutation or RPC so a promo-only user
    // can never activate. Server-side only (hasConfirmedDeposit); the client
    // cannot influence balance/deposit/status. No charge, no ledger entry, no
    // status change when ineligible — the promo balance is untouched.
    if (!(await hasSubscriptionFundingEligibility(userId))) {
      return res.json({
        success: false,
        reason: 'deposit_required',
        message: 'Make a deposit to activate your subscription.',
        price: Number(price),
        charged: 0,
        newBalance: null,
        status: sub.status,
        nextBillingDate: sub.next_billing_date,
      });
    }
    if (sub.status === 'cancelled') {
      // Re-activate: clear cancelled so billing can proceed.
      await supabaseAdmin.from('subscriptions')
        .update({ status: 'payment_due', updated_at: new Date().toISOString() })
        .eq('user_id', userId);
    }

    // Charge the first month immediately (or mark payment_due). The idempotency
    // key is derived from the current UTC month so activation is charged at most
    // once per period even on duplicate/retried requests.
    const { periodLabel, idempotencyKey } = subscriptionBillingKey(userId, new Date(), 'activate');
    const { data, error } = await supabaseAdmin.rpc('charge_subscription_safe', {
      p_user_id: userId,
      p_price: price,
      p_idempotency_key: idempotencyKey,
      p_period_label: periodLabel,
      p_billing_kind: 'activate',
    });
    if (error) throw error;
    const result = (data && typeof data === 'object') ? data : { success: false, error: 'Invalid response from charge_subscription_safe' };

    const updated = await getSubscription(userId);
    res.json({
      success: !!result.success,
      duplicate: !!result.duplicate,
      reason: result.reason || null,
      message: result.message || null,
      price: Number(price),
      charged: !!result.success && !result.duplicate ? Number(result.price) : 0,
      newBalance: (result.new_balance != null) ? Number(result.new_balance) : null,
      status: updated ? updated.status : (result.success ? 'active' : 'payment_due'),
      nextBillingDate: updated ? updated.next_billing_date : null,
    });
  } catch (err) {
    console.error('[POST /api/subscription/activate]', err);
    res.status(500).json({ error: 'Server error activating subscription' });
  }
});

// POST /api/subscription/cancel — user cancels Pro. No refund; status becomes
// 'cancelled' and the user retains Pro until the already-paid period ends.
// A cancelled subscription is never billed again until re-activated.
app.post('/api/subscription/cancel', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX: cancels the simulated subscription only.
  if (await sandboxHandled(req, res, handleSandboxSubscriptionCancel)) return;
  try {
    const userId = req.user.id;
    const sub = await getSubscription(userId);
    if (!sub) return res.status(404).json({ error: 'No subscription' });
    if (sub.status === 'cancelled') {
      return res.json({ success: true, duplicate: true, status: 'cancelled' });
    }
    const { error } = await supabaseAdmin.from('subscriptions')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('user_id', userId);
    if (error) throw error;
    res.json({ success: true, status: 'cancelled', nextBillingDate: sub.next_billing_date });
  } catch (err) {
    console.error('[POST /api/subscription/cancel]', err);
    res.status(500).json({ error: 'Server error cancelling subscription' });
  }
});

// ---------- MARKETING SANDBOX: self-service routes ----------
// All routes require auth AND the caller being a MARKETING_SANDBOX account
// (sandboxOnlyMiddleware re-checks users.environment server-side on every call).

app.get('/api/sandbox/state', authMiddleware, sandboxOnlyMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const wallet = await getSandboxWallet(userId);
    const sub = await getSandboxSubscription(userId);
    const { data: bot } = await supabaseAdmin
      .from('sandbox_bot_sessions')
      .select('is_running, mode, started_at')
      .eq('user_id', userId)
      .single();
    const todayRealizedPnl = await getSandboxTodayRealizedPnl(userId).catch(() => 0);
    const price = await getSubscriptionPrice();
    res.json({
      environment: ENV_MARKETING_SANDBOX,
      simulated: true,
      balance: wallet.live_balance,
      introDay: wallet.intro_day,
      introActive: wallet.intro_day <= 14,
      badgeHidden: wallet.badge_hidden,
      todayRealizedPnl: Number(todayRealizedPnl) || 0,
      bot: {
        isRunning: bot ? bot.is_running === 1 : false,
        mode: bot ? bot.mode : 'live',
        startedAt: bot ? bot.started_at : null,
      },
      subscription: {
        plan: sub ? sub.plan : 'pro',
        price: Number(price),
        status: sub ? sub.status : 'inactive',
        nextBillingDate: sub ? sub.next_billing_date : null,
        lastBillingDate: sub ? sub.last_billing_date : null,
      },
    });
  } catch (err) {
    console.error('[GET /api/sandbox/state]', err);
    res.status(500).json({ error: 'Server error fetching sandbox state' });
  }
});

app.post('/api/sandbox/reset', authMiddleware, sandboxOnlyMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.rpc('sandbox_reset_account', { p_user_id: req.user.id });
    if (error) throw error;
    res.json({ success: true, result: data });
  } catch (err) {
    console.error('[POST /api/sandbox/reset]', err);
    res.status(500).json({ error: 'Server error resetting sandbox account' });
  }
});

app.post('/api/sandbox/balance', authMiddleware, sandboxOnlyMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.rpc('sandbox_set_balance', {
      p_user_id: req.user.id,
      p_amount: Number(req.body && req.body.amount),
    });
    if (error) throw error;
    if (!data || !data.success) return res.status(400).json({ error: (data && data.error) || 'Invalid amount' });
    res.json({ success: true, balance: Number(data.balance) });
  } catch (err) {
    console.error('[POST /api/sandbox/balance]', err);
    res.status(500).json({ error: 'Server error setting simulated balance' });
  }
});

app.post('/api/sandbox/intro-day', authMiddleware, sandboxOnlyMiddleware, async (req, res) => {
  try {
    const day = parseInt(req.body && req.body.day, 10);
    if (!Number.isInteger(day) || day < 1 || day > 15) {
      return res.status(400).json({ error: 'day must be an integer between 1 and 15' });
    }
    await supabaseAdmin.from('sandbox_wallets')
      .update({ intro_day: day, updated_at: new Date().toISOString() })
      .eq('user_id', req.user.id);
    res.json({ success: true, introDay: day });
  } catch (err) {
    console.error('[POST /api/sandbox/intro-day]', err);
    res.status(500).json({ error: 'Server error setting introductory day' });
  }
});

app.post('/api/sandbox/badge', authMiddleware, sandboxOnlyMiddleware, async (req, res) => {
  try {
    const hidden = !!(req.body && req.body.hidden);
    await supabaseAdmin.from('sandbox_wallets')
      .update({ badge_hidden: hidden, updated_at: new Date().toISOString() })
      .eq('user_id', req.user.id);
    res.json({ success: true, badgeHidden: hidden });
  } catch (err) {
    console.error('[POST /api/sandbox/badge]', err);
    res.status(500).json({ error: 'Server error updating badge' });
  }
});

// ---------- MARKETING SANDBOX: marketing admin controls ----------
// Every control: (1) requires auth + admin, and (2) verifies server-side that
// the TARGET user's environment === MARKETING_SANDBOX (requireSandboxTargetUser).
// If that check fails the request is rejected with an authorization error and
// NOTHING is written. A sandbox account can never be converted to/from a
// production account (DB immutability trigger), and these controls can only
// touch sandbox_* tables.

app.get('/api/admin/sandbox/accounts', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('users')
      .select('id, name, email, created_at, environment, referral_code, sandbox_wallets(balance, intro_day, badge_hidden)')
      .eq('environment', ENV_MARKETING_SANDBOX)
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json({ accounts: data || [] });
  } catch (err) {
    console.error('[GET /api/admin/sandbox/accounts]', err);
    res.status(500).json({ error: 'Server error listing sandbox accounts' });
  }
});

// Create a new dedicated MARKETING_SANDBOX account with a fictional identity.
// environment is set ONCE here and is immutable (DB trigger). No production
// wallet row is created - only the sandbox wallet.
app.post('/api/admin/sandbox/accounts', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const name = (req.body && req.body.name) || 'Marketing Demo';
    const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const email = ((req.body && req.body.email) || `marketing-demo+${stamp}@sandbox.arbitrix.invalid`).trim().toLowerCase();
    const password = (req.body && req.body.password) || (crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) + 'Sx1!');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Valid email required' });
    }
    const existing = await getUserByEmail(email);
    if (existing) return res.status(400).json({ error: 'Email already registered' });

    // Optional attribution: the sandbox referral code of an EXISTING sandbox
    // account. A production account's code is rejected so the sandbox referral
    // program can never involve production data.
    const referralCode = (req.body && req.body.referralCode ? String(req.body.referralCode) : '').trim().toUpperCase();
    let referrer = null;
    if (referralCode) {
      const { data: candidate } = await supabaseAdmin
        .from('users')
        .select('id, environment')
        .eq('referral_code', referralCode)
        .maybeSingle();
      if (!candidate || candidate.environment !== ENV_MARKETING_SANDBOX) {
        return res.status(400).json({ error: 'Referral code must belong to a marketing sandbox account' });
      }
      referrer = candidate;
    }

    const hash = bcrypt.hashSync(password, 10);
    const newReferralCode = await generateUniqueReferralCode();
    const { data: user, error } = await supabaseAdmin.from('users').insert({
      name,
      email,
      password_hash: hash,
      referral_code: newReferralCode,
      is_admin: 0,
      environment: ENV_MARKETING_SANDBOX,
    }).select('id, name, email, environment').single();
    if (error) throw error;
    // Simulated wallet only (NO production wallets row). Seeded with the
    // simulated $50 promotional credit, mirroring the production new-user seed.
    await supabaseAdmin.from('sandbox_wallets').insert({
      user_id: user.id,
      balance: SANDBOX_PROMO_CREDIT,
    });
    // Sandbox-only attribution (pending until the referred account makes the
    // platform minimum qualifying deposit).
    if (referrer) {
      const { error: refError } = await supabaseAdmin.from('sandbox_referrals').insert({
        referrer_id: referrer.id,
        referred_id: user.id,
        status: 'pending',
        bonus_earned: 0,
      });
      if (refError) console.warn('[sandbox referral] attribution skipped:', refError.message);
    }
    res.json({
      success: true,
      account: { id: user.id, name: user.name, email: user.email, environment: user.environment },
      // One-time credential display for the marketing operator.
      credentials: { email, password },
      // A generated placeholder (…@sandbox.arbitrix.invalid) cannot receive the
      // withdrawal notification: the operator UI warns instead of guessing.
      emailDeliverable: !isUndeliverableEmailDomain(email),
      referredBy: referrer ? referrer.id : null,
    });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/accounts]', err);
    res.status(500).json({ error: 'Server error creating sandbox account' });
  }
});

app.post('/api/admin/sandbox/:userId/reset', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const { data, error } = await supabaseAdmin.rpc('sandbox_reset_account', { p_user_id: targetId });
    if (error) throw error;
    res.json({ success: true, result: data });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/reset]', err);
    res.status(500).json({ error: 'Server error resetting sandbox account' });
  }
});

app.post('/api/admin/sandbox/:userId/balance', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const { data, error } = await supabaseAdmin.rpc('sandbox_set_balance', {
      p_user_id: targetId,
      p_amount: Number(req.body && req.body.amount),
    });
    if (error) throw error;
    if (!data || !data.success) return res.status(400).json({ error: (data && data.error) || 'Invalid amount' });
    res.json({ success: true, balance: Number(data.balance) });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/balance]', err);
    res.status(500).json({ error: 'Server error setting simulated balance' });
  }
});

app.post('/api/admin/sandbox/:userId/intro-day', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const day = parseInt(req.body && req.body.day, 10);
    if (!Number.isInteger(day) || day < 1 || day > 15) {
      return res.status(400).json({ error: 'day must be an integer between 1 and 15' });
    }
    await supabaseAdmin.from('sandbox_wallets')
      .update({ intro_day: day, updated_at: new Date().toISOString() })
      .eq('user_id', targetId);
    res.json({ success: true, introDay: day });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/intro-day]', err);
    res.status(500).json({ error: 'Server error setting introductory day' });
  }
});

app.post('/api/admin/sandbox/:userId/badge', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const hidden = !!(req.body && req.body.hidden);
    await supabaseAdmin.from('sandbox_wallets')
      .update({ badge_hidden: hidden, updated_at: new Date().toISOString() })
      .eq('user_id', targetId);
    res.json({ success: true, badgeHidden: hidden });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/badge]', err);
    res.status(500).json({ error: 'Server error updating badge' });
  }
});

// Controlled demonstration engine: generate N simulated trades with a target
// P&L profile. ALL records go to sandbox_trades/sandbox_transactions with
// is_simulated=true and unique idempotency keys - unmistakably demonstration
// data, never production trading results.
app.post('/api/admin/sandbox/:userId/trades', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const count = Math.min(Math.max(parseInt(req.body && req.body.count, 10) || 0, 0), 50);
    if (count < 1) return res.status(400).json({ error: 'count must be between 1 and 50' });
    // avgPnl: signed USD per trade (can be forced positive/negative for demos);
    // jitter adds variance. asset is optional (randomized if omitted).
    const avgPnl = Number(req.body && req.body.avgPnl);
    const jitter = Math.max(Number(req.body && req.body.jitter) || 0, 0);
    if (!isFinite(avgPnl)) return res.status(400).json({ error: 'avgPnl must be a number' });
    const assets = req.body && req.body.asset
      ? [{ symbol: String(req.body.asset).slice(0, 40), detail: 'Demo' }]
      : TRADING_ASSETS;
    const results = [];
    for (let i = 0; i < count; i++) {
      const variance = jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0;
      const amount = Math.round((avgPnl + variance) * 100) / 100;
      if (amount === 0) continue;
      const asset = assets[Math.floor(Math.random() * assets.length)];
      const key = `sbx_demo_${targetId}_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 8)}`;
      const { data, error } = await supabaseAdmin.rpc('sandbox_record_trade', {
        p_user_id: targetId,
        p_amount: amount,
        p_idempotency_key: key,
        p_asset: asset.symbol,
        p_detail: asset.detail,
      });
      if (error) throw error;
      results.push({ amount, newBalance: data && data.new_balance != null ? Number(data.new_balance) : null, success: !!(data && data.success) });
    }
    res.json({ success: true, generated: results.length, trades: results });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/trades]', err);
    res.status(500).json({ error: 'Server error generating demonstration trades' });
  }
});

// Marketing control: simulate a downline referral deposit. Runs the SAME
// qualification path as a real referred sandbox account, so the platform
// minimum qualifying deposit is enforced (a below-minimum amount awards $0).
app.post('/api/admin/sandbox/:userId/referral/deposit', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const amount = (req.body && req.body.amount != null) ? req.body.amount : SANDBOX_REFERRAL_MIN_DEPOSIT;
    const out = await simulateSandboxReferralDeposit(targetId, amount);
    if (!out.ok) return res.status(400).json({ error: out.error || 'Simulation failed' });
    const summary = await getSandboxReferralSummary(targetId);
    res.json({
      success: true,
      qualified: out.qualified,
      reason: out.reason,
      bonusAdded: out.bonusAdded,
      minimumDeposit: out.minimumDeposit,
      earned: summary.totalEarned,
      invited: summary.totalReferrals,
    });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/referral/deposit]', err);
    res.status(500).json({ error: 'Server error simulating a referral deposit' });
  }
});

// Marketing control (SANDBOX ONLY): list a sandbox partner's SIMULATED payouts.
// Completely separate from /api/admin/referral/payouts (production).
app.get('/api/admin/sandbox/:userId/payouts', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const [rows, earnings, partnerRes] = await Promise.all([
      getSandboxPayoutRows(targetId),
      getSandboxReferralEarnings(targetId),
      supabaseAdmin.from('users').select('id, name, email, referral_code').eq('id', targetId).single(),
    ]);
    const partner = partnerRes && partnerRes.data ? partnerRes.data : null;
    res.json({
      sandbox: true,
      simulated: true,
      partner: partner ? { id: partner.id, name: partner.name, email: partner.email, referralCode: partner.referral_code } : null,
      referralEarnings: earnings,
      payouts: rows.map(p => ({
        id: p.id,
        userId: targetId,
        partnerName: partner ? partner.name : null,
        partnerEmail: partner ? partner.email : null,
        partnerCode: partner ? partner.referral_code : null,
        amount: Number(p.amount) || 0,
        paidAmount: p.paid_amount == null ? null : Number(p.paid_amount),
        status: p.status,
        walletAddress: p.wallet_address,
        coin: p.coin,
        network: p.network,
        txReference: p.tx_reference,
        note: p.note,
        createdAt: p.created_at,
        reviewedAt: p.reviewed_at,
        paidAt: p.paid_at,
      })),
    });
  } catch (err) {
    console.error('[GET /api/admin/sandbox/:userId/payouts]', err);
    res.status(500).json({ error: 'Server error loading sandbox payouts' });
  }
});

// Marketing control (SANDBOX ONLY): record a SIMULATED payment / reject a
// sandbox payout. The manager action only records a reference - there is NO
// blockchain transfer. Never touches production payouts.
app.put('/api/admin/sandbox/:userId/payouts/:payoutId', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;

    const payoutId = Number(req.params.payoutId);
    if (!Number.isFinite(payoutId)) return res.status(400).json({ error: 'Invalid payout id' });

    // Defence in depth: the payout must belong to THIS sandbox account.
    const { data: row } = await supabaseAdmin
      .from('sandbox_referral_payouts')
      .select('id, user_id')
      .eq('id', payoutId)
      .maybeSingle();
    if (!row || Number(row.user_id) !== targetId) {
      return res.status(404).json({ error: 'Payout not found for this sandbox account', sandbox: true });
    }

    const body = req.body || {};
    const status = String(body.status || '').toUpperCase();
    if (!PAYOUT_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid payout status' });
    const paidAmount = (body.paidAmount === undefined || body.paidAmount === null || body.paidAmount === '')
      ? null : Number(body.paidAmount);
    if (paidAmount !== null && (!isFinite(paidAmount) || paidAmount < 0)) {
      return res.status(400).json({ error: 'Invalid payout amount' });
    }

    const { data, error } = await supabaseAdmin.rpc('sandbox_update_referral_payout_safe', {
      p_payout_id: payoutId,
      p_status: status,
      p_paid_amount: paidAmount,
      p_tx_reference: body.txReference ? String(body.txReference).trim() : null,
      p_manager_id: req.user.id,
      p_note: body.note ? String(body.note).trim() : null
    });
    if (error) throw error;
    if (!data || data.success !== true) {
      const errCode = (data && data.error) || 'payout_update_failed';
      const code = ({ payout_not_found: 404, invalid_status: 400, already_paid: 400, already_rejected: 400 })[errCode];
      return res.status(code || 400).json({ error: errCode, reason: errCode, sandbox: true });
    }
    res.json({
      success: true,
      payoutId: data.payout_id,
      status: data.status,
      paidAmount: data.paid_amount,
      refunded: Number(data.refunded) || 0,
      sandbox: true,
      simulated: true,
    });
  } catch (err) {
    console.error('[PUT /api/admin/sandbox/:userId/payouts/:payoutId]', err);
    res.status(500).json({ error: 'Server error updating sandbox payout' });
  }
});

app.post('/api/admin/sandbox/:userId/bot', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const action = req.body && req.body.action;
    if (action !== 'start' && action !== 'stop') {
      return res.status(400).json({ error: "action must be 'start' or 'stop'" });
    }
    if (action === 'start') {
      await supabaseAdmin.from('sandbox_bot_sessions').upsert(
        { user_id: targetId, is_running: 1, mode: 'live', started_at: new Date().toISOString() },
        { onConflict: 'user_id' }
      );
    } else {
      await supabaseAdmin.from('sandbox_bot_sessions').update({ is_running: 0 }).eq('user_id', targetId);
    }
    res.json({ success: true, isRunning: action === 'start' });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/bot]', err);
    res.status(500).json({ error: 'Server error updating bot state' });
  }
});

// List the latest simulated withdrawals for a sandbox account (admin visibility
// for picking a demonstration target). Sandbox tables only.
app.get('/api/admin/sandbox/:userId/withdrawals', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    await advanceSandboxWithdrawals(targetId);
    const { data, error } = await supabaseAdmin
      .from('sandbox_withdrawals')
      .select('id, amount, address, status, created_at')
      .eq('user_id', targetId)
      .order('created_at', { ascending: false })
      .limit(10);
    if (error) throw error;
    res.json({ withdrawals: data || [] });
  } catch (err) {
    console.error('[GET /api/admin/sandbox/withdrawals]', err);
    res.status(500).json({ error: 'Server error listing simulated withdrawals' });
  }
});

app.post('/api/admin/sandbox/:userId/withdrawals/:withdrawalId/status', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const withdrawalId = parseInt(req.params.withdrawalId, 10);
    const status = req.body && req.body.status;
    const { data, error } = await supabaseAdmin.rpc('sandbox_set_withdrawal_status', {
      p_user_id: targetId,
      p_withdrawal_id: withdrawalId,
      p_status: status,
    });
    if (error) throw error;
    if (!data || !data.success) return res.status(400).json({ error: (data && data.error) || 'Invalid status' });
    // A terminal change made from the admin console notifies exactly like the
    // lazy lifecycle does (same dedupe key, so it cannot double-send).
    if (data.status === 'completed') {
      // The RPC returns 013's body until migration 071 re-creates it, so stamp the
      // instant here too (idempotent: it overwrites only the same value).
      await updateSandboxWithdrawalCompleted(withdrawalId, data.completed_at);
    }
    if (data.status === 'completed' || data.status === 'rejected') {
      notifyWithdrawalStatusChange({ id: withdrawalId, user_id: targetId, status: data.status }, ENV_MARKETING_SANDBOX);
    }
    res.json({ success: true, status: data.status });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/withdrawals/status]', err);
    res.status(500).json({ error: 'Server error setting withdrawal status' });
  }
});

// Subscription demonstration controls (simulated only).
app.post('/api/admin/sandbox/:userId/subscription/due', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const price = await getSubscriptionPrice();
    const existing = await getSandboxSubscription(targetId);
    if (existing) {
      await supabaseAdmin.from('sandbox_subscriptions')
        .update({ status: 'payment_due', updated_at: new Date().toISOString() })
        .eq('user_id', targetId);
    } else {
      await supabaseAdmin.from('sandbox_subscriptions')
        .insert({ user_id: targetId, plan: 'pro', price, status: 'payment_due' });
    }
    res.json({ success: true, status: 'payment_due' });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/subscription/due]', err);
    res.status(500).json({ error: 'Server error marking subscription due' });
  }
});

// Trigger a simulated $7 deduction for the current billing period (uses the
// sandbox charge RPC; a real wallet can never be debited).
app.post('/api/admin/sandbox/:userId/subscription/charge', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const targetId = await requireSandboxTargetUser(req, res);
    if (targetId === null) return;
    const price = await getSubscriptionPrice();
    const { periodLabel, idempotencyKey } = subscriptionBillingKey(targetId, new Date(), 'demo');
    const { data, error } = await supabaseAdmin.rpc('sandbox_charge_subscription', {
      p_user_id: targetId,
      p_price: price,
      p_idempotency_key: idempotencyKey,
      p_period_label: periodLabel,
      p_billing_kind: 'demo',
    });
    if (error) throw error;
    const result = (data && typeof data === 'object') ? data : { success: false, error: 'Invalid response' };
    res.json({
      success: !!result.success,
      duplicate: !!result.duplicate,
      reason: result.reason || null,
      price: Number(price),
      charged: !!result.success && !result.duplicate ? Number(result.price) : 0,
      newBalance: result.new_balance != null ? Number(result.new_balance) : null,
      status: result.status || null,
    });
  } catch (err) {
    console.error('[POST /api/admin/sandbox/subscription/charge]', err);
    res.status(500).json({ error: 'Server error simulating subscription charge' });
  }
});

// ---------- Referral Configuration ----------
// Configuration validation rules
const CONFIG_VALIDATION = {
  rewards_enabled: {
    type: 'boolean',
    validValues: ['true', 'false'],
    description: 'Enable or disable referral rewards system-wide'
  },
  minimum_qualifying_deposit: {
    type: 'number',
    min: 0,
    max: 10000,
    description: 'Minimum deposit amount required for referral qualification (USD)'
  },
  referral_reward_percent: {
    type: 'number',
    min: 0,
    max: 100,
    description: 'Referral reward as a percentage of the referred user\'s initial qualifying deposit (e.g. 20 = 20%)'
  },
  first_deposit_required: {
    type: 'boolean',
    validValues: ['true', 'false'],
    description: 'Whether referral requires first deposit to qualify'
  },
  max_rewards_per_user: {
    type: 'number',
    min: 0,
    max: 10000,
    description: 'Maximum rewards per user (0 = unlimited)'
  }
};

// Get referral configuration (public endpoint - minimum info only)
app.get('/api/referral/config', async (req, res) => {
  try {
    const config = await getReferralConfigAll();
    
    // Return only public config values needed by frontend
    // No internal details, descriptions, or metadata exposed
    res.json({
      rewardsEnabled: config.rewards_enabled?.value === 'true',
      minimumDeposit: parseConfigValue(config.minimum_qualifying_deposit?.value || String(PLATFORM_MIN_DEPOSIT)),
      rewardPercent: parseConfigValue(config.referral_reward_percent?.value || String(REFERRAL_REWARD_PERCENT_DEFAULT)),
      firstDepositRequired: config.first_deposit_required?.value === 'true',
      maxRewardsPerUser: parseConfigValue(config.max_rewards_per_user?.value || '0')
    });
  } catch (e) {
    console.error('Error fetching referral config:', e.message);
    // Return defaults on error - do NOT expose internal error details
    res.json({
      rewardsEnabled: true,
      minimumDeposit: PLATFORM_MIN_DEPOSIT,
      rewardPercent: REFERRAL_REWARD_PERCENT_DEFAULT,
      firstDepositRequired: true,
      maxRewardsPerUser: 0
    });
  }
});

// Simulated arbitrage opportunities for the landing-page notification card.
// PUBLIC, read-only, unauthenticated: it returns example instrument/venue/spread
// rows derived from the canonical asset registry. It reads no session, touches
// no database and moves no money (no wallet, ledger, order or provider call) -
// the customer funnel, the trading engine and every safeguard are untouched.
app.get('/api/market/opportunities', (req, res) => {
  try {
    const opportunities = buildMarketOpportunities({ count: req.query && req.query.count });
    // Short cache: one fetch feeds several rotations on the client.
    res.set('Cache-Control', 'public, max-age=15');
    res.json({ simulated: true, opportunities, ts: new Date().toISOString() });
  } catch (e) {
    console.error('Error building market opportunities:', e.message);
    res.status(500).json({ error: 'Failed to build opportunities' });
  }
});

// Get detailed referral configuration (admin only)
app.get('/api/referral/config/admin', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const config = await getReferralConfigAll();
    res.json({
      config,
      validationRules: CONFIG_VALIDATION
    });
  } catch (e) {
    console.error('Admin config fetch error:', e.message);
    res.status(500).json({ 
      error: 'Failed to fetch configuration',
      code: 'CONFIG_FETCH_ERROR'
    });
  }
});

// Get referral configuration audit history (admin only)
app.get('/api/referral/config/audit', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { limit = 50, offset = 0, sort = 'desc' } = req.query;
    
    // Validate pagination params
    const safeLimit = Math.min(parseInt(limit) || 50, 100);
    const safeOffset = Math.max(parseInt(offset) || 0, 0);
    const safeSort = sort === 'asc' ? 'asc' : 'desc';
    
    const { data, error, count } = await supabaseAdmin
      .from('referral_config_audit_log')
      .select('id, admin_id, admin_email, config_key, old_value, new_value, ip_address, changed_at, reason', { 
        count: 'exact' 
      })
      .order('changed_at', { ascending: safeSort === 'asc' })
      .range(safeOffset, safeOffset + safeLimit - 1);
    
    if (error) {
      console.error('Audit log fetch error:', error.message);
      throw error;
    }
    
    res.json({
      auditLog: data,
      pagination: {
        total: count || 0,
        limit: safeLimit,
        offset: safeOffset,
        hasMore: (count || 0) > (safeOffset + safeLimit)
      }
    });
  } catch (e) {
    console.error('Audit log error:', e.message);
    res.status(500).json({ 
      error: 'Failed to fetch audit history',
      code: 'AUDIT_FETCH_ERROR'
    });
  }
});

// Update referral configuration (admin only) with audit logging
app.put('/api/referral/config/:key', authMiddleware, adminMiddleware, async (req, res) => {
  const { key } = req.params;
  const { value, reason } = req.body;
  
  // Validate key exists
  if (!key || typeof key !== 'string') {
    return res.status(400).json({ 
      error: 'Configuration key is required',
      code: 'MISSING_KEY'
    });
  }
  
  // Validate value is provided
  if (value === undefined || value === null) {
    return res.status(400).json({ 
      error: 'Configuration value is required',
      code: 'MISSING_VALUE'
    });
  }
  
  // Validate key is in allowed list
  if (!CONFIG_VALIDATION[key]) {
    return res.status(400).json({ 
      error: 'Invalid configuration key: ' + key,
      code: 'INVALID_KEY',
      validKeys: Object.keys(CONFIG_VALIDATION)
    });
  }
  
  const validation = CONFIG_VALIDATION[key];
  const stringValue = String(value).trim();
  
  // Validate based on type
  if (validation.type === 'boolean') {
    if (!validation.validValues.includes(stringValue)) {
      return res.status(400).json({ 
        error: 'Invalid value for ' + key + '. Must be true or false.',
        code: 'INVALID_BOOLEAN',
        currentValue: stringValue,
        allowedValues: validation.validValues
      });
    }
  } else if (validation.type === 'number') {
    const numValue = parseFloat(stringValue);
    if (isNaN(numValue)) {
      return res.status(400).json({ 
        error: 'Invalid value for ' + key + '. Must be a number.',
        code: 'INVALID_NUMBER',
        currentValue: stringValue
      });
    }
    if (numValue < validation.min || numValue > validation.max) {
      return res.status(400).json({ 
        error: 'Value for ' + key + ' must be between ' + validation.min + ' and ' + validation.max,
        code: 'VALUE_OUT_OF_RANGE',
        currentValue: numValue,
        minValue: validation.min,
        maxValue: validation.max
      });
    }
  }
  
  // Get current value for audit log
  const currentConfig = await getReferralConfig(key, null);
  const oldValue = currentConfig;
  
  // Check if value actually changed
  if (oldValue === stringValue) {
    return res.status(400).json({ 
      error: 'Configuration value is unchanged',
      code: 'NO_CHANGE',
      currentValue: oldValue
    });
  }
  
  // Update the configuration
  const success = await setReferralConfig(key, stringValue);
  
  if (!success) {
    console.error('Failed to update config:', key);
    return res.status(500).json({ 
      error: 'Failed to update configuration',
      code: 'UPDATE_FAILED'
    });
  }
  
  // Log the change to audit trail
  try {
    const adminId = req.user.id;
    const adminEmail = req.user.email;
    const ipAddress = getClientIp(req);
    const userAgent = req.headers['user-agent'] || null;
    
    await supabaseAdmin.rpc('log_referral_config_change', {
      p_admin_id: adminId,
      p_admin_email: adminEmail,
      p_config_key: key,
      p_old_value: oldValue,
      p_new_value: stringValue,
      p_ip_address: ipAddress,
      p_user_agent: userAgent,
      p_reason: reason || null
    });
    
    console.log(`[AUDIT] Referral config updated by ${adminEmail}: ${key} = ${stringValue} (was: ${oldValue})`);
  } catch (auditError) {
    // Audit logging failure should not fail the main operation
    console.error('Audit logging failed:', auditError.message);
  }
  
  // Return success response
  const updatedConfig = await getReferralConfigAll();
  res.json({ 
    success: true, 
    config: updatedConfig,
    changes: {
      key,
      oldValue,
      newValue: stringValue
    }
  });
});

app.get('/api/referral/stats', authMiddleware, async (req, res) => {
  const userId = req.user.id;

  // MARKETING_SANDBOX: the sandbox referral program matches production (one-time
  // reward = 20% of the initial qualifying deposit; no commission) and is served
  // entirely from sandbox tables/RPCs — production referral data is never read.
  if (await sandboxHandled(req, res, handleSandboxReferralStats)) return;

  // Get all referrals made by this user
  const { data: referrals, error } = await supabaseAdmin
    .from('referrals')
    .select('bonus_earned, status')
    .eq('referrer_id', userId);
  
  if (error) throw error;
  
  // Calculate stats
  const totalReferrals = referrals ? referrals.length : 0;
  const totalEarned = referrals.reduce((sum, r) => sum + (r.bonus_earned || 0), 0);
  const activeReferrals = referrals.filter(r => r.status === 'active').length;
  const pendingReferrals = referrals.filter(r => r.status === 'pending').length;
  
  // Get config for display
  const config = {
    rewardsEnabled: parseConfigValue(await getReferralConfig('rewards_enabled', 'true')),
    rewardPercent: parseConfigValue(await getReferralConfig('referral_reward_percent', String(REFERRAL_REWARD_PERCENT_DEFAULT))),
    minimumDeposit: parseConfigValue(await getReferralConfig('minimum_qualifying_deposit', String(PLATFORM_MIN_DEPOSIT))),
  };
  
  res.json({ 
    totalReferrals, 
    activeReferrals,
    pendingReferrals,
    earned: totalEarned,
    config
  });
});

// Convert REFERRAL EARNINGS into tradable Live capital.
//
// SERVER-AUTHORITATIVE replacement for the previous client-side-only balance
// mutation in withdrawBonusToLive(): the move is done in Postgres (atomic,
// idempotent, ledgered) by convert_referral_earnings_safe() — migration 023.
// The user id ALWAYS comes from the JWT, the amount is derived from the
// referral-earnings bucket (wallets.bonus_balance) and the client can only
// supply a retry key. No money is created (bonus_balance decreases by exactly
// the amount live_balance increases), the $50 promotional credit and the demo
// balance are never touched, and a replayed/concurrent submit can never
// double-convert.
//
// FINAL management model: genuinely earned referral earnings are convertible to
// tradable Live capital with NO conversion minimum. Eligibility is derived
// server-side from real, qualified referral rewards (status = active) capped by
// the earnings bucket — so a pending/unqualified referral (or a bare referral
// row with no qualifying deposit) grants nothing, and no client input can
// manufacture an amount. The $50 "bonus wallet" conversion threshold and the
// generic "any referral row exists" gate no longer apply to referral earnings.
app.post('/api/referral/earnings/convert', authMiddleware, async (req, res) => {
  const userId = req.user.id;

  // MARKETING_SANDBOX: simulated referral income is already credited to the
  // tradable sandbox balance (sandbox_wallets.balance) — there is no earnings
  // bucket to convert and production wallets must never be touched.
  if (await isMarketingSandboxUser(userId)) {
    return res.status(400).json({ error: 'Not available for marketing sandbox accounts', sandbox: true });
  }

  try {
    // Server-authoritative eligibility: only GENUINELY earned referral rewards
    // (qualified referrals) count. No referral, or only unqualified referrals,
    // yields zero available earnings and is refused.
    const genuine = await getGenuinelyEarnedReferralEarnings(userId);
    if (!(genuine.available > 0)) {
      return res.status(400).json({ error: 'No referral earnings to convert', reason: 'no_referral_earnings' });
    }

    // Retry key only — never identity, amount, or balances.
    const rawKey = (req.body && typeof req.body.idempotencyKey === 'string') ? req.body.idempotencyKey.trim() : '';
    const idempotencyKey = (rawKey && rawKey.length <= 128)
      ? 'conv_' + userId + '_' + rawKey
      : 'conv_' + userId + '_' + Date.now() + '_' + crypto.randomBytes(8).toString('hex');

    const { data, error } = await supabaseAdmin.rpc('convert_referral_earnings_safe', {
      p_user_id: userId,
      p_idempotency_key: idempotencyKey,
      p_min_amount: REFERRAL_EARNINGS_MIN_CONVERT_USD
    });
    if (error) throw error;

    if (!data || data.success !== true) {
      const reason = (data && (data.reason || data.error)) || 'conversion_failed';
      if (reason === 'no_referral_earnings') {
        return res.status(400).json({ error: 'No referral earnings to convert', reason });
      }
      if (reason === 'below_minimum') {
        return res.status(400).json({
          error: `Minimum $${REFERRAL_EARNINGS_MIN_CONVERT_USD} in referral earnings is required to convert`,
          reason,
          minimum: Number(data.minimum) || REFERRAL_EARNINGS_MIN_CONVERT_USD
        });
      }
      console.error('[referral/earnings/convert] rpc returned:', data);
      return res.status(400).json({ error: 'Conversion failed', reason });
    }

    // Balances come from the same transaction that performed the move.
    res.json({
      success: true,
      duplicate: !!data.duplicate,
      amount: Number(data.amount) || 0,
      bonusBalance: Number(data.bonus_balance) || 0,
      liveBalance: Number(data.live_balance) || 0
    });
  } catch (e) {
    console.error('[POST /api/referral/earnings/convert]', e.message);
    res.status(500).json({ error: 'Conversion failed' });
  }
});

// Get detailed referral stats (including referral list)
app.get('/api/referral/detailed', authMiddleware, async (req, res) => {
  const userId = req.user.id;

  // MARKETING_SANDBOX: sandbox-only referral view (same shape as production).
  if (await sandboxHandled(req, res, handleSandboxReferralDetailed)) return;

  // Get all referrals made by this user
  const { data: referrals, error } = await supabaseAdmin
    .from('referrals')
    .select(`
      id,
      bonus_earned,
      status,
      created_at,
      qualified_at,
      qualification_type,
      referred:users!referred_id(id, name, email, created_at)
    `)
    .eq('referrer_id', userId)
    .order('created_at', { ascending: false });
  
  if (error) throw error;
  
  // Calculate stats
  const totalReferrals = referrals ? referrals.length : 0;
  const totalEarned = referrals.reduce((sum, r) => sum + (r.bonus_earned || 0), 0);
  const activeReferrals = referrals.filter(r => r.status === 'active').length;
  const pendingReferrals = referrals.filter(r => r.status === 'pending').length;
  
  // Get user's own referral code
  const { data: user } = await supabaseAdmin
    .from('users')
    .select('referral_code')
    .eq('id', userId)
    .single();
  
  res.json({
    referralCode: user?.referral_code || null,
    totalReferrals,
    activeReferrals,
    pendingReferrals,
    totalEarned,
    totalReferralEarnings: totalEarned,
    referrals: referrals.map(r => ({
      id: r.id,
      bonusEarned: r.bonus_earned,
      status: r.status,
      registeredAt: r.created_at,
      qualifiedAt: r.qualified_at,
      qualificationType: r.qualification_type,
      referredUser: r.referred ? {
        id: r.referred.id,
        name: r.referred.name,
        email: r.referred.email ? r.referred.email.replace(/(.{2}).*(@.*)/, '$1***$2') : null, // Partially mask email
        joinedAt: r.referred.created_at
      } : null
    }))
  });
});

// Validate a referral code (public endpoint)
app.get('/api/referral/validate/:code', async (req, res) => {
  const code = req.params.code?.trim().toUpperCase();
  
  if (!code || !isValidReferralCodeFormat(code)) {
    return res.json({ valid: false, message: 'Invalid referral code format' });
  }
  
  const { data: user, error } = await supabaseAdmin
    .from('users')
    .select('id')
    .eq('referral_code', code)
    .single();
  
  if (error && error.code === 'PGRST116') {
    return res.json({ valid: false, message: 'Referral code not found' });
  }
  
  res.json({ valid: true, message: 'Valid referral code' });
});

app.post('/api/referral/simulate', authMiddleware, async (req, res) => {
  // MARKETING SANDBOX ONLY. A simulated referral must never be a production
  // referral-qualification path: an award that skipped the required initial
  // qualifying deposit would contradict the final referral model (only a real
  // >= the platform minimum first deposit qualifies a referral). Sandbox accounts are
  // server-verified here (isMarketingSandboxUser reads users.environment) and
  // the handler writes only sandbox_* rows/RPCs, so production referral,
  // wallet and transaction rows are unreachable from this route.
  if (await sandboxHandled(req, res, handleSandboxReferralSimulate)) return;

  return res.status(403).json({
    error: 'Referral simulation is only available for Marketing Sandbox accounts',
    sandboxOnly: true
  });
});

// ============================================================
// REFERRAL PARTNER PROGRAM - DASHBOARD + MANUAL PAYOUT WORKFLOW
// ============================================================
// The payout is MANUAL: a partner requests it, a human payment manager
// verifies it off-platform, sends the crypto, then records the payment. There
// is NO automated crypto transfer anywhere here. All amounts are derived
// server-side; the client never supplies identity, amount or balances.

const PAYOUT_STATUSES = ['PENDING', 'UNDER_REVIEW', 'PAID', 'REJECTED'];

// Supported payout assets (coin + networks). SINGLE SOURCE OF TRUTH, served to
// the partner UI via GET /api/referral/partner so the frontend never hard-codes
// the list. Add an entry here to offer another coin/network later. Kept small
// because every payout is sent MANUALLY by the payment team. Launch scope is
// USDT on TRC20 only.
const PAYOUT_ASSETS = [
  { coin: 'USDT', networks: ['TRC20'] }
];

/** Normalise + validate a partner-chosen coin/network against PAYOUT_ASSETS. */
function resolvePayoutAsset(coin, network) {
  const c = String(coin || 'USDT').trim().toUpperCase();
  const n = String(network || 'TRC20').trim().toUpperCase();
  const asset = PAYOUT_ASSETS.find(a => a.coin === c);
  if (!asset || !asset.networks.includes(n)) return null;
  return { coin: c, network: n };
}

// Partner dashboard summary + the partner's payout requests/history.
app.get('/api/referral/partner', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX reads a fully SIMULATED partner dashboard (sandbox_*
  // tables only); it never reaches the production queries below.
  if (await sandboxHandled(req, res, handleSandboxPartnerGet)) return;

  const userId = req.user.id;
  try {
    const { data: referrals, error } = await supabaseAdmin
      .from('referrals')
      .select('bonus_earned, status, referred_id')
      .eq('referrer_id', userId);
    if (error) throw error;

    const list = referrals || [];
    const activeList = list.filter(r => r.status === 'active' && Number(r.referred_id) > 0);
    const totalReferrals = list.length;
    const qualifiedReferrals = activeList.length;
    const pendingReferrals = list.filter(r => r.status === 'pending').length;

    // Qualifying deposit volume is DERIVED from the stored one-time reward
    // (reward = round(deposit * percent) / 100), using the configured percent.
    // Both values are server-owned, so the client cannot inflate the volume.
    const percentRaw = Number(parseConfigValue(
      await getReferralConfig('referral_reward_percent', String(REFERRAL_REWARD_PERCENT_DEFAULT))
    ));
    const percent = (isFinite(percentRaw) && percentRaw > 0) ? Math.min(percentRaw, 100) : REFERRAL_REWARD_PERCENT_DEFAULT;
    const rewardTotal = activeList.reduce((s, r) => s + (Number(r.bonus_earned) || 0), 0);
    const totalQualifyingDepositVolume = Math.round((rewardTotal * 100 / percent) * 100) / 100;

    // Available = genuinely earned rewards capped by the earnings bucket.
    const genuine = await getGenuinelyEarnedReferralEarnings(userId);
    const availableEarnings = Math.round((genuine.available || 0) * 100) / 100;

    const { data: payouts, error: payoutErr } = await supabaseAdmin
      .from('referral_payouts')
      .select('id, amount, paid_amount, status, wallet_address, coin, network, tx_reference, note, created_at, reviewed_at, paid_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });
    // A missing table (migration not applied) must not break the dashboard.
    const payoutRows = payoutErr ? [] : (payouts || []);

    const pendingPayouts = payoutRows.filter(p => p.status === 'PENDING' || p.status === 'UNDER_REVIEW');
    const paidPayouts = payoutRows.filter(p => p.status === 'PAID' || p.status === 'REJECTED');

    res.json({
      sandbox: false,
      totalReferrals,
      qualifiedReferrals,
      pendingReferrals,
      totalQualifyingDepositVolume,
      availableEarnings,
      pendingPayouts,
      paidPayouts,
      canRequestPayout: availableEarnings > 0 && pendingPayouts.length === 0,
      assets: PAYOUT_ASSETS
    });
  } catch (e) {
    console.error('[GET /api/referral/partner]', e.message);
    res.status(500).json({ error: 'Failed to load partner dashboard' });
  }
});

// Request a payout of ALL currently available referral earnings.
app.post('/api/referral/payouts/request', authMiddleware, async (req, res) => {
  // MARKETING_SANDBOX requests a fully SIMULATED payout (sandbox_* tables only;
  // never public.referral_payouts). Production code below is untouched.
  if (await sandboxHandled(req, res, handleSandboxPayoutRequest)) return;

  const userId = req.user.id;
  try {
    const walletAddress = (req.body && typeof req.body.walletAddress === 'string')
      ? req.body.walletAddress.trim() : '';
    if (walletAddress.length < 10 || walletAddress.length > 200) {
      return res.status(400).json({ error: 'Valid payout wallet address required' });
    }

    // The partner chooses the coin + network. Validated against PAYOUT_ASSETS
    // (single source of truth); defaults to USDT / TRC20.
    const asset = resolvePayoutAsset(req.body && req.body.coin, req.body && req.body.network);
    if (!asset) {
      return res.status(400).json({ error: 'Unsupported payout coin or network', reason: 'invalid_asset' });
    }

    // The partner chooses the amount (NO MINIMUM). Empty/null = pay the full
    // available balance (backward compatible). The RPC re-validates against the
    // server-derived available earnings, so the client can never over-request.
    const rawAmount = req.body ? req.body.amount : undefined;
    const amount = (rawAmount === undefined || rawAmount === null || rawAmount === '')
      ? null : Number(rawAmount);
    if (amount !== null && (!isFinite(amount) || amount <= 0)) {
      return res.status(400).json({ error: 'Enter a valid payout amount', reason: 'invalid_amount' });
    }

    // Retry key only - never identity or balances.
    const rawKey = (req.body && typeof req.body.idempotencyKey === 'string') ? req.body.idempotencyKey.trim() : '';
    const idempotencyKey = (rawKey && rawKey.length <= 128)
      ? 'payout_' + userId + '_' + rawKey
      : 'payout_' + userId + '_' + Date.now() + '_' + crypto.randomBytes(8).toString('hex');

    const { data, error } = await supabaseAdmin.rpc('request_referral_payout_safe', {
      p_user_id: userId,
      p_wallet_address: walletAddress,
      p_idempotency_key: idempotencyKey,
      p_amount: amount,
      p_coin: asset.coin,
      p_network: asset.network
    });
    if (error) throw error;

    if (!data || data.success !== true) {
      const reason = (data && (data.reason || data.error)) || 'payout_failed';
      if (reason === 'no_referral_earnings') {
        return res.status(400).json({ error: 'No referral earnings available for payout', reason });
      }
      if (reason === 'payout_already_open') {
        return res.status(400).json({ error: 'A payout request is already in progress', reason });
      }
      if (reason === 'invalid_address') {
        return res.status(400).json({ error: 'Valid payout wallet address required', reason });
      }
      if (reason === 'invalid_amount') {
        return res.status(400).json({ error: 'Enter a valid payout amount', reason });
      }
      if (reason === 'amount_exceeds_available') {
        return res.status(400).json({ error: 'Payout amount exceeds your available referral earnings', reason });
      }
      if (reason === 'invalid_asset') {
        return res.status(400).json({ error: 'Unsupported payout coin or network', reason });
      }
      console.error('[referral/payouts/request] rpc returned:', data);
      return res.status(400).json({ error: 'Payout request failed', reason });
    }

    res.json({
      success: true,
      duplicate: !!data.duplicate,
      payoutId: data.payout_id,
      amount: Number(data.amount) || 0,
      status: data.status,
      coin: data.coin || asset.coin,
      network: data.network || asset.network,
      bonusBalance: Number(data.bonus_balance) || 0
    });
  } catch (e) {
    console.error('[POST /api/referral/payouts/request]', e.message);
    res.status(500).json({ error: 'Payout request failed' });
  }
});

// Admin: list payout requests (defaults to the open queue).
app.get('/api/admin/referral/payouts', authMiddleware, adminMiddleware, async (req, res) => {
  const { status } = req.query;
  let query = supabaseAdmin
    .from('referral_payouts')
    .select(`
      id, user_id, amount, paid_amount, status, wallet_address, coin, network, tx_reference,
      manager_id, note, created_at, updated_at, reviewed_at, paid_at,
      partner:users!user_id(id, name, email, referral_code),
      manager:users!manager_id(id, name, email)
    `)
    .order('created_at', { ascending: false })
    .limit(200);
  if (status && status !== 'all') query = query.eq('status', String(status).toUpperCase());

  const { data, error } = await query;
  if (error) throw error;

  res.json({
    payouts: (data || []).map(p => ({
      id: p.id,
      userId: p.user_id,
      partnerName: p.partner ? p.partner.name : null,
      partnerEmail: p.partner ? p.partner.email : null,
      partnerCode: p.partner ? p.partner.referral_code : null,
      amount: Number(p.amount) || 0,
      paidAmount: p.paid_amount == null ? null : Number(p.paid_amount),
      status: p.status,
      walletAddress: p.wallet_address,
      coin: p.coin,
      network: p.network,
      txReference: p.tx_reference,
      managerName: p.manager ? p.manager.name : null,
      managerId: p.manager_id,
      note: p.note,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
      reviewedAt: p.reviewed_at,
      paidAt: p.paid_at
    }))
  });
});

// Admin: advance a payout's lifecycle / record the manual payment.
app.put('/api/admin/referral/payouts/:id', authMiddleware, adminMiddleware, async (req, res) => {
  const payoutId = Number(req.params.id);
  if (!Number.isFinite(payoutId)) return res.status(400).json({ error: 'Invalid payout id' });

  const body = req.body || {};
  const status = String(body.status || '').toUpperCase();
  if (!PAYOUT_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid payout status' });

  const paidAmount = (body.paidAmount === undefined || body.paidAmount === null || body.paidAmount === '')
    ? null : Number(body.paidAmount);
  if (paidAmount !== null && (!isFinite(paidAmount) || paidAmount < 0)) {
    return res.status(400).json({ error: 'Invalid payout amount' });
  }

  // A payout MUST carry a real payment reference before it can be marked PAID.
  // Reject null/undefined/empty/whitespace-only; any non-empty format is accepted.
  const txReference = (body.txReference === undefined || body.txReference === null)
    ? null : String(body.txReference).trim();
  if (status === 'PAID' && !txReference) {
    return res.status(400).json({
      error: 'Transaction reference is required to mark a payout paid',
      code: 'TX_REFERENCE_REQUIRED'
    });
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('update_referral_payout_safe', {
      p_payout_id: payoutId,
      p_status: status,
      p_paid_amount: paidAmount,
      p_tx_reference: txReference || null,
      p_manager_id: req.user.id,        // the manager is ALWAYS the authenticated admin
      p_note: body.note ? String(body.note).trim() : null
    });
    if (error) throw error;

    if (!data || data.success !== true) {
      const err = (data && data.error) || 'payout_update_failed';
      const status0 = ({
        payout_not_found: 404,
        invalid_status: 400,
        already_paid: 400,
        already_rejected: 400,
        tx_reference_required: 400
      })[err];
      return res.status(status0 || 400).json({ error: err, reason: err });
    }

    res.json({ success: true, payoutId: data.payout_id, status: data.status, paidAmount: data.paid_amount, refunded: Number(data.refunded) || 0 });
  } catch (e) {
    console.error('[PUT /api/admin/referral/payouts/:id]', e.message);
    res.status(500).json({ error: 'Payout update failed' });
  }
});

// ============================================================
// EMAIL 2FA & FEATURE FLAGS HELPERS
// ============================================================

// Helper: Get user email by ID
async function getUserEmail(userId) {
    const { data } = await supabaseAdmin
        .from('users')
        .select('email')
        .eq('id', userId)
        .single();
    return data?.email;
}

// Helper: Check if user has 2FA enabled (TOTP - for backward compatibility)
async function hasUser2FAEnabled(userId) {
    const { data } = await supabaseAdmin
        .from('twofa_profiles')
        .select('id, is_enabled, is_verified')
        .eq('user_id', userId)
        .eq('is_enabled', true)
        .single();
    return !!data;
}

// Helper: Get feature flag value (with caching)
async function getFeatureFlag(flagKey, defaultValue = null) {
    const now = Date.now();
    
    // Check cache
    if (featureFlagCache[flagKey] !== undefined && now - featureFlagCacheTime < FEATURE_FLAG_CACHE_TTL) {
        return featureFlagCache[flagKey] ?? defaultValue;
    }
    
    // Fetch from database
    try {
        const { data, error } = await supabaseAdmin
            .from('feature_flags')
            .select('flag_value')
            .eq('flag_key', flagKey)
            .single();
        
        if (!error && data) {
            featureFlagCache[flagKey] = data.flag_value;
            featureFlagCacheTime = now;
            return data.flag_value;
        }
    } catch (e) {
        console.error('Error fetching feature flag:', e);
    }
    
    return defaultValue;
}

// Helper: Get current 2FA type (email or totp)
async function get2FAType() {
    return await getFeatureFlag('2fa_type', 'email');
}

// Helper: Send email verification code for 2FA
async function sendEmailVerificationCode(userId, email, purpose = 'login_2fa') {
    // Generate code
    const code = Email2FAService.generateCode();
    const codeHash = Email2FAService.hashCode(code);
    const expiresAt = new Date(Date.now() + Email2FAService.CONFIG.CODE_EXPIRY_MS).toISOString();
    
    // Invalidate any existing unused codes for this user and purpose
    await supabaseAdmin
        .from('email_verification_codes')
        .update({ used: true, used_at: new Date().toISOString() })
        .eq('user_id', userId)
        .eq('purpose', purpose)
        .eq('used', false);
    
    // Store new code
    await supabaseAdmin
        .from('email_verification_codes')
        .insert({
            user_id: userId,
            code_hash: codeHash,
            purpose: purpose,
            expires_at: expiresAt,
            used: false
        });

    // Send email (we'll construct the sending inline since we need the code)
    const resend = getResendClient();
    
    if (resend) {
        try {
            await resend.emails.send({
                from: EMAIL_CONFIG.from,
                to: email,
                subject: 'Your ' + BRAND.name + ' Verification Code',
                html: generateEmailVerificationTemplate(code)
            });
            console.log(`[EMAIL 2FA] Verification code sent to ${email}`);
        } catch (e) {
            console.error('[EMAIL 2FA] Failed to send email:', e);
        }
    } else {
        // Development mode - log to console
        console.log('═══════════════════════════════════════════════════════════');
        console.log('📧 EMAIL 2FA VERIFICATION CODE (Development Mode)');
        console.log('═══════════════════════════════════════════════════════════');
        console.log(`To: ${email}`);
        console.log(`Code: ${code}`);
        console.log(`Expires in: 10 minutes`);
        console.log('═══════════════════════════════════════════════════════════');
    }
    
    return code; // Return plain code for development mode logging
}

// Helper: Generate email template for verification code
function generateEmailVerificationTemplate(code) {
    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Verification Code - ${BRAND.name}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #f4f4f5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width: 600px; margin: 0 auto; padding: 40px 20px;">
    <tr>
      <td style="background: linear-gradient(135deg, #101A26 0%, #1B2A3A 100%); border-radius: 16px 16px 0 0; padding: 40px 30px; text-align: center;">
        <h1 style="margin: 0; color: #5EA0FF; font-size: 28px; font-weight: 700;">${BRAND.name}</h1>
        <p style="margin: 8px 0 0; color: #A9B7C7; font-size: 14px;">Multi-Asset Arbitrage Platform</p>
      </td>
    </tr>
    <tr>
      <td style="background-color: #ffffff; padding: 40px 30px;">
        <h2 style="margin: 0 0 20px; color: #1f2937; font-size: 24px; text-align: center;">Your Verification Code</h2>
        <p style="margin: 0 0 30px; color: #4b5563; font-size: 16px; line-height: 1.6; text-align: center;">
          Enter the following code to complete your login:
        </p>
        <div style="background: linear-gradient(135deg, #101A26 0%, #1B2A3A 100%); border-radius: 12px; padding: 30px; text-align: center; margin-bottom: 30px;">
          <span style="font-family: 'SF Mono', Monaco, 'Courier New', monospace; font-size: 36px; font-weight: 700; color: #5EA0FF; letter-spacing: 8px;">${code}</span>
        </div>
        <div style="background-color: #fef3c7; border-radius: 8px; border-left: 4px solid #f59e0b; padding: 16px; margin-bottom: 20px;">
          <p style="margin: 0; color: #92400e; font-size: 14px; line-height: 1.6;">
            <strong>⚠️ Security Notice:</strong><br>
            • This code expires in <strong>10 minutes</strong><br>
            • If you didn't request this code, please ignore this email<br>
            • Our team will never ask for this code
          </p>
        </div>
      </td>
    </tr>
    <tr>
      <td style="background-color: #f9fafb; border-radius: 0 0 16px 16px; padding: 20px 30px; text-align: center;">
        <p style="margin: 0; color: #6b7280; font-size: 12px;">
          © ${new Date().getFullYear()} ${BRAND.name}. All rights reserved.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ============================================================
// TOTP 2FA ENDPOINTS (RFC 6238 Compliant)
// NOTE: These endpoints are kept for backward compatibility
// but are disabled when 2fa_type feature flag is set to 'email'
// ============================================================

// GET /api/2fa/status - Get user's 2FA status
app.get('/api/2fa/status', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;
        
        const { data, error } = await supabaseAdmin
            .from('twofa_profiles')
            .select('is_enabled, is_verified, enabled_at, last_verified_at, backup_codes_remaining')
            .eq('user_id', userId)
            .single();
        
        if (error && error.code !== 'PGRST116') {
            throw error;
        }
        
        res.json({
            enabled: data?.is_enabled || false,
            verified: data?.is_verified || false,
            enabledAt: data?.enabled_at || null,
            lastVerifiedAt: data?.last_verified_at || null,
            backupCodesRemaining: data?.backup_codes_remaining || 0
        });
    } catch (error) {
        console.error('2FA status error:', error);
        res.status(500).json({ error: 'Failed to get 2FA status' });
    }
});

// POST /api/2fa/setup - Initiate 2FA setup, generate secret and QR code
app.post('/api/2fa/setup', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;
        const userEmail = await getUserEmail(userId);
        
        if (!userEmail) {
            return res.status(400).json({ error: 'User email not found' });
        }
        
        // Check if 2FA is already enabled
        if (await hasUser2FAEnabled(userId)) {
            return res.status(400).json({ error: '2FA is already enabled' });
        }
        
        // Generate new TOTP secret
        const secretBuffer = TOTPService.generateSecret();
        const secretBase32 = TOTPService.base32Encode(secretBuffer);
        
        // Encrypt secret for storage
        const encryptedSecret = TOTPService.encryptSecret(secretBuffer, TOTP_ENCRYPTION_KEY);
        
        // Generate recovery codes
        const recoveryCodes = TOTPService.generateRecoveryCodes();
        const hashedCodes = recoveryCodes.map(code => TOTPService.hashRecoveryCode(code));
        
        // Create or update 2FA profile
        const { data, error } = await supabaseAdmin
            .from('twofa_profiles')
            .upsert({
                user_id: userId,
                encrypted_secret: encryptedSecret,
                is_enabled: false,
                is_verified: false,
                backup_codes_hash: JSON.stringify(hashedCodes),
                backup_codes_remaining: TOTPService.CONFIG.RECOVERY_CODES_COUNT
            }, { onConflict: 'user_id' })
            .select()
            .single();
        
        if (error) {
            console.error('2FA setup error:', error);
            return res.status(500).json({ error: 'Failed to setup 2FA' });
        }
        
        // Generate QR code URI
        const otpAuthURI = TOTPService.generateOTPAuthURI(secretBase32, userEmail);
        
        res.json({
            success: true,
            secret: secretBase32, // Return plain secret for manual entry
            qrCode: otpAuthURI,
            recoveryCodes: recoveryCodes // Only returned during setup
        });
    } catch (error) {
        console.error('2FA setup error:', error);
        res.status(500).json({ error: 'Failed to setup 2FA' });
    }
});

// POST /api/2fa/verify-setup - Verify setup with a code
app.post('/api/2fa/verify-setup', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;
        const { code } = readJsonBody(req);
        
        if (!code || !/^\d{6}$/.test(code)) {
            return res.status(400).json({ error: 'Invalid code format' });
        }
        
        // Get the 2FA profile
        const { data: profile, error } = await supabaseAdmin
            .from('twofa_profiles')
            .select('*')
            .eq('user_id', userId)
            .single();
        
        if (error || !profile) {
            return res.status(400).json({ error: '2FA not setup' });
        }
        
        if (profile.is_verified) {
            return res.status(400).json({ error: 'Already verified' });
        }
        
        // Decrypt secret
        let secret;
        try {
            const secretBuffer = TOTPService.decryptSecret(profile.encrypted_secret, TOTP_ENCRYPTION_KEY);
            secret = TOTPService.base32Encode(secretBuffer);
        } catch (e) {
            console.error('Secret decryption error:', e);
            return res.status(500).json({ error: 'Failed to decrypt secret' });
        }
        
        // Verify the code
        if (!TOTPService.verifyTOTP(code, secret)) {
            return res.status(400).json({ error: 'Invalid code' });
        }
        
        // Update profile to verified
        const { error: updateError } = await supabaseAdmin
            .from('twofa_profiles')
            .update({
                is_verified: true,
                setup_completed_at: new Date().toISOString()
            })
            .eq('user_id', userId);
        
        if (updateError) {
            console.error('2FA verify error:', updateError);
            return res.status(500).json({ error: 'Failed to verify' });
        }
        
        // Log the verification
        await supabaseAdmin.from('twofa_attempts').insert({
            user_id: userId,
            code_hash: crypto.createHash('sha256').update(code).digest('hex'),
            success: true,
            ip_address: req.ip,
            user_agent: req.get('User-Agent')
        });
        
        res.json({
            success: true,
            message: '2FA setup verified successfully'
        });
    } catch (error) {
        console.error('2FA verify setup error:', error);
        res.status(500).json({ error: 'Failed to verify 2FA' });
    }
});

// POST /api/2fa/enable - Enable 2FA after verification
app.post('/api/2fa/enable', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;
        
        // Check if verified
        const { data: profile, error } = await supabaseAdmin
            .from('twofa_profiles')
            .select('*')
            .eq('user_id', userId)
            .single();
        
        if (error || !profile) {
            return res.status(400).json({ error: '2FA not setup' });
        }
        
        if (!profile.is_verified) {
            return res.status(400).json({ error: 'Please verify with a code first' });
        }
        
        if (profile.is_enabled) {
            return res.status(400).json({ error: '2FA is already enabled' });
        }
        
        // Enable 2FA
        const { error: updateError } = await supabaseAdmin
            .from('twofa_profiles')
            .update({
                is_enabled: true,
                enabled_at: new Date().toISOString()
            })
            .eq('user_id', userId);
        
        if (updateError) {
            console.error('2FA enable error:', updateError);
            return res.status(500).json({ error: 'Failed to enable 2FA' });
        }
        
        // Log admin action if this is admin enabling for user
        if (req.body.userId && req.user.is_admin) {
            await supabaseAdmin.from('audit_logs').insert({
                action: '2fa_enabled',
                target_type: 'user',
                target_id: req.body.userId,
                user_id: req.body.userId,
                performed_by: userId,
                ip_address: req.ip,
                details: 'Admin enabled 2FA for user'
            });
        }
        
        res.json({ success: true, message: '2FA enabled successfully' });
    } catch (error) {
        console.error('2FA enable error:', error);
        res.status(500).json({ error: 'Failed to enable 2FA' });
    }
});

// POST /api/2fa/disable - Disable 2FA (requires current code or recovery code)
app.post('/api/2fa/disable', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;
        const { code, recoveryCode } = readJsonBody(req);
        
        // Get profile
        const { data: profile, error } = await supabaseAdmin
            .from('twofa_profiles')
            .select('*')
            .eq('user_id', userId)
            .single();
        
        if (error || !profile) {
            return res.status(400).json({ error: '2FA not configured' });
        }
        
        if (!profile.is_enabled) {
            return res.status(400).json({ error: '2FA is not enabled' });
        }
        
        let isValid = false;
        
        // Verify with TOTP code
        if (code) {
            const secretBuffer = TOTPService.decryptSecret(profile.encrypted_secret, TOTP_ENCRYPTION_KEY);
            const secret = TOTPService.base32Encode(secretBuffer);
            isValid = TOTPService.verifyTOTP(code, secret);
        }
        // Verify with recovery code
        else if (recoveryCode) {
            const hashedInput = TOTPService.hashRecoveryCode(recoveryCode);
            const storedHashes = JSON.parse(profile.backup_codes_hash || '[]');
            
            isValid = storedHashes.includes(hashedInput);
            
            if (isValid) {
                // Remove used recovery code
                const newHashes = storedHashes.filter(h => h !== hashedInput);
                await supabaseAdmin
                    .from('twofa_profiles')
                    .update({
                        backup_codes_hash: JSON.stringify(newHashes),
                        backup_codes_remaining: newHashes.length
                    })
                    .eq('user_id', userId);
            }
        }
        
        if (!isValid) {
            return res.status(400).json({ error: 'Invalid code' });
        }
        
        // Disable 2FA
        const { error: updateError } = await supabaseAdmin
            .from('twofa_profiles')
            .update({
                is_enabled: false,
                is_verified: false,
                encrypted_secret: null,
                backup_codes_hash: null,
                backup_codes_remaining: 0
            })
            .eq('user_id', userId);
        
        if (updateError) {
            console.error('2FA disable error:', updateError);
            return res.status(500).json({ error: 'Failed to disable 2FA' });
        }
        
        // Log the action
        await supabaseAdmin.from('audit_logs').insert({
            action: '2fa_disabled',
            target_type: 'user',
            target_id: userId,
            user_id: userId,
            performed_by: userId,
            ip_address: req.ip,
            details: 'User disabled 2FA'
        });
        
        res.json({ success: true, message: '2FA disabled successfully' });
    } catch (error) {
        console.error('2FA disable error:', error);
        res.status(500).json({ error: 'Failed to disable 2FA' });
    }
});

// POST /api/2fa/regenerate-recovery - Regenerate recovery codes
app.post('/api/2fa/regenerate-recovery', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;
        const { code } = readJsonBody(req);
        
        // Get profile
        const { data: profile, error } = await supabaseAdmin
            .from('twofa_profiles')
            .select('*')
            .eq('user_id', userId)
            .single();
        
        if (error || !profile) {
            return res.status(400).json({ error: '2FA not configured' });
        }
        
        if (!profile.is_enabled) {
            return res.status(400).json({ error: '2FA is not enabled' });
        }
        
        // Verify with current TOTP code
        const secretBuffer = TOTPService.decryptSecret(profile.encrypted_secret, TOTP_ENCRYPTION_KEY);
        const secret = TOTPService.base32Encode(secretBuffer);
        
        if (!TOTPService.verifyTOTP(code, secret)) {
            return res.status(400).json({ error: 'Invalid code' });
        }
        
        // Generate new recovery codes
        const newCodes = TOTPService.generateRecoveryCodes();
        const hashedCodes = newCodes.map(c => TOTPService.hashRecoveryCode(c));
        
        await supabaseAdmin
            .from('twofa_profiles')
            .update({
                backup_codes_hash: JSON.stringify(hashedCodes),
                backup_codes_remaining: TOTPService.CONFIG.RECOVERY_CODES_COUNT
            })
            .eq('user_id', userId);
        
        res.json({
            success: true,
            recoveryCodes: newCodes
        });
    } catch (error) {
        console.error('2FA regenerate recovery error:', error);
        res.status(500).json({ error: 'Failed to regenerate recovery codes' });
    }
});

// POST /api/2fa/verify - Verify code during login
app.post('/api/2fa/verify', authMiddleware, async (req, res) => {
    try {
        const userId = req.user.id;
        const { code, recoveryCode } = readJsonBody(req);
        
        // Check rate limit
        const rateLimit = TOTPService.checkRateLimit(userId);
        if (!rateLimit.allowed) {
            return res.status(429).json({ 
                error: 'Too many attempts',
                retryAfter: rateLimit.retryAfter
            });
        }
        
        // Get profile
        const { data: profile, error } = await supabaseAdmin
            .from('twofa_profiles')
            .select('*')
            .eq('user_id', userId)
            .single();
        
        if (error || !profile || !profile.is_enabled) {
            return res.status(400).json({ error: '2FA not enabled' });
        }
        
        // Check for replay attack
        const codeHash = crypto.createHash('sha256').update(code || recoveryCode).digest('hex');
        const { data: existingAttempt } = await supabaseAdmin
            .from('twofa_attempts')
            .select('id')
            .eq('user_id', userId)
            .eq('code_hash', codeHash)
            .eq('success', true)
            .gte('used_at', new Date(Date.now() - 90000).toISOString()) // Within last 1.5 periods
            .single();
        
        if (existingAttempt) {
            return res.status(400).json({ error: 'Code already used (replay attack prevention)' });
        }
        
        let isValid = false;
        let usedRecoveryCode = false;
        
        // Verify with TOTP code
        if (code) {
            const secretBuffer = TOTPService.decryptSecret(profile.encrypted_secret, TOTP_ENCRYPTION_KEY);
            const secret = TOTPService.base32Encode(secretBuffer);
            isValid = TOTPService.verifyTOTP(code, secret);
        }
        // Verify with recovery code
        else if (recoveryCode) {
            if (profile.backup_codes_remaining <= 0) {
                return res.status(400).json({ error: 'No recovery codes remaining' });
            }
            
            const hashedInput = TOTPService.hashRecoveryCode(recoveryCode);
            const storedHashes = JSON.parse(profile.backup_codes_hash || '[]');
            
            isValid = storedHashes.includes(hashedInput);
            usedRecoveryCode = isValid;
            
            if (isValid) {
                // Remove used recovery code
                const newHashes = storedHashes.filter(h => h !== hashedInput);
                await supabaseAdmin
                    .from('twofa_profiles')
                    .update({
                        backup_codes_hash: JSON.stringify(newHashes),
                        backup_codes_remaining: newHashes.length
                    })
                    .eq('user_id', userId);
            }
        }
        
        // Log attempt
        await supabaseAdmin.from('twofa_attempts').insert({
            user_id: userId,
            code_hash: codeHash,
            success: isValid,
            ip_address: req.ip,
            user_agent: req.get('User-Agent')
        });
        
        if (!isValid) {
            TOTPService.checkRateLimit(userId); // Increment attempt count
            return res.status(400).json({ error: 'Invalid code' });
        }
        
        // Clear rate limit on success
        TOTPService.clearRateLimit(userId);
        
        // Update last verified
        await supabaseAdmin
            .from('twofa_profiles')
            .update({ last_verified_at: new Date().toISOString() })
            .eq('user_id', userId);
        
        res.json({ 
            success: true,
            usedRecoveryCode
        });
    } catch (error) {
        console.error('2FA verify error:', error);
        res.status(500).json({ error: 'Failed to verify' });
    }
});

// POST /api/2fa/login-initiate - First step of 2FA login
// Now uses Email 2FA by default (controlled by feature flag)
// Shared login initiation used by BOTH /api/2fa/login-initiate and the legacy
// /api/auth/login alias. Credentials are verified here, then the second factor
// decides what is returned: a full session token only when no second factor is
// outstanding, otherwise a short-lived partial token for /api/2fa/login-verify.
// Cost equaliser for the "unknown address" branch below. A bcrypt hash of a
// throwaway string: it is only ever COMPARED against submitted input, never
// matched, so knowing it grants nothing. Its purpose is work, not secrecy.
const LOGIN_TIMING_EQUALISER_HASH = '$2b$10$jwvVqF/dzvv6mIA1I67EIOw0E7CEDLranOSVVsX/QysiSyZlGjvva';

async function loginInitiateHandler(req, res) {
    try {
        // A request with no body (or a non-object body) leaves req.body undefined;
        // destructuring it would throw a TypeError and answer 500. Missing fields
        // are a client error: 400.
        const body = (req.body && typeof req.body === 'object') ? req.body : {};
        const { email, password } = body;
        
        if (!email || !password) {
            return res.status(400).json({ error: 'Email and password required' });
        }

        // RATE LIMIT. The IP bucket counts every attempt; the account bucket
        // counts failed attempts (cleared on success). The 429 is identical
        // whether or not the address exists, so it reveals nothing.
        const accountKey = AuthEntry.normalizeEmail(email);
        const loginLimit = authRateLimiter.checkLogin(getClientIp(req), accountKey);
        if (!loginLimit.allowed) {
            return sendAuthRateLimited(res, loginLimit.retryAfter, LOGIN_RATE_LIMIT_MESSAGE);
        }
        
        // Verify credentials. The look-up is case-insensitive (the address IS the
        // identity, not its capitalisation), so typing an address in a different
        // case than it was registered in still works.
        const user = await getUserByEmail(email);

        if (!user) {
            // Same error AND approximately the same cost as a wrong password:
            // without this comparison an unknown address answers in ~1 ms while a
            // known one costs a full bcrypt verify (~75 ms), so the response time
            // alone reveals whether the account exists. The comparison result is
            // deliberately ignored.
            await bcrypt.compare(password, LOGIN_TIMING_EQUALISER_HASH).catch(function () { /* ignore */ });
            authRateLimiter.recordLoginFailure(accountKey);
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        
        const passwordValid = await bcrypt.compare(password, user.password_hash);
        if (!passwordValid) {
            authRateLimiter.recordLoginFailure(accountKey);
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        // Credentials accepted: forget accumulated failures for this account so
        // a user who mistyped twice and then succeeded is not penalised later.
        authRateLimiter.clearLoginFailures(accountKey);
        
        // MARKETING_SANDBOX accounts use generated fictional emails that can
        // never receive a verification code. Skip the production email/TOTP
        // 2FA step and return the normal authenticated session (identical
        // shape to the no-2FA path below). users.environment is server-stored
        // and immutable; the client can never supply or override it.
        if (user.environment === ENV_MARKETING_SANDBOX) {
            const token = signSessionToken({ id: user.id, email: user.email, isAdmin: user.is_admin===1 });

            return res.json({
                success: true,
                requires2FA: false,
                token,
                user: {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    referralCode: user.referral_code,
                    isAdmin: user.is_admin===1,
                    is_admin: !!user.is_admin,
                    environment: user.environment || ENV_PRODUCTION,
                    is_verified: false // KYC verification not implemented yet
                }
            });
        }
        
        // Get current 2FA type
        const twoFactorType = await get2FAType();
        
        // Check if TOTP 2FA is enabled (for TOTP mode)
        const hasTOTP = await hasUser2FAEnabled(user.id);
        
        // Handle based on 2FA type
        if (twoFactorType === 'totp' && hasTOTP) {
            // TOTP mode - only require if user has TOTP enabled
            const partialToken = jwt.sign(
                {
                    id: user.id,
                    email: user.email,
                    isAdmin: user.is_admin===1,
                    _2fa_pending: true,
                    _2fa_type: 'totp'
                },
                JWT_SECRET,
                { expiresIn: '5m' }
            );
            
            return res.json({
                success: true,
                requires2FA: true,
                partialToken,
                twoFactorType: 'totp'
            });
        } else if (twoFactorType === 'email') {
            // Email 2FA mode - always require for all users
            // Check resend rate limit (database-backed)
            const rateLimit = await Email2FAService.checkResendRateLimit(supabaseAdmin, `login:${user.id}`);
            if (!rateLimit.allowed) {
                return res.status(429).json({
                    error: 'Please wait before requesting another code',
                    retryAfter: rateLimit.remainingSeconds
                });
            }
            
            // Send verification code to email
            await sendEmailVerificationCode(user.id, user.email, 'login_2fa');
            
            // Return partial token for email verification
            const partialToken = jwt.sign(
                {
                    id: user.id,
                    email: user.email,
                    isAdmin: user.is_admin===1,
                    _2fa_pending: true,
                    _2fa_type: 'email'
                },
                JWT_SECRET,
                { expiresIn: '5m' }
            );
            
            return res.json({
                success: true,
                requires2FA: true,
                partialToken,
                twoFactorType: 'email',
                emailMasked: maskEmail(user.email),
                expiresIn: 10 * 60 // 10 minutes in seconds
            });
        }
        
        // No 2FA required - return token directly
        const token = signSessionToken({ id: user.id, email: user.email, isAdmin: user.is_admin===1 });

        return res.json({
            success: true,
            requires2FA: false,
            token,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                referralCode: user.referral_code,
                isAdmin: user.is_admin===1,
                is_admin: !!user.is_admin,
                // Parity with the legacy alias response clients may still read.
                environment: user.environment || ENV_PRODUCTION,
                is_verified: false // KYC verification not implemented yet
            }
        });
    } catch (error) {
        console.error('2FA login initiate error:', error);
        res.status(500).json({ error: 'Login failed' });
    }
}

app.post('/api/2fa/login-initiate', loginInitiateHandler);

// Helper: Mask email for display
function maskEmail(email) {
    const [local, domain] = email.split('@');
    if (local.length <= 2) {
        return `${local[0]}***@${domain}`;
    }
    return `${local[0]}${'*'.repeat(3)}@${domain}`;
}

// POST /api/2fa/login-verify - Second step of 2FA login
// Handles both Email and TOTP codes based on _2fa_type in partialToken
app.post('/api/2fa/login-verify', async (req, res) => {
    try {
        const { partialToken, code } = readJsonBody(req);
        
        if (!partialToken) {
            return res.status(400).json({ error: 'Missing partial token' });
        }
        
        if (!code) {
            return res.status(400).json({ error: 'Verification code required' });
        }
        
        // Verify partial token
        let decoded;
        try {
            decoded = jwt.verify(partialToken, JWT_SECRET);
        } catch (e) {
            return res.status(401).json({ error: 'Session expired, please login again' });
        }
        
        if (!decoded._2fa_pending) {
            return res.status(401).json({ error: 'Invalid session' });
        }
        
        const userId = decoded.id;
        const twoFactorType = decoded._2fa_type || 'email';
        
        // Check verification rate limit (database-backed, using Email2FAService for all types)
        const rateLimit = await Email2FAService.checkVerifyRateLimit(supabaseAdmin, `login:${userId}`);
        if (!rateLimit.allowed) {
            return res.status(429).json({ 
                error: 'Too many attempts. Please try again later.',
                retryAfter: rateLimit.retryAfterSeconds,
                remainingAttempts: 0
            });
        }
        
        let isValid = false;
        
        if (twoFactorType === 'email') {
            // Email 2FA verification
            isValid = await verifyEmailCode(userId, code, 'login_2fa', req);
        } else if (twoFactorType === 'totp') {
            // TOTP 2FA verification
            isValid = await verifyTOTPCode(userId, code, req);
        }
        
        if (!isValid) {
            return res.status(400).json({ 
                error: 'Invalid or expired code',
                remainingAttempts: rateLimit.remainingAttempts
            });
        }
        
        // Generate full token (isAdmin camelCase matches /api/auth/login so
        // adminMiddleware (req.user.isAdmin) and frontend checkAdminAccess work
        // for the 2FA login path too).
        const token = signSessionToken({ id: userId, email: decoded.email, isAdmin: !!decoded.isAdmin });

        // Get user data (is_verified removed - column doesn't exist in users table)
        const { data: user } = await supabaseAdmin
            .from('users')
            .select('id, name, email, referral_code, is_admin')
            .eq('id', userId)
            .single();

        res.json({
            success: true,
            token,
            user: user ? {
                id: user.id,
                name: user.name,
                email: user.email,
                referralCode: user.referral_code,
                isAdmin: user.is_admin===1,
                is_admin: !!user.is_admin,
                is_verified: false // KYC verification not implemented yet
            } : null
        });
    } catch (error) {
        console.error('2FA login verify error:', error);
        res.status(500).json({ error: 'Verification failed' });
    }
});

// Helper: Verify email code
async function verifyEmailCode(userId, code, purpose, req) {
    try {
        // Validate code format
        if (!code || !/^\d{6}$/.test(code)) {
            return false;
        }
        
        const codeHash = Email2FAService.hashCode(code);
        
        // Find valid code in database
        const { data: storedCode } = await supabaseAdmin
            .from('email_verification_codes')
            .select('id, code_hash, expires_at, used')
            .eq('user_id', userId)
            .eq('purpose', purpose)
            .eq('used', false)
            .single();
        
        if (!storedCode) {
            // Log failed attempt
            await logEmail2FAAttempt(userId, null, false, 'No code found', req);
            return false;
        }
        
        // Check expiry
        if (new Date() > new Date(storedCode.expires_at)) {
            await logEmail2FAAttempt(userId, null, false, 'Code expired', req);
            return false;
        }
        
        // Verify hash matches
        if (storedCode.code_hash !== codeHash) {
            await logEmail2FAAttempt(userId, null, false, 'Invalid code', req);
            return false;
        }
        
        // Mark code as used
        await supabaseAdmin
            .from('email_verification_codes')
            .update({ used: true, used_at: new Date().toISOString() })
            .eq('id', storedCode.id);
        
        // Log successful attempt
        await logEmail2FAAttempt(userId, null, true, null, req);
        
        return true;
    } catch (error) {
        console.error('Email code verification error:', error);
        return false;
    }
}

// Helper: Verify TOTP code
async function verifyTOTPCode(userId, code, req) {
    try {
        // Get profile
        const { data: profile, error } = await supabaseAdmin
            .from('twofa_profiles')
            .select('*')
            .eq('user_id', userId)
            .single();
        
        if (error || !profile || !profile.is_enabled) {
            return false;
        }
        
        // Decrypt secret and verify
        const secretBuffer = TOTPService.decryptSecret(profile.encrypted_secret, TOTP_ENCRYPTION_KEY);
        const secret = TOTPService.base32Encode(secretBuffer);
        const isValid = TOTPService.verifyTOTP(code, secret);
        
        // Log attempt
        const codeHash = crypto.createHash('sha256').update(code).digest('hex');
        await supabaseAdmin.from('twofa_attempts').insert({
            user_id: userId,
            code_hash: codeHash,
            success: isValid,
            ip_address: req.ip,
            user_agent: req.get('User-Agent')
        });
        
        if (isValid) {
            // Update last verified
            await supabaseAdmin
                .from('twofa_profiles')
                .update({ last_verified_at: new Date().toISOString() })
                .eq('user_id', userId);
        }
        
        return isValid;
    } catch (error) {
        console.error('TOTP verification error:', error);
        return false;
    }
}

// Helper: Log email 2FA verification attempt
async function logEmail2FAAttempt(userId, email, success, failureReason, req) {
    try {
        const clientIP = getClientIp(req);
        
        await supabaseAdmin.from('email_2fa_attempts').insert({
            user_id: userId,
            email: email || 'unknown',
            success: success,
            failure_reason: failureReason,
            ip_address: clientIP,
            user_agent: req?.get('User-Agent')
        });
    } catch (e) {
        console.error('Failed to log email 2FA attempt:', e);
    }
}

// Admin: Get user's 2FA status (without secrets)
app.get('/api/admin/2fa/:userId', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { userId } = req.params;
        
        const { data, error } = await supabaseAdmin
            .from('twofa_profiles')
            .select('is_enabled, is_verified, enabled_at, last_verified_at, backup_codes_remaining, created_at')
            .eq('user_id', userId)
            .single();
        
        if (error && error.code !== 'PGRST116') {
            throw error;
        }
        
        res.json({
            enabled: data?.is_enabled || false,
            verified: data?.is_verified || false,
            enabledAt: data?.enabled_at || null,
            lastVerifiedAt: data?.last_verified_at || null,
            backupCodesRemaining: data?.backup_codes_remaining || 0,
            createdAt: data?.created_at || null
        });
    } catch (error) {
        console.error('Admin 2FA error:', error);
        res.status(500).json({ error: 'Failed to get 2FA status' });
    }
});

// ---------- ADMIN ----------
app.get('/api/admin/stats', authMiddleware, adminMiddleware, async (req, res) => {
  const { count: totalUsers } = await supabaseAdmin.from('users').select('*', { count: 'exact', head: true });
  const { data: deposits } = await supabaseAdmin.from('deposits').select('amount').eq('status', 'confirmed');
  const totalDeposits = deposits.reduce((s, d) => s + d.amount, 0);
  const { data: withdrawals } = await supabaseAdmin.from('withdrawals').select('amount').eq('status', 'approved');
  const totalWithdrawals = withdrawals.reduce((s, w) => s + w.amount, 0);
  const { data: txs } = await supabaseAdmin.from('transactions').select('amount');
  const totalVolume = txs.reduce((s, t) => s + t.amount, 0);
  const { count: activeBots } = await supabaseAdmin.from('bot_sessions').select('*', { count: 'exact', head: true }).eq('is_running', 1);
  const { data: wallets } = await supabaseAdmin.from('wallets').select('live_balance');
  const totalLiveBalance = wallets.reduce((s, w) => s + w.live_balance, 0);
  // Operations visibility: does the enforced deposit floor match the referral
  // qualifying amount stored in the database? (Read-only; never writes config.)
  const minDepositSync = await checkMinDepositSync();
  res.json({ totalUsers: totalUsers||0, totalDeposits, totalWithdrawals, totalVolume, activeBots: activeBots||0, totalLiveBalance, minDeposit: PLATFORM_MIN_DEPOSIT, minDepositSync });
});

/**
 * Deliverability check for the platform's own transactional sender.
 *
 * Admin-only, and the recipient is ALWAYS the authenticated administrator's own
 * address. The endpoint this replaces (`POST /api/test/send-test-email`) had no
 * authentication and mailed a password-reset link to ANY address in the body,
 * i.e. it let anonymous callers make the platform send mail on their behalf.
 */
app.post('/api/admin/test-email', authMiddleware, adminMiddleware, async (req, res) => {
  const to = String((req.user && req.user.email) || '').trim();
  if (!to || !to.includes('@')) {
    return res.status(400).json({ error: 'This account has no email address' });
  }
  const result = await sendTestEmail(to);
  if (!result.sent) {
    return res.status(502).json({ error: 'Test email could not be sent', to, mode: result.mode });
  }
  res.json({ success: true, to, mode: result.mode });
});

app.get('/api/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
  const { data, error } = await supabaseAdmin.from('users').select('id, name, email, referral_code, is_admin, created_at, wallets(demo_balance, live_balance, bonus_balance)').order('created_at', { ascending: false });
  if (error) throw error;
  const users = data.map(u => ({ ...u, demo_balance: u.wallets ? u.wallets.demo_balance : 0, live_balance: u.wallets ? u.wallets.live_balance : 0, bonus_balance: u.wallets ? u.wallets.bonus_balance : 0, wallets: undefined }));
  res.json(users);
});

// Admin subscription visibility (read-only). Lists each user's Kalderix Pro
// subscription state. No balance alteration is possible through this endpoint.
app.get('/api/admin/subscriptions', authMiddleware, adminMiddleware, async (req, res) => {
  const { data, error } = await supabaseAdmin.from('subscriptions')
    .select('id, user_id, plan, price, status, started_at, next_billing_date, last_billing_date, last_charge_amount, created_at, updated_at')
    .order('updated_at', { ascending: false });
  if (error) throw error;
  res.json(data || []);
});

app.get('/api/admin/users/:id', authMiddleware, adminMiddleware, async (req, res) => {
  const { data, error } = await supabaseAdmin.from('users').select('id, name, email, referral_code, is_admin, wallets(demo_balance, live_balance, bonus_balance)').eq('id', req.params.id).single();
  if (error) return res.status(404).json({ error: 'User not found' });
  const user = { ...data, demo_balance: data.wallets ? data.wallets.demo_balance : 0, live_balance: data.wallets ? data.wallets.live_balance : 0, bonus_balance: data.wallets ? data.wallets.bonus_balance : 0, wallets: undefined };
  res.json(user);
});

app.put('/api/admin/users/:id', authMiddleware, adminMiddleware, async (req, res) => {
  const { id } = req.params;
  const { name, email, demo_balance, live_balance, bonus_balance } = req.body;
  await supabaseAdmin.from('users').update({ name, email }).eq('id', id);
  await supabaseAdmin.from('wallets').update({ demo_balance, live_balance, bonus_balance }).eq('user_id', id);
  res.json({ success: true });
});

app.post('/api/admin/users', authMiddleware, adminMiddleware, async (req, res) => {
  const { name, email, password, demo_balance } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
  if (await getUserByEmail(email)) return res.status(400).json({ error: 'Email exists' });
  const hash = bcrypt.hashSync(password, 10);
  const userReferralCode = await generateUniqueReferralCode();
  const { data: user, error } = await supabaseAdmin.from('users').insert({ name, email, password_hash: hash, referral_code: userReferralCode, is_admin: 0 }).select().single();
  if (error) {
    // The case-insensitive uniqueness index rejects a second row for the same
    // address; the duplicate check above cannot see a concurrent insert.
    if (error.code === '23505') return res.status(400).json({ error: 'Email exists' });
    throw error;
  }
  await supabaseAdmin.from('wallets').insert({ user_id: user.id, demo_balance: demo_balance || 1000, live_balance: 50, bonus_balance: 0 });
  res.json({ success: true, user });
});

app.get('/api/admin/deposits', authMiddleware, adminMiddleware, async (req, res) => {
  const { data, error } = await supabaseAdmin.from('deposits').select('*, users(name)').order('created_at', { ascending: false }).limit(100);
  if (error) throw error;
  const deposits = data.map(d => ({ ...d, user_name: d.users ? d.users.name : null, users: undefined }));
  res.json(deposits);
});

app.put('/api/admin/deposits/:id/confirm', authMiddleware, adminMiddleware, async (req, res) => {
  const { id } = req.params;
  const { data: deposit, error } = await supabaseAdmin.from('deposits').select('*').eq('id', id).single();
  if (error || !deposit) return res.status(404).json({ error: 'Deposit not found' });
  if (deposit.status !== 'pending') return res.status(400).json({ error: 'Already ' + deposit.status });
  
  // Atomic confirm: wallet credit + credit marker in one transaction. A failure
  // leaves the deposit pending, so nothing is credited and nothing is announced.
  const confirmation = await confirmLegacyDeposit(deposit);
  if (!confirmation.credited && !confirmation.duplicate) {
    console.error('[admin/deposits/confirm] not credited:', confirmation.error, 'status:', confirmation.status);
    if (confirmation.status) return res.status(400).json({ error: 'Already ' + confirmation.status });
    return res.status(500).json({ error: 'Confirmation failed' });
  }

  // Confirmed deposit -> attempt referral qualification (platform minimum,
  // self-guarded exactly-once). Only for a FRESH credit.
  let referralActivated = null;
  if (confirmation.credited) {
    referralActivated = await activateReferralOnQualification(deposit.user_id, 'first_deposit', {
      amount: deposit.amount,
      network: deposit.network
    });
  }

  res.json({ success: true, referralActivated });
});

app.get('/api/admin/withdrawals', authMiddleware, adminMiddleware, async (req, res) => {
  const { data, error } = await supabaseAdmin.from('withdrawals').select('*, users(name)').order('created_at', { ascending: false }).limit(100);
  if (error) throw error;
  const withdrawals = data.map(w => ({ ...w, user_name: w.users ? w.users.name : null, users: undefined }));
  res.json(withdrawals);
});

app.put('/api/admin/withdrawals/:id/approve', authMiddleware, adminMiddleware, async (req, res) => {
  const { id } = req.params;
  const { data: withdrawal, error } = await supabaseAdmin.from('withdrawals').select('*').eq('id', id).single();
  if (error || !withdrawal) return res.status(404).json({ error: 'Withdrawal not found' });
  if (withdrawal.status !== 'pending') return res.status(400).json({ error: 'Already ' + withdrawal.status });
  const { error: approveError } = await supabaseAdmin.from('withdrawals').update({ status: 'approved' }).eq('id', id);
  if (approveError) throw approveError;
  // The approval is committed: NOW (and only now) send the completion email.
  // Its own dedupe key means a repeated approve/retry cannot send a second one.
  notifyWithdrawalStatusChange(Object.assign({}, withdrawal, { status: 'approved' }), ENV_PRODUCTION);
  // NO ledger row here. The request already recorded the financial debit
  // ('Withdraw', -amount) when the balance was deducted, so writing a second
  // negative row on approval double-counted every payout in the transaction
  // history and in any audit total that sums the ledger. The status transition
  // on the withdrawals row (plus its amount/address/timestamps) is the audit
  // record for the approval itself. Historical 'Withdraw Approved' rows are
  // deliberately left in place - they are not rewritten or deleted here.
  res.json({ success: true });
});

app.put('/api/admin/withdrawals/:id/reject', authMiddleware, adminMiddleware, async (req, res) => {
  const { id } = req.params;

  // ONE database transaction does the refund, the ledger row and the terminal
  // status (migration 067). A crash anywhere inside it rolls everything back, so
  // there is no window in which a customer is debited by a rejected withdrawal.
  const outcome = await rejectWithdrawalAtomic(id);

  if (!outcome.ok) {
    if (outcome.missing) {
      console.error('[withdrawals] reject_withdrawal_safe is missing; apply migration 067 '
        + '(the withdrawal was NOT changed)');
      return res.status(503).json({
        error: 'Refund processing is unavailable. The withdrawal was not changed.',
        code: 'REFUND_ENGINE_UNAVAILABLE',
        retryable: true
      });
    }
    console.error('[withdrawals] reject RPC failed', {
      withdrawalId: id,
      code: outcome.error && outcome.error.code
    });
    // The transaction rolled back: nothing was applied, so a retry is safe.
    return res.status(502).json({
      error: 'The refund could not be processed; nothing was changed. Please retry.',
      code: 'REFUND_FAILED',
      retryable: true
    });
  }

  const result = (outcome.result && typeof outcome.result === 'object')
    ? outcome.result
    : { success: false, reason: 'invalid-response' };

  if (result.success !== true) {
    if (result.reason === 'not-found') {
      return res.status(404).json({ error: 'Withdrawal not found' });
    }
    if (result.reason === 'not-pending') {
      // Preserves the historical message/flow for an approved (or otherwise
      // non-pending) row: it can never be rejected or refunded.
      return res.status(400).json({ error: 'Already ' + (result.status || 'processed') });
    }
    if (result.reason === 'refund-state-unknown') {
      // Rejected by the pre-067 code with no refund marker: refunding again could
      // pay twice, so it stops here for a human audit.
      console.error('[withdrawals] rejected withdrawal has no refund record', { withdrawalId: id });
      return res.status(409).json({
        error: 'This withdrawal is rejected but has no refund on record. No money was moved; it needs an audit.',
        code: 'REFUND_STATE_UNKNOWN'
      });
    }
    console.error('[withdrawals] reject refused', { withdrawalId: id, reason: result.reason });
    return res.status(500).json({
      error: 'The refund could not be processed.',
      code: 'REFUND_FAILED'
    });
  }

  // The refund and the status change are committed together. Only now may the
  // customer be told the amount was returned. The RPC queued the rejection email
  // in the same transaction; this call delivers it immediately (and claims it
  // when the queue was unavailable). A crash before this line is recovered by
  // the email sweeper, never by a second refund.
  notifyWithdrawalStatusChange({
    id: Number(result.withdrawal_id || id),
    user_id: Number(result.user_id),
    amount: Number(result.amount),
    status: 'rejected',
    address: result.address,
    created_at: result.created_at
  }, ENV_PRODUCTION);

  res.json({ success: true, duplicate: result.duplicate === true, refunded: true });
});

/**
 * Record that a withdrawal's payout actually left (approved -> completed).
 *
 * The customer is told the money was sent ONLY after the database transition
 * committed. The completion email (with its receipt link) is sent from here,
 * after the fact, and its own durable claim key means a retried request cannot
 * produce a second message. Rejecting a completed withdrawal is impossible, so
 * this is the one terminal state a payout can reach.
 */
app.post('/api/admin/withdrawals/:id/complete', authMiddleware, adminMiddleware, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid withdrawal id', code: 'INVALID_WITHDRAWAL_ID' });
  }
  const reference = String((req.body && req.body.reference) || '').trim();
  if (reference.length < 4 || reference.length > 200) {
    return res.status(400).json({
      error: 'A payout reference (transaction hash or receipt id) of at least 4 characters is required.',
      code: 'PAYOUT_REFERENCE_REQUIRED'
    });
  }

  const outcome = await completeWithdrawalAtomic(id, reference, req.user && req.user.id);

  if (!outcome.ok) {
    if (outcome.missing) {
      console.error('[withdrawals] complete_withdrawal_safe is missing; apply migration 069 '
        + '(the withdrawal was NOT changed)');
      return res.status(503).json({
        error: 'Payout recording is unavailable. The withdrawal was not changed.',
        code: 'COMPLETION_ENGINE_UNAVAILABLE',
        retryable: true
      });
    }
    console.error('[withdrawals] complete RPC failed', {
      withdrawalId: id,
      code: outcome.error && outcome.error.code
    });
    return res.status(502).json({
      error: 'The payout could not be recorded; nothing was changed. Please retry.',
      code: 'COMPLETION_FAILED',
      retryable: true
    });
  }

  const result = (outcome.result && typeof outcome.result === 'object')
    ? outcome.result
    : { success: false, reason: 'invalid-response' };

  if (result.success !== true) {
    switch (result.reason) {
      case 'not-found':
        return res.status(404).json({ error: 'Withdrawal not found' });
      case 'invalid-reference':
        return res.status(400).json({
          error: 'A payout reference (transaction hash or receipt id) of at least 4 characters is required.',
          code: 'PAYOUT_REFERENCE_REQUIRED'
        });
      case 'not-approved':
        return res.status(409).json({
          error: 'Approve the withdrawal before recording its payout.',
          code: 'WITHDRAWAL_NOT_APPROVED',
          status: result.status || null
        });
      case 'already-rejected':
        return res.status(409).json({
          error: 'This withdrawal was rejected and refunded; it cannot be marked as paid.',
          code: 'WITHDRAWAL_ALREADY_REJECTED'
        });
      case 'already-completed':
        return res.status(409).json({
          error: 'This withdrawal is already marked as paid with a different reference.',
          code: 'WITHDRAWAL_ALREADY_COMPLETED'
        });
      default:
        console.error('[withdrawals] complete refused', { withdrawalId: id, reason: result.reason });
        return res.status(500).json({ error: 'The payout could not be recorded.', code: 'COMPLETION_FAILED' });
    }
  }

  const duplicate = result.duplicate === true;

  // Audit: the transition columns are the record of first resort; this row makes
  // the action attributable in the admin audit view. Never fatal - the payout is
  // already recorded and a failing audit insert must not imply otherwise.
  if (!duplicate) {
    try {
      await supabaseAdmin.from('audit_logs').insert({
        action: 'withdrawal_completed',
        target_type: 'withdrawal',
        target_id: Number(result.withdrawal_id || id),
        user_id: Number(result.user_id) || null,
        performed_by: (req.user && req.user.id) || null,
        ip_address: req.ip,
        details: 'Payout recorded: ' + reference + ' (amount ' + Number(result.amount) + ')'
      });
    } catch (auditError) {
      console.warn('[withdrawals] completion audit row failed', {
        withdrawalId: id,
        message: auditError && auditError.message
      });
    }

    notifyWithdrawalStatusChange({
      id: Number(result.withdrawal_id || id),
      user_id: Number(result.user_id),
      amount: Number(result.amount),
      status: 'completed',
      address: result.address,
      created_at: result.created_at
    }, ENV_PRODUCTION);
  }

  res.json({
    success: true,
    duplicate: duplicate,
    status: 'completed',
    payoutReference: result.payout_reference || reference,
    completedAt: result.completed_at || null
  });
});

app.get('/api/admin/transactions', authMiddleware, adminMiddleware, async (req, res) => {
  const { data, error } = await supabaseAdmin.from('transactions').select('*, users(name)').order('created_at', { ascending: false }).limit(200);
  if (error) throw error;
  const txs = data.map(t => ({ ...t, user_name: t.users ? t.users.name : null, users: undefined }));
  res.json(txs);
});

// Admin: Get all referrals with search and filtering
app.get('/api/admin/referrals', authMiddleware, adminMiddleware, async (req, res) => {
  const { search, status, limit = 100, offset = 0 } = req.query;
  
  let query = supabaseAdmin
    .from('referrals')
    .select(`
      id,
      bonus_earned,
      status,
      created_at,
      referrer:users!referrer_id(id, name, email, referral_code),
      referred:users!referred_id(id, name, email, referral_code)
    `, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);
  
  // Filter by status if provided
  if (status && status !== 'all') {
    query = query.eq('status', status);
  }
  
  const { data, error, count } = await query;
  
  if (error) throw error;
  
  // Map response to flatten nested objects
  const refs = data.map(r => ({
    id: r.id,
    bonusEarned: r.bonus_earned,
    status: r.status,
    createdAt: r.created_at,
    referrerId: r.referrer?.id,
    referrerName: r.referrer?.name,
    referrerEmail: r.referrer?.email,
    referrerCode: r.referrer?.referral_code,
    referredId: r.referred?.id,
    referredName: r.referred?.name,
    referredEmail: r.referred?.email,
    referredCode: r.referred?.referral_code
  }));
  
  // Apply search filter in memory (for more complex search patterns)
  let filteredRefs = refs;
  if (search) {
    const searchLower = search.toLowerCase();
    filteredRefs = refs.filter(r => 
      (r.referrerName && r.referrerName.toLowerCase().includes(searchLower)) ||
      (r.referrerEmail && r.referrerEmail.toLowerCase().includes(searchLower)) ||
      (r.referrerCode && r.referrerCode.toLowerCase().includes(searchLower)) ||
      (r.referredName && r.referredName.toLowerCase().includes(searchLower)) ||
      (r.referredEmail && r.referredEmail.toLowerCase().includes(searchLower)) ||
      (r.referredCode && r.referredCode.toLowerCase().includes(searchLower))
    );
  }
  
  res.json({ referrals: filteredRefs, total: count || refs.length });
});

// Admin: Get top referrers
app.get('/api/admin/referrals/top', authMiddleware, adminMiddleware, async (req, res) => {
  const { limit = 10 } = req.query;
  
  // Get referral counts per user
  const { data, error } = await supabaseAdmin
    .from('referrals')
    .select('referrer_id, bonus_earned')
    .eq('status', 'active');
  
  if (error) throw error;
  
  // Aggregate stats by referrer
  const referrerStats = {};
  data.forEach(r => {
    if (!referrerStats[r.referrer_id]) {
      referrerStats[r.referrer_id] = { count: 0, totalEarned: 0 };
    }
    referrerStats[r.referrer_id].count++;
    referrerStats[r.referrer_id].totalEarned += r.bonus_earned || 0;
  });
  
  // Get user details for top referrers
  const referrerIds = Object.keys(referrerStats)
    .sort((a, b) => referrerStats[b].count - referrerStats[a].count)
    .slice(0, parseInt(limit));
  
  if (referrerIds.length === 0) {
    return res.json({ topReferrers: [] });
  }
  
  const { data: users } = await supabaseAdmin
    .from('users')
    .select('id, name, email, referral_code, created_at')
    .in('id', referrerIds);
  
  const topReferrers = referrerIds.map(id => {
    const user = users.find(u => u.id === id);
    return {
      userId: id,
      name: user?.name,
      email: user?.email,
      referralCode: user?.referral_code,
      referralCount: referrerStats[id].count,
      totalEarned: referrerStats[id].totalEarned,
      joinedAt: user?.created_at
    };
  });
  
  res.json({ topReferrers });
});

// Admin: Export referrals (CSV format)
app.get('/api/admin/referrals/export', authMiddleware, adminMiddleware, async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from('referrals')
    .select(`
      id,
      bonus_earned,
      status,
      created_at,
      referrer:users!referrer_id(name, email, referral_code),
      referred:users!referred_id(name, email, referral_code)
    `)
    .order('created_at', { ascending: false });
  
  if (error) throw error;
  
  // Generate CSV header
  const csvHeader = 'ID,Referrer Name,Referrer Email,Referrer Code,Referred Name,Referred Email,Referred Code,Bonus Earned,Status,Created At\n';
  
  // Generate CSV rows
  const csvRows = data.map(r => {
    return [
      r.id,
      r.referrer?.name || '',
      r.referrer?.email || '',
      r.referrer?.referral_code || '',
      r.referred?.name || '',
      r.referred?.email || '',
      r.referred?.referral_code || '',
      r.bonus_earned || 0,
      r.status || '',
      r.created_at || ''
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(',');
  }).join('\n');
  
  const csv = csvHeader + csvRows;
  
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="referrals_${new Date().toISOString().split('T')[0]}.csv"`);
  res.send(csv);
});

// Admin: Detect suspicious referral activity
app.get('/api/admin/referrals/suspicious', authMiddleware, adminMiddleware, async (req, res) => {
  // Look for suspicious patterns:
  // 1. Same IP used for multiple referrals
  // 2. Rapid-fire referrals (same referrer getting multiple referrals in short time)
  // 3. Self-referrals (should be blocked but check anyway)
  
  const { data: recentReferrals, error } = await supabaseAdmin
    .from('referrals')
    .select(`
      id,
      referrer_id,
      referred_id,
      created_at,
      referrer:users!referrer_id(id, email, name)
    `)
    .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()) // Last 24 hours
    .order('created_at', { ascending: false });
  
  if (error) throw error;
  
  const suspicious = [];
  
  // Pattern 1: Same referrer getting multiple referrals quickly
  const referrerCounts = {};
  recentReferrals.forEach(r => {
    if (!referrerCounts[r.referrer_id]) {
      referrerCounts[r.referrer_id] = [];
    }
    referrerCounts[r.referrer_id].push(r);
  });
  
  Object.entries(referrerCounts).forEach(([referrerId, referrals]) => {
    if (referrals.length > 5) {
      suspicious.push({
        type: 'rapid_referrals',
        referrerId,
        referrerName: referrals[0].referrer?.name,
        referrerEmail: referrals[0].referrer?.email,
        count: referrals.length,
        details: 'More than 5 referrals in 24 hours'
      });
    }
  });
  
  res.json({ suspicious, totalChecked: recentReferrals.length });
});

// ============================================================
// ADMIN OPERATIONS DASHBOARD API
// ============================================================

// Admin: Executive Dashboard - Comprehensive statistics
app.get('/api/admin/dashboard/executive', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const now = new Date();
    const todayStart = new Date(now.setHours(0, 0, 0, 0)).toISOString();
    const weekStart = new Date(now.setDate(now.getDate() - 7)).toISOString();
    
    // User Stats
    const { count: totalUsers } = await supabaseAdmin.from('users').select('*', { count: 'exact', head: true });
    const { count: newUsersToday } = await supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).gte('created_at', todayStart);
    const { count: newUsersWeek } = await supabaseAdmin.from('users').select('*', { count: 'exact', head: true }).gte('created_at', weekStart);
    
    // KYC Stats (use the service-role admin client: the KYC tables have RLS
    // enabled with service_role-only policies, so the anon client cannot read
    // them — migration 010 / Phase 6D.)
    const { count: verifiedUsers } = await supabaseAdmin.from('verification_profiles').select('*', { count: 'exact', head: true }).eq('status', 'approved');
    const { count: pendingKyc } = await supabaseAdmin.from('verification_profiles').select('*', { count: 'exact', head: true }).eq('status', 'pending_review');
    const { count: kycApprovedToday } = await supabaseAdmin.from('verification_profiles').select('*', { count: 'exact', head: true }).eq('status', 'approved').gte('updated_at', todayStart);
    const { count: kycRejectedToday } = await supabaseAdmin.from('verification_profiles').select('*', { count: 'exact', head: true }).eq('status', 'rejected').gte('updated_at', todayStart);
    
    // Financial Stats
    const { data: depositsData } = await supabaseAdmin.from('deposits').select('amount, status, created_at');
    const totalDeposits = depositsData.filter(d => d.status === 'confirmed').reduce((s, d) => s + d.amount, 0);
    const depositsToday = depositsData.filter(d => d.status === 'confirmed' && new Date(d.created_at) >= new Date(todayStart)).reduce((s, d) => s + d.amount, 0);
    
    const { data: withdrawalsData } = await supabaseAdmin.from('withdrawals').select('amount, status, created_at');
    const totalWithdrawals = withdrawalsData.filter(w => w.status === 'approved').reduce((s, w) => s + w.amount, 0);
    const { count: pendingWithdrawals } = await supabaseAdmin.from('withdrawals').select('*', { count: 'exact', head: true }).eq('status', 'pending');
    
    // Referral Stats
    const { data: referralsData } = await supabaseAdmin.from('referrals').select('bonus_earned, status');
    const totalReferralRewards = referralsData.filter(r => r.status === 'active').reduce((s, r) => s + (r.bonus_earned || 0), 0);
    
    // Wallet Stats
    const { data: wallets } = await supabaseAdmin.from('wallets').select('live_balance, bonus_balance');
    const totalBalances = wallets.reduce((s, w) => s + (w.live_balance || 0) + (w.bonus_balance || 0), 0);
    
    // Payment Stats
    const { data: invoicesData } = await supabaseAdmin.from('payment_invoices').select('status, created_at');
    const successfulPayments = invoicesData.filter(i => i.status === 'paid').length;
    const failedPayments = invoicesData.filter(i => i.status === 'failed').length;
    const pendingInvoices = invoicesData.filter(i => i.status === 'pending' || i.status === 'expired').length;
    const webhookFailures = invoicesData.filter(i => i.status === 'webhook_failed').length;
    const totalInvoices = invoicesData.length;
    const paymentSuccessRate = totalInvoices > 0 ? ((successfulPayments / totalInvoices) * 100).toFixed(1) : 0;
    
    // Active Bots
    const { count: activeBots } = await supabaseAdmin.from('bot_sessions').select('*', { count: 'exact', head: true }).eq('is_running', 1);
    
    res.json({
      users: {
        total: totalUsers || 0,
        newToday: newUsersToday || 0,
        newWeek: newUsersWeek || 0,
        verified: verifiedUsers || 0,
        pendingKyc: pendingKyc || 0
      },
      financial: {
        totalDeposits,
        depositsToday,
        totalWithdrawals,
        pendingWithdrawals: pendingWithdrawals || 0,
        totalReferralRewards,
        totalBalances
      },
      payments: {
        successful: successfulPayments,
        failed: failedPayments,
        pending: pendingInvoices,
        webhookFailures: webhookFailures || 0,
        successRate: parseFloat(paymentSuccessRate)
      },
      kyc: {
        pending: pendingKyc || 0,
        approvedToday: kycApprovedToday || 0,
        rejectedToday: kycRejectedToday || 0
      },
      bots: {
        active: activeBots || 0
      }
    });
  } catch (error) {
    console.error('Executive dashboard error:', error);
    res.status(500).json({ error: 'Failed to load dashboard' });
  }
});

// Admin: Activity Timeline - Live feed of platform events
app.get('/api/admin/dashboard/activity', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { limit = 50, type } = req.query;
    const activities = [];
    
    // Get recent registrations
    if (!type || type === 'all' || type === 'registration') {
      const { data: newUsers } = await supabaseAdmin
        .from('users')
        .select('id, name, email, created_at')
        .order('created_at', { ascending: false })
        .limit(parseInt(limit) / 4);
      
      newUsers?.forEach(u => {
        activities.push({
          type: 'registration',
          title: 'New User Registered',
          description: `${u.name || u.email} joined the platform`,
          timestamp: u.created_at,
          userId: u.id,
          icon: 'user-plus',
          color: '#10B981'
        });
      });
    }
    
    // Get recent deposits
    if (!type || type === 'all' || type === 'deposit') {
      const { data: deposits } = await supabaseAdmin
        .from('deposits')
        .select('id, amount, status, created_at, users(name, email)')
        .order('created_at', { ascending: false })
        .limit(parseInt(limit) / 4);
      
      deposits?.forEach(d => {
        if (d.status === 'confirmed') {
          activities.push({
            type: 'deposit',
            title: 'Deposit Confirmed',
            description: `$${d.amount.toFixed(2)} deposited by ${d.users?.name || 'User'}`,
            timestamp: d.created_at,
            userId: d.user_id,
            amount: d.amount,
            icon: 'arrow-down',
            color: '#10B981'
          });
        }
      });
    }
    
    // Get recent withdrawals
    if (!type || type === 'all' || type === 'withdrawal') {
      const { data: withdrawals } = await supabaseAdmin
        .from('withdrawals')
        .select('id, amount, status, created_at, users(name, email)')
        .order('created_at', { ascending: false })
        .limit(parseInt(limit) / 4);
      
      withdrawals?.forEach(w => {
        if (w.status === 'approved') {
          activities.push({
            type: 'withdrawal',
            title: 'Withdrawal Approved',
            description: `$${w.amount.toFixed(2)} withdrawn by ${w.users?.name || 'User'}`,
            timestamp: w.created_at,
            userId: w.user_id,
            amount: w.amount,
            icon: 'arrow-up',
            color: '#EF4444'
          });
        }
      });
    }
    
    // Get recent KYC submissions
    if (!type || type === 'all' || type === 'kyc') {
      const { data: kycSubmissions } = await supabaseAdmin
        .from('verification_profiles')
        .select('user_id, status, created_at, updated_at, users(name, email)')
        .in('status', ['pending_review', 'approved', 'rejected'])
        .order('updated_at', { ascending: false })
        .limit(parseInt(limit) / 8);
      
      kycSubmissions?.forEach(k => {
        const statusLabels = {
          pending_review: { title: 'KYC Submitted', icon: 'file-upload', color: '#F59E0B' },
          approved: { title: 'KYC Approved', icon: 'check-circle', color: '#10B981' },
          rejected: { title: 'KYC Rejected', icon: 'times-circle', color: '#EF4444' }
        };
        const config = statusLabels[k.status];
        activities.push({
          type: 'kyc',
          title: config.title,
          description: `Identity verification ${k.status.replace('_', ' ')} for ${k.users?.name || 'User'}`,
          timestamp: k.updated_at,
          userId: k.user_id,
          icon: config.icon,
          color: config.color
        });
      });
    }
    
    // Get recent referral activations
    if (!type || type === 'all' || type === 'referral') {
      const { data: referrals } = await supabaseAdmin
        .from('referrals')
        .select('id, status, bonus_earned, activated_at, referred:users!referred_id(name, email)')
        .eq('status', 'active')
        .order('activated_at', { ascending: false })
        .limit(parseInt(limit) / 8);
      
      referrals?.forEach(r => {
        if (r.bonus_earned > 0) {
          activities.push({
            type: 'referral',
            title: 'Referral Reward',
            description: `$${r.bonus_earned.toFixed(2)} earned from referral`,
            timestamp: r.activated_at,
            amount: r.bonus_earned,
            icon: 'gift',
            color: '#7C5CFF'
          });
        }
      });
    }
    
    // Sort all activities by timestamp
    activities.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    
    res.json({
      activities: activities.slice(0, parseInt(limit)),
      total: activities.length
    });
  } catch (error) {
    console.error('Activity timeline error:', error);
    res.status(500).json({ error: 'Failed to load activity' });
  }
});

// Admin: System Health Check
app.get('/api/admin/dashboard/health', authMiddleware, adminMiddleware, async (req, res) => {
  const startTime = Date.now();
  const health = {
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    checks: {}
  };
  
  // Database Check
  try {
    const dbStart = Date.now();
    const { error: dbError } = await supabaseAdmin.from('users').select('id').limit(1);
    health.checks.database = {
      status: dbError ? 'unhealthy' : 'healthy',
      latency: Date.now() - dbStart,
      error: dbError?.message || null
    };
  } catch (e) {
    health.checks.database = { status: 'unhealthy', error: e.message };
  }
  
  // Supabase Storage Check
  try {
    const storageStart = Date.now();
    const { data: buckets, error: storageError } = await supabaseAdmin.storage.listBuckets();
    health.checks.storage = {
      status: storageError ? 'degraded' : 'healthy',
      latency: Date.now() - storageStart,
      bucketCount: buckets?.length || 0,
      error: storageError?.message || null
    };
  } catch (e) {
    health.checks.storage = { status: 'unhealthy', error: e.message };
  }
  
  // Email Service Check (simulated based on recent failures)
  try {
    const { data: failedEmails } = await supabaseAdmin
      .from('audit_logs')
      .select('id')
      .eq('action', 'email_failed')
      .gte('created_at', new Date(Date.now() - 3600000).toISOString());
    
    health.checks.email = {
      status: (failedEmails?.length || 0) > 10 ? 'degraded' : 'healthy',
      failedInLastHour: failedEmails?.length || 0
    };
  } catch (e) {
    health.checks.email = { status: 'unknown', error: e.message };
  }
  
  // Payment Provider Check
  try {
    const { data: failedPayments } = await supabaseAdmin
      .from('payment_invoices')
      .select('id')
      .eq('status', 'failed')
      .gte('created_at', new Date(Date.now() - 3600000).toISOString());
    
    health.checks.paymentProvider = {
      status: (failedPayments?.length || 0) > 20 ? 'degraded' : 'healthy',
      failedInLastHour: failedPayments?.length || 0
    };
  } catch (e) {
    health.checks.paymentProvider = { status: 'unknown', error: e.message };
  }
  
  // API Latency
  health.checks.api = {
    status: 'healthy',
    latency: Date.now() - startTime
  };
  
  // Failed Jobs Check (from audit logs)
  try {
    const { data: failedJobs } = await supabaseAdmin
      .from('audit_logs')
      .select('id')
      .eq('action', 'job_failed')
      .gte('created_at', new Date(Date.now() - 3600000).toISOString());
    
    health.checks.failedJobs = {
      status: (failedJobs?.length || 0) > 5 ? 'degraded' : 'healthy',
      failedInLastHour: failedJobs?.length || 0
    };
  } catch (e) {
    health.checks.failedJobs = { status: 'unknown', error: e.message };
  }
  
  // Determine overall health
  const unhealthyChecks = Object.values(health.checks).filter(c => c.status === 'unhealthy').length;
  const degradedChecks = Object.values(health.checks).filter(c => c.status === 'degraded').length;
  
  if (unhealthyChecks > 0) health.status = 'unhealthy';
  else if (degradedChecks > 0) health.status = 'degraded';
  
  res.json(health);
});

// Admin: Alerts
app.get('/api/admin/dashboard/alerts', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const alerts = [];
    
    // Check for failed payments
    const { data: failedPayments } = await supabaseAdmin
      .from('payment_invoices')
      .select('id, status, created_at')
      .eq('status', 'failed')
      .gte('created_at', new Date(Date.now() - 3600000).toISOString());
    
    if (failedPayments?.length > 0) {
      alerts.push({
        id: 'failed_payments',
        severity: 'warning',
        title: 'Failed Payments',
        message: `${failedPayments.length} payment(s) failed in the last hour`,
        count: failedPayments.length,
        timestamp: new Date().toISOString()
      });
    }
    
    // Check for large withdrawals pending
    const { data: largeWithdrawals } = await supabaseAdmin
      .from('withdrawals')
      .select('id, amount, created_at')
      .eq('status', 'pending')
      .gte('amount', 1000);
    
    if (largeWithdrawals?.length > 0) {
      alerts.push({
        id: 'large_withdrawals',
        severity: 'warning',
        title: 'Large Pending Withdrawals',
        message: `${largeWithdrawals.length} withdrawal(s) over $1,000 pending approval`,
        count: largeWithdrawals.length,
        total: largeWithdrawals.reduce((s, w) => s + w.amount, 0),
        timestamp: new Date().toISOString()
      });
    }
    
    // Check for pending KYC reviews
    const { count: pendingKyc } = await supabaseAdmin
      .from('verification_profiles')
      .select('*', { count: 'exact', head: true })
      .eq('status', 'pending_review')
      .gte('created_at', new Date(Date.now() - 86400000).toISOString());
    
    if (pendingKyc > 5) {
      alerts.push({
        id: 'kyc_backlog',
        severity: 'info',
        title: 'KYC Review Backlog',
        message: `${pendingKyc} identity verification(s) pending review`,
        count: pendingKyc,
        timestamp: new Date().toISOString()
      });
    }
    
    // Check for suspicious referral activity
    const { data: recentReferrals } = await supabaseAdmin
      .from('referrals')
      .select('referrer_id, created_at')
      .gte('created_at', new Date(Date.now() - 86400000).toISOString());
    
    const referrerCounts = {};
    recentReferrals?.forEach(r => {
      referrerCounts[r.referrer_id] = (referrerCounts[r.referrer_id] || 0) + 1;
    });
    
    const suspiciousReferrers = Object.entries(referrerCounts).filter(([_, count]) => count > 5);
    if (suspiciousReferrers.length > 0) {
      alerts.push({
        id: 'suspicious_referrals',
        severity: 'warning',
        title: 'Suspicious Referral Activity',
        message: `${suspiciousReferrers.length} user(s) with rapid referral activity`,
        count: suspiciousReferrers.length,
        timestamp: new Date().toISOString()
      });
    }
    
    // Check for webhook failures
    const { data: webhookFailures } = await supabaseAdmin
      .from('payment_invoices')
      .select('id')
      .eq('status', 'webhook_failed')
      .gte('created_at', new Date(Date.now() - 3600000).toISOString());
    
    if (webhookFailures?.length > 0) {
      alerts.push({
        id: 'webhook_failures',
        severity: 'error',
        title: 'Webhook Failures',
        message: `${webhookFailures.length} webhook(s) failed in the last hour`,
        count: webhookFailures.length,
        timestamp: new Date().toISOString()
      });
    }
    
    res.json({
      alerts,
      total: alerts.length,
      critical: alerts.filter(a => a.severity === 'error').length,
      warnings: alerts.filter(a => a.severity === 'warning').length,
      info: alerts.filter(a => a.severity === 'info').length
    });
  } catch (error) {
    console.error('Alerts error:', error);
    res.status(500).json({ error: 'Failed to load alerts' });
  }
});

// Admin: Audit Logs
app.get('/api/admin/dashboard/audit-logs', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { 
      limit = 100, 
      offset = 0, 
      action, 
      userId, 
      startDate, 
      endDate 
    } = req.query;
    
    let query = supabaseAdmin
      .from('audit_logs')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(parseInt(offset), parseInt(offset) + parseInt(limit) - 1);
    
    if (action) {
      query = query.eq('action', action);
    }
    if (userId) {
      query = query.eq('user_id', userId);
    }
    if (startDate) {
      query = query.gte('created_at', startDate);
    }
    if (endDate) {
      query = query.lte('created_at', endDate);
    }
    
    const { data: logs, count } = await query;
    
    // Get admin user names
    const adminIds = [...new Set(logs?.map(l => l.performed_by).filter(Boolean) || [])];
    const { data: admins } = await supabaseAdmin
      .from('users')
      .select('id, name, email')
      .in('id', adminIds);
    
    const adminMap = {};
    admins?.forEach(a => { adminMap[a.id] = a; });
    
    const enrichedLogs = logs?.map(log => ({
      ...log,
      performedByName: adminMap[log.performed_by]?.name || 'System',
      performedByEmail: adminMap[log.performed_by]?.email || 'system'
    })) || [];
    
    res.json({
      logs: enrichedLogs,
      total: count || 0,
      limit: parseInt(limit),
      offset: parseInt(offset)
    });
  } catch (error) {
    console.error('Audit logs error:', error);
    res.status(500).json({ error: 'Failed to load audit logs' });
  }
});

// Admin: Enhanced User Search
app.get('/api/admin/users/search', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { q, field, limit = 20 } = req.query;
    
    if (!q) {
      return res.status(400).json({ error: 'Search query required' });
    }
    
    let query = supabaseAdmin
      .from('users')
      .select(`
        id, name, email, referral_code, is_admin, created_at,
        wallets(demo_balance, live_balance, bonus_balance),
        verification_profiles(status)
      `);
    
    // Search by specific field or all fields
    if (field === 'email') {
      query = query.ilike('email', `%${q}%`);
    } else if (field === 'name') {
      query = query.ilike('name', `%${q}%`);
    } else if (field === 'referral_code') {
      query = query.eq('referral_code', q.toUpperCase());
    } else if (field === 'id') {
      query = query.eq('id', q);
    } else {
      // Search across multiple fields
      query = query.or(`email.ilike.%${q}%,name.ilike.%${q}%,referral_code.ilike.%${q}%`);
    }
    
    const { data: users, error } = await query.limit(parseInt(limit));
    
    if (error) throw error;
    
    const enrichedUsers = users?.map(u => ({
      ...u,
      demo_balance: u.wallets?.demo_balance || 0,
      live_balance: u.wallets?.live_balance || 0,
      bonus_balance: u.wallets?.bonus_balance || 0,
      kyc_status: u.verification_profiles?.status || 'not_started',
      is_verified: false, // KYC verification status from verification_profiles table
      wallets: undefined,
      verification_profiles: undefined
    })) || [];
    
    res.json({
      users: enrichedUsers,
      total: enrichedUsers.length
    });
  } catch (error) {
    console.error('User search error:', error);
    res.status(500).json({ error: 'Failed to search users' });
  }
});

// Admin: Export Reports (CSV)
app.get('/api/admin/reports/export', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { type = 'users', format = 'csv' } = req.query;
    
    if (format !== 'csv') {
      return res.status(400).json({ error: 'Only CSV format supported' });
    }
    
    let data, filename, headers;
    
    switch (type) {
      case 'users':
        const { data: users } = await supabaseAdmin
          .from('users')
          .select('id, name, email, referral_code, is_admin, created_at, wallets(demo_balance, live_balance, bonus_balance)');
        
        data = users?.map(u => ({
          ID: u.id,
          Name: u.name,
          Email: u.email,
          'Referral Code': u.referral_code,
          'Is Admin': u.is_admin ? 'Yes' : 'No',
          'Demo Balance': u.wallets?.demo_balance || 0,
          'Live Balance': u.wallets?.live_balance || 0,
          'Bonus Balance': u.wallets?.bonus_balance || 0,
          'Created At': u.created_at
        })) || [];
        filename = 'users_export.csv';
        headers = ['ID', 'Name', 'Email', 'Referral Code', 'Is Admin', 'Demo Balance', 'Live Balance', 'Bonus Balance', 'Created At'];
        break;
        
      case 'deposits':
        const { data: deposits } = await supabaseAdmin
          .from('deposits')
          .select('*, users(name, email)');
        
        data = deposits?.map(d => ({
          ID: d.id,
          'User ID': d.user_id,
          'User Name': d.users?.name,
          'User Email': d.users?.email,
          Amount: d.amount,
          Currency: d.currency || 'USDT',
          Network: d.network,
          Status: d.status,
          'TX Hash': d.tx_hash || '',
          'Created At': d.created_at
        })) || [];
        filename = 'deposits_export.csv';
        headers = ['ID', 'User ID', 'User Name', 'User Email', 'Amount', 'Currency', 'Network', 'Status', 'TX Hash', 'Created At'];
        break;
        
      case 'withdrawals':
        const { data: withdrawals } = await supabaseAdmin
          .from('withdrawals')
          .select('*, users(name, email)');
        
        data = withdrawals?.map(w => ({
          ID: w.id,
          'User ID': w.user_id,
          'User Name': w.users?.name,
          'User Email': w.users?.email,
          Amount: w.amount,
          Currency: w.currency || 'USDT',
          Network: w.network,
          Address: w.address,
          Status: w.status,
          'Created At': w.created_at,
          'Processed At': w.processed_at || ''
        })) || [];
        filename = 'withdrawals_export.csv';
        headers = ['ID', 'User ID', 'User Name', 'User Email', 'Amount', 'Currency', 'Network', 'Address', 'Status', 'Created At', 'Processed At'];
        break;
        
      case 'referrals':
        const { data: referrals } = await supabaseAdmin
          .from('referrals')
          .select('*, referrer:users!referrer_id(name, email), referred:users!referred_id(name, email)');
        
        data = referrals?.map(r => ({
          ID: r.id,
          'Referrer Name': r.referrer?.name,
          'Referrer Email': r.referrer?.email,
          'Referred Name': r.referred?.name,
          'Referred Email': r.referred?.email,
          Status: r.status,
          'Bonus Earned': r.bonus_earned || 0,
          'Activated At': r.activated_at || '',
          'Created At': r.created_at
        })) || [];
        filename = 'referrals_export.csv';
        headers = ['ID', 'Referrer Name', 'Referrer Email', 'Referred Name', 'Referred Email', 'Status', 'Bonus Earned', 'Activated At', 'Created At'];
        break;
        
      case 'kyc':
        const { data: kyc } = await supabaseAdmin
          .from('verification_profiles')
          .select('*, users(name, email)');
        
        data = kyc?.map(k => ({
          ID: k.id,
          'User ID': k.user_id,
          'User Name': k.users?.name,
          'User Email': k.users?.email,
          'Full Name': k.fullLegalName,
          'Date of Birth': k.dateOfBirth,
          Country: k.country,
          Status: k.status,
          'Submitted At': k.submitted_at || '',
          'Reviewed At': k.reviewed_at || '',
          'Created At': k.created_at
        })) || [];
        filename = 'kyc_export.csv';
        headers = ['ID', 'User ID', 'User Name', 'User Email', 'Full Name', 'Date of Birth', 'Country', 'Status', 'Submitted At', 'Reviewed At', 'Created At'];
        break;
        
      case 'audit':
        const { data: audit } = await supabaseAdmin
          .from('audit_logs')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(10000);
        
        data = audit?.map(a => ({
          ID: a.id,
          Action: a.action,
          'Target Type': a.target_type || '',
          'Target ID': a.target_id || '',
          'User ID': a.user_id || '',
          'Performed By': a.performed_by || 'System',
          'IP Address': a.ip_address || '',
          Details: a.details || '',
          'Created At': a.created_at
        })) || [];
        filename = 'audit_logs_export.csv';
        headers = ['ID', 'Action', 'Target Type', 'Target ID', 'User ID', 'Performed By', 'IP Address', 'Details', 'Created At'];
        break;
        
      default:
        return res.status(400).json({ error: 'Invalid export type' });
    }
    
    // Generate CSV
    const csvRows = [headers.join(',')];
    data.forEach(row => {
      const values = headers.map(h => {
        const val = row[h] ?? '';
        // Escape quotes and wrap in quotes if contains comma
        const strVal = String(val).replace(/"/g, '""');
        return strVal.includes(',') ? `"${strVal}"` : strVal;
      });
      csvRows.push(values.join(','));
    });
    
    const csv = csvRows.join('\n');
    
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ error: 'Failed to export data' });
  }
});

// Admin: User detailed profile
app.get('/api/admin/users/:id/profile', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    
    // Get user basic info
    const { data: user, error: userError } = await supabaseAdmin
      .from('users')
      .select('*')
      .eq('id', id)
      .single();
    
    if (userError) return res.status(404).json({ error: 'User not found' });
    
    // Get wallet
    const { data: wallet } = await supabaseAdmin
      .from('wallets')
      .select('*')
      .eq('user_id', id)
      .single();
    
    // Get KYC profile
    const { data: kyc } = await supabaseAdmin
      .from('verification_profiles')
      .select('*')
      .eq('user_id', id)
      .single();
    
    // Get documents count
    const { count: docsCount } = await supabaseAdmin
      .from('verification_documents')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', id);
    
    // Get deposit history
    const { data: deposits } = await supabaseAdmin
      .from('deposits')
      .select('*')
      .eq('user_id', id)
      .order('created_at', { ascending: false })
      .limit(10);
    
    // Get withdrawal history
    const { data: withdrawals } = await supabaseAdmin
      .from('withdrawals')
      .select('*')
      .eq('user_id', id)
      .order('created_at', { ascending: false })
      .limit(10);
    
    // Get transactions
    const { data: transactions } = await supabaseAdmin
      .from('transactions')
      .select('*')
      .eq('user_id', id)
      .order('created_at', { ascending: false })
      .limit(20);
    
    // Get referrals (as referrer)
    const { data: referralsAsReferrer } = await supabaseAdmin
      .from('referrals')
      .select('*, referred:users!referred_id(name, email)')
      .eq('referrer_id', id)
      .limit(10);
    
    // Get referred by
    const { data: referredBy } = await supabaseAdmin
      .from('referrals')
      .select('*, referrer:users!referrer_id(name, email)')
      .eq('referred_id', id)
      .single();
    
    res.json({
      user,
      wallet: wallet || { demo_balance: 0, live_balance: 0, bonus_balance: 0 },
      kyc,
      documentsCount: docsCount || 0,
      recentDeposits: deposits || [],
      recentWithdrawals: withdrawals || [],
      recentTransactions: transactions || [],
      referralsAsReferrer: referralsAsReferrer || [],
      referredBy: referredBy || null
    });
  } catch (error) {
    console.error('User profile error:', error);
    res.status(500).json({ error: 'Failed to load user profile' });
  }
});

// ---------- ADMIN PROVISIONING (explicit, opt-in) ----------
// NO default administrator is created and NO default password exists. An
// operator must set BOTH ADMIN_PROVISION_EMAIL and ADMIN_PROVISION_PASSWORD to
// explicit values (the password is validated for strength); see
// docs/security/ADMIN_PROVISIONING.md. An existing account with that email is
// NEVER modified - no password reset, no role change - so this can never lock
// out a working administrator. A newly provisioned account receives an
// explicitly zeroed wallet: operator accounts are not funded with promotional
// money. Nothing here logs an email or a password.
(async function initAdminProvisioning() {
  try {
    const result = await AuthEntry.provisionAdmin({
      admin: supabaseAdmin,
      env: process.env,
      hashPassword: function (plain) { return bcrypt.hashSync(plain, 10); },
      generateReferralCode: generateUniqueReferralCode
    });

    switch (result && result.status) {
      case 'created':
        console.log('[AdminProvisioning] administrator created (id=' + result.userId + ') with a zeroed wallet');
        break;
      case 'partial':
        // The account exists but its wallet does not: NEVER report this as a
        // success. Until the wallet is created explicitly, the first wallet read
        // would lazily seed the promotional balance.
        console.warn('[AdminProvisioning] PARTIAL: administrator account created (id=' + result.userId +
          ') but its zeroed wallet could NOT be created (' + (result.reason || 'wallet-create-failed') +
          '); create the wallet with 0 balances before using the account');
        break;
      case 'exists':
        console.log('[AdminProvisioning] configured account already exists; left unchanged');
        break;
      case 'incomplete':
        console.warn('[AdminProvisioning] both ADMIN_PROVISION_EMAIL and ADMIN_PROVISION_PASSWORD are required; no administrator was created');
        break;
      case 'invalid-email':
        console.warn('[AdminProvisioning] ADMIN_PROVISION_EMAIL is not a valid address; no administrator was created');
        break;
      case 'weak-password':
        console.warn('[AdminProvisioning] ADMIN_PROVISION_PASSWORD rejected (' + (result.reason || 'weak') + '); no administrator was created');
        break;
      case 'error':
        console.warn('[AdminProvisioning] provisioning failed (' + (result.reason || 'error') + '); no administrator was created');
        break;
      default:
        // 'disabled' - nothing configured; normal startup stays silent.
        break;
    }
  } catch (e) {
    console.warn('[AdminProvisioning] provisioning failed; no administrator was created');
  }
})();

// Start server and assign referral codes to existing users
(async function startServer() {
  // Assign referral codes to existing users without valid codes
  await assignReferralCodesToExistingUsers();
})();

// ---------- SEO FILES ----------
// /robots.txt and /sitemap.xml are generated from the validated canonical origin.
// Without explicit routes both paths fell through to the SPA fallback and answered
// HTTP 200 with index.html - an HTML body where a crawler expects text or XML -
// and neither file could name the canonical host after the migration.
SeoFiles.registerSeoRoutes(app, { origin: PUBLIC_ORIGIN });

// ---------- SERVE FRONTEND (FIXED – NO * WILDCARD) ----------
app.get('/', (req, res) => {
  sendTemplatedPage(req, res, 'index.html');
});

app.get('/admin', (req, res) => {
  sendTemplatedPage(req, res, 'index.html');
});

// Manual Vietnamese <-> English translation panel for administrators.
// Static markup only: it reads no session, touches no database and carries no
// secret. Every translation requires an admin JWT (see
// services/supportTranslateRoutes.js), so this page is inert for anyone else.
// Registered BEFORE the SPA fallback so the URL always resolves to the panel,
// never to the app shell; `noindex` keeps it out of search. (No file exists at
// this path, so the static handler above never answers it.)
app.get([TRANSLATE_PAGE_ROUTE, TRANSLATE_PAGE_ROUTE + '/', TRANSLATE_PAGE_ROUTE + '.html'], (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'translate.html'));
});

// Marketing onboarding page: standalone branded "How Kalderix Works" page
// with the explainer video + primary CTAs to the existing registration/login flow.
app.get('/how-it-works', (req, res) => {
  sendTemplatedPage(req, res, 'how-it-works.html');
});

// Business registration / trust page: the company's KVK (Netherlands Chamber of
// Commerce) registration details and certificate. Static content only - it reads
// no session, touches no database, and exposes no personal data beyond the
// published certificate itself.
app.get(['/business-registration', '/business-registration/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'business-registration.html'));
});

// Deposit tutorial centre: standalone page with the step-by-step video tutorials
// for buying USDT through a supported third-party service (Paybis / Transak /
// Trust Wallet) and sending it to a Kalderix deposit address. Static content
// only - it reads no session, touches no database and never creates an invoice.
// Linked from the deposit modal and the withdrawal modal; registered BEFORE the
// SPA fallback so /deposit-tutorials does not resolve to the app shell.
app.get('/deposit-tutorials', (req, res) => {
  sendTemplatedPage(req, res, 'deposit-tutorials.html');
});

// Referral Partner acquisition page (Meta-ad landing): standalone, unlisted
// marketing page. Static content only - it reads no session, touches no database
// and exposes no customer data. The CTAs reuse the EXISTING ?action=create-account
// / ?action=sign-in deep links (no separate registration system). Registered
// BEFORE the SPA fallback below so /partners does not resolve to the app shell.
app.get(['/partners', '/partners/'], (req, res) => {
  sendTemplatedPage(req, res, 'partners.html');
});

// Operating license viewer: the public, session-free page that presents the
// company's license document exactly as issued (zoomable, scrollable, with no
// download/print controls). The document itself is a static asset under
// public/license/ served by express.static. Registered BEFORE the SPA fallback
// so /operating-license does not resolve to the app shell. Nothing here reads a
// session, a cookie or the database, so it works for signed-out visitors.
app.get(['/operating-license', '/operating-license/'], (req, res) => {
  sendTemplatedPage(req, res, 'operating-license.html');
});

// Referral link route handler
// Redirects /ref/KDX-XXXXX (and legacy /ref/ARBI-XXXXX) to /?ref=<code>
app.get('/ref/:code', (req, res) => {
  const code = req.params.code;
  if (code && isValidReferralCodeFormat(code)) {
    res.redirect(`/?ref=${code}`);
  } else {
    res.redirect('/');
  }
});

// ---------------------------------------------------------------------------
// PUBLIC WITHDRAWAL RECEIPT  /receipt/<token>
// ---------------------------------------------------------------------------
// A completed withdrawal can be shared as a link. The token is the only access
// key (24 random bytes), the page is rendered by the server from a SAFE
// projection (amount, currency, status, date, public reference), and it contains
// no session, no cookie, no client JavaScript and no API call.
//
// Registered BEFORE the SPA fallback so the URL always resolves here, including
// for an unknown token - which answers the SAME page as a revoked one, so a
// visitor cannot learn whether a token ever existed.
//
// DELIBERATELY NOT RATE LIMITED. The token is 192 bits of randomness (it cannot
// be enumerated), the lookup is one indexed query, and the page reveals nothing
// beyond the amount and a public reference. A per-IP limit would add no security
// here while, behind a shared proxy address, it could serve "not available" to a
// legitimate customer following their own link - a customer-facing failure with
// no upside.
app.get('/receipt/:token', async (req, res) => {
  res.set({
    // A receipt can be revoked, so it must never be cached by a proxy or browser.
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    // A full URL is never sent to a third party (the token is in the path).
    'Referrer-Policy': 'no-referrer',
    // The page needs inline CSS and ONE inline script (Share / Copy only - the
    // date is rendered by the server and is never rewritten). The script is pinned
    // by its SHA-256 hash, so nothing else can execute; no font, image or frame.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; "
      + 'script-src ' + WithdrawalReceipts.receiptScriptHash() + '; '
      + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY'
  });

  const token = String(req.params.token || '');
  let found = { ok: false };
  try {
    found = await WithdrawalReceipts.loadWithdrawalReceipt({ admin: supabaseAdmin, token });
  } catch (error) {
    found = { ok: false };
  }
  if (!found.ok) {
    // A signed sandbox token is not a stored row: verify the signature, re-read
    // the simulated withdrawal and render the SAME page shape, marked simulated.
    const sandboxToken = WithdrawalReceipts.verifySandboxReceiptToken(token);
    if (sandboxToken.ok) {
      let simulated = null;
      try {
        simulated = await loadSandboxWithdrawalReceipt(sandboxToken.withdrawalId);
      } catch (error) {
        simulated = null;
      }
      if (simulated) {
        return res.status(200).type('html').send(WithdrawalReceipts.renderReceiptPage(simulated, {
          zone: displayZoneFor(ENV_MARKETING_SANDBOX)
        }));
      }
    }
    // Never log the token or the URL: only the outcome.
    if (found.missing) console.warn('[receipt] receipt storage unavailable; apply migration 068');
    return res.status(404).type('html').send(WithdrawalReceipts.renderReceiptNotFoundPage());
  }
  return res.status(200).type('html').send(WithdrawalReceipts.renderReceiptPage(found.receipt));
});

// Media assets must 404 when the file is missing. Without this, a request for an
// unpublished /video/<name>.mp4 falls through to the SPA fallback and is answered
// with HTTP 200 + 1.7 MB of HTML, which looks healthy to a status-code check while
// still failing wherever the media is actually consumed (e.g. Telegram sendVideo).
// express.static above has already served every file that exists.
app.use('/video', (req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

// Same reasoning for the license document: a typo or a missing file must answer
// a real 404 instead of the SPA shell with HTTP 200. express.static above has
// already served the document when it exists.
app.use('/license', (req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

// Unknown API paths answer a JSON 404 instead of the SPA shell. Without this, a
// missing or mistyped endpoint returned index.html with HTTP 200, which hides
// wiring mistakes from monitoring, from the browser console and from whoever is
// reading the logs while diagnosing an integration (the /video guard above solves
// the same problem for media). Registered AFTER every API route and BEFORE the
// fallback, so real endpoints are untouched.
// ============================================================
// PAYHIP LIVE ACTIVATION (Option A) - one-time software entitlement
// ============================================================
// A Payhip purchase grants an activation entitlement. It credits NO capital:
// funding remains a separate Q8Pay deposit, and every existing gate (minimum
// deposit, minimum withdrawal, completed trade, KYC) still applies.
//
// TRUST (two layers, and neither is "trust the body"):
//   1. The webhook must carry Payhip's documented signature, sha256(store API
//      key). It authenticates the SENDER. Because that digest is identical for
//      every payload it does NOT bind the body, so it is a trigger, not proof.
//   2. REDEMPTION verifies the licence against Payhip's licence API using the
//      product secret (server-side only) and requires enabled === true plus an
//      allow-listed product. That is the evidence a Live Mode unlock rests on.
// The URL token (PAYHIP_WEBHOOK_TOKEN) is kept as an optional extra gate. A
// licence key ALONE never activates an account: it must verify with the provider
// AND match a recorded, still-paid sale, and only one account can ever claim it
// (row lock inside redeem_payhip_entitlement_safe).
//
// NOTE ON THE PATH: this is /api/payhip/webhook, not /api/webhook/payhip,
// because the generic app.post('/api/webhook/:provider') registered earlier
// shadows every /api/webhook/* path.
app.post('/api/payhip/webhook', async (req, res) => {
  const provided = String(
    (req.query && req.query.token) || req.headers['x-payhip-token'] || ''
  );
  // 503 (not 401) when the integration itself is not configured: the reason tells
  // the operator what is missing, while an unauthenticated DELIVERY still gets
  // 401 below. Both refuse; neither is ever accepted unverified.
  if (!PAYHIP_CONFIG.webhookUsable) {
    return res.status(503).json({ ok: false, error: 'payhip-not-configured', reason: PAYHIP_CONFIG.reason });
  }
  if (!payhipEntitlements.tokenMatches(provided)) {
    return res.status(401).json({ ok: false, error: 'invalid_token' });
  }
  try {
    const result = await payhipEntitlements.handleWebhook(req.body);
    console.log('[Payhip] webhook: ' + JSON.stringify({ outcome: result.outcome }));
    if (result.outcome === 'signature-invalid') {
      // Not from Payhip (or the configured API key is wrong). Answering 401 makes
      // it visible instead of silently "succeeding"; nothing is recorded either way.
      return res.status(401).json({ ok: false, error: 'invalid_signature' });
    }
    // Always 200 for a processed payload so Payhip stops retrying; a rejected
    // payload is reported in the body, and never touches a balance.
    return res.json({ ok: true, outcome: result.outcome });
  } catch (e) {
    console.error('[Payhip] webhook error: ' + (e && e.message ? e.message : 'unknown'));
    return res.status(500).json({ ok: false, error: 'processing_failed' });
  }
});

// Customer: is Live Mode unlocked, and how do I unlock it?
app.get('/api/live/activation', authMiddleware, async (req, res) => {
  try {
    const eligibility = await getLiveModeEligibility(req.user.id);
    const _onSale = await payhipEntitlements.productsOnSale().catch(() => ({ ok: false, onSale: false, reason: 'catalogue-unreadable' }));
    const state = {
      activated: eligibility.activated,
      reason: eligibility.reason,
      activationRequired: eligibility.activationRequired,
      exempt: eligibility.exempt,
      retryable: eligibility.retryable
    };
    return res.json({
      success: true,
      activationRequired: state.activationRequired,
      activated: state.activated,
      reason: state.reason,
      exempt: state.exempt,
      // The second half of the decision, so the dashboard can say which step is
      // missing instead of showing one generic "activation required" prompt.
      eligible: eligibility.eligible,
      depositRequired: eligibility.depositRequired,
      depositSatisfied: eligibility.depositSatisfied,
      depositTotal: eligibility.depositTotal,
      minDeposit: eligibility.minDeposit,
      // Same read-only payload /api/auth/me returns, so the dashboard can
      // re-render its Live Mode label immediately after an activation without
      // a second round trip (and without the client guessing the new state).
      liveMode: await getLiveModeStatus(req.user.id, { eligibility }),
      // Only what the browser needs to render a checkout button. Never a key,
      // never the webhook token, never a product price invented server-side.
      purchase: {
        // M3: payhip_products.is_active is the catalogue's "offered for sale"
        // flag. It is FALSE by default (the founder enables checkout) and it was
        // previously unread, so flipping it did nothing. An unreadable catalogue
        // fails CLOSED here - we never advertise a product we cannot confirm.
        available: PAYHIP_CONFIG.usable && !!PAYHIP_CONFIG.storeUrl && _onSale.onSale === true,
        onSale: _onSale.onSale === true,
        onSaleReason: _onSale.reason || null,
        storeUrl: PAYHIP_CONFIG.storeUrl || null,
        returnUrl: PAYHIP_CONFIG.checkoutReturnUrl || null
      }
    });
  } catch (e) {
    return res.status(500).json({ success: false, error: 'activation_status_unavailable' });
  }
});

// Customer: redeem a licence key (the manual path; checkout can also carry the
// account id so no typing is needed).
app.post('/api/live/activate', authMiddleware, async (req, res) => {
  if (!PAYHIP_CONFIG.redeemUsable) {
    // Without a configured product secret we cannot verify a licence, so we must
    // not accept one. Configuration state, not a customer error.
    return res.status(503).json({
      success: false,
      error: 'Activation is not available yet.',
      code: 'ACTIVATION_UNAVAILABLE'
    });
  }
  const licenceKey = req.body && req.body.licenceKey;
  if (!licenceKey || typeof licenceKey !== 'string' || !licenceKey.trim()) {
    return res.status(400).json({ success: false, error: 'Licence key required', code: 'LICENCE_REQUIRED' });
  }
  // The account ALWAYS comes from the JWT, never from the body.
  const result = await payhipEntitlements.redeem(req.user.id, licenceKey);
  if (result.success) {
    // Post-redemption state, computed by the SAME resolver as the gates, so the
    // dashboard cannot be told something the server would refuse. `activated`
    // means "entitlement present"; `eligible` is the full two-part decision and
    // is false until the qualifying deposit is also confirmed.
    const eligibility = await getLiveModeEligibility(req.user.id);
    return res.json({
      success: true,
      alreadyClaimed: !!result.duplicate,
      activated: eligibility.activated,
      eligible: eligibility.eligible,
      depositRequired: eligibility.depositRequired,
      depositSatisfied: eligibility.depositSatisfied,
      depositTotal: eligibility.depositTotal,
      minDeposit: eligibility.minDeposit,
      liveMode: await getLiveModeStatus(req.user.id, { eligibility })
    });
  }
  const status = result.reason === 'invalid-licence' ? 404
    : result.reason === 'unavailable' ? 503
      : result.reason === 'too-many-attempts' ? 429
        : 409;
  if (result.retryAfterMs) res.set('Retry-After', String(Math.ceil(result.retryAfterMs / 1000)));
  const messages = {
    'invalid-licence': 'That licence key is not valid.',
      // A real, enabled licence that Payhip knows about but we have no sale record
      // for yet (webhook still retrying). Retrying works; support can replay it.
      'not-recorded': 'We are still confirming your purchase. Please try again in a few minutes, or contact support with your Payhip receipt.',
    'licence-disabled': 'That licence has been disabled or refunded.',
    'claimed_by_other_account': 'That licence key has already been redeemed by another account.',
    'purchase_not_active': 'That purchase is no longer active.',
    'entitlement_revoked': 'That activation has been revoked.',
    'not-authenticated': 'Please sign in again.',
    'too-many-attempts': 'Too many attempts. Please wait a minute and try again.',
    'unavailable': 'Activation is temporarily unavailable. Please try again.'
  };
  return res.status(status).json({
    success: false,
    error: messages[result.reason] || 'That licence key could not be redeemed.',
    code: 'ACTIVATION_FAILED',
    reason: result.reason
  });
});

// ============================================================
// Q8PAY RECONCILIATION QUEUE (read-only)
// ============================================================
// The Q8Pay webhook answers HTTP 200 with {error:'Amount mismatch'} when the
// confirmed on-chain amount does not match the exact amount the invoice asked
// for, so Q8Pay stops retrying and the customer's transfer sits in our payout
// address with no automatic credit. Nothing is credited on a mismatch - that is
// correct - but the mismatch must become VISIBLE rather than a log line.
//
// This route turns the two silent failure modes into an operator queue:
//   1. an invoice still 'pending' well past its expiry (the customer may have
//      paid a rounded amount, or paid after expiry);
//   2. a legacy deposit row marked confirmed but never marked credited.
// It performs no writes and credits nothing: reconciliation stays a human act.
app.get('/api/admin/deposits/reconciliation', authMiddleware, adminMiddleware, async (req, res) => {
  // READ-ONLY. Nothing here credits, mutates or "fixes" anything: every array is
  // evidence for a human decision, and a manual credit still goes through the
  // audited admin route after the payment is verified with the provider.
  try {
    const hours = Math.min(Math.max(parseInt(req.query.hours, 10) || 24, 1), 720);
    const cutoff = new Date(Date.now() - hours * 3600 * 1000).toISOString();
    // Provider re-check is OPT-IN so an admin page load stays fast and does not
    // hammer the provider on every refresh.
    const wantVerify = String(req.query.verify || '') === '1';
    const verifyLimit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);

    const [unsettled, uncreditedInvoices, uncreditedDeposits, reviewLogs] = await Promise.all([
      supabaseAdmin
        .from('payment_invoices')
        .select('id, invoice_id, user_id, amount_usd, amount_crypto, currency, network, status, credited, provider, provider_invoice_ref, provider_tx_hash, wallet_address, created_at, expires_at')
        .in('status', ['pending', 'expired'])
        .or('credited.is.null,credited.eq.false')
        .lt('created_at', cutoff)
        .order('created_at', { ascending: true })
        .limit(200),
      supabaseAdmin
        .from('payment_invoices')
        .select('id, invoice_id, user_id, amount_usd, amount_crypto, status, credited, provider, provider_invoice_ref, provider_tx_hash, created_at')
        .eq('status', 'confirmed')
        .or('credited.is.null,credited.eq.false')
        .limit(200),
      supabaseAdmin
        .from('deposits')
        .select('id, user_id, amount, status, credited, created_at')
        .eq('status', 'confirmed')
        .or('credited.is.null,credited.eq.false')
        .limit(200),
      // Every q8qpay delivery we recorded as failed / needing review. This is the
      // list that was previously EMPTY no matter what happened, because the
      // dedicated webhook route wrote nothing to the database.
      supabaseAdmin
        .from('webhook_logs')
        .select('id, provider, event_type, status, received_at, result, related_invoice_id')
        .eq('provider', 'q8qpay')
        .eq('status', 'failed')
        .gte('received_at', cutoff)
        .order('received_at', { ascending: false })
        .limit(200)
    ]);

    const stalePending = (unsettled.error ? [] : (unsettled.data || [])).map(function (i) {
      return {
        id: i.id,
        invoiceId: i.invoice_id,
        userId: i.user_id,
        amountUsd: Number(i.amount_usd),
        // The EXACT on-chain amount the customer was asked to send. A mismatch
        // here is the most likely cause of a "I paid and got nothing" ticket.
        amountCrypto: i.amount_crypto != null ? Number(i.amount_crypto) : null,
        currency: i.currency,
        network: i.network,
        status: i.status,
        credited: !!i.credited,
        provider: i.provider,
        providerInvoiceId: i.provider_invoice_ref || null,
        providerTxHash: i.provider_tx_hash || null,
        payoutAddress: i.wallet_address || null,
        createdAt: i.created_at,
        expiresAt: i.expires_at,
        ageHours: Math.round((Date.now() - Date.parse(i.created_at)) / 3600000)
      };
    });

    const confirmedButUncredited = (uncreditedInvoices.error ? [] : (uncreditedInvoices.data || [])).map(function (i) {
      return {
        id: i.id,
        invoiceId: i.invoice_id,
        userId: i.user_id,
        amountUsd: Number(i.amount_usd),
        amountCrypto: i.amount_crypto != null ? Number(i.amount_crypto) : null,
        provider: i.provider,
        providerInvoiceId: i.provider_invoice_ref || null,
        providerTxHash: i.provider_tx_hash || null,
        createdAt: i.created_at,
        // Our own row says confirmed; the wallet was never credited. Needs a human.
        reason: 'confirmed-but-not-credited'
      };
    });

    const uncreditedConfirmed = (uncreditedDeposits.error ? [] : (uncreditedDeposits.data || [])).map(function (d) {
      return {
        id: d.id,
        userId: d.user_id,
        amount: Number(d.amount),
        status: d.status,
        credited: d.credited === true,
        createdAt: d.created_at
      };
    });

    const needsReview = (reviewLogs.error ? [] : (reviewLogs.data || [])).map(function (l) {
      const r = l.result || {};
      return {
        logId: l.id,
        receivedAt: l.received_at,
        invoiceId: r.reference || null,
        providerInvoiceId: r.providerInvoiceId || null,
        outcome: r.outcome || null,
        message: r.message || null,
        expectedAmountCrypto: r.expectedAmountCrypto != null ? r.expectedAmountCrypto : null,
        confirmedAmountCrypto: r.confirmedAmountCrypto != null ? r.confirmedAmountCrypto : null,
        providerStatus: r.providerStatus || null,
        providerTxHash: r.providerTxHash || null,
        providerPayoutAddress: r.providerPayoutAddress || null,
        storedPayoutAddress: r.storedPayoutAddress || null,
        userId: r.userId != null ? r.userId : null,
        relatedInvoiceId: l.related_invoice_id || null,
        source: r.source || 'webhook'
      };
    });

    // OPTIONAL, READ-ONLY: ask the provider what IT thinks of each unsettled
    // q8qpay invoice. This is the only way to tell "customer never paid" from
    // "customer paid and no webhook arrived" - and q8qpay documents that a
    // transfer which does not match the exact amount is NEVER confirmed and
    // NEVER webhooked, so this check is the detection path for that case.
    const providerChecks = [];
    if (wantVerify) {
      const targets = stalePending
        .filter(function (i) { return i.provider === 'q8qpay' && i.providerInvoiceId; })
        .slice(0, verifyLimit);

      for (const target of targets) {
        let check = {
          invoiceId: target.invoiceId,
          providerInvoiceId: target.providerInvoiceId,
          expectedAmountCrypto: target.amountCrypto,
          payoutAddress: target.payoutAddress
        };
        try {
          const status = await q8qpayProvider.getInvoiceStatus(target.providerInvoiceId);
          const confirmed = status && status.status === 'confirmed';
          const amountMatches = confirmed
            && target.amountCrypto != null
            && status.amountUsdtExact != null
            && Number(Number(target.amountCrypto).toFixed(4)) === Number(Number(status.amountUsdtExact).toFixed(4));
          let diagnosis = 'provider_' + (status && status.status ? status.status : 'unknown');
          if (confirmed) {
            if (status.assetCode && status.assetCode !== 'USDT_TRC20') diagnosis = 'confirmed_other_asset';
            else if (target.amountCrypto == null) diagnosis = 'confirmed_amount_unknown';
            else diagnosis = amountMatches ? 'paid_but_uncredited' : 'confirmed_amount_mismatch';
          }
          check = Object.assign(check, {
            ok: true,
            providerStatus: status && status.status ? status.status : null,
            providerAmountCrypto: status && status.amountUsdtExact != null ? String(status.amountUsdtExact) : null,
            providerTxHash: status && status.tx_hash ? status.tx_hash : null,
            providerAssetCode: status && status.assetCode ? status.assetCode : null,
            providerIsTest: !!(status && status.isTest === true),
            amountMatches,
            diagnosis
          });
        } catch (error) {
          check = Object.assign(check, {
            ok: false,
            diagnosis: 'verify_failed',
            error: String((error && error.message) || error).slice(0, 200)
          });
        }
        providerChecks.push(check);
      }
    }

    const providerConfirmedUncredited = providerChecks.filter(function (c) {
      return c.diagnosis === 'paid_but_uncredited';
    });

    res.json({
      success: true,
      windowHours: hours,
      verified: wantVerify,
      verifyLimit,
      counts: {
        stalePending: stalePending.length,
        confirmedButUncredited: confirmedButUncredited.length,
        uncreditedConfirmedDeposits: uncreditedConfirmed.length,
        needsReview: needsReview.length,
        providerConfirmedUncredited: providerChecks.length ? providerConfirmedUncredited.length : null
      },
      stalePending: stalePending,
      confirmedButUncredited: confirmedButUncredited,
      uncreditedConfirmed: uncreditedConfirmed,
      needsReview: needsReview,
      providerChecks: providerChecks,
      note: 'Read-only. Nothing here is credited automatically: a mismatched or stale payment must be verified against the chain and an invoice reference before any manual credit. Add ?verify=1 to ask q8qpay for the live status of the unsettled q8qpay invoices (read-only provider GET).'
    });
  } catch (e) {
    console.error('[Admin] Reconciliation error:', (e && e.message) || e);
    res.status(500).json({ success: false, error: 'reconciliation_unavailable' });
  }
});

// Admin: secret-free status, so an operator can see why it is inert.
app.get('/api/admin/payhip/status', authMiddleware, adminMiddleware, async (req, res) => {
  // Read-only. `products` proves the catalogue flag is wired, so an operator can
  // see WHY the purchase button is hidden (no product marked active) instead of
  // flipping is_active and wondering whether anything happened.
  const products = await payhipEntitlements.productsOnSale()
    .catch(() => ({ ok: false, onSale: false, reason: 'catalogue-unreadable' }));
  res.json({ success: true, payhip: describePayhipConfig(PAYHIP_CONFIG), products });
});

// Admin: purchase + entitlement history.
app.get('/api/admin/payhip/purchases', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const rows = await payhipEntitlements.listPurchases(200);
    res.json({ success: true, purchases: rows });
  } catch (e) {
    res.status(500).json({ success: false, error: 'load_failed' });
  }
});

// Admin: revoke a sale (refund handling when the webhook was missed).
app.post('/api/admin/payhip/purchases/:saleId/revoke', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.rpc('revoke_payhip_entitlement_safe', {
      p_sale_id: String(req.params.saleId),
      p_status: 'voided',
      p_amount_refunded_cents: null,
      p_reason: 'admin-revoke:' + String(req.user.id)
    });
    if (error) return res.status(500).json({ success: false, error: 'revoke_failed' });
    if (!data || !data.success) return res.status(404).json({ success: false, error: 'unknown_sale' });
    res.json({ success: true, revoked: true });
  } catch (e) {
    res.status(500).json({ success: false, error: 'revoke_failed' });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({
    success: false,
    error: 'Not found',
    method: req.method,
    path: String(req.originalUrl || '').split('?')[0]
  });
});

// Fallback – uses app.use, which does NOT cause the PathError.
// Rendered through the templating layer so the app shell never ships a literal
// origin token, whichever route reached it.
app.use((req, res) => {
  sendTemplatedPage(req, res, 'index.html');
});

// Error handling middleware - MUST be defined after all routes
// This prevents Express from rendering "[object Object]" as HTML
app.use((err, req, res, next) => {
  console.error('Server Error:', err.message || err);
  
  // Log detailed error information for debugging
  if (err.cause) {
    console.error('Error cause:', err.cause.message || err.cause);
    console.error('Error cause details:', JSON.stringify(err.cause));
  }
  
  // Determine status code
  const statusCode = err.statusCode || err.status || 500;
  
  // Build error response
  let errorMessage = err.message || 'Internal server error';
  
  // Handle "fetch failed" errors with more detail
  if (errorMessage === 'fetch failed' || errorMessage === 'TypeError: fetch failed') {
    if (err.cause) {
      errorMessage = `Supabase connection failed: ${err.cause.message || err.cause.code || 'Network error'}`;
    } else {
      errorMessage = 'Supabase connection failed: Unable to reach the database server';
    }
  }
  
  // A body over the route's limit (the KYC upload carries a base64 document) is a
  // client-side size problem, not a server fault: answer 413 with a stable code and
  // never echo the parser's stack or the request contents.
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({
      error: 'Uploaded file is too large',
      code: 'PAYLOAD_TOO_LARGE',
      maxBodyBytes: KYC_UPLOAD_BODY_LIMIT_BYTES
    });
  }

  const errorResponse = {
    error: errorMessage
  };
  
  // Include stack trace in development only
  if (process.env.NODE_ENV !== 'production' && err.stack) {
    errorResponse.stack = err.stack.split('\n').slice(0, 3).join('\n');
    if (err.cause) {
      errorResponse.cause = err.cause.message || String(err.cause);
    }
  }
  
  res.status(statusCode).json(errorResponse);
});

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`🚀 Server running on http://0.0.0.0:${PORT}`);
  console.log(`📊 Admin panel at http://0.0.0.0:${PORT}/admin`);
  // Deposit-floor consistency: the enforced minimum and the referral qualifying
  // amount live in different places, so prove they agree on every boot.
  // Guarded, so it can never delay or prevent startup.
  try {
    await checkMinDepositSync();
  } catch (e) {
    /* the warning path is best-effort; never fail a boot over telemetry */
  }
});

// Reconcile the Telegram webhook registration on boot (non-blocking, no secrets).
//
// A webhook registered without the CURRENT secret_token - or against a stale
// URL/path - makes Telegram refuse every delivery, so the bot goes silent while
// setWebhook and getMe both still report success. `getWebhookInfo` does not
// reveal whether a secret_token is registered, so the boot path re-asserts the
// registration with the configured URL + secret. That is idempotent and repairs
// the failure without a restart. Set TELEGRAM_WEBHOOK_AUTO_REGISTER=false to
// opt out (e.g. while deliberately pointing the webhook elsewhere).
// Never enables the trading worker and never logs a secret value.
const telegramAutoRegister = String(process.env.TELEGRAM_WEBHOOK_AUTO_REGISTER || 'true')
  .trim()
  .toLowerCase() !== 'false';

// Secret-compatibility metadata, computed once at boot. Booleans and a length
// only: the secret VALUE is never logged, and this keeps the reconciliation log
// payload free of any direct reference to the configured secret.
const telegramSecretMeta = {
  configured: Boolean(telegramConfig.webhookSecret),
  formatValid: isValidTelegramWebhookSecret(telegramConfig.webhookSecret),
  length: String(telegramConfig.webhookSecret || '').length
};

if (telegramAutoRegister && telegramConfig.token && telegramConfig.webhookSecret && telegramConfig.baseUrl) {
  // Fully detached from startup: scheduled after listen() has returned, wrapped
  // in try/catch, and with a .catch() on the promise, so no outcome of this
  // network call can prevent the server from starting or crash a running it.
  setTimeout(() => {
    try {
      const scrub = (value) => String(value === null || value === undefined ? '' : value)
        .split(String(telegramConfig.token || '\u0000')).join('***');
      telegramBot.ensureWebhookRegistration({ force: true })
        .then((result) => {
          console.log('[Telegram] Webhook reconciliation: ' + JSON.stringify({
            ok: result.ok,
            reRegistered: Boolean(result.reRegistered),
            reason: result.reason,
            secretFormatValid: telegramSecretMeta.formatValid,
            secretLength: telegramSecretMeta.length,
            previousUrl: result.plan ? scrub(result.plan.currentUrl) || null : null,
            expectedPath: '/api/telegram/webhook',
            telegramLastError: result.plan ? scrub(result.plan.lastError) || null : null,
            probeError: result.probeError || null,
            setWebhookError: result.error || null
          }));

          // Loud, actionable, secret-free: Telegram rejects a secret_token that
          // is not A-Z a-z 0-9 _ -, keeps the PREVIOUS registration, and the bot
          // then silently receives nothing.
          if (result.reason === 'invalid-webhook-secret-format') {
            console.warn('[Telegram] CONFIGURATION ERROR: TELEGRAM_WEBHOOK_SECRET is not ' +
              'Telegram-compatible (allowed: A-Z a-z 0-9 _ -, 1-256 chars) so the webhook could ' +
              'NOT be registered. ' + JSON.stringify(result.secret || {}) +
              '. Generate a valid value with: node scripts/generate-telegram-secret.js ' +
              'then set it in the host environment and restart.');
          } else if (!result.ok) {
            // Any OTHER failure (setWebhook rejected, probe unusable, not configured).
            // A successful getMe is NOT proof that setWebhook succeeded: Telegram keeps
            // the PREVIOUS registration when a new one is refused, so the bot silently
            // receives nothing while everything looks healthy. Say it out loud.
            console.warn('[Telegram] WEBHOOK REGISTRATION FAILED: ' + JSON.stringify({
              reason: result.reason || null,
              expectedUrl: PUBLIC_ORIGIN + '/api/telegram/webhook',
              telegramLastError: result.plan ? scrub(result.plan.lastError) || null : null,
              setWebhookError: result.error || null
            }) + ' - the bot will NOT receive updates until this succeeds. Check the ' +
              'domain in BASE_URL/PUBLIC_ORIGIN, the secret format and that /api/telegram/webhook ' +
              'is reachable on the public host.');
          }
        })
        .catch((error) => {
          console.warn('[Telegram] Webhook reconciliation failed: ' + scrub(error && error.message ? error.message : error));
        });
    } catch (error) {
      console.warn('[Telegram] Webhook reconciliation could not run: ' + (error && error.message ? error.message : error));
    }
  }, 2000);
}

// Telegram storage preflight (non-blocking, no secrets).
//
// A broken store (missing table/column, RLS or a missing service key, an outage)
// used to make the bot answer EVERY update with a silent 200: /start did nothing
// and Telegram recorded no error at all. The command replies no longer touch
// storage, and this probe makes the broken state visible in the boot log.
if (telegramConfig.token) {
  setTimeout(() => {
    const scrub = (value) => String(value === null || value === undefined ? '' : value)
      .split(String(telegramConfig.token || '\u0000')).join('***');
    try {
      telegramBot.checkStorage()
        .then((result) => {
          console.log('[Telegram] Storage preflight: ' + JSON.stringify({
            ok: result.ok,
            code: result.code || null,
            cause: result.cause || null,
            tables: result.tables || null,
            error: result.ok ? null : scrub(result.error)
          }));

          // A broken store is why the bot goes silent on plain messages while
          // /start still works. Say WHICH table and WHICH class of problem, and
          // what to do about it, without any secret.
          if (!result.ok) {
            console.warn('[Telegram] STORAGE ERROR: the Telegram support tables are not ' +
              'writable by this deployment (cause=' + (result.cause || 'unknown') +
              (result.code ? ', code=' + result.code : '') + '). ' + scrub(result.error || '') +
              ' — the bot will answer 500 so Telegram retries, and will send customers a ' +
              'temporary-unavailable notice. Apply migration ' +
              '027_telegram_support_bot.sql.');
          }
        })
        .catch((error) => {
          console.warn('[Telegram] Storage preflight could not run: ' + scrub(error && error.message ? error.message : error));
        });
    } catch (error) {
      console.warn('[Telegram] Storage preflight could not run: ' + scrub(error && error.message ? error.message : error));
    }
  }, 3000);
}
