#!/usr/bin/env python3
"""Best-effort Zernio cross-posting for a completed proof video.

Documented API contract (https://docs.zernio.com/guides/media-uploads):
  1. POST {ZERNIO_API_BASE}/media/presign
     JSON: { filename, contentType: "video/mp4", size }
  2. PUT <uploadUrl> (streamed from disk)
     Content-Type: video/mp4, no Authorization header
  3. POST {ZERNIO_API_BASE}/posts
     JSON: { content, mediaItems, platforms, publishNow: true }
     Header: Idempotency-Key (UUID for retry safety)

Connected accounts are validated through GET /accounts/health before any
upload or post. Optional per-platform visibility/consent settings are read
from the environment; public publishing is never assumed for TikTok/YouTube.

This helper never raises a failure into the caller: Telegram has already
published, so any Zernio error is logged and the process exits 0.
"""
import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

DEFAULT_API_BASE = "https://zernio.com/api/v1"
DEFAULT_PLATFORMS = ("tiktok", "facebook", "youtube")
PLATFORM_ENV = {
    "tiktok": "ZERNIO_TIKTOK_ACCOUNT_ID",
    "facebook": "ZERNIO_FACEBOOK_ACCOUNT_ID",
    "youtube": "ZERNIO_YOUTUBE_ACCOUNT_ID",
}
ACCOUNT_ID_RE = re.compile(r"^[0-9a-fA-F]{24}$")
TIKTOK_PRIVACY_LEVELS = (
    "PUBLIC_TO_EVERYONE",
    "MUTUAL_FOLLOW_FRIENDS",
    "FOLLOWER_OF_CREATOR",
    "SELF_ONLY",
)
YOUTUBE_VISIBILITIES = ("private", "unlisted", "public")
VIDEO_CONTENT_TYPE = "video/mp4"
TIKTOK_CAPTION_LIMIT = 2200
YOUTUBE_TITLE_LIMIT = 100
YOUTUBE_DESCRIPTION_LIMIT = 5000
FACEBOOK_REEL_TELEGRAM_CTA = (
    "Join our Telegram channel for trading updates and proof: "
    "https://t.me/KalderixUser"
)
YOUTUBE_FIRST_COMMENT = (
    "Follow our trading journey and see more updates and proof on Telegram: "
    "https://t.me/KalderixUser\n\n\n"
    "Register with Kalderix: https://kalderix.co/signup?ref=KDX-9EAR8Y"
)


def log(message):
    print(f"Zernio: {message}", flush=True)


def redact(value, secrets=()):
    text = "" if value is None else str(value)
    for secret in secrets:
        if secret:
            text = text.replace(str(secret), "***")
    text = re.sub(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+", "Bearer ***", text)
    text = re.sub(r"\bsk_[A-Za-z0-9_-]+\b", "sk_***", text)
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
    for key in ("code", "type", "param", "platform"):
        if data.get(key):
            parts.append(f"{key}={redact(data[key], secrets)}")
    if data.get("error"):
        parts.append(f"error={redact(data['error'], secrets)}")
    details = data.get("details") if isinstance(data.get("details"), dict) else {}
    for source in (data, details):
        for key in ("existingPostId", "retryAfterSeconds", "accountId"):
            if source.get(key) and not any(p.startswith(f"{key}=") for p in parts):
                parts.append(f"{key}={redact(source[key], secrets)}")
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


def env_bool(name, default=False):
    raw = (os.environ.get(name) or "").strip().lower()
    if not raw:
        return default
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    log(f"ignoring invalid boolean {name}; using {str(default).lower()}")
    return default


def urlparse_host(url):
    try:
        return urlparse(url)
    except Exception:
        return None


def is_https_url(value):
    parsed = urlparse_host(value)
    return bool(parsed and parsed.scheme == "https" and parsed.netloc)


def is_local_http_url(value):
    parsed = urlparse_host(value)
    return bool(parsed and parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1"))


def valid_api_base(base):
    parsed = urlparse_host(base)
    if not parsed:
        return False
    if parsed.scheme == "https" and parsed.netloc:
        return True
    return bool(parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1"))


def valid_upload_url(url, base_url):
    if is_https_url(url):
        return True
    if is_local_http_url(url) and is_local_http_url(base_url):
        return True
    return False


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


def upload_file_with_retries(upload_url, video_path, size, headers, timeout=300):
    """PUT the MP4 by streaming from disk, reopening the file per retry."""
    attempts = max_attempts()
    result = (None, {}, b"", "NotAttempted")
    for attempt in range(1, attempts + 1):
        try:
            with video_path.open("rb") as handle:
                status, response_headers, body, error = http_request(
                    "PUT", upload_url, headers, handle, timeout
                )
        except OSError as exc:
            status, response_headers, body, error = None, {}, b"", type(exc).__name__
        result = (status, response_headers, body, error)
        if status is not None and 200 <= status < 300:
            return result
        retryable = error is not None or status in (408, 425, 429, 500, 502, 503, 504)
        if not retryable or attempt >= attempts:
            return result
        delay = retry_delay(response_headers)
        log(f"upload: HTTP {status or error}; retrying in {delay:g}s (attempt {attempt + 1}/{attempts})")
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


def resolve_tiktok_settings():
    # TikTok requires preview confirmation + express consent before upload.
    # Both flags are only sent after the operator explicitly confirms consent.
    confirmed = (os.environ.get("ZERNIO_TIKTOK_CONSENT_CONFIRMED") or "").strip().lower()
    if confirmed != "true":
        return None, (
            "ZERNIO_TIKTOK_CONSENT_CONFIRMED must be true after the creator has "
            "reviewed the content and expressly consented to the upload"
        )
    privacy = (os.environ.get("ZERNIO_TIKTOK_PRIVACY_LEVEL") or "").strip().upper()
    if privacy not in TIKTOK_PRIVACY_LEVELS:
        return None, (
            "ZERNIO_TIKTOK_PRIVACY_LEVEL must be one of "
            + ", ".join(TIKTOK_PRIVACY_LEVELS)
        )
    return {
        "privacy_level": privacy,
        "allow_comment": env_bool("ZERNIO_TIKTOK_ALLOW_COMMENT", False),
        "allow_duet": env_bool("ZERNIO_TIKTOK_ALLOW_DUET", False),
        "allow_stitch": env_bool("ZERNIO_TIKTOK_ALLOW_STITCH", False),
        "content_preview_confirmed": True,
        "express_consent_given": True,
    }, None


def resolve_youtube_visibility():
    visibility = (os.environ.get("ZERNIO_YOUTUBE_VISIBILITY") or "private").strip().lower()
    if visibility not in YOUTUBE_VISIBILITIES:
        return None, "ZERNIO_YOUTUBE_VISIBILITY must be one of private, unlisted, public"
    return visibility, None


def configured_platforms():
    raw = (os.environ.get("ZERNIO_PLATFORMS") or "").strip() or ",".join(DEFAULT_PLATFORMS)
    seen = set()
    used_account_ids = set()
    selected = []
    configs = {}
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
        if not ACCOUNT_ID_RE.match(account_id):
            log(f"skipping {platform} (invalid {env_name}: expected 24-character hex Zernio account ID)")
            continue
        account_key = account_id.lower()
        if account_key in used_account_ids:
            log(f"skipping {platform} (account ID already configured for another platform)")
            continue
        if platform == "tiktok":
            settings, reason = resolve_tiktok_settings()
            if reason:
                log(f"skipping tiktok ({reason})")
                continue
            configs["tiktok"] = settings
        elif platform == "youtube":
            visibility, reason = resolve_youtube_visibility()
            if reason:
                log(f"skipping youtube ({reason})")
                continue
            configs["youtube"] = visibility
        elif platform == "facebook":
            configs["facebook"] = {"draft": env_bool("ZERNIO_FACEBOOK_DRAFT", False)}
        used_account_ids.add(account_key)
        selected.append((platform, account_id))
    return selected, configs


def validate_connected_accounts(base_url, api_key, platforms):
    status, _, body, error = request_with_retries(
        "GET",
        api_url(base_url, "accounts/health"),
        api_headers(api_key),
        None,
        60,
        "account validation",
    )
    if status is None:
        log(f"account validation failed (network {error}); skipping cross-post")
        return []
    if status != 200:
        log(f"account validation failed (HTTP {status}: {safe_error(body, api_key)}); skipping cross-post")
        return []
    data = parse_json(body)
    accounts = data.get("accounts")
    if not isinstance(accounts, list):
        log("account validation returned a malformed response; skipping cross-post")
        return []
    by_id = {}
    for item in accounts:
        if isinstance(item, dict) and item.get("accountId"):
            by_id[str(item.get("accountId")).strip().lower()] = item
    validated = []
    for platform, account_id in platforms:
        item = by_id.get(account_id.lower())
        if not item:
            log(f"skipping {platform} (account ID is not connected in Zernio)")
            continue
        actual_platform = item.get("platform")
        if actual_platform and actual_platform != platform:
            log(f"skipping {platform} (account ID belongs to {redact(actual_platform, (api_key,))})")
            continue
        if item.get("needsReconnect") is True or item.get("needsReconnection") is True:
            log(f"skipping {platform} (account needs reconnection)")
            continue
        if item.get("canPost") is False or item.get("status") == "error":
            issues = item.get("issues") if isinstance(item.get("issues"), list) else []
            detail = "; ".join(redact(issue, (api_key,)) for issue in issues[:2])
            suffix = f": {detail}" if detail else ""
            log(f"skipping {platform} (account cannot post{suffix})")
            continue
        validated.append((platform, account_id))
    return validated


def describe_platforms(platforms, configs):
    labels = []
    for platform, _ in platforms:
        if platform == "tiktok":
            labels.append(f"tiktok({configs['tiktok']['privacy_level']})")
        elif platform == "youtube":
            labels.append(f"youtube({configs['youtube']})")
        elif platform == "facebook":
            draft = configs.get("facebook", {}).get("draft")
            labels.append("facebook(reel,draft)" if draft else "facebook(reel)")
        else:
            labels.append(platform)
    return ", ".join(labels)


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
        return base + "\n\n#Reels #arbitrage\n\n" + FACEBOOK_REEL_TELEGRAM_CTA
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


def build_post_payload(platforms, configs, public_url, stats, mode, angle, withdraw_amount):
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
            specific = {"contentType": "reel"}
            if configs.get("facebook", {}).get("draft"):
                specific["facebookSettings"] = {"draft": True}
            target["platformSpecificData"] = specific
        elif platform == "youtube":
            title, description = platform_captions(platform, base, stats, mode, withdraw_amount)
            target["customContent"] = description
            target["platformSpecificData"] = {
                "title": title,
                "visibility": configs["youtube"],
                "madeForKids": False,
                "firstComment": YOUTUBE_FIRST_COMMENT,
            }
        targets.append(target)
    payload = {
        "content": base,
        "mediaItems": [{"url": public_url, "type": "video"}],
        "platforms": targets,
        "publishNow": True,
    }
    if include_tiktok:
        # The two consent flags are true only because the operator explicitly
        # confirmed ZERNIO_TIKTOK_CONSENT_CONFIRMED above.
        payload["tiktokSettings"] = dict(configs["tiktok"])
    return payload


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def idempotency_key_for(date, mode, angle, run_id=None, video_sha256=None):
    logical_date = (date or "").strip() or datetime.now(timezone.utc).date().isoformat()
    if run_id is None:
        run_id = os.environ.get("GITHUB_RUN_ID") or ""
    run_id = str(run_id).strip()
    # Deliberately ignore the workflow attempt number: a rerun of the same
    # workflow run must keep the same key so it replays instead of duplicating.
    if run_id:
        identity = f"run:{run_id}"
    else:
        digest = str(video_sha256 or "").strip().lower()
        if not digest:
            raise ValueError("idempotency key requires GITHUB_RUN_ID or video SHA-256")
        identity = f"video:{digest}"
    seed = f"kalderix-tg-proof:{logical_date}:{mode}:{angle}:{identity}"
    return str(uuid.uuid5(uuid.NAMESPACE_URL, seed))


def log_post_outcome(status, body, api_key):
    data = parse_json(body)
    post = data.get("post") if isinstance(data.get("post"), dict) else {}
    post_id = post.get("_id") or post.get("id") or ""
    post_status = post.get("status") or ""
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
                "errorCategory": item.get("errorCategory"),
            }
            for item in platforms
            if isinstance(item, dict)
        ]
    summary = []
    for item in platform_results:
        if not isinstance(item, dict):
            continue
        label = f"{item.get('platform') or '?'}={item.get('status') or '?'}"
        if item.get("errorCategory"):
            label += f"[{redact(item.get('errorCategory'), (api_key,))}]"
        if item.get("error"):
            label += f" ({redact(item.get('error'), (api_key,))})"
        summary.append(label)
    detail = ", ".join(summary) if summary else "no platform details"
    message = redact(data.get("message") or "", (api_key,))
    if status == 200:
        log(f"post already exists (idempotent replay; no new post created) post_id={post_id or 'unknown'} status={post_status or 'unknown'}; {detail}")
    elif status == 201:
        log(f"published post_id={post_id or 'unknown'} status={post_status or 'published'} (new post created); {detail}" + (f"; {message}" if message else ""))
    elif status == 202:
        log(f"post saved but publish incomplete post_id={post_id or 'unknown'} status={post_status or 'unknown'}; {detail}")
    elif status == 207:
        if post_status == "scheduled":
            log(f"publish deferred post_id={post_id or 'unknown'} status=scheduled (Zernio will retry automatically); {detail}")
        elif post_status == "failed":
            log(f"publish failed post_id={post_id or 'unknown'} status=failed; {detail}")
        else:
            log(f"partially published post_id={post_id or 'unknown'} status={post_status or 'partial'}; {detail}")
    else:
        log(f"POST /posts returned HTTP {status}; {detail}")
    warnings = data.get("warnings")
    if isinstance(warnings, list):
        for warning in warnings:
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
    base_url = (os.environ.get("ZERNIO_API_BASE") or DEFAULT_API_BASE).strip()
    if not valid_api_base(base_url):
        log("skipped (ZERNIO_API_BASE must be an https URL or a localhost http URL)")
        return 0
    platforms, configs = configured_platforms()
    if not platforms:
        log("skipped (no configured platforms with valid configuration and account IDs)")
        return 0
    platforms = validate_connected_accounts(base_url, api_key, platforms)
    if not platforms:
        log("skipped (no configured platforms passed account validation)")
        return 0
    log("cross-posting to " + describe_platforms(platforms, configs))

    stats = load_stats(args.stats)
    size = video_path.stat().st_size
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
    if not isinstance(upload_url, str) or not isinstance(public_url, str):
        log("presign response missing uploadUrl/publicUrl; skipping cross-post")
        return 0
    if not valid_upload_url(upload_url, base_url) or not is_https_url(public_url):
        log("presign response has an invalid uploadUrl/publicUrl; skipping cross-post")
        return 0
    log(f"presigned media ({size} bytes)")

    upload_headers = {
        "Content-Type": VIDEO_CONTENT_TYPE,
        "Content-Length": str(size),
        "User-Agent": "kalderix-tg-proof/1.0",
    }
    status, _, _, error = upload_file_with_retries(
        upload_url, video_path, size, upload_headers, 300
    )
    if status is None or not (200 <= status < 300):
        if error:
            log(f"upload failed (network {error}); skipping post creation")
        else:
            log(f"upload failed (HTTP {status}); skipping post creation")
        return 0
    log("uploaded video")

    payload = build_post_payload(
        platforms, configs, public_url, stats, args.mode, args.angle, args.withdraw_amount
    )
    post_headers = dict(headers)
    run_id = (os.environ.get("GITHUB_RUN_ID") or "").strip()
    video_sha256 = "" if run_id else sha256_file(video_path)
    post_headers["Idempotency-Key"] = idempotency_key_for(
        args.date, args.mode, args.angle, run_id=run_id, video_sha256=video_sha256
    )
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
    if status in (200, 201, 202, 207):
        log_post_outcome(status, body, api_key)
        if any(platform == "youtube" for platform, _ in platforms):
            # YouTube's API does not support pinning comments (Zernio's pin
            # endpoint is TikTok-only), so pinning must be done in YouTube Studio.
            log("youtube first comment enabled after upload; pinning is not supported by the YouTube API (pin manually in YouTube Studio if desired)")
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
