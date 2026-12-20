from __future__ import annotations

import asyncio
import json
import logging
import re
from datetime import timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db
from app.events import broker
from app.security import require_auth, require_push_auth
from app.webpush import send_webpush_notification

router = APIRouter(prefix="/api", tags=["messages"])
logger = logging.getLogger(__name__)

SLUG_SANITIZE_RE = re.compile(r"[^a-z0-9_-]+")


def _log_task_exception(task: asyncio.Task[Any]) -> None:
    if task.cancelled():
        return
    exc = task.exception()
    if exc is not None:
        logger.warning("Background WebPush task failed: %s", exc)


class AttachmentItem(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    url: str = Field(..., min_length=1, max_length=1024)
    mime_type: str = Field(default="application/octet-stream", max_length=120)


class PushMessageRequest(BaseModel):
    topic: str = Field(default="general", max_length=40)
    title: str = Field(..., min_length=1, max_length=200)
    body: str = Field(default="", max_length=200000)
    format: str = Field(default="markdown", pattern="^(markdown|json|text)$")
    priority: str | None = Field(default=None, pattern="^(low|normal|high)$")
    tags: list[str] = Field(default_factory=list, max_length=20)
    url: str = Field(default="", max_length=1024)
    attachments: list[AttachmentItem] = Field(default_factory=list, max_length=20)
    source: str | None = Field(default=None, max_length=80)
    notify: bool = True


class MessagePatchRequest(BaseModel):
    is_read: bool | None = None
    is_pinned: bool | None = None
    is_archived: bool | None = None


class MarkAllReadRequest(BaseModel):
    topic: str | None = None


class CleanupMessagesRequest(BaseModel):
    older_than_days: int = Field(default=30, ge=1, le=3650)
    include_unread: bool = False


class BulkMessageIdsRequest(BaseModel):
    ids: list[int] = Field(..., min_length=1, max_length=500)


class BulkMarkReadRequest(BaseModel):
    ids: list[int] = Field(..., min_length=1, max_length=500)
    is_read: bool = True


class BulkArchiveRequest(BaseModel):
    ids: list[int] = Field(..., min_length=1, max_length=500)
    is_archived: bool = True


def _row_to_message(row: Any) -> dict:
    try:
        tags = json.loads(str(row["tags_json"] or "[]"))
    except json.JSONDecodeError:
        tags = []
    try:
        attachments = json.loads(str(row["attachments_json"] or "[]"))
    except json.JSONDecodeError:
        attachments = []
    return {
        "id": int(row["id"]),
        "topic_id": int(row["topic_id"]),
        "topic_slug": str(row["topic_slug"]),
        "topic_name": str(row["topic_name"]),
        "topic_color": str(row["topic_color"]),
        "topic_icon": str(row["topic_icon"]),
        "title": str(row["title"]),
        "body": str(row["body"]),
        "format": str(row["format"]),
        "priority": str(row["priority"]),
        "tags": tags,
        "url": str(row["url"]),
        "attachments": attachments,
        "is_read": bool(row["is_read"]),
        "is_pinned": bool(row["is_pinned"]),
        "is_archived": bool(row["is_archived"]),
        "source": str(row["source"]),
        "created_at": str(row["created_at"]),
    }


def _build_fts_query(raw: str) -> str:
    tokens: list[str] = []
    for part in raw.strip().split():
        cleaned = part.replace('"', "").strip()
        if cleaned:
            tokens.append(cleaned)
    if not tokens:
        return ""
    return " ".join(f'"{t}"*' for t in tokens)


async def ingest_message(
    *,
    topic_slug: str,
    title: str,
    body: str,
    fmt: str = "markdown",
    priority: str | None = None,
    tags: list[str] | None = None,
    url: str = "",
    attachments: list[dict[str, str]] | None = None,
    source: str = "api",
    notify: bool = True,
) -> dict:
    clean_slug = SLUG_SANITIZE_RE.sub("-", topic_slug.strip().lower()).strip("-") or "general"
    clean_tags = [t.strip()[:40] for t in (tags or []) if t.strip()]
    tags_json = json.dumps(clean_tags, ensure_ascii=False)
    tags_text = " ".join(clean_tags)
    attachments_json = json.dumps(attachments or [], ensure_ascii=False)
    now_iso = settings.now_iso()

    async with get_db() as db:
        cur = await db.execute(
            "SELECT id, slug, name, icon, color, priority_default, notify_enabled FROM topics WHERE slug = ?",
            (clean_slug,),
        )
        topic_row = await cur.fetchone()
        await cur.close()

        if not topic_row:
            order_cur = await db.execute("SELECT COALESCE(MAX(sort_order), 0) AS mx FROM topics")
            order_row = await order_cur.fetchone()
            await order_cur.close()
            next_order = int(order_row["mx"] or 0) + 10
            t_cur = await db.execute(
                """
                INSERT INTO topics (slug, name, icon, color, priority_default, notify_enabled, sort_order, created_at)
                VALUES (?, ?, 'bell', '#8b5cf6', 'normal', 1, ?, ?)
                """,
                (clean_slug, clean_slug, next_order, now_iso),
            )
            topic_id = int(t_cur.lastrowid)
            topic_name = clean_slug
            topic_icon = "bell"
            topic_color = "#8b5cf6"
            topic_priority = "normal"
            topic_notify = True
        else:
            topic_id = int(topic_row["id"])
            topic_name = str(topic_row["name"])
            topic_icon = str(topic_row["icon"])
            topic_color = str(topic_row["color"])
            topic_priority = str(topic_row["priority_default"])
            topic_notify = bool(topic_row["notify_enabled"])

        effective_priority = priority or topic_priority

        # Apply user-defined keyword rules (mute push / auto-read / auto-archive)
        rule_mute = False
        rule_read = False
        rule_archive = False
        haystack = f"{title}\n{body}".lower()
        rule_cur = await db.execute(
            "SELECT id, topic_slug, keyword, action FROM message_rules WHERE is_active = 1"
        )
        rule_rows = await rule_cur.fetchall()
        await rule_cur.close()
        matched_rule_ids: list[int] = []
        for rule in rule_rows:
            rule_topic = str(rule["topic_slug"] or "")
            if rule_topic and rule_topic != clean_slug:
                continue
            if str(rule["keyword"]).lower() not in haystack:
                continue
            matched_rule_ids.append(int(rule["id"]))
            action = str(rule["action"])
            if action == "mute_push":
                rule_mute = True
            elif action == "auto_read":
                rule_read = True
            elif action == "auto_archive":
                rule_archive = True
        if matched_rule_ids:
            id_marks = ",".join("?" for _ in matched_rule_ids)
            await db.execute(
                f"UPDATE message_rules SET hit_count = hit_count + 1 WHERE id IN ({id_marks})",
                matched_rule_ids,
            )

        m_cur = await db.execute(
            """
            INSERT INTO messages
                (topic_id, title, body, format, priority, tags_json, tags_text, url, attachments_json, source, created_at, is_read, is_archived)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                topic_id,
                title.strip(),
                body,
                fmt,
                effective_priority,
                tags_json,
                tags_text,
                url.strip(),
                attachments_json,
                source[:80],
                now_iso,
                1 if rule_read else 0,
                1 if rule_archive else 0,
            ),
        )
        msg_id = int(m_cur.lastrowid)
        await db.commit()

    message = {
        "id": msg_id,
        "topic_id": topic_id,
        "topic_slug": clean_slug,
        "topic_name": topic_name,
        "topic_color": topic_color,
        "topic_icon": topic_icon,
        "title": title.strip(),
        "body": body,
        "format": fmt,
        "priority": effective_priority,
        "tags": clean_tags,
        "url": url.strip(),
        "attachments": attachments or [],
        "is_read": rule_read,
        "is_pinned": False,
        "is_archived": rule_archive,
        "source": source[:80],
        "created_at": now_iso,
    }

    await broker.publish("message.created", message)

    if notify and topic_notify and effective_priority != "low" and not rule_mute:
        preview = body[:600] if body else f"[{topic_name}] 새 알림이 도착했습니다."
        task = asyncio.create_task(
            send_webpush_notification(
                title=f"[{topic_name}] {title.strip()}",
                body=preview,
                url=f"/?msg={msg_id}",
                tag=f"msg-{msg_id}",
                priority=effective_priority,
                message_id=msg_id,
                topic_name=topic_name,
            )
        )
        task.add_done_callback(_log_task_exception)

    return message


@router.post("/push", status_code=status.HTTP_201_CREATED)
async def receive_push(
    payload: PushMessageRequest,
    actor: dict = Depends(require_push_auth),
) -> dict:
    message = await ingest_message(
        topic_slug=payload.topic,
        title=payload.title,
        body=payload.body,
        fmt=payload.format,
        priority=payload.priority,
        tags=payload.tags,
        url=payload.url,
        attachments=[a.model_dump() for a in payload.attachments],
        source=payload.source or str(actor.get("actor", "api")),
        notify=payload.notify,
    )
    return {"ok": True, "message": message}


@router.get("/messages", dependencies=[Depends(require_auth)])
async def list_messages(
    topic: str | None = Query(default=None),
    q: str | None = Query(default=None),
    unread_only: bool = Query(default=False),
    pinned_only: bool = Query(default=False),
    archived: bool = Query(default=False),
    priority: str | None = Query(default=None, pattern="^(low|normal|high)$"),
    limit: int = Query(default=40, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> dict:
    where: list[str] = ["m.is_archived = ?"]
    params: list[Any] = [1 if archived else 0]

    if topic and topic != "all":
        where.append("t.slug = ?")
        params.append(topic.strip().lower())

    if unread_only:
        where.append("m.is_read = 0")

    if pinned_only:
        where.append("m.is_pinned = 1")

    if priority:
        where.append("m.priority = ?")
        params.append(priority)

    if q and q.strip():
        clean_q = q.strip()
        fts_q = _build_fts_query(clean_q)
        like_pat = f"%{clean_q}%"
        if fts_q:
            where.append(
                "(m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?) "
                "OR m.title LIKE ? OR m.body LIKE ? OR m.tags_text LIKE ?)"
            )
            params.extend([fts_q, like_pat, like_pat, like_pat])
        else:
            where.append("(m.title LIKE ? OR m.body LIKE ? OR m.tags_text LIKE ?)")
            params.extend([like_pat, like_pat, like_pat])

    where_sql = " AND ".join(where)

    async with get_db() as db:
        count_cur = await db.execute(
            f"""
            SELECT COUNT(*) AS cnt
            FROM messages m
            JOIN topics t ON t.id = m.topic_id
            WHERE {where_sql}
            """,
            params,
        )
        total = int((await count_cur.fetchone())["cnt"] or 0)
        await count_cur.close()

        cur = await db.execute(
            f"""
            SELECT
                m.*,
                t.slug AS topic_slug,
                t.name AS topic_name,
                t.color AS topic_color,
                t.icon AS topic_icon
            FROM messages m
            JOIN topics t ON t.id = m.topic_id
            WHERE {where_sql}
            ORDER BY m.is_pinned DESC, m.id DESC
            LIMIT ? OFFSET ?
            """,
            [*params, limit, offset],
        )
        rows = await cur.fetchall()
        await cur.close()

    return {
        "total": total,
        "items": [_row_to_message(r) for r in rows],
    }


@router.get("/messages/{message_id}", dependencies=[Depends(require_auth)])
async def get_message(message_id: int) -> dict:
    async with get_db() as db:
        cur = await db.execute(
            """
            SELECT
                m.*,
                t.slug AS topic_slug,
                t.name AS topic_name,
                t.color AS topic_color,
                t.icon AS topic_icon
            FROM messages m
            JOIN topics t ON t.id = m.topic_id
            WHERE m.id = ?
            """,
            (message_id,),
        )
        row = await cur.fetchone()
        await cur.close()
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="메시지를 찾을 수 없습니다.")
    return _row_to_message(row)


@router.patch("/messages/{message_id}", dependencies=[Depends(require_auth)])
async def patch_message(message_id: int, payload: MessagePatchRequest) -> dict:
    async with get_db() as db:
        cur = await db.execute("SELECT is_read, is_pinned, is_archived FROM messages WHERE id = ?", (message_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="메시지를 찾을 수 없습니다.")

        is_read = int(payload.is_read) if payload.is_read is not None else int(row["is_read"])
        is_pinned = int(payload.is_pinned) if payload.is_pinned is not None else int(row["is_pinned"])
        is_archived = int(payload.is_archived) if payload.is_archived is not None else int(row["is_archived"])

        await db.execute(
            "UPDATE messages SET is_read = ?, is_pinned = ?, is_archived = ? WHERE id = ?",
            (is_read, is_pinned, is_archived, message_id),
        )
        await db.commit()

        full_cur = await db.execute(
            """
            SELECT
                m.*,
                t.slug AS topic_slug,
                t.name AS topic_name,
                t.color AS topic_color,
                t.icon AS topic_icon
            FROM messages m
            JOIN topics t ON t.id = m.topic_id
            WHERE m.id = ?
            """,
            (message_id,),
        )
        updated = _row_to_message(await full_cur.fetchone())
        await full_cur.close()

    await broker.publish("message.updated", updated)
    return updated


@router.post("/messages/mark-all-read", dependencies=[Depends(require_auth)])
async def mark_all_read(payload: MarkAllReadRequest) -> dict:
    async with get_db() as db:
        if payload.topic and payload.topic != "all":
            cur = await db.execute(
                """
                UPDATE messages
                SET is_read = 1
                WHERE is_read = 0 AND is_archived = 0
                  AND topic_id = (SELECT id FROM topics WHERE slug = ?)
                """,
                (payload.topic.strip().lower(),),
            )
        else:
            cur = await db.execute(
                "UPDATE messages SET is_read = 1 WHERE is_read = 0 AND is_archived = 0"
            )
        updated_count = cur.rowcount
        await db.commit()

    await broker.publish("messages.marked_read", {"topic": payload.topic or "all", "count": updated_count})
    return {"updated": updated_count}


@router.post("/messages/cleanup", dependencies=[Depends(require_auth)])
async def cleanup_old_messages(payload: CleanupMessagesRequest) -> dict:
    cutoff = (settings.now() - timedelta(days=payload.older_than_days)).isoformat(
        timespec="seconds"
    )
    async with get_db() as db:
        if payload.include_unread:
            cur = await db.execute(
                """
                DELETE FROM messages
                WHERE is_pinned = 0 AND created_at < ?
                """,
                (cutoff,),
            )
        else:
            cur = await db.execute(
                """
                DELETE FROM messages
                WHERE is_pinned = 0
                  AND (is_read = 1 OR is_archived = 1)
                  AND created_at < ?
                """,
                (cutoff,),
            )
        deleted_count = cur.rowcount
        await db.commit()

    await broker.publish("message.deleted", {"cleaned": deleted_count})
    return {"deleted": deleted_count, "cutoff": cutoff}


def _dedupe_positive_ids(raw_ids: list[int]) -> list[int]:
    return list(dict.fromkeys(i for i in raw_ids if i > 0))


@router.post("/messages/bulk-delete", dependencies=[Depends(require_auth)])
async def bulk_delete_messages(payload: BulkMessageIdsRequest) -> dict:
    unique_ids = _dedupe_positive_ids(payload.ids)
    if not unique_ids:
        return {"deleted": 0, "ids": []}

    placeholders = ",".join("?" for _ in unique_ids)
    async with get_db() as db:
        cur = await db.execute(
            f"DELETE FROM messages WHERE id IN ({placeholders})",
            unique_ids,
        )
        deleted_count = cur.rowcount
        await db.commit()

    await broker.publish("message.deleted", {"ids": unique_ids, "count": deleted_count})
    return {"deleted": deleted_count, "ids": unique_ids}


@router.post("/messages/bulk-read", dependencies=[Depends(require_auth)])
async def bulk_mark_read(payload: BulkMarkReadRequest) -> dict:
    unique_ids = _dedupe_positive_ids(payload.ids)
    if not unique_ids:
        return {"updated": 0, "ids": []}

    placeholders = ",".join("?" for _ in unique_ids)
    read_flag = 1 if payload.is_read else 0
    async with get_db() as db:
        cur = await db.execute(
            f"UPDATE messages SET is_read = ? WHERE id IN ({placeholders})",
            [read_flag, *unique_ids],
        )
        updated_count = cur.rowcount
        await db.commit()

    await broker.publish(
        "messages.marked_read",
        {"ids": unique_ids, "is_read": payload.is_read, "count": updated_count},
    )
    return {"updated": updated_count, "ids": unique_ids}


@router.post("/messages/bulk-archive", dependencies=[Depends(require_auth)])
async def bulk_archive_messages(payload: BulkArchiveRequest) -> dict:
    unique_ids = _dedupe_positive_ids(payload.ids)
    if not unique_ids:
        return {"updated": 0, "ids": []}

    placeholders = ",".join("?" for _ in unique_ids)
    archive_flag = 1 if payload.is_archived else 0
    async with get_db() as db:
        cur = await db.execute(
            f"UPDATE messages SET is_archived = ? WHERE id IN ({placeholders})",
            [archive_flag, *unique_ids],
        )
        updated_count = cur.rowcount
        await db.commit()

    await broker.publish(
        "message.updated",
        {"ids": unique_ids, "is_archived": payload.is_archived, "count": updated_count},
    )
    return {"updated": updated_count, "ids": unique_ids}


@router.delete("/messages/by-topic/{topic_slug}", dependencies=[Depends(require_auth)])
async def delete_messages_by_topic(topic_slug: str) -> dict:
    clean_slug = (topic_slug or "").strip().lower()
    if not clean_slug:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="삭제할 토픽이 비어 있습니다.")
    async with get_db() as db:
        cur = await db.execute("DELETE FROM messages WHERE LOWER(topic_slug) = ?", (clean_slug,))
        deleted_count = cur.rowcount
        await db.commit()
    await broker.publish("message.deleted", {"topic_slug": clean_slug, "count": deleted_count})
    return {"deleted": deleted_count, "topic_slug": clean_slug}


@router.delete("/messages/{message_id}", dependencies=[Depends(require_auth)])
async def delete_message(message_id: int) -> dict:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM messages WHERE id = ?", (message_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="메시지를 찾을 수 없습니다.")
    await broker.publish("message.deleted", {"id": message_id})
    return {"deleted": True, "id": message_id}


@router.get("/events", dependencies=[Depends(require_auth)])
async def sse_events() -> StreamingResponse:
    return StreamingResponse(
        broker.subscribe(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
