# Project Memory — Arbitrix / Kalderix

## What this is
- Repo `nuraabdullahi708090-sudo/arbitrix-app`: Node/Express `server.js` + a single-file SPA
  `public/index.html` (~1.9 MB, 6 locales `en,es,pt,fr,ar,zh`), `node:test` suites in
  `tests/`, migrations in `supabase/migrations/`. Production https://arbitrix.pro on Render
  (auto-deploys on push to `main`; branch pushes do NOT deploy).
- `AGENTS.md` in the repo root is the long-form engineering log — read the tail before
  touching a subsystem, it records every trap found so far.

## Commands
- `npm test` runs the whole suite (4000+ tests, ~2-3 min). Green baseline on `main` (2026-11-24)
  is 4030+ pass / 0 fail.
- CI `.github/workflows/ci.yml` runs "static checks" + "npm test"; both must pass before a PR
  is mergeable.

## Hard-won traps (also in AGENTS.md)
- Never delete an inline `<script>` "block" without checking tag parity: a debug block once
  shared its opening tag with the main app code, so removing it left the whole app outside a
  script element while the page still rendered static defaults. Guarded now by
  `tests/html_script_integrity.test.js`.
- Do not put the literal text `<script>` inside JS comments: it breaks naive
  `<script[\s\S]*?</script>` stripping and makes "is this inside a script?" tests lie.
- `public/index.html` is UTF-8 with heavy non-ASCII (ar/zh/emoji). Edit it with Python
  `io.open(..., encoding='utf-8', newline='')` and verify 0 U+FFFD afterwards; a text
  re-encoder can mojibake the whole file.
- The dashboard is a *single* wallet mode; `getCurrentData()` returns `APP.liveData`. Values on
  first paint fall back to the static HTML defaults if a script block is not executing - that
  is the signature of broken markup, not a data bug.

## Verifying UI without screenshots
The model adapter in some sessions cannot accept image content, so screenshot checks fail.
Workaround used successfully: serve `public/` from a tiny Node server that injects a
`window.fetch` stub (implement `clone()`, and match routes with `url.indexOf(key) !== -1` —
the client requests absolute URLs), then run
`chromium --headless=new --no-sandbox --virtual-time-budget=12000 --dump-dom` and assert on
the dumped DOM text plus `--enable-logging=stderr` console lines. `/tmp/uxc_harness.js` is a
working copy of that harness.

## Business constants (verify in `server.js`, do not guess)
- `PLATFORM_MIN_DEPOSIT` (env `PLATFORM_MIN_DEPOSIT_USD`, default 50), `MIN_WITHDRAWAL_USD`
  (700, disclosed only in the withdraw pop-up), `PROMO_PROFIT_CAP_USD` (30),
  `REFERRAL_REWARD_PERCENT_DEFAULT` (20), `BOT_PROFIT_PAUSE_USD` (400).
- Live Mode gating is server-side only (`/api/bot/start`, `/api/trade`,
  `/api/withdraw/request`); the dashboard card is display-only and renders the server's
  `liveMode` object.
- Support launchers are decided by ONE attribute, `body[data-support-surface]`
  (`pending|native|legacy|none`). The landing page AND the auth screens (Create Account /
  Sign In) are `none`; `legacy` is only the app-shell fallback. Every path that reveals a
  screen must state its surface - the logout handler reveals the auth page WITHOUT going
  through `showAuth()`, and that was exactly how the retired blue widget kept reappearing.
  Guest support chat (`kxNativeSupportGuestReady`) requires `#landingPage` to be visible.
- Product identity is **multi-asset**, not crypto-only: the legal docs
  (`public/terms-of-service.html`, `public/privacy-policy.html`) are the only place that
  used to say otherwise, and `tests/branding_legal_audit.test.js` now pins it (plus the
  real $50 minimum and a list of privacy claims that must NOT reappear: E2E encryption,
  pen-testing, phone number, ad personalisation).
- One public origin: `BRAND.origin` / `BRAND.url()` in `services/brand.js`
  (`PUBLIC_ORIGIN` -> https `BASE_URL` -> `https://<domain>`). Nine static lines still
  hard-code the host (canonicals/og:url + legal contact blocks) - they are listed in
  `docs/branding/DOMAIN-CUTOVER.md`; kalderix.co was a parking page with no TLS on
  2026-11-29, so nothing points at it yet.
- Deployed 2026-11-29 as merge commit `09b6bf2` (PR #235, head `b00b202`); Render
  serves the new build byte-identically. kalderix.co is STILL a parking page with no
  TLS - the domain cutover is blocked on DNS/TLS/host mapping, not on code.
- Legal pages (Privacy/Terms) now DISPLAY `kalderix.co` as the website, as plain text
  (never an `href`) until the domain serves the app; support links, canonical/og:url and
  `BRAND.origin` stay on `arbitrix.pro`. Contract pinned by
  `tests/legal_website_reference.test.js`; deployed 2026-11-29 as merge `0a06541` (PR #236).
- Withdrawal order: `WITHDRAWAL_REQUIRES_VERIFICATION` is FAIL-SAFE ON since 2026-11-29
  (only the literal env `false` disables it). Unverified + deposit + trade => security
  screen first; the $700 toast appears only after `approved`. Deployed as `2994b56`
  (PR #237, server-only: `public/index.html` unchanged, no external deploy fingerprint).

## 2026-11-29 — withdrawal tutorial removed; email sender fully rebranded
- The broken withdrawal walkthrough (t.me/ArbitrixAnnouncements/19) was removed from:
  `public/index.html` (`#withdrawTutorialBox`, its 4 `withdraw.tutorial.*` keys x6 locales),
  `services/support/ConversationEngine.js` (`TUTORIALS` now = paybis(17)/transak(16)/
  trustwallet(18)), `services/TelegramSupportService.js` and `services/telegram-i18n.js`.
  Dictionary is now **1583 keys/locale x6**. Do NOT re-add post 19 anywhere: the deposit
  tutorials (16/17/18) are the only approved ones. `withdraw.info` legitimately reads
  "Requires 1 trade completed | ..." - it is the requirement summary, not stale state.
- Transactional email identity: `services/brand.js#resolveEmailSender()` is the ONE place
  that builds the From header (`EMAIL_CONFIG.from` in server.js; 7 send sites use it).
  A stale `EMAIL_FROM='Arbitrix AI <addr>'` is normalised to `Kalderix <addr>`; the ADDRESS
  is never rewritten and "Arbitrix Trading" (legal entity) is preserved. Boot log:
  `[Email] Transactional sender: ...` (secret-free). Tests: `tests/email_sender_brand.test.js`,
  `tests/withdrawal_tutorial_removed.test.js`.

### Preview/verification recipe (reusable)
- `node /tmp/preview/server.js` serves the REAL `public/` on :12000 with a fetch stub +
  fake session injected at serve time (no repo file modified) →
  https://work-1-adegvrypnjlsxuhy.prod-runtime.all-hands.dev/
- Gotchas that cost time: the `/api/auth/me` stub must carry `hasTradingActivity` at the
  TOP LEVEL (not on `user`) or the withdrawal gate returns "complete at least 1 trade";
  `pkill -f preview/server.js` does NOT match a server started as `node server.js` – kill
  by pid from `ps aux | grep "[n]ode server.js"`, and confirm the edit is really served
  (the old process keeps answering while the new one dies with EADDRINUSE).
- Puppeteer lives at `/tmp/tools/node_modules/puppeteer-core`, Chromium at `/usr/bin/chromium`.
- `.openhands/` is UNTRACKED and not gitignored – exclude it from any `git add -A`.

## One customer-facing clock; the SANDBOX runs on Europe/Amsterdam (2026-12-06)
- PR #265 shipped the clock in Africa/Lagos (WAT). The owner then changed the rule for
  the Kalderix sandbox: **MARKETING_SANDBOX renders Europe/Amsterdam with NO zone label**,
  production keeps `Africa/Lagos` + ` WAT`. `services/KxTime.js#displayZoneFor(environment)`
  is the only chooser; `formatDisplayDateTime(value, zone)` is the only formatter, mirrored
  byte-for-byte by `displayDateTime()` in `public/index.html` (which resolves the zone from
  `APP.environment`). Never use `toLocaleTimeString()` / `getUTC*` / `setHours` for a
  customer-visible withdrawal time, and never hand-roll a DST offset.
- ONE INSTANT per withdrawal: a completed sandbox withdrawal is dated by its COMPLETION
  (`sandbox_withdrawals.completed_at`, migration 071), falling back to `created_at` for
  rows completed before the column existed. The success email, Transaction History, the
  receipts lists, the in-app viewer/PDF and the public receipt page must all print the
  same string - `withdrawalDisplayInstant(row)` in the client, `data.completed_at ||
  data.created_at` on the server.
- The public receipt page is SERVER-rendered (CSP-hashed inline script is share/copy
  only). Its sandbox variant must be rendered with `{ zone: displayZoneFor('MARKETING_SANDBOX') }`.
- Verification without a DB: `curl https://kalderix.co/receipt/<token>` exposes the stored
  `<time datetime>`; feed that instant to `formatDisplayDateTime` to see the string.
  Sandbox token seen: withdrawal 61 = `sbx1.61.jjoYn4zllx1JwbvjARJp3SlX9646wqfr`.
- `.tx-time` must allow wrapping (`white-space:normal`): the full clock is ~3x the old
  device string and nowrap widened 320px rows.
- KNOWN GAP (not fixed): the PRODUCTION receipt stores `recorded_at = withdrawals.created_at`
  (migration 068) while the production completion email prints `completed_at` (069), so the
  same mismatch still exists in production. Aligning it needs a new migration replacing
  `ensure_withdrawal_receipt`; the sandbox was the reported case.
