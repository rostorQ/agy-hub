from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db
from app.security import generate_api_key, require_auth

router = APIRouter(prefix="/api/keys", tags=["api_keys"], dependencies=[Depends(require_auth)])

VALID_SCOPES = {"push:write", "agy:worker", "ops:exec"}


class CreateApiKeyRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    scopes: list[str] = Field(default_factory=lambda: ["push:write"])


@router.get("")
async def list_api_keys() -> dict:
    async with get_db() as db:
        cursor = await db.execute(
            """
            SELECT id, name, key_prefix, scopes, is_active, created_at, last_used_at
            FROM api_keys
            ORDER BY id DESC
            """
        )
        rows = await cursor.fetchall()
        await cursor.close()

    return {
        "items": [
            {
                "id": int(r["id"]),
                "name": str(r["name"]),
                "key_prefix": str(r["key_prefix"]),
                "scopes": [s for s in str(r["scopes"]).split(",") if s],
                "is_active": bool(r["is_active"]),
                "created_at": str(r["created_at"]),
                "last_used_at": str(r["last_used_at"]) if r["last_used_at"] else None,
            }
            for r in rows
        ]
    }


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_api_key(payload: CreateApiKeyRequest) -> dict:
    clean_scopes = sorted({s.strip() for s in payload.scopes if s.strip() in VALID_SCOPES})
    if not clean_scopes:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="유효한 권한(push:write 또는 agy:worker)을 하나 이상 선택하세요.",
        )

    raw_key, key_prefix, key_hash = generate_api_key()
    now_iso = settings.now_iso()
    scopes_str = ",".join(clean_scopes)

    async with get_db() as db:
        cur = await db.execute(
            """
            INSERT INTO api_keys (name, key_prefix, key_hash, scopes, is_active, created_at)
            VALUES (?, ?, ?, ?, 1, ?)
            """,
            (payload.name.strip(), key_prefix, key_hash, scopes_str, now_iso),
        )
        key_id = int(cur.lastrowid)
        await db.commit()

    return {
        "id": key_id,
        "name": payload.name.strip(),
        "key_prefix": key_prefix,
        "raw_key": raw_key,
        "scopes": clean_scopes,
        "created_at": now_iso,
        "notice": "이 키는 지금 한 번만 표시됩니다. 안전한 곳에 보관하세요.",
    }


@router.delete("/{key_id}")
async def delete_api_key(key_id: int) -> dict:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM api_keys WHERE id = ?", (key_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="API 키를 찾을 수 없습니다.")
    return {"deleted": True, "id": key_id}
