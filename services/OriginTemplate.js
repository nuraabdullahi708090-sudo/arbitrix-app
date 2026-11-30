/*
 * OriginTemplate - the ONE mechanism that puts the public origin into static HTML.
 *
 * Why it exists
 * -------------
 * Canonical URLs and Open Graph URLs must be absolute, and a domain migration must
 * not leave them advertising the retired host. Rewriting every `arbitrix.pro` in
 * every file is exactly the "global replace" this project forbids: it would also
 * rewrite historical notes, provider-facing strings and the legal entity's own
 * references.
 *
 * Instead the affected pages carry ONE explicit token, `{{CANONICAL_ORIGIN}}`, in
 * the handful of places that genuinely need an absolute URL:
 *
 *   <link rel="canonical" href="{{CANONICAL_ORIGIN}}/partners">
 *   <meta property="og:url" content="{{CANONICAL_ORIGIN}}/partners">
 *   <p><a href="{{CANONICAL_ORIGIN}}/?support=1">in-app chat</a></p>
 *
 * The renderer substitutes a VALIDATED origin (services/OriginPolicy.js) and
 * escapes it for HTML-attribute context. Nothing else is touched, so the app's own
 * i18n placeholders (`{{min}}`, `{{amount}}`, `{{brand}}`, ...) are left alone -
 * they use the same delimiters, which is why this module replaces one exact,
 * upper-case token rather than "any {{...}}".
 *
 * Safety properties (each pinned by tests/primary_domain_kalderix.test.js)
 * ------------------------------------------------------------------------
 *   1. ALLOWLIST: only the named files below can be rendered. A path that is not
 *      in the map is passed straight through, so no request can reach an
 *      arbitrary file and `..` / encoded traversal never resolves.
 *   2. NO REQUEST DATA: the only substitution source is the server-side origin.
 *      Nothing from the request (host header, query, cookie) reaches the HTML,
 *      which is what makes the origin immune to Host-header injection.
 *   3. ENCODING: the value is validated as an origin AND escaped for an HTML
 *      attribute, so a quote or angle bracket can never break out.
 *   4. CACHING: the rendered bytes are cached per process and re-rendered only
 *      when the file's mtime/size changes, so the 1.9 MB app shell is not
 *      re-read (or re-scanned) per request. A strong ETag lets the browser
 *      revalidate cheaply (304).
 *   5. ORDERING: the middleware only answers GET/HEAD for its own allowlisted
 *      URLs. Assets, API routes, the service worker and every other path fall
 *      through untouched.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { parseOrigin } = require('./OriginPolicy');

/** The single token this renderer substitutes. Upper case on purpose. */
const TOKEN = '{{CANONICAL_ORIGIN}}';

/**
 * URL -> file allowlist.
 *
 * A clean URL and its `.html` twin are both listed because `express.static` would
 * otherwise serve the RAW file (with the literal token) for the `.html` form.
 */
const ROUTE_TO_FILE = Object.freeze({
  '/': 'index.html',
  '/index.html': 'index.html',
  '/admin': 'index.html',
  '/partners': 'partners.html',
  '/partners/': 'partners.html',
  '/partners.html': 'partners.html',
  '/deposit-tutorials': 'deposit-tutorials.html',
  '/deposit-tutorials/': 'deposit-tutorials.html',
  '/deposit-tutorials.html': 'deposit-tutorials.html',
  '/operating-license': 'operating-license.html',
  '/operating-license/': 'operating-license.html',
  '/operating-license.html': 'operating-license.html',
  '/how-it-works': 'how-it-works.html',
  '/how-it-works/': 'how-it-works.html',
  '/how-it-works.html': 'how-it-works.html',
  '/terms-of-service.html': 'terms-of-service.html',
  '/privacy-policy.html': 'privacy-policy.html'
});

/** The files the renderer is allowed to read. Everything else is refused. */
const TEMPLATED_FILES = Object.freeze(
  Array.from(new Set(Object.keys(ROUTE_TO_FILE).map((route) => ROUTE_TO_FILE[route])))
);

/** Escape a value for an HTML attribute (defence in depth: the origin is validated). */
function escapeHtmlAttribute(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Substitute the origin token in a page's source.
 *
 * @param {string} html    the file contents
 * @param {string} origin  an already-resolved public origin
 * @returns {string}
 * @throws when the origin is not a valid absolute origin, so a bad value can
 *         never be written into a canonical tag.
 */
function renderPage(html, origin) {
  const parsed = parseOrigin(origin, { allowLocalhost: true });
  if (!parsed.ok) {
    throw new Error('OriginTemplate: refusing to render with an invalid origin (' + parsed.reason + ')');
  }
  const source = String(html == null ? '' : html);
  if (source.indexOf(TOKEN) === -1) return source;
  return source.split(TOKEN).join(escapeHtmlAttribute(parsed.origin));
}

/** True when a file is on the renderer's allowlist. */
function isTemplatedFile(file) {
  return TEMPLATED_FILES.indexOf(String(file || '')) !== -1;
}

/**
 * Build a renderer with a per-process cache.
 *
 * @param {object} options
 * @param {string} options.publicDir  absolute path to the public directory
 * @param {string} options.origin     validated public origin
 * @param {Function} [options.readFile]  injectable fs.readFileSync (tests)
 * @param {Function} [options.statFile]  injectable fs.statSync (tests)
 */
function createPageRenderer(options) {
  const opts = options || {};
  const publicDir = opts.publicDir;
  const origin = opts.origin;
  const readFile = opts.readFile || ((file) => fs.readFileSync(file));
  const statFile = opts.statFile || ((file) => fs.statSync(file));

  if (!publicDir) throw new Error('OriginTemplate: publicDir is required');
  const probe = parseOrigin(origin, { allowLocalhost: true });
  if (!probe.ok) throw new Error('OriginTemplate: invalid origin (' + probe.reason + ')');

  /** basename -> { mtimeMs, size, body, etag } */
  const cache = new Map();

  function get(file) {
    const name = String(file || '');
    // Allowlist first: never derive a path from an unlisted name.
    if (!isTemplatedFile(name)) return null;

    const absolute = path.join(publicDir, name);
    let stats;
    try {
      stats = statFile(absolute);
    } catch (e) {
      return null;
    }

    const cached = cache.get(name);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
      return cached;
    }

    let source;
    try {
      source = String(readFile(absolute, 'utf8'));
    } catch (e) {
      return null;
    }

    const rendered = renderPage(source, origin);
    const body = Buffer.from(rendered, 'utf8');
    const entry = {
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      body: body,
      etag: '"' + crypto.createHash('sha1').update(body).digest('hex') + '"'
    };
    cache.set(name, entry);
    return entry;
  }

  return {
    origin: origin,
    get: get,
    /** Drop the cache (tests; also useful after a hot edit in development). */
    clear: () => cache.clear(),
    /** Number of cached pages - lets a test prove the cache is actually used. */
    size: () => cache.size
  };
}

/**
 * Send a rendered page with a strong ETag and conservative caching.
 * Returns true when it answered, false when the file is unavailable.
 */
function sendRenderedPage(renderer, req, res, file) {
  const entry = renderer.get(file);
  if (!entry) return false;
  res.set('Content-Type', 'text/html; charset=utf-8');
  // The body embeds the configured origin, so a cached copy must be revalidated
  // after a deploy that changes it. no-cache allows caching but forces the check,
  // and the ETag makes that check a cheap 304.
  res.set('Cache-Control', 'no-cache');
  res.set('ETag', entry.etag);
  if (req && req.fresh) {
    res.status(304).end();
    return true;
  }
  res.send(entry.body);
  return true;
}

/**
 * Normalise a request path into the form the allowlist uses.
 *
 * `express.static` decodes percent escapes and collapses `.`/`..` segments, so a
 * raw comparison against `req.path` would let `/%69ndex.html`, `/index%2Ehtml`,
 * `/partners/../index.html` or `/partners%2f..%2findex.html` reach the
 * UNRENDERED file - HTML containing a literal `{{CANONICAL_ORIGIN}}` in its
 * canonical, og:url and support links. Decoding and normalising here makes the
 * allowlist decision match what the static handler would actually read, so no
 * alternate spelling of a templated URL can bypass the renderer.
 *
 * A path that cannot be decoded is refused (returns null) rather than guessed
 * at: the request falls through to the next layer, which answers 400/404, and
 * it can never reach a template that way.
 *
 * @param {string} rawPath request pathname (no query string)
 * @returns {string|null} the normalised path, or null when it is unusable
 */
function normaliseRequestPath(rawPath) {
  const raw = String(rawPath == null ? '' : rawPath);
  if (!raw) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch (e) {
    return null;
  }
  // A NUL byte cannot be part of a real file name and truncates paths in some
  // runtimes; refuse it instead of normalising around it.
  if (decoded.indexOf('\u0000') !== -1) return null;
  const normalised = path.posix.normalize(decoded);
  return normalised.charAt(0) === '/' ? normalised : '/' + normalised;
}

/**
 * Express middleware for the templated URLs.
 *
 * Registered BEFORE `express.static` so the `.html` twins and the directory index
 * are served rendered instead of raw. Anything not in the allowlist is handed to
 * the next layer untouched.
 */
function createPageMiddleware(renderer) {
  return function templatedPages(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const route = normaliseRequestPath(req.path);
    if (!route) return next();
    const file = Object.prototype.hasOwnProperty.call(ROUTE_TO_FILE, route) ? ROUTE_TO_FILE[route] : null;
    if (!file) return next();
    if (sendRenderedPage(renderer, req, res, file)) return undefined;
    return next();
  };
}

module.exports = {
  TOKEN,
  ROUTE_TO_FILE,
  TEMPLATED_FILES,
  escapeHtmlAttribute,
  renderPage,
  isTemplatedFile,
  normaliseRequestPath,
  createPageRenderer,
  createPageMiddleware,
  sendRenderedPage
};
