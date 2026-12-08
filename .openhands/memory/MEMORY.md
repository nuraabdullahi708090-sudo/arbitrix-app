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

## KYC (identity verification) - traps
- `POST /api/kyc/upload` takes a base64 document (~4/3 of the file) and has its OWN large
  `express.json({limit})` installed AFTER `authMiddleware`; the global parser skips that
  path (100kb everywhere else). Error handler maps `entity.too.large` -> 413
  `{code:'PAYLOAD_TOO_LARGE'}`.
- The document UI is rendered by ONE function, `renderKycDocumentSlot(kind, doc)`, which owns
  preview + image + filename + upload area + file input. Anything that adds a second path
  writing those elements will resurrect the "removed document still on screen, upload area
  hidden" bug.
- Previews go through `GET /api/kyc/document/:id` -> `signedUrl`; a bare `<img src>` cannot
  carry the bearer token.
- `KYCService.uploadDocument` inserts THEN retires superseded rows; `deleteDocument` soft
  deletes THEN removes the file; both refuse `pending_review` / `approved`.
- Test double: `createFakeSupabase` clones the seed rows (assert on `client._tables`) and
  needs `defaults: {is_active: true}` or a fresh document reads as inactive.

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

## Promo video pipeline (`build/video/*`)
- `build/video/kalderix-trading-promo/` holds the finished spot + `source/` (edit.js, record.js,
  gfx studio, music.py). Same approach as the Partners video: Chromium screen capture of a
  MARKETING_SANDBOX account + generated PNG overlays assembled by ffmpeg.
- Capture frame rate is NOT constant (5.6-20 fps depending on page cost). Export a
  `concat.txt` from the per-frame `frames.json` timestamps and feed ffmpeg `-f concat`; using
  `-framerate 10` silently re-times the footage and desyncs captions/HUD cues.
- Chromium `omitBackground` screenshots turn coloured `box-shadow` into a dark rectangle in
  the PNG. No shadows on overlay assets; bake glows into the background plate instead.
- Overlay panels must be fully opaque (`#0B1220`): a 0.9 alpha lets UI text bleed through
  captions and makes them unreadable.
- JPEG sources decode as full range (`yuvj420p`); convert with
  `scale=in_range=full:out_range=tv:out_color_matrix=bt709` and tag bt709 or the encode looks
  washed out on mobile players.
- `ffprobe` is NOT on this image even with `$HOME/bin` on PATH (ffmpeg is); read specs from
  `ffmpeg -i` output.
- Known product bug hit while filming: `handleSandboxEquityPerformance` (server.js:2196) reads
  `wallet.balance`, but `getSandboxWallet()` returns `live_balance`, so the sandbox equity
  series ends at 0 and the dashboard chart renders a -100% crash. Unfixed (out of scope).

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
## Promo video pipeline (build/video/kalderix-trading-promo)
- Toolchain lives outside the repo and is wiped by sandbox resets: ffmpeg/ffprobe static in
  `/tmp/kx/bin`, puppeteer-core in `/tmp/tools`, sources in `/tmp/kx/promo`.
- Pipeline: `capture6.js` (Playwright over the real app, sandbox API seeds the balance) ->
  `vo6.py` (HeyGen narration) -> `build_ass.py` (karaoke ASS; reads `KX_VO` for the VO dir,
  default `/tmp/kxpromo/vo` is stale) -> `edit6.js` (scene list + camera + mix) -> `cuts6.sh`.
- Gotchas: `-ss` BEFORE `-i` seeks to the nearest keyframe (~8 s drift at 30 fps) so QA
  frames look out of sync - seek after `-i`. Blur windows must start one frame BEFORE the
  deposit address renders (`cap6/e2` frame 29 = 5.27 s) or two frames leak unblurred.
- The MARKETING_SANDBOX reset zeroes the balance but does NOT clear `sandbox_transactions`,
  so a fresh capture still shows "Recent trades" rows from earlier sessions.
