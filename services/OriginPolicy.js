/*
 * OriginPolicy - the ONE place that decides which absolute origin this
 * application presents to customers, and which browser origins it accepts.
 *
 * Why this module exists
 * ----------------------
 * The public host moved from arbitrix.pro to kalderix.co. Before this module the
 * origin was resolved in three places with three different rules:
 *
 *   - services/brand.js#resolveOrigin()  PUBLIC_ORIGIN -> https BASE_URL -> default,
 *     where PUBLIC_ORIGIN was adopted with NO validation at all;
 *   - server.js                          BASE_URL || 'http://localhost:8080';
 *   - server.js (CORS)                   ALLOWED_ORIGINS, else [BRAND.origin] in
 *     production, else `true` (allow every origin).
 *
 * Those rules could disagree, and two of them could fail silently:
 *
 *   - a stale ALLOWED_ORIGINS (the .env.example template shipped
 *     "https://arbitrix.pro,https://www.arbitrix.pro") keeps the OLD host as the
 *     only accepted origin, so the new domain's browser calls are rejected by
 *     CORS while the page itself renders fine;
 *   - a malformed PUBLIC_ORIGIN ("kalderix.co" with no scheme, "http://...") is
 *     copied verbatim into CORS, bot links and payment return URLs.
 *
 * Everything here is a PURE function of an env-shaped object: no I/O, no clock,
 * no logging. Callers report; this module decides.
 *
 * Precedence (documented once, here)
 * ---------------------------------
 *   origin:        PUBLIC_ORIGIN  >  BASE_URL (https only)  >  https://<canonical>
 *   CORS allowlist: ALLOWED_ORIGINS (validated)  >  [canonical, www.canonical,
 *                                                    legacy, www.legacy]
 *
 * An explicit value always wins over the shipped default - an operator must be
 * able to point the process somewhere - but it can never win SILENTLY:
 * resolveOriginPolicy() reports `source`, `legacy` and every rejected value, and
 * server.js logs the result at boot.
 */

'use strict';

/** The shipped canonical origin. One string; nothing else should spell it. */
const CANONICAL_ORIGIN = 'https://kalderix.co';
const CANONICAL_HOST = 'kalderix.co';

/**
 * Hosts that served the application before the migration. They keep working
 * during the transition (already-sent e-mail and Telegram links, referral links,
 * installed PWAs, provider registrations) and are therefore accepted as browser
 * origins, but they are NOT what newly generated links use.
 */
const LEGACY_ORIGINS = Object.freeze(['https://arbitrix.pro', 'https://www.arbitrix.pro']);
const LEGACY_HOSTS = Object.freeze(['arbitrix.pro', 'www.arbitrix.pro']);
/** The pre-migration domain LABEL, used by rebaseLegacyOrigin()'s fast bail-out. */
const LEGACY_LABEL = 'arbitrix.pro';

/** The www host of the canonical domain (redirected to the apex when enabled). */
const WWW_CANONICAL_HOST = 'www.' + CANONICAL_HOST;

/** Every origin this application may legitimately be served from. */
const KNOWN_ORIGINS = Object.freeze([CANONICAL_ORIGIN, 'https://' + WWW_CANONICAL_HOST].concat(LEGACY_ORIGINS));

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LOCALHOST_NAMES = Object.freeze(['localhost', '127.0.0.1', '[::1]']);

function asString(value) {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * Validate one origin string.
 *
 * Accepted:   https://host           (production + development)
 *             http://localhost:8080 (development only, when allowLocalhost)
 *
 * Rejected, with a machine-readable reason: a non-string/garbage value, a
 * missing scheme, a non-http(s) scheme, plain http on a public host, a
 * host-less URL, credentials, a port on a public host, a path, a query or a
 * fragment. A caller can therefore always explain WHY a value was ignored.
 *
 * @returns {{ok: boolean, origin: string|null, host: string|null, reason: string|null}}
 */
function parseOrigin(raw, options) {
  const opts = options || {};
  const allowLocalhost = opts.allowLocalhost === true;
  const value = asString(raw).trim();
  if (!value) return { ok: false, origin: null, host: null, reason: 'empty' };
  // Reject anything with whitespace inside: a pasted value with a newline or a
  // space is a configuration accident, never an origin.
  if (/\s/.test(value)) return { ok: false, origin: null, host: null, reason: 'whitespace' };
  if (/[\\]/.test(value)) return { ok: false, origin: null, host: null, reason: 'backslash' };

  let url;
  try {
    url = new URL(value);
  } catch (e) {
    return { ok: false, origin: null, host: null, reason: 'not-absolute' };
  }

  const protocol = url.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') {
    return { ok: false, origin: null, host: null, reason: 'insecure-scheme' };
  }

  const host = url.hostname.toLowerCase();
  const isLocal = LOCALHOST_NAMES.indexOf(host) !== -1;

  // A public origin must be https. http is tolerated only for a loopback
  // development host, and only when the caller allows it, so a dev
  // http://localhost:8080 can never leak into a customer link.
  if (protocol === 'http:') {
    if (!allowLocalhost || !isLocal) {
      return { ok: false, origin: null, host: null, reason: 'insecure-scheme' };
    }
  }

  if (url.username || url.password) return { ok: false, origin: null, host: null, reason: 'credentials' };
  if (url.pathname !== '/' && url.pathname !== '') return { ok: false, origin: null, host: null, reason: 'path' };
  if (url.search) return { ok: false, origin: null, host: null, reason: 'query' };
  if (url.hash) return { ok: false, origin: null, host: null, reason: 'fragment' };
  if (url.port && !isLocal) return { ok: false, origin: null, host: null, reason: 'port' };

  if (!isLocal && !HOSTNAME_RE.test(host)) return { ok: false, origin: null, host: null, reason: 'invalid-host' };

  return { ok: true, origin: protocol + '//' + url.host, host: url.host, reason: null };
}

/** True when the origin belongs to the pre-migration host. */
function isLegacyOrigin(origin) {
  const parsed = parseOrigin(origin, { allowLocalhost: true });
  if (!parsed.ok) return false;
  return LEGACY_HOSTS.indexOf(parsed.host) !== -1;
}

/** True when the origin is the shipped canonical origin (apex). */
function isCanonicalOrigin(origin) {
  const parsed = parseOrigin(origin, { allowLocalhost: true });
  return parsed.ok && parsed.host === CANONICAL_HOST;
}

/**
 * The apex host a request on `host` must be redirected to, or null.
 *
 * Only the canonical www host qualifies: www.kalderix.co -> kalderix.co. The
 * legacy www host is deliberately NOT canonicalised here - arbitrix.pro must
 * keep behaving exactly as before until its own redirect is approved.
 */
function canonicalHostFor(host) {
  const value = asString(host).trim().toLowerCase().replace(/:\d+$/, '');
  if (!value) return null;
  return value === WWW_CANONICAL_HOST ? CANONICAL_HOST : null;
}

/**
 * Resolve the presentation origin.
 *
 * @param {object} env                    an env-shaped object (process.env in prod)
 * @param {object} [options]
 * @param {string} [options.defaultOrigin] shipped default (CANONICAL_ORIGIN)
 * @param {boolean} [options.allowLocalhost] true outside production
 * @returns {{origin: string, host: string, source: string, legacy: boolean,
 *            rejected: Array<{name: string, reason: string}>}}
 */
function resolveOriginPolicy(env, options) {
  const e = env || {};
  const opts = options || {};
  const defaultOrigin = opts.defaultOrigin || CANONICAL_ORIGIN;
  const allowLocalhost = opts.allowLocalhost === true;
  const rejected = [];

  const candidates = [
    { name: 'PUBLIC_ORIGIN', value: e.PUBLIC_ORIGIN },
    { name: 'BASE_URL', value: e.BASE_URL }
  ];

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (asString(candidate.value).trim() === '') continue;
    const parsed = parseOrigin(candidate.value, { allowLocalhost: allowLocalhost });
    if (!parsed.ok) {
      // Never silently ignored: the caller logs this and the operator can see
      // exactly which variable was rejected and why.
      rejected.push({ name: candidate.name, reason: parsed.reason });
      continue;
    }
    return {
      origin: parsed.origin,
      host: parsed.host,
      source: candidate.name,
      legacy: isLegacyOrigin(parsed.origin),
      rejected: rejected
    };
  }

  const fallback = parseOrigin(defaultOrigin, { allowLocalhost: allowLocalhost });
  const origin = fallback.ok ? fallback.origin : CANONICAL_ORIGIN;
  return {
    origin: origin,
    host: fallback.ok ? fallback.host : CANONICAL_HOST,
    source: 'default',
    legacy: isLegacyOrigin(origin),
    rejected: rejected
  };
}

/**
 * Resolve the CORS allowlist.
 *
 * - In development, with no explicit ALLOWED_ORIGINS, every origin is accepted
 *   (the pre-existing behaviour: `origin: true`).
 * - In production the result is always an explicit array. It is never `true`
 *   and never a wildcard, so an arbitrary origin cannot pass.
 * - An explicit ALLOWED_ORIGINS is validated entry by entry: each must be a
 *   well-formed https origin AND a known host of this application. Anything
 *   else is REJECTED (reported, not used). An entry that survives is kept, so
 *   the operator can narrow the list (for example drop a legacy host once the
 *   transition is over).
 * - If the explicit list survives empty, the built-in set is used rather than
 *   falling open to `true`: a typo must never widen access.
 * - The BUILT-IN set always contains the canonical pair (kalderix.co and its
 *   www form) even when the process is still configured with a legacy origin.
 *   It used to be derived from the ACTIVE origin only, so a deploy left on
 *   arbitrix.pro silently dropped the new domain out of the allowlist.
 * - `missingOrigin` reports when the resolved array does not contain `origin`,
 *   i.e. the browser origin this deployment serves is itself not allowed. The
 *   caller warns about it; it does not override the operator's choice.
 *
 * @returns {{origins: Array<string>|true, source: string,
 *            rejected: Array<{value: string, reason: string}>,
 *            missingOrigin: boolean}}
 */
function resolveAllowedOrigins(env, options) {
  const e = env || {};
  const opts = options || {};
  const origin = opts.origin || CANONICAL_ORIGIN;
  const production = opts.production === true;
  const rejected = [];

  const defaults = [];
  const pushDefault = (value) => {
    if (value && defaults.indexOf(value) === -1) defaults.push(value);
  };
  pushDefault(origin);
  // The www host of whatever origin is active.
  const active = parseOrigin(origin, { allowLocalhost: !production });
  if (active.ok && active.host === CANONICAL_HOST) pushDefault('https://' + WWW_CANONICAL_HOST);
  // ALWAYS the canonical pair, even when this process still serves the legacy
  // host: dropping kalderix.co here is how a half-migrated deployment makes the
  // new domain's cross-origin calls fail while everything looks healthy.
  pushDefault(CANONICAL_ORIGIN);
  pushDefault('https://' + WWW_CANONICAL_HOST);
  // The legacy transition hosts stay allowed so already-open tabs and links keep
  // working; narrowing is an operator decision (see ALLOWED_ORIGINS).
  LEGACY_ORIGINS.forEach(pushDefault);

  const raw = asString(e.ALLOWED_ORIGINS).trim();
  if (!raw) {
    if (!production) return { origins: true, source: 'development', rejected: rejected, missingOrigin: false };
    return { origins: defaults, source: 'default', rejected: rejected, missingOrigin: false };
  }

  const kept = [];
  raw.split(',').forEach((entry) => {
    const value = entry.trim();
    if (!value) return;
    if (value === '*') {
      rejected.push({ value: value, reason: 'wildcard' });
      return;
    }
    const parsed = parseOrigin(value, { allowLocalhost: !production });
    if (!parsed.ok) {
      rejected.push({ value: value, reason: parsed.reason });
      return;
    }
    if (KNOWN_ORIGINS.indexOf(parsed.origin) === -1) {
      rejected.push({ value: value, reason: 'unknown-origin' });
      return;
    }
    if (kept.indexOf(parsed.origin) === -1) kept.push(parsed.origin);
  });

  if (kept.length === 0) {
    // Everything was rejected. Fail closed to the built-in set (production) or
    // to the development default - never open.
    return {
      origins: production ? defaults : true,
      source: production ? 'default-after-rejection' : 'development-after-rejection',
      rejected: rejected,
      missingOrigin: false
    };
  }

  return {
    origins: kept,
    source: 'ALLOWED_ORIGINS',
    rejected: rejected,
    // The operator narrowed the list and left out the origin this deployment
    // serves. Honoured (it is their explicit choice) but reported, so a stale
    // legacy-only list cannot stay invisible.
    missingOrigin: kept.indexOf(origin) === -1
  };
}

/**
 * Resolve an absolute webhook/return endpoint that MUST live on a host we serve.
 *
 * Used for the Q8QPay callback URL, where a stale value is a money problem: the
 * customer's payment arrives, q8qpay posts to a URL we do not serve, and nothing
 * is credited. Rules:
 *
 *   - an explicit value must be a valid https origin PLUS exactly `path`;
 *     anything else (http, a wrong path, a query, a redirect target) is
 *     REJECTED and the canonical default is used instead;
 *   - an explicit value on a LEGACY host is honoured (the old host still serves
 *     this application, so live payments keep working) but flagged `legacy` so
 *     the caller can refuse to stay quiet about it;
 *   - otherwise the canonical `${origin}${path}` is returned.
 *
 * @returns {{url: string, source: string, legacy: boolean,
 *            rejected: Array<{reason: string}>}}
 */
function resolveWebhookEndpoint(raw, options) {
  const opts = options || {};
  const origin = opts.origin || CANONICAL_ORIGIN;
  const path = opts.path || '';
  const allowLocalhost = opts.allowLocalhost === true;
  const fallback = origin + path;

  const value = asString(raw).trim();
  if (!value) return { url: fallback, source: 'default', legacy: false, rejected: [] };

  let url;
  try {
    url = new URL(value);
  } catch (e) {
    return { url: fallback, source: 'default', legacy: false, rejected: [{ reason: 'not-absolute' }] };
  }

  const base = parseOrigin(url.protocol + '//' + url.host, { allowLocalhost: allowLocalhost });
  if (!base.ok) return { url: fallback, source: 'default', legacy: false, rejected: [{ reason: base.reason }] };
  if (url.search) return { url: fallback, source: 'default', legacy: false, rejected: [{ reason: 'query' }] };
  if (url.hash) return { url: fallback, source: 'default', legacy: false, rejected: [{ reason: 'fragment' }] };
  if (path && url.pathname !== path) {
    // A provider posting to a path we do not serve silently credits nothing.
    return { url: fallback, source: 'default', legacy: false, rejected: [{ reason: 'wrong-path' }] };
  }

  return {
    url: base.origin + (path || url.pathname),
    source: 'Q8QPAY_CALLBACK_URL',
    legacy: isLegacyOrigin(base.origin),
    rejected: []
  };
}

/**
 * Rewrite absolute links (and bare host mentions) that name a LEGACY host so they
 * point at the canonical origin.
 *
 * Approved content - the support knowledge base, translated bot answers - was
 * written against the host the platform shipped on. Rebasing at read/lookup time
 * keeps that content byte-identical while a domain migration moves every link with
 * ONE value, and makes it impossible for one passage to keep pointing at a retired
 * host. Pure and idempotent: a string with no legacy host is returned unchanged.
 *
 * Matching is on HOSTNAME BOUNDARIES, never on a bare substring: a replacement
 * that only looked for the label also rewrote hosts that merely contain it -
 * 'myarbitrix.pro' became 'mykalderix.co', and 'arbitrix.pro.example.com' became
 * 'kalderix.co.example.com', an attacker-controlled suffix.
 *
 * @param {string} text
 * @param {string} [origin] canonical origin (defaults to CANONICAL_ORIGIN)
 * @returns {string}
 */
const LEGACY_URL_RE = /(https?:\/\/)(www\.)?arbitrix\.pro(?![\w.-])/gi;
const LEGACY_WWW_HOST_RE = /(?<![\w.-])www\.arbitrix\.pro(?![\w.-])/gi;
const LEGACY_BARE_HOST_RE = /(?<![\w.-])arbitrix\.pro(?![\w.-])/gi;

function rebaseLegacyOrigin(text, origin) {
  if (typeof text !== 'string') return text;
  if (text.indexOf(LEGACY_LABEL) === -1) return text;
  const target = origin || CANONICAL_ORIGIN;
  const targetHost = String(target).replace(/^https?:\/\//i, '');
  // Absolute URL first (it carries the scheme), then a bare 'www.' host, then a
  // bare host. Each step only matches whole labels, so a lookalike domain is
  // left untouched and reported by review rather than silently rewritten.
  return text
    .replace(LEGACY_URL_RE, (match, scheme, www) => (www
      ? target.replace(/^(https?:\/\/)/i, '$1www.')
      : target))
    .replace(LEGACY_WWW_HOST_RE, 'www.' + targetHost)
    .replace(LEGACY_BARE_HOST_RE, targetHost);
}

module.exports = {
  CANONICAL_ORIGIN,
  CANONICAL_HOST,
  WWW_CANONICAL_HOST,
  LEGACY_ORIGINS,
  LEGACY_HOSTS,
  KNOWN_ORIGINS,
  parseOrigin,
  isLegacyOrigin,
  isCanonicalOrigin,
  canonicalHostFor,
  resolveOriginPolicy,
  resolveAllowedOrigins,
  resolveWebhookEndpoint,
  rebaseLegacyOrigin
};
