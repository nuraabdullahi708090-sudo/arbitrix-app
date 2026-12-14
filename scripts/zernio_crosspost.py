#!/usr/bin/env python3
"""Best-effort Zernio cross-posting for a completed proof video.

Documented API contract (https://docs.zernio.com/guides/media-uploads):
  1. POST {ZERNIO_API_BASE}/media/presign
     JSON: { filename, contentType: "video/mp4", size }
  2. PUT <uploadUrl>
     Content-Type: video/mp4, no Authorization header
  3. POST {ZERNIO_API_BASE}/posts
     JSON: { content, mediaItems, platforms, publishNow: true }
     Header: Idempotency-Key (UUID for retry safety)

This helper never raises a failure into the caller: Telegram has already
published, so any Zernio error is logged and the process exits 0.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

DEFAULT_API_BASE = "https://zernio.com/api/v1"
DEFAULT_PLATFORMS = ("tiktok", "facebook", "youtube")
PLATFORM_ENV = {
    "tiktok": "ZERNIO_TIKTOK_ACCOUNT_ID",
    "facebook": "ZERNIO_FACEBOOK_ACCOUNT_ID",
    "youtube": "ZERNIO_YOUTUBE_ACCOUNT_ID",
}
VIDEO_CONTENT_TYPE = "video/mp4"
TIKTOK_CAPTION_LIMIT = 2200
YOUTUBE_TITLE_LIMIT = 100
YOUTUBE_DESCRIPTION_LIMIT = 5000


def log(message):
    print(f"Zernio: {message}", flush=True)


def redact(value, secrets=()):
    text = "" if value is None else str(value)
    for secret in secrets:
        if secret:
            text = text.replace(str(secret), "***")
    text = re.sub(r"[\r\n\t]+", " ", text).strip()
    return text[:300]


def parse_json(body):
    if not body:
        return {}
    try:
        value = json.loads(body.decode("utf-8"))
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}


def safe_error(body, api_key):
    data = parse_json(body)
    if not data:
        return "no JSON error details"
    secrets = (api_key,)
    parts = []
    for key in ("code", "type", "param"):
        if data.get(key):
            parts.append(f"{key}={redact(data[key], secrets)}")
    if data.get("error"):
        parts.append(f"error={redact(data['error'], secrets)}")
    details = data.get("details")
    if isinstance(details, dict):
        for key in ("existingPostId", "retryAfterSeconds", "platform", "accountId"):
            if details.get(key):
                parts.append(f"{key}={redact(details[key], secrets)}")
    return ", ".join(parts) if parts else "no error details"


def max_attempts():
    try:
        value = int(os.environ.get("ZERNIO_MAX_ATTEMPTS", "3"))
    except Exception:
        value = 3
    return max(1, min(value, 5))


def retry_delay(headers):
    raw = (headers or {}).get("retry-after")
    if raw:
        try:
            return max(0.0, min(float(raw), 30.0))
        except Exception:
            pass
    try:
        delay = float(os.environ.get("ZERNIO_RETRY_DELAY_SECONDS", "2"))
    except Exception:
        delay = 2.0
    return max(0.0, min(delay, 30.0))


def http_request(method, url, headers=None, data=None, timeout=60):
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            response_headers = {k.lower(): v for k, v in response.headers.items()}
            return response.status, response_headers, response.read(), None
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read()
        except Exception:
            body = b""
        response_headers = {k.lower(): v for k, v in (exc.headers or {}).items()}
        return exc.code, response_headers, body, None
    except Exception as exc:
        # Exception text can include URLs (including presigned query strings);
        # report only the exception class.
        return None, {}, b"", type(exc).__name__


def request_with_retries(method, url, headers, data, timeout, label, retry_on_idempotency_conflict=False):
    attempts = max_attempts()
    result = (None, {}, b"", "NotAttempted")
    for attempt in range(1, attempts + 1):
        status, response_headers, body, error = http_request(method, url, headers, data, timeout)
        result = (status, response_headers, body, error)
        if status is not None and 200 <= status < 300:
            return result
        retryable = error is not None or status in (408, 425, 429, 500, 502, 503, 504)
        if status == 409 and retry_on_idempotency_conflict:
            payload = parse_json(body)
            if payload.get("code") == "idempotency_conflict":
                retryable = True
        if not retryable or attempt >= attempts:
            return result
        delay = retry_delay(response_headers)
        log(f"{label}: HTTP {status or error}; retrying in {delay:g}s (attempt {attempt + 1}/{attempts})")
        if delay > 0:
            time.sleep(delay)
    return result


def api_url(base, endpoint):
    return base.rstrip("/") + "/" + endpoint.lstrip("/")


def api_headers(api_key):
    return {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "kalderix-tg-proof/1.0",
    }


def configured_platforms():
    raw = (os.environ.get("ZERNIO_PLATFORMS") or "").strip() or ",".join(DEFAULT_PLATFORMS)
    seen = set()
    selected = []
    for part in raw.split(","):
        platform = part.strip().lower()
        if not platform:
            continue
        if platform not in PLATFORM_ENV:
            log(f"skipping unsupported platform '{platform}' (supported: tiktok, facebook, youtube)")
            continue
        if platform in seen:
            continue
        seen.add(platform)
        env_name = PLATFORM_ENV[platform]
        account_id = (os.environ.get(env_name) or "").strip()
        if not account_id:
            log(f"skipping {platform} (missing {env_name})")
            continue
        selected.append((platform, account_id))
    return selected


def load_stats(path):
    if not path:
        return {}
    try:
        with open(path, encoding="utf-8") as handle:
            value = json.load(handle)
        return value if isinstance(value, dict) else {}
    except Exception:
        return {}


def money(value):
    value = float(value)
    return ("-" if value < 0 else "+") + "${:,.2f}".format(abs(value))


def plain_base_caption(stats, mode, angle, withdraw_amount):
    lines = []
    if mode == "withdraw":
        try:
            amount = float(withdraw_amount)
            amount_text = "${:,.2f}".format(amount)
        except Exception:
            amount_text = "$300.00"
        lines.append("Kalderix | withdrawal receipt")
        lines.append(f"{amount_text} USDT on TRC20 requested from the dashboard")
        lines.append("Status: Completed - no lockups, no manual approval queue")
    else:
        pnl = stats.get("pnl")
        balance = stats.get("balance")
        trades = int(stats.get("trades") or 0)
        lines.append("Kalderix | automated multi-asset arbitrage")
        if pnl is not None:
            pct = float(stats.get("pnl_pct") or 0)
            lines.append(
                "Today's P&L: {} ({:+.2f}%) across {} automated executions".format(
                    money(pnl), pct, trades
                )
            )
            avg = stats.get("avg")
            best = stats.get("best")
            if avg is not None and best is not None:
                lines.append(f"Per fill: avg {money(avg)} | best {money(best)}")
        else:
            lines.append("Automated executions, each timestamped in the trade log.")
        if balance is not None:
            lines.append("Live balance: ${:,.2f}".format(float(balance)))
        if angle == "winrate":
            wins = int(stats.get("wins") or 0)
            if trades >= 3:
                lines.append(f"{round(100.0 * wins / trades)}% win rate on executed trades")
        elif angle == "multiasset":
            lines.append("One scanner across equities, FX, precious metals, crypto and energy.")
        elif angle == "overnight":
            lines.append("Automated execution while I slept.")
    lines.append(
        "Test the exact same engine free with the $50 promo credit "
        "before depositing $50+ USDT (TRC20)."
    )
    return "\n".join(lines)


def platform_captions(platform, base, stats, mode, withdraw_amount):
    if platform == "tiktok":
        caption = base + "\n\n#arbitrage #trading #kalderix"
        return caption[:TIKTOK_CAPTION_LIMIT]
    if platform == "facebook":
        return base + "\n\n#Reels #arbitrage"
    if platform == "youtube":
        if mode == "withdraw":
            try:
                amount_text = "${:,.2f}".format(float(withdraw_amount))
            except Exception:
                amount_text = "$300.00"
            title = f"Kalderix withdrawal receipt - {amount_text} USDT (TRC20)"
        else:
            pnl = stats.get("pnl")
            pct = float(stats.get("pnl_pct") or 0)
            if pnl is not None:
                title = "Kalderix proof: {} today's P&L ({:+.2f}%)".format(money(pnl), pct)
            else:
                title = "Kalderix proof: automated multi-asset arbitrage"
        description = (base + "\n\n#Shorts #arbitrage")[:YOUTUBE_DESCRIPTION_LIMIT]
        return title[:YOUTUBE_TITLE_LIMIT], description
    return base


def build_post_payload(platforms, public_url, stats, mode, angle, withdraw_amount):
    base = plain_base_caption(stats, mode, angle, withdraw_amount)
    targets = []
    include_tiktok = False
    for platform, account_id in platforms:
        target = {"platform": platform, "accountId": account_id}
        if platform == "tiktok":
            include_tiktok = True
            target["customContent"] = platform_captions(platform, base, stats, mode, withdraw_amount)
        elif platform == "facebook":
            target["customContent"] = platform_captions(platform, base, stats, mode, withdraw_amount)
            target["platformSpecificData"] = {"contentType": "reel"}
        elif platform == "youtube":
            title, description = platform_captions(platform, base, stats, mode, withdraw_amount)
            target["customContent"] = description
            target["platformSpecificData"] = {
                "title": title,
                "visibility": "public",
                "madeForKids": False,
            }
        targets.append(target)
    payload = {
        "content": base,
        "mediaItems": [{"url": public_url, "type": "video"}],
        "platforms": targets,
        "publishNow": True,
    }
    if include_tiktok:
        # Documented required TikTok settings (snake_case or camelCase accepted).
        payload["tiktokSettings"] = {
            "privacy_level": "PUBLIC_TO_EVERYONE",
            "allow_comment": True,
            "allow_duet": True,
            "allow_stitch": True,
            "content_preview_confirmed": True,
            "express_consent_given": True,
        }
    return payload


def idempotency_key_for(date, mode, angle):
    seed = f"kalderix-tg-proof:{date}:{mode}:{angle}"
    return str(uuid.uuid5(uuid.NAMESPACE_URL, seed))


def log_post_outcome(status, body, api_key):
    data = parse_json(body)
    post = data.get("post") if isinstance(data.get("post"), dict) else {}
    post_id = post.get("_id") or post.get("id") or ""
    platform_results = data.get("platformResults")
    if not isinstance(platform_results, list):
        platform_results = []
    if not platform_results:
        platforms = post.get("platforms") if isinstance(post.get("platforms"), list) else []
        platform_results = [
            {
                "platform": item.get("platform"),
                "status": item.get("status"),
                "error": item.get("errorMessage") or item.get("error"),
            }
            for item in platforms
            if isinstance(item, dict)
        ]
    summary = []
    for item in platform_results:
        if not isinstance(item, dict):
            continue
        label = f"{item.get('platform') or '?'}={item.get('status') or '?'}"
        if item.get("error"):
            label += f" ({redact(item.get('error'), (api_key,))})"
        summary.append(label)
    detail = ", ".join(summary) if summary else "no platform details"
    message = redact(data.get("message") or "", (api_key,))
    if status == 200:
        log(f"post already exists (idempotent replay) post_id={post_id or 'unknown'}; {detail}")
    elif status == 201:
        log(f"published post_id={post_id or 'unknown'}; {detail}" + (f"; {message}" if message else ""))
    elif status == 207:
        post_status = post.get("status") or "incomplete"
        log(f"partially published post_id={post_id or 'unknown'} status={post_status}; {detail}")
    else:
        log(f"POST /posts returned HTTP {status}; {detail}")
    for warning in data.get("warnings") or []:
        log(f"warning: {redact(warning, (api_key,))}")


def crosspost(args):
    if args.mode == "recap":
        log("skipped (recap text posts have no video)")
        return 0
    if args.dry_run:
        log("skipped (dry run)")
        return 0
    api_key = (os.environ.get("ZERNIO_API_KEY") or "").strip()
    if not api_key:
        log("skipped (ZERNIO_API_KEY is not set)")
        return 0
    video_path = Path(args.video)
    if not video_path.is_file() or video_path.stat().st_size <= 0:
        log(f"skipped (video file missing or empty: {video_path.name})")
        return 0
    platforms = configured_platforms()
    if not platforms:
        log("skipped (no configured platforms with account IDs)")
        return 0
    stats = load_stats(args.stats)
    size = video_path.stat().st_size
    base_url = (os.environ.get("ZERNIO_API_BASE") or DEFAULT_API_BASE).strip()
    headers = api_headers(api_key)

    presign_payload = {
        "filename": video_path.name,
        "contentType": VIDEO_CONTENT_TYPE,
        "size": size,
    }
    status, _, body, error = request_with_retries(
        "POST",
        api_url(base_url, "media/presign"),
        headers,
        json.dumps(presign_payload).encode("utf-8"),
        60,
        "presign",
    )
    if status != 200:
        if error:
            log(f"presign failed (network {error}); skipping cross-post")
        else:
            log(f"presign failed (HTTP {status}: {safe_error(body, api_key)}); skipping cross-post")
        return 0
    presigned = parse_json(body)
    upload_url = presigned.get("uploadUrl")
    public_url = presigned.get("publicUrl")
    if not isinstance(upload_url, str) or not upload_url or not isinstance(public_url, str) or not public_url:
        log("presign response missing uploadUrl/publicUrl; skipping cross-post")
        return 0
    log(f"presigned media ({size} bytes)")

    try:
        video_bytes = video_path.read_bytes()
    except Exception as exc:
        log(f"could not read video ({type(exc).__name__}); skipping cross-post")
        return 0
    upload_headers = {
        "Content-Type": VIDEO_CONTENT_TYPE,
        "Content-Length": str(size),
        "User-Agent": "kalderix-tg-proof/1.0",
    }
    status, _, _, error = request_with_retries(
        "PUT", upload_url, upload_headers, video_bytes, 300, "upload"
    )
    if status is None or not (200 <= status < 300):
        if error:
            log(f"upload failed (network {error}); skipping post creation")
        else:
            log(f"upload failed (HTTP {status}); skipping post creation")
        return 0
    log("uploaded video")

    payload = build_post_payload(
        platforms, public_url, stats, args.mode, args.angle, args.withdraw_amount
    )
    post_headers = dict(headers)
    post_headers["Idempotency-Key"] = idempotency_key_for(args.date, args.mode, args.angle)
    status, _, body, error = request_with_retries(
        "POST",
        api_url(base_url, "posts"),
        post_headers,
        json.dumps(payload).encode("utf-8"),
        180,
        "post",
        retry_on_idempotency_conflict=True,
    )
    if status is None:
        log(f"post creation failed (network {error})")
        return 0
    if status == 409:
        log(f"post not created (HTTP 409 duplicate/idempotency conflict: {safe_error(body, api_key)})")
        return 0
    if status in (200, 201, 207):
        log_post_outcome(status, body, api_key)
        return 0
    log(f"post creation failed (HTTP {status}: {safe_error(body, api_key)})")
    return 0


def main():
    parser = argparse.ArgumentParser(description="Cross-post a Kalderix proof video through Zernio.")
    parser.add_argument("--video", required=True)
    parser.add_argument("--mode", default="")
    parser.add_argument("--angle", default="")
    parser.add_argument("--date", default="")
    parser.add_argument("--stats", default="")
    parser.add_argument("--withdraw-amount", default="300")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    return crosspost(args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
    except Exception as exc:
        log(f"cross-post skipped (unexpected {type(exc).__name__})")
        sys.exit(0)
