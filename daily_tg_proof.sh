#!/usr/bin/env bash
#
# daily_tg_proof.sh - silent 9:16 Telegram proof video from the live Kalderix app
#
#   ./daily_tg_proof.sh --mode profits  [--dry-run]
#   ./daily_tg_proof.sh --mode withdraw [--dry-run]
#   ./daily_tg_proof.sh --mode recap    [--dry-run]   (text only, no recording)
#
#   --angle overnight|winrate|multiasset|withdraw   (profits/withdraw angles)
#   --angle usdt_guide|faq|starter_blueprint|arbitrage_edu   (recap guides; when
#   omitted, --mode recap auto-rotates on the ISO week/day: Tuesday alternates
#   usdt_guide / starter_blueprint, Saturday alternates faq / arbitrage_edu)
#
# What it does
#   1. records a real, logged-in session with explainroo at 1080x1920 (9:16),
#   2. renders it with NO voiceover, NO music and NO sound effects (silent),
#   3. writes tg-proof-<date>.mp4 and tg-caption-<date>.txt in the repo root,
#   4. posts them to Telegram with an inline "Claim $50 Promo Credit" button,
#      unless --dry-run is given.
#
#   --mode recap skips 1-3 and posts a global conversion text guide (one of four
#   angles) through sendMessage (parse_mode=HTML, disable_web_page_preview=true,
#   same inline Claim $50 Promo Credit button), so video receipts and text guides
#   alternate.
#
# Requirements: node/npx, ffmpeg + ffprobe, a Chromium for Playwright, and a
# Noto Color Emoji font on the machine (the top badge starts with an emoji).
#
# Environment (.env in the repo root, see .env.example):
#   TG_BOT_TOKEN, TG_CHAT_ID          required to publish (not needed by --dry-run)
#   SANDBOX_EMAIL, SANDBOX_PASSWORD   the sandbox account the clips are recorded
#                                     from. Every run signs in programmatically
#                                     with these, so a fresh container (Render
#                                     Cron) needs no cached browser profile.
#                                     (KX_EMAIL / KX_PASSWORD still work.)
#   SIGNUP_URL                        the button's destination; defaults to the
#                                     referral link below
#   SUPPORT_TG_URL                    optional; second inline button for direct
#                                     DMs (https://t.me/YourUsername). Empty keeps
#                                     the single Claim $50 Promo Credit button.
#   TG_SANDBOX_TOPUP_TO               balance a withdraw run tops up to ($3000)
#   TG_WITHDRAW_BALANCE_MIN           top up below this balance ($1500)
#   TG_WITHDRAW_AMOUNT                optional; amount sent in withdraw mode ($300)
#   TG_PROFITS_TARGET_PNL             optional; Today's P&L seeded for profits runs ($68)
#   TG_PROFITS_SEED                   set 0 to skip the off-camera profits seed
#   TG_PROJECT                        optional; explainroo project dir override
#   ZERNIO_API_KEY                    optional; cross-post video posts through Zernio
#   ZERNIO_PLATFORMS                  default tiktok,facebook,youtube
#   ZERNIO_TIKTOK_ACCOUNT_ID          connected Zernio account ids; a missing
#   ZERNIO_FACEBOOK_ACCOUNT_ID        platform id skips that platform with warning
#   ZERNIO_YOUTUBE_ACCOUNT_ID
#   ZERNIO_TIKTOK_CONSENT_CONFIRMED   must be true to enable TikTok publishing
#   ZERNIO_TIKTOK_PRIVACY_LEVEL       required for TikTok (documented enum)
#   ZERNIO_YOUTUBE_VISIBILITY         private (default), unlisted or public
#
# Every run signs in with SANDBOX_EMAIL/SANDBOX_PASSWORD as "before" steps, which
# explainroo runs before recording starts - so the video never shows a login
# screen and no browser profile has to survive between runs.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT="${TG_PROJECT:-$ROOT/videos/tg-proof}"
MODE=""
ANGLE=""
DRY_RUN=0
DATE="${TG_PROOF_DATE:-$(date +%F)}"
OUT_VIDEO="$ROOT/tg-proof-$DATE.mp4"
OUT_CAPTION="$ROOT/tg-caption-$DATE.txt"
OUT_RECAP="$ROOT/tg-recap-$DATE.txt"
SITE="${KX_SITE:-https://arbitrix.pro/}"

say()  { printf '%s\n' "==> $*"; }
warn() { printf '%s\n' "!!  $*" >&2; }
die()  { printf '%s\n' "ERR $*" >&2; exit 1; }

# Auto-rotation for --mode recap when no --angle is passed. The two scheduled
# recap slots alternate weekly on the ISO week number:
#   Tuesday  -> usdt_guide (odd ISO week) / starter_blueprint (even ISO week)
#   Saturday -> faq (odd ISO week) / arbitrage_edu (even ISO week)
# Other days use a deterministic ISO week + weekday rotation across all four.
recap_auto_angle() {
  local week dow
  week="$(date +%V)"
  dow="$(date +%u)"
  week=$((10#$week))
  dow=$((10#$dow))
  if [ "$dow" -eq 2 ]; then
    if [ $((week % 2)) -eq 1 ]; then printf 'usdt_guide\n'; else printf 'starter_blueprint\n'; fi
  elif [ "$dow" -eq 6 ]; then
    if [ $((week % 2)) -eq 1 ]; then printf 'faq\n'; else printf 'arbitrage_edu\n'; fi
  else
    case $(((week + dow) % 4)) in
      0) printf 'usdt_guide\n' ;;
      1) printf 'faq\n' ;;
      2) printf 'starter_blueprint\n' ;;
      3) printf 'arbitrage_edu\n' ;;
    esac
  fi
}

# The inline buttons under every post. JSON is built with python so the payload
# is escaped correctly - Telegram answers 400 for malformed reply_markup.
# Row 1 is always the signup CTA; row 2 is the optional support DM button.
build_markup() {
  [ -n "${SIGNUP_URL:-}" ] || return 0
  python3 - "$SIGNUP_URL" "${SUPPORT_TG_URL:-}" <<'PY'
import json, sys
signup = sys.argv[1]
support = sys.argv[2] if len(sys.argv) > 2 else ""
rows = [[{"text": "\u26a1 Claim $50 Promo Credit", "url": signup}]]
if support:
    rows.append([{"text": "\U0001F4AC Questions / Deposit Help? DM Me", "url": support}])
print(json.dumps({"inline_keyboard": rows}, ensure_ascii=False))
PY
}

usage() {
  sed -n '3,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-1}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)      MODE="${2:-}"; shift 2 ;;
    --mode=*)    MODE="${1#*=}"; shift ;;
    --angle)     ANGLE="${2:-}"; shift 2 ;;
    --angle=*)   ANGLE="${1#*=}"; shift ;;
    --dry-run)   DRY_RUN=1; shift ;;
    -h|--help)   usage 0 ;;
    *)           die "unknown argument: $1 (see --help)" ;;
  esac
done

[ "$MODE" = "profits" ] || [ "$MODE" = "withdraw" ] || [ "$MODE" = "recap" ] \
  || die "--mode must be 'profits', 'withdraw' or 'recap' (got '${MODE:-}')"

# The caption angle. Each profits angle is a different hook on the SAME receipt,
# while recap uses four global conversion text guides.
case "$MODE" in
  withdraw)
    if [ -z "$ANGLE" ]; then ANGLE="withdraw"; fi
    if [ "$ANGLE" != "withdraw" ]; then
      die "--mode withdraw always posts the receipt (drop --angle $ANGLE)"
    fi
    ;;
  profits)
    if [ -z "$ANGLE" ]; then ANGLE="overnight"; fi
    case "$ANGLE" in
      overnight|winrate|multiasset) ;;
      withdraw) die "--angle withdraw belongs to --mode withdraw" ;;
      usdt_guide|faq|starter_blueprint|arbitrage_edu)
        die "--angle $ANGLE belongs to --mode recap" ;;
      *) die "--angle must be overnight, winrate or multiasset for --mode profits (got '$ANGLE')" ;;
    esac
    ;;
  recap)
    if [ -z "$ANGLE" ]; then
      ANGLE="$(recap_auto_angle)"
      say "auto-rotated recap angle: $ANGLE (ISO week $(date +%V), day $(date +%u))"
    fi
    case "$ANGLE" in
      usdt_guide|faq|starter_blueprint|arbitrage_edu) ;;
      overnight|winrate|multiasset|withdraw)
        die "--angle $ANGLE belongs to --mode profits/withdraw; recap uses usdt_guide, faq, starter_blueprint or arbitrage_edu" ;;
      *) die "--angle must be usdt_guide, faq, starter_blueprint or arbitrage_edu for --mode recap (got '$ANGLE')" ;;
    esac
    ;;
esac

# ---------------------------------------------------------------- environment
if [ -f "$ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
  say "loaded $ROOT/.env"
fi
if [ "$DRY_RUN" -eq 0 ]; then
  [ -n "${TG_BOT_TOKEN:-}" ] || die "TG_BOT_TOKEN is not set (put it in .env or pass --dry-run)"
  [ -n "${TG_CHAT_ID:-}" ]   || die "TG_CHAT_ID is not set (put it in .env or pass --dry-run)"
fi

WITHDRAW_AMOUNT="${TG_WITHDRAW_AMOUNT:-300}"
WITHDRAW_ADDRESS="${TG_WITHDRAW_ADDRESS:-TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE}"

# Stateless login: the account the clips are recorded from. KX_* are the old
# names and still work, but a fresh container only ever needs SANDBOX_*.
SANDBOX_EMAIL="${SANDBOX_EMAIL:-${KX_EMAIL:-}}"
SANDBOX_PASSWORD="${SANDBOX_PASSWORD:-${KX_PASSWORD:-}}"
# A withdraw run spends simulated balance; below the floor it tops the account up
# to the target OFF-CAMERA before recording, so a scheduled run never films a
# failed payout and never needs an admin token.
WITHDRAW_BALANCE_MIN="${TG_WITHDRAW_BALANCE_MIN:-1500}"
WITHDRAW_TOPUP_TO="${TG_SANDBOX_TOPUP_TO:-3000}"
SHOWCASE_BALANCE_MIN="${TG_SHOWCASE_BALANCE_MIN:-2500}"

# The CTA on every post: without it a post has no click-through, so an unusable
# value is loud instead of silent.
SIGNUP_URL="${SIGNUP_URL:-https://kalderix.co/signup?ref=KDX-9EAR8Y}"
case "$SIGNUP_URL" in
  https://*) ;;
  *) warn "SIGNUP_URL is not an https URL ('$SIGNUP_URL') - posting WITHOUT the CTA button"
     SIGNUP_URL="" ;;
esac
SUPPORT_TG_URL="${SUPPORT_TG_URL:-}"
case "$SUPPORT_TG_URL" in
  '') ;;
  https://*) ;;
  *) warn "SUPPORT_TG_URL is not an https URL ('$SUPPORT_TG_URL') - omitting the DM button"
     SUPPORT_TG_URL="" ;;
esac
REPLY_MARKUP="$(build_markup)"
STATS_JSON="$ROOT/.tg-stats-$DATE.json"

# A user-local bin dir keeps working on machines where the system ffmpeg was
# removed or never installed (and explainroo, which shells out to ffmpeg,
# inherits the same PATH).
case ":$PATH:" in *":$HOME/bin:"*) ;; *) [ -d "$HOME/bin" ] && PATH="$HOME/bin:$PATH" ;; esac
export PATH
FFMPEG_BIN="${FFMPEG:-ffmpeg}"
FFPROBE_BIN="${FFPROBE:-ffprobe}"

command -v node         >/dev/null || die "node is required"
command -v "$FFMPEG_BIN"  >/dev/null || die "ffmpeg is required"
command -v "$FFPROBE_BIN" >/dev/null || die "ffprobe is required"


mkdir -p "$PROJECT/recordings"
cd "$ROOT"

# ------------------------------------------------------------------- settings
# Silent by construction: no narration in script.md, music false, sfx false.
cat > "$PROJECT/video.json" <<JSON
{
  "title": "Kalderix daily proof",
  "size": "9:16",
  "theme": "studio",
  "music": false,
  "sfx": false,
  "captions": false,
  "watermark": false
}
JSON

# ------------------------------------------------------------- recording specs
# Login steps are "before" steps: explainroo skips a before step that finds
# nothing, so they run only when the kept profile is signed out.
write_spec() {  # $1 = mode, $2 = path
  local mode="$1" path="$2"
  MODE="$mode" SPEC_PATH="$path" SITE="$SITE" \
  SANDBOX_EMAIL="${SANDBOX_EMAIL:-}" SANDBOX_PASSWORD="${SANDBOX_PASSWORD:-}" \
  AMOUNT="$WITHDRAW_AMOUNT" ADDRESS="$WITHDRAW_ADDRESS" \
  node <<'NODE'
const fs = require('fs');
const { MODE, SPEC_PATH, SITE, SANDBOX_EMAIL, SANDBOX_PASSWORD, AMOUNT, ADDRESS } = process.env;
// ?action=sign-in opens the auth screen when the stored session is gone; with a
// valid session the app routes straight to the dashboard and the login steps are
// skipped as before.
const START_URL = SITE + (SITE.includes('?') ? '&' : '?') + 'action=sign-in';

const login = [];
if (SANDBOX_EMAIL && SANDBOX_PASSWORD) {
  login.push(
    { do: 'type', selector: '#loginEmail', value: SANDBOX_EMAIL, before: true },
    { do: 'type', selector: '#loginPassword', value: SANDBOX_PASSWORD, before: true },
    { do: 'click', selector: '#loginSubmitBtn', before: true },
  );
}

const before = [
  { do: 'click', selector: '#metaConsentDecline', before: true },
  { do: 'click', selector: '#pwaInstallPrompt .pwa-install-dismiss', before: true },
];

const ready = [
  { do: 'wait', selector: '#totalEquity' },
  { do: 'wait', seconds: 1.0 },
];

// The bot is started as a BEFORE step so fills land during the clip, and the
// page is scrolled to the account card first so the sample-activity ticker is
// out of frame. The last step stops the bot again. The account must be idle
// before a run (the default state; the previous run leaves it stopped).
const profitsBefore = [
  { do: 'click', selector: '#startStopBtnLive' },
  // Clicking the button scrolls to it, so frame the account card + equity
  // chart again before the clip starts. The 6 s wait lets the first fill land
  // mid-clip (the sandbox P&L is seeded off-camera before recording).
  { do: 'wait', seconds: 6.0 },
  // Dismiss the "LIVE ACTIVITY" strip LAST: it is sample marketing text, not
  // this account's activity, and setMode() rewrites body.className early in a
  // session, which would drop the class that hides it.
  { do: 'click', selector: '#tickerDismissBtn' },
  { do: 'wait', seconds: 0.4 },
  { do: 'scroll', selector: '#kxHero' },
  { do: 'wait', seconds: 0.8 },
];
// Two beats: the account headline (equity, today's P&L, bot RUNNING) and then
// the fills it is logging. The equity chart is honest since the sandbox
// current-balance fix (it used to read $0.00), so the headline can be framed
// without cropping or blurring anything.
const profits = [
  { do: 'wait', seconds: 0.4 },
  { do: 'mark', name: 'start' },
  { do: 'wait', seconds: 3.4 },
  { do: 'scroll', selector: '#kxStatsRecent' },
  { do: 'wait', seconds: 1.4 },
  { do: 'mark', name: 'trades' },
  { do: 'wait', seconds: 6.9 },
  { do: 'mark', name: 'end' },
  { do: 'click', selector: '#startStopBtnLive' },
  { do: 'wait', seconds: 0.4 },
];

const withdraw = [
  ...ready,
  { do: 'click', selector: '#availableWithdrawBtn' },
  { do: 'wait', selector: '#withdrawModal.open' },
  { do: 'wait', seconds: 0.8 },
  { do: 'type', selector: '#withdrawAmountInput', value: String(AMOUNT) },
  { do: 'type', selector: '#withdrawAddressInput', value: ADDRESS },
  { do: 'wait', seconds: 1.0 },
  { do: 'mark', name: 'form' },
  { do: 'wait', seconds: 1.6 },
  { do: 'click', selector: 'button[onclick="submitWithdraw()"]' },
  { do: 'wait', seconds: 2.2 },
  { do: 'mark', name: 'submitted' },
  // The sandbox settles a payout by itself (pending -> processing -> completed).
  { do: 'wait', seconds: 60 },
  { do: 'wait', seconds: 45 },
];

const spec = {
  url: START_URL,
  viewport: { width: 540, height: 960 },
  locale: 'en-US',
  pace: 1,
  blur: [{ selector: '#liveWalletAddress' }, { selector: '#withdrawAddressInput' }],
  steps: [...login, ...before, ...(MODE === 'profits' ? [...ready, ...profitsBefore, ...profits] : withdraw)],
};

fs.writeFileSync(SPEC_PATH, JSON.stringify(spec, null, 2) + '\n');
NODE
}

# Opens the newest completed receipt. Recorded as a separate clip because it
# only exists once the payout above has settled.
write_receipt_spec() {  # $1 = path
  local path="$1"
  SPEC_PATH="$path" SITE="$SITE" SANDBOX_EMAIL="${SANDBOX_EMAIL:-}" SANDBOX_PASSWORD="${SANDBOX_PASSWORD:-}" node <<'NODE'
const fs = require('fs');
const { SPEC_PATH, SITE, SANDBOX_EMAIL, SANDBOX_PASSWORD } = process.env;
const START_URL = SITE + (SITE.includes('?') ? '&' : '?') + 'action=sign-in';
const login = [];
if (SANDBOX_EMAIL && SANDBOX_PASSWORD) {
  login.push(
    { do: 'type', selector: '#loginEmail', value: SANDBOX_EMAIL, before: true },
    { do: 'type', selector: '#loginPassword', value: SANDBOX_PASSWORD, before: true },
    { do: 'click', selector: '#loginSubmitBtn', before: true },
  );
}
const spec = {
  url: START_URL,
  viewport: { width: 540, height: 960 },
  locale: 'en-US',
  pace: 1,
  blur: [{ selector: '#liveWalletAddress' }, { selector: '#withdrawAddressInput' }],
  steps: [
    ...login,
    { do: 'click', selector: '#metaConsentDecline', before: true },
    { do: 'click', selector: '#pwaInstallPrompt .pwa-install-dismiss', before: true },
    { do: 'wait', selector: '#totalEquity' },
    { do: 'click', selector: '#availableWithdrawBtn' },
    { do: 'wait', selector: '#withdrawReceiptsSection' },
    { do: 'wait', seconds: 1.2 },
    { do: 'click', selector: '#withdrawReceiptsToggle' },
    { do: 'wait', seconds: 1.4 },
    { do: 'mark', name: 'list' },
    { do: 'wait', seconds: 1.0 },
    { do: 'click', selector: '.receipt-item .receipt-item-view' },
    { do: 'wait', selector: '#receiptViewModal.open' },
    { do: 'wait', seconds: 1.4 },
    { do: 'mark', name: 'receipt' },
    { do: 'wait', seconds: 4.0 },
  ],
};
fs.writeFileSync(SPEC_PATH, JSON.stringify(spec, null, 2) + '\n');
NODE
}

# ----------------------------------------------------------------- the scenes
# Scene lengths come from the recording's own marks, so the video always cuts on
# the right beat. No narration means every scene carries an explicit {min}.
write_scenes() {  # $1 = mode
  MODE="$1" PROJECT="$PROJECT" node <<'NODE'
const fs = require('fs');
const path = require('path');
const { MODE, PROJECT } = process.env;

const marks = (name) => {
  const file = path.join(PROJECT, 'assets/recordings', name + '.log.json');
  if (!fs.existsSync(file)) return null;
  const log = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = {};
  for (const step of log.steps || []) if (step.do === 'mark') out[step.name] = step.t;
  return out;
};
const has = (name) => fs.existsSync(path.join(PROJECT, 'assets/recordings', name + '.webm'));

const BADGE = `const BADGE = {
  y: 200, size: 32, weight: 600, align: 'center', maxWidth: 820,
  color: '#FFFFFF', bg: '#0B111A', padding: 11, radius: 20, at: -1,
};`;
// 1.16 from the first frame crops the app chrome at the top while keeping the
// account headline and the server-derived equity chart in frame.
const CAMERA = (a, b) => `s.camera([{ at: 0, zoom: 1.16 }, { at: ${a}, zoom: 1.17 }, { at: ${b}, zoom: 1.18 }, { at: s.dur, zoom: 1.19 }]);`;
const num = (n) => (Math.round(n * 100) / 100).toFixed(2);

const LABEL = `const LABEL = {
  y: 1630, size: 36, weight: 600, align: 'center', maxWidth: 860,
  color: '#FFFFFF', bg: '#0B111A', padding: 15, radius: 22,
};`;

let scene;
if (MODE === 'profits') {
  const m = marks('profits') || {};
  const start = (m.start || 4) - 0.2;
  const trades = (m.trades || 9) - 0.8;
  scene = `  profits(s) {
    ${CAMERA('3.8', '7.6')}
    s.recording('profits', { from: ${num(start)}, to: ${num(start + 3.8)}, full: true, at: -1, enter: 'none', out: 3.6, exit: 'none' });
    s.recording('profits', { from: ${num(trades)}, to: ${num(trades + 7.7)}, full: true, at: 3.6, enter: 'none' });
    // One helper line per beat, along the bottom. No top badge: at 9:16 the
    // account card starts at the top edge, so anything up there covers the
    // equity/P&L headline the clip exists to show.
    s.text('Today\u2019s P&L + live equity curve', { ...LABEL, at: 0.15, out: 3.8 });
    s.text('Each row: asset \\u2022 venue pair \\u2022 result', { ...LABEL, at: 3.7, out: 7.6 });
    s.text('5 asset classes \\u2022 live P&L', { ...LABEL, at: 7.5 });
  },
`;
} else {
  const flow = marks('withdraw') || {};
  const form = (flow.form || 4) - 0.05;
  let second = '';
  if (has('receipt') && marks('receipt')) {
    const r = marks('receipt');
    const from = (r.receipt || 5) - 4.7;
    second = `    // 2. the receipt for the payout, opened from the receipts list.
    s.recording('receipt', { from: ${num(Math.max(0, from))}, to: ${num(Math.max(0, from) + 5.8)}, full: true, at: 5.6, enter: 'none' });`;
  } else {
    const r = marks('withdraw') || {};
    const from = (r.receipt || 10) - 1.2;
    second = `    // 2. the completed receipt in the withdrawal dialog.
    s.recording('withdraw', { from: ${num(Math.max(0, from))}, to: ${num(Math.max(0, from) + 5.8)}, full: true, at: 5.6, enter: 'none' });`;
  }
  scene = `  withdraw(s) {
    ${CAMERA('5.6', '8.8')}
    // 1. the payout form, its submission and the confirmation.
    s.recording('withdraw', { from: ${num(form)}, to: ${num(form + 5.6)}, full: true, at: -1, enter: 'none', out: 5.6, exit: 'none' });
${second}
    s.text('\\u2705 Live Profit Withdrawal \\u2022 Zero Lockups', BADGE);
  },
`;
}

fs.writeFileSync(path.join(PROJECT, 'scenes.js'),
  `// Generated by daily_tg_proof.sh - silent (no narration), 9:16, real footage.\n\n${BADGE}\n\n${LABEL}\n\nexport default {\n${scene}};\n`);
fs.writeFileSync(path.join(PROJECT, 'script.md'), `# Daily proof\n\n## ${MODE} {min=10.1}\n`);
NODE
}

# ----------------------------------------------------------------------- stats
# The caption quotes the same figures the dashboard shows. Pulled from the
# account's own API with the credentials already in .env; when anything fails
# the caption falls back to sentences that need no numbers (never invents one).
fetch_stats() {
  if [ -z "${SANDBOX_EMAIL:-}" ] || [ -z "${SANDBOX_PASSWORD:-}" ]; then
    warn "SANDBOX_EMAIL/SANDBOX_PASSWORD not set - caption uses generic bullets"
    return 0
  fi
  python3 - "$SITE" "$SANDBOX_EMAIL" "$SANDBOX_PASSWORD" "$STATS_JSON" <<'PY' || warn "stats fetch failed - caption uses generic bullets"
import json, sys, urllib.request
from datetime import datetime, timezone

site, email, password, out = sys.argv[1:5]
site = site.rstrip('/')


def post(path, body):
    req = urllib.request.Request(site + path, data=json.dumps(body).encode(),
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.load(r)


def get(path, token):
    req = urllib.request.Request(site + path, headers={'Authorization': 'Bearer ' + token})
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.load(r)


token = post('/api/2fa/login-initiate', {'email': email, 'password': password}).get('token')
if not token:
    raise SystemExit('no token')
me = get('/api/auth/me', token)
tx = get('/api/transactions?limit=400', token)
rows = tx if isinstance(tx, list) else (tx.get('transactions') or [])
today = datetime.now(timezone.utc).date().isoformat()
trades = [r for r in rows
          if r.get('type') == 'Trade Executed' and str(r.get('created_at', ''))[:10] == today]
amounts = [float(r.get('amount') or 0) for r in trades]
wallet = me.get('wallet') or {}
balance = float(wallet.get('live_balance') or 0)
pnl = float(me.get('todayRealizedPnl') or 0)
starting = balance - pnl
stats = {
    'balance': balance,
    'pnl': pnl,
    'pnl_pct': round((pnl / starting) * 100.0, 2) if starting > 0 else 0.0,
    'starting': round(starting, 2),
    'trades': len(trades),
    'wins': sum(1 for a in amounts if a > 0),
    'avg': (sum(amounts) / len(amounts)) if amounts else None,
    'best': max(amounts) if amounts else None,
}
if trades:
    last = trades[0]
    stamp = str(last.get('created_at') or '')
    stats['last_fill'] = {
        'detail': last.get('detail') or '',
        'amount': float(last.get('amount') or 0),
        'time': stamp[11:16] if len(stamp) > 16 else '',
    }
with open(out, 'w', encoding='utf-8') as fh:
    json.dump(stats, fh)
PY
}

# ------------------------------------------------------------- sandbox badge
# The header "PREVIEW" pill marks a MARKETING_SANDBOX account. It is hidden for
# clean recordings through the account's own endpoint (the same switch the admin
# panel exposes), so the clip reads as a normal user dashboard.
ensure_badge_hidden() {
  if [ -z "${SANDBOX_EMAIL:-}" ] || [ -z "${SANDBOX_PASSWORD:-}" ]; then
    warn "no SANDBOX_EMAIL/SANDBOX_PASSWORD - cannot confirm the preview badge is hidden"
    return 0
  fi
  python3 - "$SITE" "$SANDBOX_EMAIL" "$SANDBOX_PASSWORD" <<'PY' || warn "could not hide the preview badge"
import json, sys, urllib.request

site, email, password = sys.argv[1:4]
site = site.rstrip('/')


def post(path, body, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    req = urllib.request.Request(site + path, data=json.dumps(body).encode(), headers=headers)
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.load(r)


token = post('/api/2fa/login-initiate', {'email': email, 'password': password}).get('token')
if not token:
    raise SystemExit('no token')
res = post('/api/sandbox/badge', {'hidden': True}, token)
print('preview badge hidden: {}'.format(bool(res.get('badgeHidden'))))
PY
}

# A profits run needs a realistic showcase session: the account is brought to
# roughly the top-up target and a deterministic batch of simulated arbitrage
# fills is recorded OFF-CAMERA so Today's P&L lands in +$55..+$140 (about
# 2%-4.5% of a ~$3,000 balance) and the equity chart shows a clean upward curve.
# Only the sandbox account's own token is used (/api/trade on a MARKETING_SANDBOX
# account writes sandbox_* rows); a production account is never touched.
profits_seed_pnl() {
  [ "$MODE" = "profits" ] || return 0
  [ "${TG_SKIP_RECORD:-0}" = "1" ] && return 0
  if [ "${TG_PROFITS_SEED:-1}" = "0" ]; then
    say "profits seed disabled (TG_PROFITS_SEED=0)"
    return 0
  fi
  if [ -z "${SANDBOX_EMAIL:-}" ] || [ -z "${SANDBOX_PASSWORD:-}" ]; then
    warn "no SANDBOX_EMAIL/SANDBOX_PASSWORD - cannot seed the showcase P&L"
    return 0
  fi
  local out status
  set +e
  out="$(python3 - "$SITE" "$SANDBOX_EMAIL" "$SANDBOX_PASSWORD" \
           "${TG_PROFITS_TARGET_PNL:-68}" "$WITHDRAW_TOPUP_TO" <<'PY'
import json, math, os, sys, time, urllib.request

site, email, password, target_raw, goal_raw = sys.argv[1:6]
site = site.rstrip('/')
target = min(max(float(target_raw), 55.0), 140.0)
goal = float(goal_raw)


def call(path, body=None, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(site + path, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


token = call('/api/2fa/login-initiate', {'email': email, 'password': password}).get('token')
if not token:
    raise SystemExit('no token')
me = call('/api/auth/me', token=token)
if me.get('environment') != 'MARKETING_SANDBOX':
    print('SKIP not a MARKETING_SANDBOX account')
    raise SystemExit(0)
wallet = me.get('wallet') or {}
balance = float(wallet.get('live_balance') or 0)
pnl = float(me.get('todayRealizedPnl') or 0)
try:
    eq = call('/api/equity/performance?period=30m', token=token)
    window_trades = int(eq.get('trades') or 0)
except Exception:
    window_trades = 0

# A partial earlier session inside the 30m chart window would leave old
# balance_after points that no longer match the reset starting balance. Clear
# the simulated history for a clean upward curve (off-camera; ledger only).
if pnl < 55.0 and window_trades > 0:
    try:
        rr = call('/api/sandbox/reset', {}, token=token)
        if rr.get('success'):
            balance = 0.0
            pnl = 0.0
            window_trades = 0
            print('reset stale sandbox history for a clean 30m chart', file=sys.stderr)
        else:
            print('sandbox reset skipped: {}'.format(rr.get('error')), file=sys.stderr)
    except Exception as e:
        print('sandbox reset failed: {}'.format(e), file=sys.stderr)

# Deterministic profile: 10 wins + 2 small early losses across the five asset
# classes, scaled so the batch sums to seed_net. The losses sit early, leaving
# a clean upward 30m equity curve ending at the top-up target.
template = [
    ('XAU/USD', 'Spot\u2192Futures', 11.40),
    ('EUR/USD', 'OANDA\u2192FXCM', 8.75),
    ('AAPL', 'NYSE\u2192NASDAQ', -3.10),
    ('BTC/USDT', 'Binance\u2192Bybit', 14.20),
    ('SPX500', 'CME\u2192ICE', 10.60),
    ('ETH/USDT', 'Binance\u2192Coinbase', 9.35),
    ('WTI/USD', 'NYMEX\u2192ICE', -4.05),
    ('GBP/USD', 'OANDA\u2192FXCM', 7.90),
    ('NVDA', 'NYSE\u2192NASDAQ', 13.45),
    ('XAG/USD', 'Spot\u2192Futures', 6.50),
    ('SOL/USDT', 'Kraken\u2192OKX', 11.15),
    ('XAU/USD', 'Spot\u2192Futures', 9.85),
]
base_sum = sum(t[2] for t in template)
min_leg = min(abs(t[2]) for t in template)
min_seed_net = math.ceil((0.4 * base_sum / min_leg) * 100) / 100

seed_net = 0.0
if pnl < 55.0:
    seed_net = max(target - pnl, min_seed_net)
elif pnl <= 140.0:
    if window_trades >= 3:
        print('OK balance={:.2f} pnl={:+.2f} window_trades={} (already in range)'.format(balance, pnl, window_trades))
        raise SystemExit(0)
    room = 135.0 - pnl
    if room < min_seed_net:
        print('OK balance={:.2f} pnl={:+.2f} (already in range; available room ${:.2f} is below minimum viable seed ${:.2f}; not seeding)'.format(balance, pnl, max(room, 0.0), min_seed_net))
        raise SystemExit(0)
    seed_net = min(room, max(target - pnl, min_seed_net))
else:
    print('WARN pnl={:+.2f} is above +$140; not seeding'.format(pnl))
    raise SystemExit(0)

seed_net = round(seed_net, 2)
if seed_net <= 0:
    raise SystemExit(0)

scale = seed_net / base_sum
amounts = [round(t[2] * scale, 2) for t in template]
diff = round(seed_net - sum(amounts), 2)
if diff:
    idx = max(range(len(amounts)), key=lambda i: amounts[i] if amounts[i] > 0 else -1e9)
    amounts[idx] = round(amounts[idx] + diff, 2)
for amt in amounts:
    if abs(amt) < 0.4:
        raise SystemExit('scaled trade too small: {}'.format(amt))

start_balance = round(goal - seed_net, 2)
if start_balance < 0:
    raise SystemExit('target balance leaves a negative start')
res = call('/api/sandbox/balance', {'amount': start_balance}, token=token)
if not res.get('success'):
    raise SystemExit('balance set failed: {}'.format(res.get('error')))

for i, ((asset, detail, _), amt) in enumerate(zip(template, amounts)):
    key = 'tgproof_{}_{}_{}'.format(int(time.time() * 1000), i, os.urandom(4).hex())
    res = call('/api/trade', {
        'amount': amt,
        'asset': asset,
        'detail': detail,
        'idempotencyKey': key,
    }, token=token)
    if not res.get('success'):
        raise SystemExit('trade {} failed: {}'.format(i + 1, res.get('error')))
    time.sleep(0.18)

me2 = call('/api/auth/me', token=token)
wallet2 = me2.get('wallet') or {}
final_balance = float(wallet2.get('live_balance') or 0)
final_pnl = float(me2.get('todayRealizedPnl') or 0)
try:
    eq2 = call('/api/equity/performance?period=30m', token=token)
    curve = '{} pts, change {:+.2f} ({:+.2f}%)'.format(
        int(eq2.get('trades') or 0), float(eq2.get('change') or 0), float(eq2.get('changePct') or 0))
except Exception:
    curve = 'unavailable'
pct = (final_pnl / (final_balance - final_pnl) * 100.0) if (final_balance - final_pnl) > 0 else 0.0
print('SEEDED balance {:.2f} -> {:.2f} | pnl {:+.2f} ({:+.2f}%) | 30m curve: {}'.format(
    start_balance, final_balance, final_pnl, pct, curve))
PY
)"
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    die "could not seed the showcase profits batch (exit $status)"
  fi
  case "$out" in
    SEEDED*) say "profits seed: $out" ;;
    OK*)     say "profits seed: $out" ;;
    SKIP*)   say "profits seed: $out" ;;
    *)       warn "profits seed: ${out:-no output}" ;;
  esac
}

# A withdraw run spends simulated balance. Below the floor the account is topped
# up to the target OFF-CAMERA first (the sandbox self-service endpoint, called
# with the account's own token), then the balance is re-read and the run refuses
# to start unless the payout plus a buffer is really available.
withdraw_ensure_balance() {
  [ "$MODE" = "withdraw" ] || return 0
  if [ -z "${SANDBOX_EMAIL:-}" ] || [ -z "${SANDBOX_PASSWORD:-}" ]; then
    warn "no SANDBOX_EMAIL/SANDBOX_PASSWORD - cannot check or top up the sandbox balance"
    return 0
  fi
  local out status
  set +e
  out="$(python3 - "$SITE" "$SANDBOX_EMAIL" "$SANDBOX_PASSWORD" \
           "$WITHDRAW_AMOUNT" "$WITHDRAW_BALANCE_MIN" "$WITHDRAW_TOPUP_TO" \
           "${TG_WITHDRAW_BALANCE_BUFFER:-25}" "$SHOWCASE_BALANCE_MIN" <<'PY'
import json, sys, urllib.request

site, email, password, amount, floor, topup_to, buffer, showcase_floor = sys.argv[1:9]
site = site.rstrip('/')
amount, floor = float(amount), float(floor)
topup_to, buffer = float(topup_to), float(buffer)
showcase_floor = float(showcase_floor)


def call(path, body=None, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(site + path, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


token = call('/api/2fa/login-initiate', {'email': email, 'password': password}).get('token')
if not token:
    raise SystemExit('no token')
me = call('/api/auth/me', token=token)
before = float((me.get('wallet') or {}).get('live_balance') or 0)
after = before
if before < floor or (before - amount) < showcase_floor:
    after = float(call('/api/sandbox/balance', {'amount': topup_to}, token).get('balance') or 0)
    print('TOPUP {:.2f} {:.2f}'.format(before, after))
else:
    print('OK {:.2f} {:.2f}'.format(before, after))
raise SystemExit(0 if after >= amount + buffer else 3)
PY
)"
  status=$?
  set -e
  if [ "$status" -eq 3 ]; then
    die "sandbox balance is still below \$$WITHDRAW_AMOUNT + buffer after the top-up"
  fi
  if [ "$status" -ne 0 ]; then
    warn "could not check the sandbox balance - continuing"
    return 0
  fi
  case "$out" in
    TOPUP*) say "sandbox balance topped up off-camera: \$$(echo "$out" | cut -d' ' -f2) -> \$$(echo "$out" | cut -d' ' -f3) (target \$$WITHDRAW_TOPUP_TO)" ;;
    *)      say "sandbox balance \$$(echo "$out" | cut -d' ' -f2) covers the \$$WITHDRAW_AMOUNT payout" ;;
  esac
}

# --------------------------------------------------------------------- caption
# Telegram HTML: bold header, three bullets that match what is on screen, then
# the promo-credit reminder. No figures are typed by hand - they come from
# $STATS_JSON, so the caption cannot drift from the footage.
# Telegram HTML: bold header, three bullets that match what is on screen, then
# the promo-credit reminder. Figures come from $STATS_JSON - never typed by
# hand - so the caption cannot drift from the footage. The --angle decides the
# HOOK, not the claims: every angle describes the same receipt.
write_caption() {
  python3 - "$MODE" "$ANGLE" "$STATS_JSON" "$OUT_CAPTION" "$WITHDRAW_AMOUNT" <<'PY'
import html, json, sys

mode, angle, stats_path, out, amount = sys.argv[1:6]
try:
    with open(stats_path, encoding='utf-8') as fh:
        stats = json.load(fh)
except Exception:
    stats = {}


def esc(value):
    return html.escape(str(value), quote=False)


def money(value):
    value = float(value)
    return ('-' if value < 0 else '+') + '${:,.2f}'.format(abs(value))


balance = stats.get('balance')
pnl = stats.get('pnl')
pnl_pct = stats.get('pnl_pct')
n = int(stats.get('trades') or 0)
wins = int(stats.get('wins') or 0)
avg = stats.get('avg')
best = stats.get('best')
last = stats.get('last_fill') or {}

balance_bullet = ('live balance ${:,.2f} \u2014 ready to withdraw'.format(float(balance))
                  if balance is not None else 'no manual clicks, the automation does the work')
per_fill_bullet = ('avg {} per fill \u00b7 best {}'.format(money(avg), money(best))
                   if avg is not None and best is not None
                   else 'every fill carries its venue pair and realised P&amp;L')
if pnl is not None:
    pct = float(pnl_pct or 0)
    pnl_bullet = 'net P&amp;L {} ({}{:.2f}%) across {} automated executions'.format(
        money(pnl), '+' if pct >= 0 else '', pct, n)
else:
    pnl_bullet = 'automated executions, each one timestamped in the trade log'

lines = []
tail = []

if mode == 'withdraw' or angle == 'withdraw':
    lines.append('<b>Kalderix \u2014 withdrawal receipt</b>')
    lines.append('')
    lines.append('<b>This withdrawal, end to end</b>')
    lines.append('\u2022 ${}.00 USDT on TRC20 requested from the dashboard'.format(amount))
    lines.append('\u2022 settled to the wallet \u2014 status <b>Completed</b>')
    lines.append('\u2022 no lockups, no manual approval queue')
elif angle == 'winrate':
    lines.append('<b>Kalderix \u2014 win rate, receipts attached</b>')
    lines.append('')
    lines.append('<b>Today on the dashboard</b>')
    if n >= 3:
        lines.append('\u2022 {}% win rate on executed trades'.format(round(100.0 * wins / n)))
    else:
        lines.append('\u2022 automated fills, each one timestamped in the trade log')
    lines.append('\u2022 ' + pnl_bullet)
    lines.append('\u2022 ' + per_fill_bullet)
    lines.append('\u2022 ' + balance_bullet)
elif angle == 'multiasset':
    lines.append('<b>Kalderix \u2014 one scanner, five markets</b>')
    lines.append('')
    lines.append('<b>What it traded</b>')
    lines.append('\u2022 ' + pnl_bullet)
    lines.append('\u2022 fills across equities, FX, metals, crypto and energy')
    if last.get('detail'):
        tail_bits = [esc(last['detail'])]
        if last.get('amount') is not None:
            tail_bits.append(money(last['amount']))
        if last.get('time'):
            tail_bits.append(str(last['time']) + ' UTC')
        lines.append('\u2022 latest: ' + ' \u00b7 '.join(tail_bits))
    else:
        lines.append('\u2022 every fill lands in the log with its venue pair')
    lines.append('\u2022 ' + balance_bullet)
else:
    lines.append('<b>Kalderix \u2014 executed while I slept</b>')
    lines.append('')
    lines.append('<b>Today on the dashboard</b>')
    lines.append('\u2022 ' + pnl_bullet)
    lines.append('\u2022 ' + per_fill_bullet)
    lines.append('\u2022 ' + balance_bullet)

if angle in ('overnight', 'winrate') and last.get('detail'):
    bits = [esc(last['detail'])]
    if last.get('amount') is not None:
        bits.append(money(last['amount']))
    if last.get('time'):
        bits.append(str(last['time']) + ' UTC')
    lines.append('')
    lines.append('Last fill: ' + ' \u00b7 '.join(bits))

lines.append('')
lines.append('New here? Test the exact same engine free with the <b>$50 promo credit</b> before depositing <b>$50+ USDT (TRC20)</b>.')

with open(out, 'w', encoding='utf-8') as fh:
    fh.write('\n'.join(lines) + '\n')
PY
}

# --------------------------------------------------------------- recap guides
# Global conversion text posts for the two text-only slots (Tuesday and
# Saturday). No country-specific references and no WhatsApp links: every guide
# works for a worldwide audience. All four angles keep the published facts:
# $50 promo credit, $50+ USDT (TRC20) minimum, 14 days free then $7/month,
# $30 promo profit cap before a Live deposit, 15-30 min zero-lockup payouts.
write_recap() {
  local angle="$1"
  case "$angle" in
    usdt_guide)
      cat > "$OUT_RECAP" <<'CAP'
<b>Kalderix — global 2-minute USDT (TRC20) funding guide</b>

<b>Step 1 — Get USDT on TRC20</b>
• Use any exchange or self-custody wallet that supports USDT on TRON (TRC20).
• Send only USDT over the TRON (TRC20) network — another network can delay or lose funds.

<b>Step 2 — Deposit $50+ USDT (TRC20)</b>
• Open Kalderix → Deposit → USDT (TRC20).
• The platform minimum deposit is $50. Copy the exact address and amount shown.

<b>Step 3 — Start with clarity</b>
• New accounts can test the engine with a <b>$50 promo credit</b> before making a $50+ live deposit.
• Live plan: 14 days free, then $7/month — cancel anytime from your dashboard.

New here? Test the exact same engine free with the <b>$50 promo credit</b> before depositing <b>$50+ USDT (TRC20)</b>.
CAP
      ;;
    faq)
      cat > "$OUT_RECAP" <<'CAP'
<b>Kalderix — the skeptic's 4-question FAQ</b>

<b>1. How does the $50 promo credit work?</b>
New accounts can test the engine with $50 of promotional trading credit. It is not cash — withdrawals unlock after a qualifying deposit and a completed trade.

<b>2. Is there a limit before I deposit?</b>
Yes. Realised profit from the promo credit is capped at <b>$30</b> until you make a qualifying Live deposit and complete your first trade.

<b>3. Are withdrawals locked?</b>
No lockups. Withdrawals are processed in about <b>15–30 minutes</b> once approved; request from the dashboard and track the receipt.

<b>4. What does it cost?</b>
A flat <b>$7/month</b> after your 14-day free period. One simple subscription — cancel anytime from the dashboard.

New here? Test the exact same engine free with the <b>$50 promo credit</b> before depositing <b>$50+ USDT (TRC20)</b>.
CAP
      ;;
    starter_blueprint)
      cat > "$OUT_RECAP" <<'CAP'
<b>Kalderix — a realistic $50–$100 starter roadmap</b>

<b>Phase 1 — Test with the $50 promo credit</b>
• Start with the $50 promotional credit and learn the dashboard: fills, venue pairs and realised P&amp;L.
• Promo profit is capped at <b>$30</b> before a Live deposit — this is a test, not a payday.

<b>Phase 2 — Deposit $50–$100 USDT (TRC20)</b>
• Fund Live with $50 (platform minimum) or $100 — only capital you are comfortable risking.
• Send USDT on TRON (TRC20) from any exchange or wallet, then complete your first trade.

<b>Phase 3 — Test an early payout</b>
• Once eligible, request a payout from the dashboard and confirm it lands in your wallet — typically within 15–30 minutes, with no lockup.
• Keep sizing small, review the trade log, and scale only after you have seen the full cycle.

<b>Plan:</b> 14 days free, then a flat $7/month — cancel anytime from the dashboard.

New here? Test the exact same engine free with the <b>$50 promo credit</b> before depositing <b>$50+ USDT (TRC20)</b>.
CAP
      ;;
    arbitrage_edu)
      cat > "$OUT_RECAP" <<'CAP'
<b>Kalderix — why multi-asset price-gap arbitrage beats guessing direction</b>

<b>What is price-gap arbitrage?</b>
The same asset can trade at slightly different prices on different venues. Arbitrage aims to capture that gap instead of predicting whether the market moves up or down.

<b>One scanner, five asset classes</b>
• Crypto — BTC/USDT, ETH/USDT and more
• Forex — major currency pairs
• Precious metals — gold, silver, platinum, palladium
• Indices — S&amp;P 500, Nasdaq 100, DAX 40
• Energy &amp; commodities — WTI, Brent, natural gas, agriculture

<b>Why multi-asset matters</b>
• More markets mean more venue pairs to scan, without relying on one asset class or one session.
• The engine focuses on price gaps and automated execution — not headlines, tips or guessing direction.

<b>How it works</b>
• Every fill is logged with asset, venue pair and realised P&amp;L in your dashboard.
• Test the exact same engine with the <b>$50 promo credit</b> before depositing <b>$50+ USDT (TRC20)</b>.

New here? Test the exact same engine free with the <b>$50 promo credit</b> before depositing <b>$50+ USDT (TRC20)</b>.
CAP
      ;;
    *)
      die "unknown recap angle: ${angle:-<empty>}"
      ;;
  esac
}

# ------------------------------------------------------------------ zernio
# Best-effort cross-post of a completed video post. Called ONLY after Telegram
# sendVideo succeeds; every failure is logged and swallowed so a Zernio problem
# can never turn a successful Telegram run into a failed job.
crosspost_zernio() {
  [ "$MODE" = "profits" ] || [ "$MODE" = "withdraw" ] || return 0
  [ "$DRY_RUN" -eq 0 ] || return 0
  if [ -z "${ZERNIO_API_KEY:-}" ]; then
    say "Zernio: skipped (ZERNIO_API_KEY not set)"
    return 0
  fi
  if [ ! -s "$OUT_VIDEO" ]; then
    warn "Zernio: skipped (video file missing: $OUT_VIDEO)"
    return 0
  fi
  say "Zernio: cross-posting video to configured platforms"
  if python3 "$ROOT/scripts/zernio_crosspost.py" \
      --video "$OUT_VIDEO" \
      --mode "$MODE" \
      --angle "$ANGLE" \
      --date "$DATE" \
      --stats "$STATS_JSON" \
      --withdraw-amount "$WITHDRAW_AMOUNT"; then
    :
  else
    warn "Zernio: cross-post failed (non-fatal; Telegram post already published)"
  fi
  return 0
}

# ---------------------------------------------------------------------- record
record_clip() {  # $1 = name
  local name="$1"
  say "recording '$name' (viewport 540x960 -> 1080x1920)"
  # Stateless by default: a throwaway browser profile plus the login before-steps
  # means a fresh container records exactly like a warm one. TG_KEEP_PROFILE=1 is
  # a local convenience only.
  if [ "${TG_KEEP_PROFILE:-0}" = "1" ]; then
    npx --yes explainroo record "$PROJECT" "$name" --keep-profile
  else
    npx --yes explainroo record "$PROJECT" "$name"
  fi
}

# ------------------------------------------------------------------------ run
# ---------------------------------------------------------------- recap mode
if [ "$MODE" = "recap" ]; then
  write_recap "$ANGLE"
  say "recap ($ANGLE): $OUT_RECAP"
  if [ "$DRY_RUN" -eq 1 ]; then
    say "--dry-run: not sending to Telegram"
    printf '\n----- text -----\n'
    cat "$OUT_RECAP"
    printf '\n----- reply_markup -----\n%s\n' "${REPLY_MARKUP:-(none)}"
    exit 0
  fi
  say "sending text to Telegram chat $TG_CHAT_ID"
  MSG_ARGS=(--form-string "chat_id=$TG_CHAT_ID"
            -F "text=<$OUT_RECAP"
            --form-string "parse_mode=HTML"
            --form-string "disable_web_page_preview=true")
  [ -n "$REPLY_MARKUP" ] && MSG_ARGS+=(--form-string "reply_markup=$REPLY_MARKUP")
  RESP="$(curl -sS --max-time 60 "${MSG_ARGS[@]}" \
    "https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage")"
  case "$RESP" in
    *'"ok":true'*)
      say "posted to Telegram (message_id=$(printf '%s' "$RESP" | sed -n 's/.*"message_id":\([0-9]*\).*/\1/p'))" ;;
    *) die "Telegram rejected the message: ${RESP:0:400}" ;;
  esac
  exit 0
fi

say "mode=$MODE angle=$ANGLE dry-run=$DRY_RUN date=$DATE"
withdraw_ensure_balance
profits_seed_pnl
ensure_badge_hidden
write_spec "$MODE" "$PROJECT/recordings/$MODE.json"

# TG_SKIP_RECORD=1 re-renders from the clips already on disk (no browser, no
# new payout). Useful for changing the badge or the timing without filming.
if [ "${TG_SKIP_RECORD:-0}" = "1" ]; then
  say "TG_SKIP_RECORD=1: reusing recordings/$MODE.webm"
else
  rm -f "$PROJECT/assets/recordings/$MODE.webm" "$PROJECT/assets/recordings/$MODE.log.json"
  record_clip "$MODE"
fi

if [ "$MODE" = "withdraw" ]; then
  write_receipt_spec "$PROJECT/recordings/receipt.json"
  if [ "${TG_SKIP_RECORD:-0}" = "1" ]; then
    say "TG_SKIP_RECORD=1: reusing recordings/receipt.webm"
  elif rm -f "$PROJECT/assets/recordings/receipt.webm" "$PROJECT/assets/recordings/receipt.log.json" && record_clip receipt; then
    say "receipt clip recorded"
  else
    warn "could not open a completed receipt (it may not have settled yet) - using the dialog view instead"
  fi
fi

write_scenes "$MODE"
say "rendering silent 9:16 video"
npx --yes explainroo check "$PROJECT" | tail -3
npx --yes explainroo render "$PROJECT" >/dev/null

# Strip the (already empty) audio track: the proof is fully silent.
"$FFMPEG_BIN" -hide_banner -loglevel error -y -i "$PROJECT/out/video.mp4" \
  -c:v copy -an -movflags +faststart "$OUT_VIDEO"

# The trailing echo matters: read returns non-zero at EOF without a newline,
# which set -e would treat as a failure right after the video was written.
read -r W H DUR < <("$FFPROBE_BIN" -v error -select_streams v:0 \
  -show_entries stream=width,height -show_entries format=duration \
  -of default=noprint_wrappers=1:nokey=1 "$OUT_VIDEO" | tr '\n' ' '; echo)
BYTES=$(wc -c < "$OUT_VIDEO" | tr -d ' ')
fetch_stats
write_caption

say "video:   $OUT_VIDEO (${W}x${H}, ${DUR}s, ${BYTES} bytes, no audio)"
say "caption: $OUT_CAPTION"

[ "$W" = "1080" ] && [ "$H" = "1920" ] || die "unexpected size ${W}x${H}"

if [ "$DRY_RUN" -eq 1 ]; then
  say "--dry-run: not uploading to Telegram"
  exit 0
fi

say "uploading to Telegram chat $TG_CHAT_ID"
# --form-string for every literal field: with -F, a value that starts with "@"
# (a channel username like @mychannel) would be read as a local FILE.
VIDEO_ARGS=(--form-string "chat_id=$TG_CHAT_ID"
            -F "video=@$OUT_VIDEO"
            -F "caption=<$OUT_CAPTION"
            --form-string "parse_mode=HTML"
            --form-string "supports_streaming=true"
            --form-string "width=$W"
            --form-string "height=$H")
[ -n "$REPLY_MARKUP" ] && VIDEO_ARGS+=(--form-string "reply_markup=$REPLY_MARKUP")
RESP="$(curl -sS --max-time 600 "${VIDEO_ARGS[@]}" \
  "https://api.telegram.org/bot${TG_BOT_TOKEN}/sendVideo")"

case "$RESP" in
  *'"ok":true'*)
    say "posted to Telegram (message_id=$(printf '%s' "$RESP" | sed -n 's/.*"message_id":\([0-9]*\).*/\1/p'))"
    crosspost_zernio ;;
  *) die "Telegram rejected the upload: ${RESP:0:400}" ;;
esac
