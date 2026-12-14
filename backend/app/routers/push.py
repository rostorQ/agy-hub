from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db, set_setting
from app.security import require_auth
from app.webpush import (
    ensure_vapid_keys,
    get_dnd_config,
    get_push_style_config,
    send_webpush_notification,
)

router = APIRouter(prefix="/api/push", tags=["webpush"], dependencies=[Depends(require_auth)])


class PushKeys(BaseModel):
    p256dh: str = Field(..., min_length=10)
    auth: str = Field(..., min_length=10)


class SubscribeRequest(BaseModel):
    endpoint: str = Field(..., min_length=10, max_length=2048)
    keys: PushKeys
    device_label: str = Field(default="Android / Web Device", max_length=100)


class DndUpdateRequest(BaseModel):
    dnd_enabled: bool
    dnd_start: str = Field(default="23:00", pattern=r"^\d{2}:\d{2}$")
    dnd_end: str = Field(default="07:00", pattern=r"^\d{2}:\d{2}$")
    dnd_bypass_high: bool = True


class PushStyleUpdateRequest(BaseModel):
    vibrate_mode: str = Field(default="default", pattern="^(default|short|strong|high_only|off)$")
    silent: bool = False
    privacy_mode: bool = False


@router.get("/config")
async def get_push_config() -> dict:
    async with get_db() as db:
        _, vapid_public = await ensure_vapid_keys(db)
        dnd = await get_dnd_config(db)
        style_cfg = await get_push_style_config(db)
        cur = await db.execute(
            """
            SELECT id, endpoint, device_label, user_agent, created_at, last_used_at
            FROM push_subscriptions
            ORDER BY id DESC
            """
        )
        rows = await cur.fetchall()
        await cur.close()

    return {
        "vapid_public_key": vapid_public,
        **dnd,
        **style_cfg,
        "subscriptions": [
            {
                "id": int(r["id"]),
                "endpoint_preview": str(r["endpoint"])[:64] + "...",
                "endpoint": str(r["endpoint"]),
                "device_label": str(r["device_label"]),
                "user_agent": str(r["user_agent"]),
                "created_at": str(r["created_at"]),
                "last_used_at": str(r["last_used_at"]) if r["last_used_at"] else None,
            }
            for r in rows
        ],
    }


@router.post("/subscribe", status_code=status.HTTP_201_CREATED)
async def subscribe_push(payload: SubscribeRequest, request: Request) -> dict:
    now_iso = settings.now_iso()
    user_agent = request.headers.get("user-agent", "")[:255]
    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO push_subscriptions
                (endpoint, p256dh, auth, device_label, user_agent, created_at, last_used_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(endpoint) DO UPDATE SET
                p256dh = excluded.p256dh,
                auth = excluded.auth,
                device_label = excluded.device_label,
                user_agent = excluded.user_agent,
                last_used_at = excluded.last_used_at
            """,
            (
                payload.endpoint,
                payload.keys.p256dh,
                payload.keys.auth,
                payload.device_label.strip() or "Android / Web Device",
                user_agent,
                now_iso,
                now_iso,
            ),
        )
        await db.commit()
    return {"subscribed": True}


@router.delete("/subscribe/{sub_id}")
async def unsubscribe_push(sub_id: int) -> dict:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM push_subscriptions WHERE id = ?", (sub_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="구독 기기를 찾을 수 없습니다.")
    return {"deleted": True, "id": sub_id}


@router.patch("/dnd")
async def update_dnd(payload: DndUpdateRequest) -> dict:
    async with get_db() as db:
        await set_setting(db, "dnd_enabled", "1" if payload.dnd_enabled else "0")
        await set_setting(db, "dnd_start", payload.dnd_start)
        await set_setting(db, "dnd_end", payload.dnd_end)
        await set_setting(db, "dnd_bypass_high", "1" if payload.dnd_bypass_high else "0")
        await db.commit()
    return payload.model_dump()


@router.patch("/style")
async def update_push_style(payload: PushStyleUpdateRequest) -> dict:
    async with get_db() as db:
        await set_setting(db, "push_vibrate_mode", payload.vibrate_mode)
        await set_setting(db, "push_silent", "1" if payload.silent else "0")
        await set_setting(db, "push_privacy_mode", "1" if payload.privacy_mode else "0")
        await db.commit()
    return payload.model_dump()


@router.post("/test")
async def test_push() -> dict:
    result = await send_webpush_notification(
        title="Agy Hub 테스트 알림",
        body="안드로이드/웹 푸시 알림이 정상적으로 연결되었습니다!",
        url="/",
        tag="agy-hub-test",
        priority="high",
        ignore_dnd=True,
    )
    return result


@router.get("/logs")
async def get_push_logs(limit: int = 20) -> dict:
    safe_limit = max(1, min(limit, 100))
    async with get_db() as db:
        cur = await db.execute(
            """
            SELECT id, title, device_label, status, http_status, error_text, created_at
            FROM push_delivery_logs
            ORDER BY id DESC
            LIMIT ?
            """,
            (safe_limit,),
        )
        rows = await cur.fetchall()
        await cur.close()
    return {
        "items": [
            {
                "id": int(r["id"]),
                "title": str(r["title"]),
                "device_label": str(r["device_label"]),
                "status": str(r["status"]),
                "http_status": int(r["http_status"]) if r["http_status"] is not None else None,
                "error_text": str(r["error_text"]),
                "created_at": str(r["created_at"]),
            }
            for r in rows
        ]
    }


@router.delete("/logs")
async def clear_push_logs() -> dict:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM push_delivery_logs")
        deleted = cur.rowcount
        await db.commit()
    return {"deleted": deleted}
