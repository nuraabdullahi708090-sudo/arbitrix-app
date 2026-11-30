/*
 * SeoFiles - /robots.txt and /sitemap.xml, generated from the canonical origin.
 *
 * Why this module exists
 * ----------------------
 * Neither file existed. `express.static` found no match, the `/video` and
 * `/license` guards did not match either, so both requests fell through to the
 * SPA catch-all and answered **HTTP 200 with index.html** - an HTML document
 * where a crawler expects text/plain or XML. That is the same defect class the
 * repository already fixed for media and for the licence document, and it also
 * meant the migration could not tell a crawler where the canonical host is.
 *
 * Rules enforced here (pinned by tests/primary_domain_kalderix.test.js)
 * ---------------------------------------------------------------------
 *   - Both files are generated from the SAME validated origin as every other
 *     absolute link, so they follow a domain cutover automatically.
 *   - Only indexable public pages are listed. The authenticated application
 *     shell, `/api/*`, the password-reset page and the `noindex` business
 *     registration page are excluded, and robots.txt disallows them explicitly.
 *   - NO fabricated `<lastmod>`: nothing in this repository knows when a page
 *     really last changed, so inventing a timestamp would be a lie to crawlers.
 *   - The XML is escaped, so a URL can never break the document.
 */

'use strict';

const { parseOrigin } = require('./OriginPolicy');

/**
 * Public, indexable pages, in navigation order.
 *
 * `path` is appended to the origin. Kept deliberately small: a URL belongs here
 * only if an anonymous visitor can fetch it and it is not marked noindex.
 */
const SITEMAP_PAGES = Object.freeze([
  { path: '/' },
  { path: '/how-it-works' },
  { path: '/partners' },
  { path: '/deposit-tutorials' },
  { path: '/operating-license' },
  { path: '/terms-of-service.html' },
  { path: '/privacy-policy.html' }
]);

/**
 * Paths a crawler must stay out of.
 *   /api/                 JSON only, never a page
 *   /admin                authenticated application view
 *   /reset-password.html  only meaningful with a one-time token in the URL
 *   /business-registration  carries <meta name="robots" content="noindex, nofollow">
 *   /ref/                 referral redirects, not content
 */
const ROBOTS_DISALLOW = Object.freeze([
  '/api/',
  '/admin',
  '/reset-password.html',
  '/business-registration',
  '/ref/'
]);

function assertValidOrigin(origin, label) {
  const parsed = parseOrigin(origin, { allowLocalhost: true });
  if (!parsed.ok) {
    throw new Error('SeoFiles: ' + label + ' requires a valid origin (' + parsed.reason + ')');
  }
  return parsed.origin;
}

/** Escape a URL for XML text content. */
function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * robots.txt body.
 * @param {string} origin validated public origin
 * @returns {string}
 */
function robotsTxt(origin) {
  const base = assertValidOrigin(origin, 'robots.txt');
  const lines = [
    '# Kalderix',
    'User-agent: *',
    'Allow: /'
  ];
  ROBOTS_DISALLOW.forEach((p) => lines.push('Disallow: ' + p));
  lines.push('');
  lines.push('Sitemap: ' + base + '/sitemap.xml');
  lines.push('');
  return lines.join('\n');
}

/**
 * sitemap.xml body. No <lastmod> on purpose (see the module header).
 * @param {string} origin validated public origin
 * @param {Array<{path: string}>} [pages] override for tests
 * @returns {string}
 */
function sitemapXml(origin, pages) {
  const base = assertValidOrigin(origin, 'sitemap.xml');
  const list = Array.isArray(pages) ? pages : SITEMAP_PAGES;
  const urls = list
    .map((page) => page && page.path)
    .filter((p) => typeof p === 'string' && p.length > 0)
    .map((p) => '  <url>\n    <loc>' + escapeXml(base + p) + '</loc>\n  </url>');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
  ]
    .concat(urls)
    .concat(['</urlset>', ''])
    .join('\n');
}

/**
 * Register both routes.
 *
 * Called from server.js BEFORE the SPA fallback, so neither path can ever be
 * answered with index.html again.
 */
function registerSeoRoutes(app, options) {
  const opts = options || {};
  const origin = opts.origin;
  // Fail fast at boot rather than at the first crawl.
  assertValidOrigin(origin, 'SEO routes');

  app.get('/robots.txt', (req, res) => {
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(robotsTxt(origin));
  });

  app.get('/sitemap.xml', (req, res) => {
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(sitemapXml(origin));
  });
}

module.exports = {
  SITEMAP_PAGES,
  ROBOTS_DISALLOW,
  robotsTxt,
  sitemapXml,
  escapeXml,
  registerSeoRoutes
};
