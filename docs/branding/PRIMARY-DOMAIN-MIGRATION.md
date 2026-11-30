# Primary domain migration: arbitrix.pro -> kalderix.co

Status: **code prepared, NOT deployed.** Nothing in this document has been applied
to Render, DNS, Q8QPay, Telegram, Payhip or any database. It is the operator
checklist for the controlled migration.

## 1. What the code now does

| Concern | Before | After |
| --- | --- | --- |
| Public origin | `PUBLIC_ORIGIN` adopted verbatim (unvalidated) -> `https` `BASE_URL` -> `https://arbitrix.pro` | `services/OriginPolicy.js`: `PUBLIC_ORIGIN` -> `BASE_URL` -> `https://kalderix.co`, each value **validated**; malformed values rejected and reported |
| CORS | `ALLOWED_ORIGINS` or `[BRAND.origin]`; `true` (any origin) in dev | `ALLOWED_ORIGINS` **validated entry by entry** against the hosts this app serves; never `*` in production; unknown origins rejected. The built-in set **always** contains the canonical pair, and a resolved list that omits the origin this deployment serves is **warned about** at boot |
| Templated page serving | `res.sendFile` per route; any spelling of the path returned the raw file | one allowlisted middleware that **decodes and normalises** the request path first, so `/%69ndex.html`, `/index%2Ehtml`, `/partners/../index.html` and `/partners%2f..%2findex.html` are rendered like the canonical route - no path can serve HTML containing a literal `{{CANONICAL_ORIGIN}}` |
| `BASE_URL` | `process.env.BASE_URL \|\| 'http://localhost:8080'` even in production | validated; in production falls back to the public origin, never localhost |
| Payment callback | `Q8QPAY_CALLBACK_URL \|\| ${BASE_URL}/api/webhook/q8qpay` | validated endpoint (`https`, exact path); wrong path -> canonical default; legacy host honoured + **warned** |
| `robots.txt` / `sitemap.xml` | fell through to the SPA shell (200 + HTML) | generated from the canonical origin with the right content types |
| Canonical / `og:url` | hard-coded `https://arbitrix.pro/...` in 5 pages; 4 pages had none | one `{{CANONICAL_ORIGIN}}` token in the allowlisted pages, resolved at serve time |
| Legal support links | `https://arbitrix.pro/?support=1` | follows the canonical origin |
| Telegram webhook | derived from raw `BASE_URL` | derived from the **validated** origin; any registration failure is logged loudly |
| `www` -> apex | none | opt-in `WWW_REDIRECT=true` (the host is expected to do it) |
| `arbitrix.pro` | the only host | **legacy compatibility host**, still served, still CORS-accepted, no redirect |

## 2. Domain dependency inventory

### 2a. Must migrate (customer-facing links the code generates)

| Surface | Source of truth | How it moves |
| --- | --- | --- |
| Password-reset links | `BASE_URL` (server.js) | validated origin |
| Payment return / IPN / post-payment redirects | `BASE_URL` | validated origin |
| Q8QPay per-invoice callback | `resolveWebhookEndpoint()` | canonical `/api/webhook/q8qpay` |
| Canonical + `og:url` + legal support links | `{{CANONICAL_ORIGIN}}` token | rendered per request |
| `robots.txt` `Sitemap:` line, `sitemap.xml` `<loc>` | `SeoFiles` | canonical origin |
| Support-bot answers (6 locales, 24 strings) | `rebaseOrigin()` -> `BRAND.origin` | automatic |
| Partner-group / channel post links | `BRAND.url()` | automatic |
| Telegram webhook URL | validated origin | automatic on boot |
| Referral links (`/ref/<code>` -> `/?ref=`) | **relative**, click-time `window.location.origin` | automatic (no change needed) |
| PWA `id`/`start_url`/`scope`, service worker | **origin-relative** (`/`) | automatic (no change needed) |
| Legal "Website:" text | static `kalderix.co` | already correct |

### 2b. Must remain temporarily for compatibility

| Surface | Why |
| --- | --- |
`arbitrix.pro`, `www.arbitrix.pro` | already-sent e-mail and Telegram links, referral links, installed PWAs, bookmarks. Served by the same deployment; accepted as CORS origins. |
| `services/telegram-i18n.js` literals `https://arbitrix.pro/...` | kept byte-identical **on purpose**; rebased at lookup time, so they follow the origin without editing 24 approved translations. |
| `services/support/arbitrix-knowledge.json` links | data, not code: they do not follow `BRAND.origin`. Update when the old host is retired (see §5). |

### 2c. Provider / internal URLs that must NOT change

`arbitrix.ai` (mail domain, SPF/DKIM), `noreply@arbitrix.ai`, the Telegram bot
handles (`@ArbitrixSupportBot`, `@ArbitrixAnnouncements`, `@AlexArbitrix`,
`@OliviaArbitrix`, `@Arbitrix_CSA1`), `arbitrix-knowledge.json` (filename),
localStorage keys (`jwt_token`, `arbi_*`), the service-worker cache name
(`arbitrix-shell-v1`), `?support=1`, every database object, the legal entity
`Arbitrix Trading` and KVK `72923513`, and all API field names.

### 2d. Historical / documentation references (never rewritten)

`AGENTS.md`, `docs/**` including this file, `docs/relaunch/**`, and the
`arbitrix.pro` mention in the `public/index.html` comment block that the rebrand
gate protects.

## 3. Operator checklist

`R` = required, `O` = optional, `✓` = already correct in the shipped code.

| # | Setting | State | Action |
| --- | --- | --- | --- |
| 1 | Render `PUBLIC_ORIGIN` | R | set `https://kalderix.co` (preferred knob) |
| 2 | Render `BASE_URL` | R | set `https://kalderix.co` - still used by reset links and as fallback; production refuses to boot without a public origin |
| 3 | Render `ALLOWED_ORIGINS` | R | either **unset** (built-in canonical + legacy set) or `https://kalderix.co,https://www.kalderix.co,https://arbitrix.pro,https://www.arbitrix.pro`. If it currently holds only the legacy hosts, the new domain's API calls will be refused - check the `[Origin]` boot line |
| 4 | Render `NODE_ENV` | R | `production` (drives the CORS production path and the startup guard) |
| 5 | Render `WWW_REDIRECT` | O | leave unset if Render/Cloudflare already redirects `www.kalderix.co`; set `true` only if it does not |
| 6 | Q8QPay dashboard callback | R | register `https://kalderix.co/api/webhook/q8qpay` (see §4) |
| 7 | Render `Q8QPAY_CALLBACK_URL` | R | set to `https://kalderix.co/api/webhook/q8qpay`, or unset (defaults to it). A legacy value is honoured but warned |
| 8 | Render `Q8QPAY_RETURN_URL` | O | set to `https://kalderix.co/deposit` if it was pinned to the old host |
| 9 | Payhip return URL | O | only if Payhip is enabled; move to the canonical origin |
| 10 | `TELEGRAM_DEPOSIT_TUTORIAL_URL` | O | only if set; it is a Telegram media URL, not a site URL - no change expected |
| 11 | Meta Business Manager domain verification / ad destinations | R | verify `kalderix.co` in the domain list and update ad destination URLs |
| 12 | Resend / e-mail templates | ✓ | sender address and mail domain unchanged; links follow `BASE_URL` |
| 13 | Sentry/analytics endpoints | O | if any are configured, add the new origin to their allowlists |

**Do not apply these settings as part of the code review.** They are applied in the
agreed migration window.

### Production vs development origin requirements

- **Production MUST keep at least one valid HTTPS origin configured**: `PUBLIC_ORIGIN`
  (preferred) and/or `BASE_URL`. With neither set the process **refuses to start**
  (`productionGuard.js`: "PUBLIC_ORIGIN (preferred) or BASE_URL is required in
  production but neither was set"). If only `BASE_URL` is set it is used, and must be
  an absolute `https` origin - a relative value or `http://localhost` is rejected and
  the canonical origin is used instead.
- Set **both** when you can: `PUBLIC_ORIGIN` drives canonical tags, bot replies and the
  payment callback; `BASE_URL` drives password-reset links, the Paymento return/IPN
  URLs and the post-payment redirects.
- **Development** is different on purpose: with neither variable set the app runs on
  `http://localhost:8080` and the CORS allowlist is open (`origin: true`). Unsetting
  both is therefore a **development-only** convenience, never a production state.

## 4. Q8QPay: the exact external step

The signed webhook is the only place where a stale host silently loses money.

1. In the Q8QPay dashboard, register/verify the callback
   `https://kalderix.co/api/webhook/q8qpay` (scheme, host and path must match
   exactly - no trailing slash).
2. Keep the `arbitrix.pro` registration in place until every PENDING invoice
   created before the switch has settled (each invoice carries the callback it was
   created with).
3. Set `Q8QPAY_CALLBACK_URL=https://kalderix.co/api/webhook/q8qpay` (or unset it)
   and restart. The `[Q8QPay] Callback endpoint` boot line must show
   `"legacyHost":false`.
4. Send one small real deposit; confirm it appears as confirmed/credited and that
   `webhook_logs` records the outcome.

**A redirect is never a substitute** for a correctly registered signed endpoint:
q8pay POSTs and verifies against the URL it was given, and HMAC verification
depends on the raw bytes reaching *our* handler.

## 5. After the transition is complete (separate approval)

- Remove `arbitrix.pro` from `LEGACY_ORIGINS` (`services/OriginPolicy.js`) once
  no external link needs it, and narrow `ALLOWED_ORIGINS`.
- Update the two absolute links in `services/support/arbitrix-knowledge.json`
  (`/privacy-policy.html`, `/business-registration`).
- Only then consider a 301 from the legacy host. **Not implemented here and not
  approved.**

## 6. Rollback

| Scope | Rollback |
| --- | --- |
| Code | `git revert <commit>` (nothing below depends on new DB objects) |
| Origin / links | set `BASE_URL=https://arbitrix.pro` and either set `PUBLIC_ORIGIN=https://arbitrix.pro` or leave `PUBLIC_ORIGIN` unset (then `BASE_URL` is used) - every generated link returns to the legacy host; the `[Origin]` line will say `legacy:true`. **Never unset both in production:** the startup guard refuses to boot without a public origin, so an empty pair is an outage, not a rollback. Unsetting both remains valid in development only |
| CORS | unset `ALLOWED_ORIGINS`, or set it to the legacy pair |
| Payment callback | set `Q8QPAY_CALLBACK_URL=https://arbitrix.pro/api/webhook/q8qpay` and keep the legacy dashboard entry registered |
| SEO files | they follow the origin, so nothing to roll back |
| Template tokens | the token is resolved at serve time; reverting the code restores the previous hard-coded URLs |

There is no database change, no migration and no stored origin, so rollback is
purely configuration + code.

## 7. Verification commands

```
node --check server.js
node scripts/verify-rebrand.js --expect Kalderix
node scripts/validate-workflows.js
npm test
```

In production, after deploy:

```
curl -s https://kalderix.co/robots.txt | head
curl -s https://kalderix.co/sitemap.xml | head
curl -s https://kalderix.co/partners | grep -o 'rel="canonical" href="[^"]*"'
curl -sI https://kalderix.co/ | head -1
```

and read the boot log for the `[Origin]` and `[Q8QPay] Callback endpoint` lines.
