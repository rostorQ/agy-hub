from __future__ import annotations

import platform

from fastapi import APIRouter, Depends

from app import __version__
from app.config import settings
from app.db import get_db
from app.security import require_auth

router = APIRouter(prefix="/api", tags=["system"])


@router.get("/health")
async def health() -> dict:
    return {
        "status": "ok",
        "version": __version__,
        "arch": platform.machine(),
        "time_kst": settings.now_iso(),
    }


@router.get("/dashboard/summary", dependencies=[Depends(require_auth)])
async def dashboard_summary() -> dict:
    async with get_db() as db:
        topics_cursor = await db.execute(
            """
            SELECT
                t.id,
                t.slug,
                t.name,
                t.icon,
                t.color,
                t.priority_default,
                t.notify_enabled,
                COUNT(m.id) AS total_count,
                SUM(CASE WHEN m.is_read = 0 AND m.is_archived = 0 THEN 1 ELSE 0 END) AS unread_count
            FROM topics t
            LEFT JOIN messages m ON m.topic_id = t.id AND m.is_archived = 0
            GROUP BY t.id
            ORDER BY t.sort_order ASC, t.id ASC
            """
        )
        topic_rows = await topics_cursor.fetchall()
        await topics_cursor.close()

        stats_cursor = await db.execute(
            """
            SELECT
                (SELECT COUNT(*) FROM messages WHERE is_archived = 0) AS total_messages,
                (SELECT COUNT(*) FROM messages WHERE is_read = 0 AND is_archived = 0) AS unread_messages,
                (SELECT COUNT(*) FROM push_subscriptions) AS push_devices,
                (SELECT COUNT(*) FROM api_keys WHERE is_active = 1) AS active_api_keys,
                (SELECT COUNT(*) FROM agy_jobs WHERE status IN ('queued', 'running')) AS active_agy_jobs
            """
        )
        stats_row = await stats_cursor.fetchone()
        await stats_cursor.close()

    return {
        "app_name": settings.app_name,
        "version": __version__,
        "phase": "v1.0 (Push · PWA · Agy 연동 완료)",
        "arch": platform.machine(),
        "timezone": settings.tz,
        "time_kst": settings.now_iso(),
        "stats": {
            "total_messages": int(stats_row["total_messages"] or 0),
            "unread_messages": int(stats_row["unread_messages"] or 0),
            "push_devices": int(stats_row["push_devices"] or 0),
            "active_api_keys": int(stats_row["active_api_keys"] or 0),
            "active_agy_jobs": int(stats_row["active_agy_jobs"] or 0),
        },
        "topics": [
            {
                "id": int(row["id"]),
                "slug": str(row["slug"]),
                "name": str(row["name"]),
                "icon": str(row["icon"]),
                "color": str(row["color"]),
                "priority_default": str(row["priority_default"]),
                "notify_enabled": bool(row["notify_enabled"]),
                "total_count": int(row["total_count"] or 0),
                "unread_count": int(row["unread_count"] or 0),
            }
            for row in topic_rows
        ],
    }
