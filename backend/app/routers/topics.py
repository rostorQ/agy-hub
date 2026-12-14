from __future__ import annotations

import re

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db
from app.events import broker
from app.security import require_auth

router = APIRouter(prefix="/api/topics", tags=["topics"], dependencies=[Depends(require_auth)])

SLUG_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")


class TopicCreateRequest(BaseModel):
    slug: str = Field(..., min_length=1, max_length=40)
    name: str = Field(..., min_length=1, max_length=60)
    icon: str = Field(default="bell", max_length=32)
    color: str = Field(default="#6366f1", max_length=16)
    priority_default: str = Field(default="normal", pattern="^(low|normal|high)$")
    notify_enabled: bool = True


class TopicUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=60)
    icon: str | None = Field(default=None, max_length=32)
    color: str | None = Field(default=None, max_length=16)
    priority_default: str | None = Field(default=None, pattern="^(low|normal|high)$")
    notify_enabled: bool | None = None


@router.get("")
async def list_topics() -> dict:
    async with get_db() as db:
        cursor = await db.execute(
            """
            SELECT
                t.id,
                t.slug,
                t.name,
                t.icon,
                t.color,
                t.priority_default,
                t.notify_enabled,
                t.sort_order,
                COUNT(m.id) AS total_count,
                SUM(CASE WHEN m.is_read = 0 AND m.is_archived = 0 THEN 1 ELSE 0 END) AS unread_count
            FROM topics t
            LEFT JOIN messages m ON m.topic_id = t.id AND m.is_archived = 0
            GROUP BY t.id
            ORDER BY t.sort_order ASC, t.id ASC
            """
        )
        rows = await cursor.fetchall()
        await cursor.close()

    return {
        "items": [
            {
                "id": int(r["id"]),
                "slug": str(r["slug"]),
                "name": str(r["name"]),
                "icon": str(r["icon"]),
                "color": str(r["color"]),
                "priority_default": str(r["priority_default"]),
                "notify_enabled": bool(r["notify_enabled"]),
                "sort_order": int(r["sort_order"]),
                "total_count": int(r["total_count"] or 0),
                "unread_count": int(r["unread_count"] or 0),
            }
            for r in rows
        ]
    }


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_topic(payload: TopicCreateRequest) -> dict:
    slug = payload.slug.strip().lower()
    if not SLUG_PATTERN.match(slug):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="slug는 영문 소문자, 숫자, 하이픈(-), 밑줄(_)만 사용할 수 있습니다.",
        )

    now_iso = settings.now_iso()
    async with get_db() as db:
        cursor = await db.execute("SELECT id FROM topics WHERE slug = ?", (slug,))
        if await cursor.fetchone():
            await cursor.close()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"이미 존재하는 토픽 slug입니다: {slug}",
            )
        await cursor.close()

        order_cur = await db.execute("SELECT COALESCE(MAX(sort_order), 0) AS mx FROM topics")
        order_row = await order_cur.fetchone()
        await order_cur.close()
        next_order = int(order_row["mx"] or 0) + 10

        cur = await db.execute(
            """
            INSERT INTO topics
                (slug, name, icon, color, priority_default, notify_enabled, sort_order, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                slug,
                payload.name.strip(),
                payload.icon.strip() or "bell",
                payload.color.strip() or "#6366f1",
                payload.priority_default,
                1 if payload.notify_enabled else 0,
                next_order,
                now_iso,
            ),
        )
        topic_id = int(cur.lastrowid)
        await db.commit()

    topic = {
        "id": topic_id,
        "slug": slug,
        "name": payload.name.strip(),
        "icon": payload.icon.strip() or "bell",
        "color": payload.color.strip() or "#6366f1",
        "priority_default": payload.priority_default,
        "notify_enabled": payload.notify_enabled,
        "total_count": 0,
        "unread_count": 0,
    }
    await broker.publish("topic.created", topic)
    return topic


@router.patch("/{topic_id}")
async def update_topic(topic_id: int, payload: TopicUpdateRequest) -> dict:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM topics WHERE id = ?", (topic_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="토픽을 찾을 수 없습니다.")

        name = payload.name.strip() if payload.name is not None else str(row["name"])
        icon = payload.icon.strip() if payload.icon is not None else str(row["icon"])
        color = payload.color.strip() if payload.color is not None else str(row["color"])
        priority = payload.priority_default if payload.priority_default is not None else str(row["priority_default"])
        notify = (
            (1 if payload.notify_enabled else 0)
            if payload.notify_enabled is not None
            else int(row["notify_enabled"])
        )

        await db.execute(
            """
            UPDATE topics
            SET name = ?, icon = ?, color = ?, priority_default = ?, notify_enabled = ?
            WHERE id = ?
            """,
            (name, icon, color, priority, notify, topic_id),
        )
        await db.commit()

    result = {
        "id": topic_id,
        "slug": str(row["slug"]),
        "name": name,
        "icon": icon,
        "color": color,
        "priority_default": priority,
        "notify_enabled": bool(notify),
    }
    await broker.publish("topic.updated", result)
    return result


@router.delete("/{topic_id}")
async def delete_topic(topic_id: int) -> dict:
    async with get_db() as db:
        cur = await db.execute("SELECT slug FROM topics WHERE id = ?", (topic_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="토픽을 찾을 수 없습니다.")
        if str(row["slug"]) in ("agy", "general"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="기본 시스템 토픽(agy, general)은 삭제할 수 없습니다.",
            )

        await db.execute("DELETE FROM topics WHERE id = ?", (topic_id,))
        await db.commit()

    await broker.publish("topic.deleted", {"id": topic_id})
    return {"deleted": True, "id": topic_id}
