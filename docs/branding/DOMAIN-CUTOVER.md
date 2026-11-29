# Domain cutover to kalderix.co

Status as measured on **2026-11-29** (this is the gate, not an opinion):

| Check | Result |
| --- | --- |
| `kalderix.co` A records | `34.216.117.25`, `54.149.79.189` (not a Render/Cloudflare address) |
| `www.kalderix.co` | does not resolve |
| `http://kalderix.co/` | **200**, page title `Parking Page` - a registrar parking page |
| `https://kalderix.co/` | connection timeout - **no working HTTPS/TLS** |

So the domain does **not** serve this application. Pointing customer links at it now
would send every visitor, referral link and password-reset link to a parked page, so
no absolute URL was switched. Everything below is the exact set that moves when the
domain is ready.

## What is already single-source (a cutover needs no code edit)

| Piece | Source of truth | How it flips |
| --- | --- | --- |
| Server absolute URLs (password reset, payment return/IPN, Payhip return, OAuth) | `BASE_URL` (server.js) | set `BASE_URL=https://kalderix.co` |
| CORS default in production | `BRAND.origin` (services/brand.js) | follows `PUBLIC_ORIGIN` / `BASE_URL` / `domain` |
| Support-bot answers (business registration, how-it-works, sign-up instruction) | `BRAND.origin` via `BRAND.url()` and the lookup-time rebase in services/telegram-i18n.js | same |
| Partner-group / channel posts (`OFFICIAL_LINKS`) | `BRAND.origin` via `BRAND.url()` | same |
| Tutorial renderer defaults, diagnostic scripts | `PUBLIC_ORIGIN` / `BASE_URL` where set | operator-side |

Resolution order in `services/brand.js`: `PUBLIC_ORIGIN` -> `BASE_URL` (only when it is
an absolute **https** URL, so a dev `http://localhost:8080` never leaks) ->
`https://<BRAND.domain>`. One value moves the bot, the posts, the CORS default and
`server.js`'s reset links (they read `BASE_URL`).

## What still has a hard-coded host (must be edited at cutover)

These are static files: they cannot read an environment variable, and canonical /
Open Graph URLs must be absolute.

| File | Lines | What |
| --- | --- | --- |
| `public/partners.html` | 10, 17 | `<link rel="canonical">`, `og:url` |
| `public/deposit-tutorials.html` | 9, 15 | canonical, `og:url` |
| `public/operating-license.html` | 12 | canonical |
| `public/terms-of-service.html` | 392, 393 | support link (`/?support=1`), "Website" link + label |
| `public/privacy-policy.html` | 301, 302 | support link, "Website" link + label |

`public/index.html` already uses a relative canonical (`/`), so it needs nothing.

Order of operations at cutover (each step is separately approved; none was performed):

1. DNS: point `kalderix.co` (and `www`) at the host; wait for propagation.
2. TLS: issue/verify the certificate; confirm `https://kalderix.co/` serves the app.
3. Host: map the custom domain (Render domain configuration - **not** changed here).
4. Env: set `BASE_URL=https://kalderix.co`, `PUBLIC_ORIGIN=https://kalderix.co`,
   add the new origins to `ALLOWED_ORIGINS`, and update provider URLs that are
   registered externally (`Q8QPAY_CALLBACK_URL`, Payhip return URL, Telegram webhook).
5. Code: update the nine static lines above, then run
   `node scripts/verify-rebrand.js --expect Kalderix` and the full test suite.
6. Keep `arbitrix.pro` serving (or 301-redirecting) until every external link,
   e-mail template and stored customer reference has been migrated. Nothing in the
   database stores the public origin.

## What must NOT be renamed

`arbitrix.ai` (transactional mail domain - changing it requires SPF/DKIM
re-verification), `noreply@arbitrix.ai`, the Telegram handles
(`@ArbitrixSupportBot`, `@ArbitrixAnnouncements`, `@AlexArbitrix`,
`@OliviaArbitrix`, `@Arbitrix_CSA1`), the legal entity `Arbitrix Trading` and its
KVK number `72923513`, the `arbitrix-knowledge.json` filename, the localStorage keys
(`jwt_token`, `arbi_*`) and every database object.

## Displayed website vs operational origin (2026-11-29)

The legal pages now name **kalderix.co** as Kalderix's website. That is a content
fact, not an endpoint, so it is deliberately decoupled from the origin the
application runs on:

| Surface | What it shows / points at | Why |
| --- | --- | --- |
| `public/privacy-policy.html`, `public/terms-of-service.html` - "Website:" line | text `kalderix.co` | what the customer should read; the brand's website |
| the same line's markup | plain text inside `<span class="legal-website">`, **no `href`** | a link would send the customer to a parking page today |
| both contact blocks - "Customer support:" | `https://arbitrix.pro/?support=1` | functional deep link; must work *today* |
| canonical / `og:url` on /partners, /deposit-tutorials, /operating-license | `https://arbitrix.pro/...` | metadata must describe where the page is actually served |
| support bot account-creation copy (`services/telegram-i18n.js`, 6 locales) | text `kalderix.co` | same display rule, no URL embedded |

Runtime configuration is untouched: `BRAND.domain` is still `arbitrix.pro`, so
`BRAND.origin` and every derived URL stay on the working host. `tests/legal_website_reference.test.js`
and `tests/branding_legal_audit.test.js` (tests 14, 15) enforce the split: the brand
domain may be *displayed* but never *linked* until it is the origin.

### Still hard-coded at cutover (in addition to the nine static lines above)

- `services/telegram-i18n.js` - the six `onboardCreateAccount` strings say
  `kalderix.co`; the functional links around them (`trustLinks`, `platformLink`,
  `trustVerify`) are already origin-driven and flip with `PUBLIC_ORIGIN`.
- `services/support/arbitrix-knowledge.json` - two answers embed absolute links
  (`https://arbitrix.pro/privacy-policy.html` and
  `https://arbitrix.pro/business-registration`). They are data, not code, so they do
  not follow `BRAND.origin`; update them when the domain is live.
- The "Website:" line becomes a hyperlink only after `https://kalderix.co` serves the
  application with valid TLS.
