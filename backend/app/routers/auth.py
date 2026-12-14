from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db, get_setting, set_setting
from app.security import (
    MAX_PIN_LENGTH,
    MIN_PIN_LENGTH,
    check_lockout,
    clear_session_cookie,
    create_session_token,
    get_client_ip,
    get_effective_session_secret,
    get_pin_hash,
    hash_pin,
    is_request_authenticated,
    record_auth_failure,
    record_auth_success,
    require_auth,
    set_session_cookie,
    validate_pin_format,
    verify_pin,
)

router = APIRouter(prefix="/api/auth", tags=["auth"])


class PinVerifyRequest(BaseModel):
    pin: str = Field(..., min_length=1, max_length=32)


class ChangePinRequest(BaseModel):
    current_pin: str = Field(..., min_length=1, max_length=32)
    new_pin: str = Field(..., min_length=MIN_PIN_LENGTH, max_length=MAX_PIN_LENGTH)


@router.get("/status")
async def auth_status(request: Request) -> dict:
    client_ip = get_client_ip(request)
    async with get_db() as db:
        pin_hash = await get_pin_hash(db)
        pin_len_raw = await get_setting(db, "pin_length")
        authenticated = await is_request_authenticated(request, db)
        locked, retry_after = await check_lockout(db, client_ip)

    try:
        pin_length = int(pin_len_raw) if pin_len_raw else MIN_PIN_LENGTH
    except ValueError:
        pin_length = MIN_PIN_LENGTH
    pin_length = max(MIN_PIN_LENGTH, min(pin_length, MAX_PIN_LENGTH))

    return {
        "authenticated": authenticated,
        "pin_configured": bool(pin_hash),
        "locked": locked,
        "retry_after_seconds": retry_after,
        "pin_length": pin_length,
        "min_pin_length": MIN_PIN_LENGTH,
        "max_pin_length": MAX_PIN_LENGTH,
        "app_name": settings.app_name,
        "time_kst": settings.now_iso(),
    }


@router.post("/verify")
async def verify_pin_endpoint(
    payload: PinVerifyRequest,
    request: Request,
    response: Response,
) -> dict:
    client_ip = get_client_ip(request)
    user_agent = request.headers.get("user-agent", "")

    async with get_db() as db:
        pin_hash = await get_pin_hash(db)
        if not pin_hash:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="서버에 PIN이 아직 설정되지 않았습니다. 서버 CLI로 초기 PIN을 설정하세요.",
            )

        locked, retry_after = await check_lockout(db, client_ip)
        if locked:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail={
                    "message": "PIN 입력 실패 횟수를 초과하여 일시 잠금되었습니다.",
                    "locked": True,
                    "retry_after_seconds": retry_after,
                },
            )

        candidate = payload.pin.strip()
        if not verify_pin(pin_hash, candidate):
            now_locked, remaining, lock_seconds = await record_auth_failure(
                db, client_ip, user_agent
            )
            if now_locked:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail={
                        "message": "PIN 입력 실패 횟수를 초과하여 일시 잠금되었습니다.",
                        "locked": True,
                        "retry_after_seconds": lock_seconds,
                        "remaining_attempts": 0,
                    },
                )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "message": f"PIN이 올바르지 않습니다. (남은 시도: {remaining}회)",
                    "locked": False,
                    "remaining_attempts": remaining,
                },
            )

        await record_auth_success(db, client_ip, user_agent)
        secret = await get_effective_session_secret(db)
        token = create_session_token(secret, pin_hash)
        set_session_cookie(response, token)

    return {
        "authenticated": True,
        "session_expire_days": settings.session_expire_days,
        "time_kst": settings.now_iso(),
    }


@router.post("/lock")
async def lock_session(response: Response) -> dict:
    clear_session_cookie(response)
    return {"authenticated": False, "locked_out": False}


@router.post("/change-pin", dependencies=[Depends(require_auth)])
async def change_pin(
    payload: ChangePinRequest,
    response: Response,
) -> dict:
    new_pin = payload.new_pin.strip()
    is_valid, err = validate_pin_format(new_pin)
    if not is_valid:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=err)

    async with get_db() as db:
        current_hash = await get_pin_hash(db)
        if not current_hash or not verify_pin(current_hash, payload.current_pin.strip()):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="현재 PIN이 올바르지 않습니다.",
            )

        new_hash = hash_pin(new_pin)
        await set_setting(db, "pin_hash", new_hash)
        await set_setting(db, "pin_length", str(len(new_pin)))
        await db.commit()

        secret = await get_effective_session_secret(db)
        token = create_session_token(secret, new_hash)
        set_session_cookie(response, token)

    return {
        "updated": True,
        "message": "PIN이 변경되었으며 다른 기기의 세션은 자동으로 만료되었습니다.",
    }


@router.get("/logs", dependencies=[Depends(require_auth)])
async def get_auth_logs(limit: int = 30) -> dict:
    safe_limit = max(1, min(limit, 100))
    async with get_db() as db:
        cursor = await db.execute(
            """
            SELECT id, client_ip, success, user_agent, note, created_at
            FROM auth_attempts
            ORDER BY id DESC
            LIMIT ?
            """,
            (safe_limit,),
        )
        rows = await cursor.fetchall()
        await cursor.close()

    return {
        "items": [
            {
                "id": int(r["id"]),
                "client_ip": str(r["client_ip"]),
                "success": bool(r["success"]),
                "user_agent": str(r["user_agent"]),
                "note": str(r["note"]),
                "created_at": str(r["created_at"]),
            }
            for r in rows
        ]
    }
