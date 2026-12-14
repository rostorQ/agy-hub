from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
from datetime import time as dt_time

import aiosqlite
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from py_vapid import Vapid
from pywebpush import WebPushException, webpush

from app.config import settings
from app.db import get_db, get_setting, set_setting

logger = logging.getLogger(__name__)


def generate_vapid_keypair() -> tuple[str, str]:
    private_key = ec.generate_private_key(ec.SECP256R1())
    pem_private = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")

    public_bytes = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    public_b64url = base64.urlsafe_b64encode(public_bytes).decode("utf-8").rstrip("=")
    return pem_private, public_b64url


async def ensure_vapid_keys(db: aiosqlite.Connection) -> tuple[str, str]:
    priv = await get_setting(db, "vapid_private_pem")
    pub = await get_setting(db, "vapid_public_key")
    if priv and pub:
        return priv, pub

    priv, pub = generate_vapid_keypair()
    await set_setting(db, "vapid_private_pem", priv)
    await set_setting(db, "vapid_public_key", pub)
    await db.commit()
    logger.info("Generated new VAPID EC P-256 keypair in SQLite.")
    return priv, pub


def _parse_hhmm(value: str, fallback: dt_time) -> dt_time:
    try:
        parts = value.strip().split(":")
        return dt_time(int(parts[0]), int(parts[1]))
    except Exception:
        return fallback


def is_in_dnd_window(
    enabled: bool,
    start_str: str,
    end_str: str,
    priority: str,
    bypass_high: bool,
) -> bool:
    if not enabled:
        return False
    if bypass_high and priority == "high":
        return False

    now_t = settings.now().time()
    start_t = _parse_hhmm(start_str, dt_time(23, 0))
    end_t = _parse_hhmm(end_str, dt_time(7, 0))

    if start_t <= end_t:
        return start_t <= now_t < end_t
    return now_t >= start_t or now_t < end_t


async def get_dnd_config(db: aiosqlite.Connection) -> dict:
    enabled = (await get_setting(db, "dnd_enabled")) == "1"
    start = (await get_setting(db, "dnd_start")) or "23:00"
    end = (await get_setting(db, "dnd_end")) or "07:00"
    bypass_raw = await get_setting(db, "dnd_bypass_high")
    bypass_high = True if bypass_raw is None else bypass_raw == "1"
    return {
        "dnd_enabled": enabled,
        "dnd_start": start,
        "dnd_end": end,
        "dnd_bypass_high": bypass_high,
    }


VALID_VIBRATE_MODES = ("default", "short", "strong", "high_only", "off")


async def get_push_style_config(db: aiosqlite.Connection) -> dict:
    vibrate_mode = (await get_setting(db, "push_vibrate_mode")) or "default"
    if vibrate_mode not in VALID_VIBRATE_MODES:
        vibrate_mode = "default"
    silent = (await get_setting(db, "push_silent")) == "1"
    privacy_mode = (await get_setting(db, "push_privacy_mode")) == "1"
    return {
        "vibrate_mode": vibrate_mode,
        "silent": silent,
        "privacy_mode": privacy_mode,
    }


def _load_vapid_key(vapid_private_pem: str) -> Vapid:
    raw = vapid_private_pem.strip()
    if raw.startswith("-----BEGIN"):
        return Vapid.from_pem(raw.encode("utf-8"))
    return Vapid.from_string(raw)


def _send_single_webpush(
    subscription_info: dict,
    payload_str: str,
    vapid_private_pem: str,
    subject: str,
    urgency: str = "high",
) -> tuple[bool, int | None, str]:
    try:
        vapid_key = _load_vapid_key(vapid_private_pem)
        webpush(
            subscription_info=subscription_info,
            data=payload_str,
            vapid_private_key=vapid_key,
            vapid_claims={"sub": subject},
            headers={"Urgency": urgency},
            ttl=3600,
        )
        return True, 201, ""
    except WebPushException as exc:
        status_code = exc.response.status_code if exc.response is not None else None
        return False, status_code, str(exc)
    except Exception as exc:
        return False, None, str(exc)


def _to_plain_preview(text: str, max_len: int = 200) -> str:
    """Strip markdown syntax into clean plain text suitable for OS push notifications."""
    s = text.replace("\r", "")
    # Remove fenced code block markers while keeping inner content
    s = re.sub(r"```[a-zA-Z0-9_-]*\n?", "", s)
    # Replace markdown images & links
    s = re.sub(r"!\[([^\]]*)\]\([^)]+\)", lambda m: f"[{m.group(1) or '이미지'}]", s)
    s = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", s)
    # Remove markdown table separator rows (e.g. |---|---:|)
    s = re.sub(r"(?m)^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$", "", s)
    # Strip inline code ticks, heading markers, blockquotes, list bullets
    s = re.sub(r"`([^`]+)`", r"\1", s)
    s = re.sub(r"(?m)^\s{0,3}(?:#{1,6}|>+)\s*", "", s)
    s = re.sub(r"(?m)^\s*[-*+]\s+", "• ", s)
    # Strip surrounding emphasis markers while preserving underscores inside identifiers
    s = re.sub(r"(\*\*|__)(.*?)\1", r"\2", s)
    s = re.sub(r"(?<!\w)[*_~]+|[*_~]+(?!\w)", "", s)
    # Tidy table pipes and collapse whitespace
    s = re.sub(r"\s*\|\s*", " · ", s)
    s = re.sub(r"(?:\s*·\s*)+", " · ", s)
    s = re.sub(r"\s+", " ", s).strip(" ·")
    if len(s) > max_len:
        return s[: max_len - 3].rstrip() + "..."
    return s


async def _record_push_logs(
    db: aiosqlite.Connection,
    entries: list[tuple[str, str, str, int | None, str, str]],
) -> None:
    if not entries:
        return
    try:
        await db.executemany(
            """
            INSERT INTO push_delivery_logs
                (title, device_label, status, http_status, error_text, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            entries,
        )
        await db.execute(
            """
            DELETE FROM push_delivery_logs
            WHERE id NOT IN (
                SELECT id FROM push_delivery_logs ORDER BY id DESC LIMIT 100
            )
            """
        )
    except Exception as exc:
        logger.warning("Failed to write push_delivery_logs: %s", exc)


async def send_webpush_notification(
    title: str,
    body: str,
    url: str = "/",
    tag: str = "agy-hub",
    priority: str = "normal",
    ignore_dnd: bool = False,
    message_id: int | None = None,
    topic_name: str = "",
) -> dict:
    short_title = title[:120]
    async with get_db() as db:
        dnd = await get_dnd_config(db)
        style_cfg = await get_push_style_config(db)
        if not ignore_dnd and is_in_dnd_window(
            dnd["dnd_enabled"],
            dnd["dnd_start"],
            dnd["dnd_end"],
            priority,
            dnd["dnd_bypass_high"],
        ):
            await _record_push_logs(
                db,
                [(short_title, "", "skipped_dnd", None, "방해금지 시간으로 발송 생략", settings.now_iso())],
            )
            await db.commit()
            return {"sent": 0, "failed": 0, "skipped_dnd": True, "removed": 0, "errors": []}

        vapid_private, _ = await ensure_vapid_keys(db)
        cursor = await db.execute(
            "SELECT id, endpoint, p256dh, auth, device_label FROM push_subscriptions"
        )
        subs = await cursor.fetchall()
        await cursor.close()

        unread_cur = await db.execute(
            "SELECT COUNT(*) AS cnt FROM messages WHERE is_read = 0 AND is_archived = 0"
        )
        unread_row = await unread_cur.fetchone()
        await unread_cur.close()
        unread_count = int(unread_row["cnt"] or 0) if unread_row else 0

        if not subs:
            await _record_push_logs(
                db,
                [(short_title, "", "no_devices", None, "등록된 푸시 기기 없음", settings.now_iso())],
            )
            await db.commit()
            return {"sent": 0, "failed": 0, "skipped_dnd": False, "removed": 0, "errors": []}

    if style_cfg["privacy_mode"]:
        clean_body = "새 알림이 도착했습니다. 탭하여 확인하세요."
    else:
        clean_body = _to_plain_preview(body, 200) or f"[{topic_name or 'Agy Hub'}] 새 알림이 도착했습니다."

    payload_str = json.dumps(
        {
            "title": title[:120],
            "body": clean_body,
            "url": url,
            "tag": tag,
            "priority": priority,
            "vibrate_mode": style_cfg["vibrate_mode"],
            "silent": style_cfg["silent"],
            "message_id": message_id,
            "topic_name": topic_name,
            "unread_count": unread_count,
            "timestamp": settings.now_iso(),
        },
        ensure_ascii=False,
    )

    domain = settings.app_domain.strip() or "localhost"
    subject = (
        f"mailto:admin@{domain}"
        if "." in domain and not domain.endswith(".local")
        else "mailto:admin@agy-hub.example.com"
    )

    sent = 0
    failed = 0
    errors: list[str] = []
    stale_ids: list[int] = []
    success_ids: list[int] = []
    log_entries: list[tuple[str, str, str, int | None, str, str]] = []
    now_iso = settings.now_iso()

    for sub in subs:
        device_label = str(sub["device_label"] or "")[:100]
        sub_info = {
            "endpoint": str(sub["endpoint"]),
            "keys": {
                "p256dh": str(sub["p256dh"]),
                "auth": str(sub["auth"]),
            },
        }
        ok, status_code, err = await asyncio.to_thread(
            _send_single_webpush,
            sub_info,
            payload_str,
            vapid_private,
            subject,
            "low" if priority == "low" else "high",
        )
        if ok:
            sent += 1
            success_ids.append(int(sub["id"]))
            log_entries.append((short_title, device_label, "sent", status_code or 201, "", now_iso))
        else:
            failed += 1
            logger.warning("WebPush failed for sub %s (status=%s): %s", sub["id"], status_code, err)
            log_entries.append((short_title, device_label, "failed", status_code, err[:300], now_iso))
            if len(errors) < 3:
                errors.append(f"HTTP {status_code}: {err[:160]}" if status_code else err[:160])
            if status_code in (404, 410):
                stale_ids.append(int(sub["id"]))

    async with get_db() as db:
        for sid in stale_ids:
            await db.execute("DELETE FROM push_subscriptions WHERE id = ?", (sid,))
        for sid in success_ids:
            await db.execute(
                "UPDATE push_subscriptions SET last_used_at = ? WHERE id = ?",
                (now_iso, sid),
            )
        await _record_push_logs(db, log_entries)
        await db.commit()

    return {
        "sent": sent,
        "failed": failed,
        "skipped_dnd": False,
        "removed": len(stale_ids),
        "errors": errors,
    }
