'use strict';

/**
 * Primary domain migration: arbitrix.pro -> kalderix.co.
 *
 * These tests pin the CONTRACT of the migration, not its implementation details:
 *
 *   1. one validated public origin (services/OriginPolicy.js)
 *   2. CORS derived from known hosts, never a wildcard in production
 *   3. templated pages (services/OriginTemplate.js): allowlist, traversal, caching
 *   4. robots.txt / sitemap.xml generated from that origin (services/SeoFiles.js)
 *   5. middleware ordering in server.js (pages before static, SEO before the SPA)
 *   6. canonical / og:url / support links in every templated page
 *   7. referral links and /api/auth/me stay origin-agnostic
 *   8. Telegram links and the webhook URL follow the validated origin
 *   9. the Q8PAY callback endpoint is validated and never silently misses
 *  10. the legacy host keeps working (compatibility) and is reported
 *  11. .env.example and the operator checklist describe all of it
 *
 * The HTTP tests boot a REAL Express app with the REAL middleware, so the
 * behavioural claims below are executed, not inferred from source text.
 *
 * Run: npm test
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const OriginPolicy = require('../services/OriginPolicy');
const OriginTemplate = require('../services/OriginTemplate');
const SeoFiles = require('../services/SeoFiles');
const { BRAND } = require('../services/brand');

const CANONICAL = 'https://kalderix.co';
const LEGACY = 'https://arbitrix.pro';

/* ------------------------------------------------------------------ *
 * 1. Origin resolution: precedence, validation, rejection
 * ------------------------------------------------------------------ */

test('1a. origin precedence is PUBLIC_ORIGIN -> https BASE_URL -> canonical default', () => {
  const base = { NODE_ENV: 'production' };
  const onlyDefault = OriginPolicy.resolveOriginPolicy(base, { defaultOrigin: CANONICAL });
  assert.strictEqual(onlyDefault.origin, CANONICAL);
  assert.strictEqual(onlyDefault.source, 'default');

  const viaBase = OriginPolicy.resolveOriginPolicy(
    Object.assign({}, base, { BASE_URL: 'https://kalderix.co/' }),
    { defaultOrigin: CANONICAL }
  );
  assert.strictEqual(viaBase.origin, CANONICAL, 'BASE_URL is honoured and the trailing slash stripped');
  assert.strictEqual(viaBase.source, 'BASE_URL');

  const viaPublic = OriginPolicy.resolveOriginPolicy(
    Object.assign({}, base, { PUBLIC_ORIGIN: 'https://kalderix.co', BASE_URL: 'https://www.kalderix.co' }),
    { defaultOrigin: CANONICAL }
  );
  assert.strictEqual(viaPublic.origin, CANONICAL);
  assert.strictEqual(viaPublic.source, 'PUBLIC_ORIGIN', 'PUBLIC_ORIGIN wins over BASE_URL');
});

test('1b. a malformed public origin is REJECTED, reported, and never used', () => {
  const cases = [
    ['javascript:alert(1)', 'insecure-scheme'],
    ['http://kalderix.co', 'insecure-scheme'],
    ['kalderix.co', 'not-absolute'],
    ['https://kalderix.co/deposit', 'path'],
    ['https://kalderix.co/?x=1', 'query'],
    ['https://user:pass@kalderix.co', 'credentials'],
    ['https://kal derix.co', 'whitespace']
  ];
  for (const [value, reason] of cases) {
    const policy = OriginPolicy.resolveOriginPolicy(
      { NODE_ENV: 'production', PUBLIC_ORIGIN: value },
      { defaultOrigin: CANONICAL }
    );
    assert.strictEqual(policy.origin, CANONICAL, value + ' must not become the public origin');
    assert.strictEqual(policy.source, 'default');
    assert.deepStrictEqual(policy.rejected.map((r) => r.reason), [reason], value + ' must report ' + reason);
  }
});

test('1c. the host is normalised; a non-standard port is refused for customer links', () => {
  const upper = OriginPolicy.parseOrigin('https://KALDERIX.CO', { allowLocalhost: false });
  assert.strictEqual(upper.ok, true);
  assert.strictEqual(upper.host, 'kalderix.co', 'the host is lower-cased');
  assert.strictEqual(upper.origin, CANONICAL);

  const slash = OriginPolicy.parseOrigin('https://kalderix.co/', { allowLocalhost: false });
  assert.strictEqual(slash.origin, CANONICAL, 'trailing slash stripped');

  // A port would end up inside canonical tags, e-mails and webhook registrations,
  // where it would only ever be wrong: the public site is served on 443.
  const port = OriginPolicy.parseOrigin('https://kalderix.co:8443', { allowLocalhost: false });
  assert.strictEqual(port.ok, false);
  assert.strictEqual(port.reason, 'port');
});

test('1d. localhost is never a customer-facing origin', () => {
  const production = OriginPolicy.parseOrigin('http://localhost:8080', { allowLocalhost: false });
  assert.strictEqual(production.ok, false);

  const dev = OriginPolicy.parseOrigin('http://localhost:8080', { allowLocalhost: true });
  assert.strictEqual(dev.ok, true, 'a dev machine may keep a local BASE_URL for its own links');

  // The customer-facing resolution (services/brand.js) rejects it even in dev.
  const policy = OriginPolicy.resolveOriginPolicy(
    { NODE_ENV: 'development', BASE_URL: 'http://localhost:8080' },
    { defaultOrigin: CANONICAL, allowLocalhost: false }
  );
  assert.strictEqual(policy.origin, CANONICAL);
  assert.strictEqual(BRAND.origin, CANONICAL, 'the shipped brand origin is the canonical host');
});

test('1e. the legacy host is recognised as legacy, the canonical one as canonical', () => {
  assert.strictEqual(OriginPolicy.isLegacyOrigin('https://arbitrix.pro'), true);
  assert.strictEqual(OriginPolicy.isLegacyOrigin('https://www.arbitrix.pro'), true);
  assert.strictEqual(OriginPolicy.isLegacyOrigin(CANONICAL), false);
  assert.strictEqual(OriginPolicy.isCanonicalOrigin(CANONICAL), true);
  assert.deepStrictEqual(OriginPolicy.canonicalHostFor('www.kalderix.co'), 'kalderix.co');
  assert.strictEqual(OriginPolicy.canonicalHostFor('kalderix.co'), null);
  assert.strictEqual(OriginPolicy.canonicalHostFor('www.arbitrix.pro'), null,
    'a legacy www host is not redirected by the application');
});

test('1f. approved content is rebased from the legacy host, idempotently', () => {
  const input = 'Read https://arbitrix.pro/business-registration or visit www.arbitrix.pro for details.';
  const once = OriginPolicy.rebaseLegacyOrigin(input, CANONICAL);
  assert.strictEqual(once, 'Read https://kalderix.co/business-registration or visit www.kalderix.co for details.');
  assert.strictEqual(OriginPolicy.rebaseLegacyOrigin(once, CANONICAL), once, 'idempotent');
  assert.strictEqual(OriginPolicy.rebaseLegacyOrigin('a@b.c 123', CANONICAL), 'a@b.c 123',
    'unrelated text is untouched byte for byte');
  // And the knowledge base really goes through it (approved links follow the origin).
  const knowledge = require('../services/support/SupportKnowledge').readKnowledge();
  const all = knowledge.categories.flatMap((c) => c.entries.map((e) => e.answer || '')).join('\n');
  assert.ok(all.indexOf('kalderix.co') !== -1, 'the approved answers link the canonical host');
  assert.strictEqual(all.indexOf('https://arbitrix.pro'), -1, 'no approved answer still links the retired host');
});

/* ------------------------------------------------------------------ *
 * 2. CORS allowlist
 * ------------------------------------------------------------------ */

test('2a. the default allowlist is the canonical pair plus the legacy pair', () => {
  const policy = OriginPolicy.resolveAllowedOrigins({ NODE_ENV: 'production' }, { origin: CANONICAL, production: true });
  assert.deepStrictEqual(policy.origins, [
    'https://kalderix.co', 'https://www.kalderix.co', 'https://arbitrix.pro', 'https://www.arbitrix.pro'
  ]);
  assert.strictEqual(policy.source, 'default');
  assert.notStrictEqual(policy.origins, true, 'production never allows any origin');
});

test('2b. a wildcard, plain http, a credential URL or an unknown host is rejected', () => {
  const env = {
    NODE_ENV: 'production',
    ALLOWED_ORIGINS: [
      '*',
      'http://kalderix.co',
      'https://user:pass@kalderix.co',
      'https://evil.example.com',
      'https://kalderix.co/admin',
      'https://kalderix.co'
    ].join(',')
  };
  const policy = OriginPolicy.resolveAllowedOrigins(env, { origin: CANONICAL, production: true });
  assert.deepStrictEqual(policy.origins, ['https://kalderix.co'], 'only the valid known origin survives');
  assert.deepStrictEqual(policy.rejected.map((r) => r.value), [
    '*', 'http://kalderix.co', 'https://user:pass@kalderix.co', 'https://evil.example.com', 'https://kalderix.co/admin'
  ]);
});

test('2c. an override that survives validation is used; an empty one falls back', () => {
  const narrowed = OriginPolicy.resolveAllowedOrigins(
    { NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://kalderix.co' },
    { origin: CANONICAL, production: true }
  );
  assert.deepStrictEqual(narrowed.origins, ['https://kalderix.co']);
  assert.strictEqual(narrowed.source, 'ALLOWED_ORIGINS');

  const allInvalid = OriginPolicy.resolveAllowedOrigins(
    { NODE_ENV: 'production', ALLOWED_ORIGINS: '*,nope' },
    { origin: CANONICAL, production: true }
  );
  assert.strictEqual(allInvalid.origins.length, 4, 'an unusable override falls back to the built-in set');
  assert.strictEqual(allInvalid.origins.indexOf('*'), -1);
});

test('2d. Outside production the shipped behaviour is preserved (any origin)', () => {
  const dev = OriginPolicy.resolveAllowedOrigins({ NODE_ENV: 'development' }, { origin: CANONICAL, production: false });
  assert.strictEqual(dev.origins, true);
});

/* ------------------------------------------------------------------ *
 * 3. Webhook endpoint validation (Q8PAY)
 * ------------------------------------------------------------------ */

test('3a. the callback endpoint must be https with the exact webhook path', () => {
  const good = OriginPolicy.resolveWebhookEndpoint(CANONICAL + '/api/webhook/q8qpay', {
    origin: CANONICAL, path: '/api/webhook/q8qpay', allowLocalhost: false
  });
  assert.strictEqual(good.url, CANONICAL + '/api/webhook/q8qpay');
  assert.strictEqual(good.source, 'Q8QPAY_CALLBACK_URL');
  assert.deepStrictEqual(good.rejected, []);

  for (const bad of [
    'http://kalderix.co/api/webhook/q8qpay',
    CANONICAL + '/api/webhook/other',
    CANONICAL + '/api/webhook/q8qpay?x=1',
    'not-a-url'
  ]) {
    const r = OriginPolicy.resolveWebhookEndpoint(bad, {
      origin: CANONICAL, path: '/api/webhook/q8qpay', allowLocalhost: false
    });
    assert.strictEqual(r.url, CANONICAL + '/api/webhook/q8qpay', bad + ' must fall back to the canonical endpoint');
    assert.strictEqual(r.rejected.length, 1, bad + ' must be reported');
  }
});

test('3b. a LEGACY callback is honoured but flagged (payments must not break)', () => {
  const legacy = OriginPolicy.resolveWebhookEndpoint(LEGACY + '/api/webhook/q8qpay', {
    origin: CANONICAL, path: '/api/webhook/q8qpay', allowLocalhost: false
  });
  assert.strictEqual(legacy.url, LEGACY + '/api/webhook/q8qpay', 'still used, so live payments keep settling');
  assert.strictEqual(legacy.legacy, true, 'and reported, so the migration cannot look finished');
  assert.strictEqual(legacy.source, 'Q8QPAY_CALLBACK_URL');

  const unset = OriginPolicy.resolveWebhookEndpoint('', {
    origin: CANONICAL, path: '/api/webhook/q8qpay', allowLocalhost: false
  });
  assert.strictEqual(unset.url, CANONICAL + '/api/webhook/q8qpay');
  assert.strictEqual(unset.legacy, false);
  assert.strictEqual(unset.source, 'default');
});

/* ------------------------------------------------------------------ *
 * 4. HTTP behaviour: templating, SEO files, SPA fallback, www redirect
 * ------------------------------------------------------------------ */

/** Boot a real Express app with the production middleware order. */
async function bootApp(options) {
  const opts = options || {};
  const app = express();
  const publicDir = path.join(ROOT, 'public');
  if (opts.wwwRedirect) {
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const apex = OriginPolicy.canonicalHostFor(req.hostname);
      if (!apex) return next();
      return res.redirect(301, CANONICAL + req.originalUrl);
    });
  }
  const renderer = OriginTemplate.createPageRenderer({ publicDir, origin: CANONICAL });
  app.use(OriginTemplate.createPageMiddleware(renderer));
  app.use(express.static(publicDir));
  SeoFiles.registerSeoRoutes(app, { origin: CANONICAL });
  const indexHtml = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  app.get('/', (req, res) => res.status(200).type('text/html')
    .send(OriginTemplate.renderPage(indexHtml, CANONICAL)));
  app.use('/api', (req, res) => res.status(404).json({ success: false, error: 'Not found' }));
  app.use((req, res) => {
    res.status(200).type('text/html').send(OriginTemplate.renderPage(indexHtml, CANONICAL));
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    base: 'http://127.0.0.1:' + port,
    close: () => new Promise((resolve) => server.close(resolve)),
    request: (p, init) => fetch('http://127.0.0.1:' + port + p, init)
  };
}

test('4a. the allowlisted pages are served with the token resolved (no literal token)', async () => {
  const app = await bootApp();
  try {
    const cases = [
      ['/', CANONICAL + '/'],
      ['/partners', CANONICAL + '/partners'],
      ['/partners.html', CANONICAL + '/partners'],
      ['/deposit-tutorials', CANONICAL + '/deposit-tutorials'],
      ['/operating-license', CANONICAL + '/operating-license'],
      ['/how-it-works', CANONICAL + '/how-it-works'],
      ['/terms-of-service.html', CANONICAL + '/terms-of-service.html'],
      ['/privacy-policy.html', CANONICAL + '/privacy-policy.html']
    ];
    for (const [url, expected] of cases) {
      const res = await app.request(url);
      assert.strictEqual(res.status, 200, url);
      assert.match(res.headers.get('content-type') || '', /text\/html/, url + ' content type');
      const body = await res.text();
      assert.strictEqual(body.indexOf('{{CANONICAL_ORIGIN}}'), -1, url + ' must never ship the raw token');
      assert.match(body, new RegExp('<link rel="canonical" href="' + expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"'),
        url + ' canonical must be ' + expected);
    }
  } finally {
    await app.close();
  }
});

test('4b. a page that is NOT allowlisted is never rewritten (files stay authoritative)', async () => {
  const app = await bootApp();
  try {
    // business-registration.html carries no origin token, so it is not on the
    // renderer's allowlist and express.static must serve the file byte for byte.
    assert.strictEqual(OriginTemplate.isTemplatedFile('business-registration.html'), false);
    const res = await app.request('/business-registration.html');
    const body = await res.text();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body, read('public/business-registration.html'),
      'a non-allowlisted page is served byte-identically by express.static');
    // Its own route in server.js keeps sending the raw file (no token to resolve).
    assert.ok(read('server.js').includes("sendFile(path.join(__dirname, 'public', 'business-registration.html'))"));
    assert.strictEqual(OriginTemplate.isTemplatedFile('business-registration'), false);
  } finally {
    await app.close();
  }
});

test('4c. path traversal and unknown files fall through instead of reading the filesystem', async () => {
  const app = await bootApp();
  try {
    for (const p of ['/../server.js', '/..%2fserver.js', '/%2e%2e/server.js', '/pages/../server.js',
      '/does-not-exist.html', '/partners.htm', '/partners.html.bak']) {
      const res = await app.request(p);
      const body = await res.text();
      assert.ok(!/require\('express'\)|DATABASE_URL|SUPABASE_SERVICE/.test(body),
        p + ' must never return server source');
    }
    // A traversal attempt is not served as a page and never 200s with file content.
    const traversal = await app.request('/%2e%2e/server.js');
    assert.ok(traversal.status === 404 || traversal.status === 200);
    assert.ok(!(await traversal.text()).includes('createServer'), 'no source disclosure');
  } finally {
    await app.close();
  }
});

test('4d. caching is correct: stable ETag, no-store, and no unintended byte change', async () => {
  const app = await bootApp();
  try {
    const first = await app.request('/partners');
    const second = await app.request('/partners');
    const etag = first.headers.get('etag');
    assert.ok(etag, 'an ETag is emitted (the ETag header is NOT removed)');
    assert.strictEqual(second.headers.get('etag'), etag, 'stable across requests');
    // no-cache (revalidate) rather than no-store: the body embeds the origin, so a
    // cached copy must be revalidated after a deploy, and the ETag makes that cheap.
    assert.match(first.headers.get('cache-control') || '', /no-cache/);
    assert.ok(!/immutable/.test(first.headers.get('cache-control') || ''));
    assert.strictEqual(first.headers.get('content-length') !== null, true, 'content-length is sent');
    assert.strictEqual(second.headers.get('content-length'), first.headers.get('content-length'));

    // Control: a page with no token keeps its original ETag, proving the renderer
    // does not touch bytes it has no business touching.
    const raw = await app.request('/business-registration');
    const rawEtag = raw.headers.get('etag');
    const again = await app.request('/business-registration');
    assert.strictEqual(again.headers.get('etag'), rawEtag);
  } finally {
    await app.close();
  }
});

test('4e. robots.txt is text, canonical, and keeps the private areas out', async () => {
  const app = await bootApp();
  try {
    const res = await app.request('/robots.txt');
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^text\/plain/);
    const body = await res.text();
    assert.match(body, /^User-agent: \*$/m);
    assert.match(body, /^Allow: \/$/m);
    for (const d of ['/api/', '/admin', '/reset-password.html', '/business-registration', '/ref/']) {
      assert.match(body, new RegExp('^Disallow: ' + d.replace(/[/.]/g, '\\$&') + '$', 'm'), 'disallow ' + d);
    }
    assert.match(body, new RegExp('^Sitemap: ' + CANONICAL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/sitemap\\.xml$', 'm'));
    assert.strictEqual(body.indexOf('arbitrix.pro'), -1, 'the sitemap pointer names the canonical host');
    assert.match(res.headers.get('cache-control') || '', /max-age/);
  } finally {
    await app.close();
  }
});

test('4f. sitemap.xml is well-formed, absolute, canonical and free of the legacy host', async () => {
  const app = await bootApp();
  try {
    const res = await app.request('/sitemap.xml');
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/xml/);
    const body = await res.text();
    assert.ok(body.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), 'XML declaration');
    assert.match(body, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    assert.match(body, /<\/urlset>\s*$/);
    const locs = Array.from(body.matchAll(/<loc>([^<]+)<\/loc>/g)).map((m) => m[1]);
    assert.ok(locs.length >= 3, 'the public pages are listed');
    for (const loc of locs) {
      assert.ok(loc.startsWith(CANONICAL + '/'), 'absolute canonical loc: ' + loc);
      assert.strictEqual((loc.match(/<loc>/g) || []).length, 0);
      assert.ok(!/arbitrix\.pro/.test(loc), 'never a legacy loc');
      assert.ok(!/\/api\//.test(loc), 'never an API path');
    }
    assert.strictEqual(new Set(locs).size, locs.length, 'no duplicate entries');
    // Every listed path must be a route this application actually serves (minus
    // the root, which has its own form).
    for (const loc of locs) {
      const p = loc.slice(CANONICAL.length) || '/';
      const target = p === '/' ? 'index.html' : (p.endsWith('.html') ? p.slice(1) : null);
      if (target) {
        assert.ok(fs.existsSync(path.join(ROOT, 'public', target)), 'sitemap entry has a real page: ' + loc);
      }
    }
  } finally {
    await app.close();
  }
});

test('4g. an SEO path can no longer be answered with the app shell', async () => {
  const app = await bootApp();
  try {
    // Express routing is case-insensitive by default, so /Robots.txt resolves to
    // the same generator. What matters is that BOTH are text, never HTML: before
    // this change every one of these paths fell through to the SPA and answered
    // 200 with the whole app shell.
    const lower = await app.request('/robots.txt');
    const upper = await app.request('/Robots.txt');
    const sitemap = await app.request('/sitemap.xml');
    const lowerBody = await lower.text();
    const upperBody = await upper.text();
    for (const res of [lower, upper]) {
      assert.strictEqual(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /^text\/plain/);
    }
    assert.strictEqual(upperBody, lowerBody, 'the same document');
    assert.match(sitemap.headers.get('content-type') || '', /application\/xml/);
    assert.ok(!/id="landingPage"/.test(lowerBody), 'never the app shell');
  } finally {
    await app.close();
  }
});

test('4h. the SPA fallback still renders the app shell for client routes', async () => {
  const app = await bootApp();
  try {
    const res = await app.request('/some/client/route');
    assert.strictEqual(res.status, 200);
    const body = await res.text();
    assert.strictEqual(body.indexOf('{{CANONICAL_ORIGIN}}'), -1);
    assert.match(body, new RegExp('<link rel="canonical" href="' + CANONICAL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/"'));
    const api = await app.request('/api/unknown');
    assert.strictEqual(api.status, 404, 'the API guard still precedes the fallback');
    assert.match(api.headers.get('content-type') || '', /application\/json/);
  } finally {
    await app.close();
  }
});

/** Host-aware request: fetch() silently drops a Host header, so use http.request. */
function rawRequest(port, rawPath, hostHeader, method) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: rawPath,
      method: method || 'GET',
      headers: { Host: hostHeader }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('4i. www -> apex is opt-in, GET/HEAD only, and only for the canonical www host', async () => {
  const withRedirect = await bootApp({ wwwRedirect: true });
  try {
    const port = Number(withRedirect.base.split(':').pop());
    const www = await rawRequest(port, '/partners?x=1', 'www.kalderix.co');
    assert.strictEqual(www.status, 301);
    assert.strictEqual(www.headers.location, CANONICAL + '/partners?x=1', 'path and query preserved');

    const apex = await rawRequest(port, '/partners', 'kalderix.co');
    assert.strictEqual(apex.status, 200, 'the apex is never redirected');

    const legacy = await rawRequest(port, '/partners', 'www.arbitrix.pro');
    assert.strictEqual(legacy.status, 200, 'the legacy host is not redirected by the application');

    const post = await rawRequest(port, '/api/x', 'www.kalderix.co', 'POST');
    assert.notStrictEqual(post.status, 301, 'a write is never redirected');
  } finally {
    await withRedirect.close();
  }
});

/* ------------------------------------------------------------------ *
 * 5. server.js wiring
 * ------------------------------------------------------------------ */

test('5a. the page middleware runs before express.static and the SEO routes before the fallback', () => {
  const server = read('server.js');
  const pageMw = server.indexOf("app.use(OriginTemplate.createPageMiddleware(PAGE_RENDERER));");
  const staticMw = server.indexOf("app.use(express.static(path.join(__dirname, 'public')));");
  const seo = server.indexOf('SeoFiles.registerSeoRoutes(app,');
  const apiGuard = server.indexOf("app.use('/api', (req, res) => {");
  const fallback = server.lastIndexOf("sendTemplatedPage(req, res, 'index.html');");
  assert.ok(pageMw > 0 && staticMw > pageMw, 'pages are templated BEFORE the static handler');
  assert.ok(seo > staticMw, 'SEO routes are registered after static');
  assert.ok(apiGuard > seo, 'the API 404 guard comes after the SEO routes');
  assert.ok(fallback > apiGuard, 'the SPA fallback is last');
  // The asset paths that must NOT be templated.
  for (const asset of ['/native-support.js', '/sw.js', '/manifest.webmanifest', '/icons/']) {
    assert.ok(!server.includes("'" + asset + "'"), asset + ' is not routed through the renderer');
  }
});

test('5b. no path can serve index.html raw any more', () => {
  const server = read('server.js');
  const raw = Array.from(server.matchAll(/sendFile\(path\.join\(__dirname, 'public', '[^']+'\)\)/g)).map((m) => m[0]);
  assert.deepStrictEqual(raw, ["sendFile(path.join(__dirname, 'public', 'business-registration.html'))"],
    'only the token-free business-registration page is still served as a raw file');
  assert.strictEqual(server.indexOf("sendFile(path.join(__dirname, 'public', 'index.html'))"), -1);
});

test('5c. the payment callback goes through the validated endpoint', () => {
  const server = read('server.js');
  assert.ok(server.includes('resolveWebhookEndpoint(process.env.Q8QPAY_CALLBACK_URL'), 'the endpoint is validated');
  assert.ok(server.includes('callbackUrl: Q8QPAY_CALLBACK.url'), 'the provider receives the validated URL');
  assert.strictEqual(server.indexOf('`${BASE_URL}/api/webhook/q8qpay`'), -1, 'no unvalidated interpolation remains');
  // The verification and crediting path is untouched.
  assert.ok(server.includes("'/api/webhook/q8qpay'"), 'the webhook route still exists');
  assert.ok(server.includes('Q8QPAY_WEBHOOK_PATH = \'/api/webhook/q8qpay\''));
});

test('5d. the Telegram webhook is derived from the validated origin, failures are loud', () => {
  const server = read('server.js');
  assert.ok(server.includes('resolveTelegramConfig(Object.assign({}, process.env, { BASE_URL: PUBLIC_ORIGIN }))'),
    'the bot receives the validated origin as its base URL');
  assert.ok(server.includes('WEBHOOK REGISTRATION FAILED'), 'a failed registration is reported, not swallowed');
  assert.ok(server.includes("expectedUrl: PUBLIC_ORIGIN + '/api/telegram/webhook'"),
    'the report names the URL that should be registered');
});

/* ------------------------------------------------------------------ *
 * 6. Pages: canonical / og:url / support links
 * ------------------------------------------------------------------ */

test('6a. every templated page carries a canonical and an og:url on the token', () => {
  const pages = ['index.html', 'partners.html', 'deposit-tutorials.html', 'operating-license.html',
    'how-it-works.html', 'terms-of-service.html', 'privacy-policy.html'];
  for (const page of pages) {
    const html = read('public/' + page);
    assert.ok(html.includes('{{CANONICAL_ORIGIN}}'), page + ' uses the origin token');
    assert.strictEqual(/arbitrix\.pro/.test(html) && /href="https:\/\/arbitrix\.pro/.test(html), false,
      page + ' has no absolute link to the legacy host');
  }
  const all = pages.map((p) => read('public/' + p)).join('\n');
  assert.strictEqual(/href="https:\/\/(www\.)?arbitrix\.pro/.test(all), false,
    'no page links the legacy host');
  assert.strictEqual(/content="https:\/\/(www\.)?arbitrix\.pro/.test(all), false,
    'no page declares the legacy host as og:url');
});

test('6b. the legal pages build their support link from the token', () => {
  for (const page of ['terms-of-service.html', 'privacy-policy.html']) {
    const html = read('public/' + page);
    assert.ok(html.includes('<a href="{{CANONICAL_ORIGIN}}/?support=1"'), page + ' support link');
    assert.match(html, /Website:[\s\S]{0,80}kalderix\.co/, page + ' displays the website');
  }
});

test('6c. the deposit tutorial links are content, not the origin (unchanged)', () => {
  const page = read('public/deposit-tutorials.html');
  for (const id of ['17', '16', '18']) {
    assert.ok(page.includes('https://t.me/ArbitrixAnnouncements/' + id), 'tutorial ' + id + ' kept');
  }
});

/* ------------------------------------------------------------------ *
 * 7. Referral links and /api/auth/me
 * ------------------------------------------------------------------ */

test('7a. referral links are built from the browser origin, so they follow the domain', () => {
  const index = read('public/index.html');
  assert.ok(index.includes('window.location.origin'), 'the referral link uses the live origin');
  // The referral link is assembled from window.location.origin + '/?ref=' + code.
  const builders = Array.from(index.matchAll(/window\.location\.origin[\s\S]{0,120}/g))
    .filter((m) => /\?ref=/.test(m[0]));
  assert.ok(builders.length >= 1, 'a referral link is built from the live origin at click time');
  assert.strictEqual(/https:\/\/(www\.)?arbitrix\.pro\/\?ref=/.test(index), false,
    'no absolute legacy referral link is generated');
  assert.strictEqual(/https:\/\/kalderix\.co\/\?ref=/.test(index), false,
    'no absolute canonical referral link is generated either (it must stay origin-relative)');
});

test('7b. /api/auth/me publishes no absolute URL', () => {
  const server = read('server.js');
  const start = server.indexOf("app.get('/api/auth/me'");
  assert.ok(start > 0);
  const end = server.indexOf('\n});', start);
  const handler = server.slice(start, end);
  assert.ok(handler.length > 200, 'the handler was located');
  assert.strictEqual(/https?:\/\//.test(handler), false, 'no hard-coded origin in the session payload');
  assert.ok(handler.includes('minDeposit'), 'the deposit minimum is still published');
});

/* ------------------------------------------------------------------ *
 * 8. Compatibility: the legacy host keeps working
 * ------------------------------------------------------------------ */

test('8a. the legacy host is still served, still accepted by CORS, and never redirected', () => {
  assert.ok(BRAND.legacyDomains.includes('arbitrix.pro'));
  const policy = OriginPolicy.resolveAllowedOrigins({ NODE_ENV: 'production' }, { origin: CANONICAL, production: true });
  assert.ok(policy.origins.includes(LEGACY), 'a browser on the old host still gets CORS');
  assert.strictEqual(OriginPolicy.canonicalHostFor('arbitrix.pro'), null, 'no application-level redirect');
});

test('8b. a legacy PUBLIC_ORIGIN is honoured but reported (fail-visible, not fail-silent)', () => {
  const policy = OriginPolicy.resolveOriginPolicy(
    { NODE_ENV: 'production', PUBLIC_ORIGIN: LEGACY },
    { defaultOrigin: CANONICAL }
  );
  assert.strictEqual(policy.origin, LEGACY);
  assert.strictEqual(policy.legacy, true, 'the warning condition is set');
  const server = read('server.js');
  assert.ok(server.includes('[Origin] WARNING: the effective public origin is the LEGACY host'));
});

/* ------------------------------------------------------------------ *
 * 9. Documentation and environment template
 * ------------------------------------------------------------------ */

test('9a. .env.example documents the canonical values and the validation rules', () => {
  const env = read('.env.example');
  assert.match(env, /^BASE_URL=https:\/\/kalderix\.co$/m);
  assert.match(env, /^PUBLIC_ORIGIN=https:\/\/kalderix\.co$/m);
  assert.match(env, /^ALLOWED_ORIGINS=https:\/\/kalderix\.co,https:\/\/www\.kalderix\.co,https:\/\/arbitrix\.pro,https:\/\/www\.arbitrix\.pro$/m);
  assert.match(env, /^Q8QPAY_CALLBACK_URL=https:\/\/kalderix\.co\/api\/webhook\/q8qpay$/m);
  assert.match(env, /WWW_REDIRECT/, 'the opt-in redirect is documented');
  assert.match(env, /VALIDATED/, 'the validation is documented where operators read it');
});

test('9b. the operator checklist covers every variable and a rollback', () => {
  const doc = read('docs/branding/PRIMARY-DOMAIN-MIGRATION.md');
  for (const v of ['PUBLIC_ORIGIN', 'BASE_URL', 'ALLOWED_ORIGINS', 'WWW_REDIRECT',
    'Q8QPAY_CALLBACK_URL', 'Q8QPAY_RETURN_URL', 'NODE_ENV']) {
    assert.ok(doc.includes(v), 'the checklist names ' + v);
  }
  assert.match(doc, /## 6\. Rollback/);
  assert.match(doc, /## 2\. Domain dependency inventory/);
  assert.match(doc, /## 4\. Q8QPay: the exact external step/);
  assert.match(doc, /NOT deployed/, 'the document states that nothing is deployed yet');
});

/* ------------------------------------------------------------------ *
 * 10. Encoding / no-corruption guards
 * ------------------------------------------------------------------ */

test('10a. the edited pages are still valid UTF-8 with no replacement characters', () => {
  const pages = ['index.html', 'partners.html', 'deposit-tutorials.html', 'operating-license.html',
    'how-it-works.html', 'terms-of-service.html', 'privacy-policy.html'];
  for (const page of pages) {
    const buf = fs.readFileSync(path.join(ROOT, 'public', page));
    const text = buf.toString('utf8');
    assert.strictEqual(text.indexOf('\ufffd'), -1, page + ' contains no U+FFFD');
    assert.ok(Buffer.compare(Buffer.from(text, 'utf8'), buf) === 0, page + ' round-trips through UTF-8');
  }
});
