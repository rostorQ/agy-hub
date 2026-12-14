from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db
from app.security import require_auth

router = APIRouter(prefix="/api/rules", tags=["rules"], dependencies=[Depends(require_auth)])

RULE_ACTIONS = ("mute_push", "auto_read", "auto_archive")
MAX_RULES = 50


class RuleCreateRequest(BaseModel):
    name: str = Field(default="", max_length=80)
    topic_slug: str = Field(default="", max_length=40)
    keyword: str = Field(..., min_length=1, max_length=120)
    action: str = Field(..., pattern="^(mute_push|auto_read|auto_archive)$")


class RulePatchRequest(BaseModel):
    is_active: bool | None = None


def _row_to_rule(row: Any) -> dict:
    return {
        "id": int(row["id"]),
        "name": str(row["name"]),
        "topic_slug": str(row["topic_slug"]),
        "keyword": str(row["keyword"]),
        "action": str(row["action"]),
        "is_active": bool(row["is_active"]),
        "hit_count": int(row["hit_count"]),
        "created_at": str(row["created_at"]),
    }


@router.get("")
async def list_rules() -> dict:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM message_rules ORDER BY id DESC")
        rows = await cur.fetchall()
        await cur.close()
    return {"items": [_row_to_rule(r) for r in rows]}


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_rule(payload: RuleCreateRequest) -> dict:
    keyword = payload.keyword.strip()
    if not keyword:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="키워드를 입력해 주세요.")
    topic_slug = payload.topic_slug.strip().lower()

    async with get_db() as db:
        count_cur = await db.execute("SELECT COUNT(*) AS cnt FROM message_rules")
        total = int((await count_cur.fetchone())["cnt"] or 0)
        await count_cur.close()
        if total >= MAX_RULES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"규칙은 최대 {MAX_RULES}개까지 만들 수 있습니다.",
            )
        cur = await db.execute(
            """
            INSERT INTO message_rules (name, topic_slug, keyword, action, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (payload.name.strip(), topic_slug, keyword, payload.action, settings.now_iso()),
        )
        rule_id = int(cur.lastrowid)
        await db.commit()
        row_cur = await db.execute("SELECT * FROM message_rules WHERE id = ?", (rule_id,))
        row = await row_cur.fetchone()
        await row_cur.close()
    return _row_to_rule(row)


@router.patch("/{rule_id}")
async def patch_rule(rule_id: int, payload: RulePatchRequest) -> dict:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM message_rules WHERE id = ?", (rule_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="규칙을 찾을 수 없습니다.")
        is_active = int(payload.is_active) if payload.is_active is not None else int(row["is_active"])
        await db.execute("UPDATE message_rules SET is_active = ? WHERE id = ?", (is_active, rule_id))
        await db.commit()
        row_cur = await db.execute("SELECT * FROM message_rules WHERE id = ?", (rule_id,))
        updated = await row_cur.fetchone()
        await row_cur.close()
    return _row_to_rule(updated)


@router.delete("/{rule_id}")
async def delete_rule(rule_id: int) -> dict:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM message_rules WHERE id = ?", (rule_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="규칙을 찾을 수 없습니다.")
    return {"deleted": True, "id": rule_id}
