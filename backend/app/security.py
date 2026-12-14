from __future__ import annotations

import hashlib
import math
import secrets
from datetime import datetime, timedelta

import aiosqlite
from argon2 import PasswordHasher
from argon2.exceptions import VerificationError, VerifyMismatchError
from fastapi import HTTPException, Request, Response, status
from itsdangerous import BadSignature, SignatureExpired, URLSafeTimedSerializer

from app.config import settings

COOKIE_NAME = "agy_hub_session"
SESSION_SALT = "agy-hub-session-v1"
FILE_TOKEN_SALT = "agy-hub-file-token-v1"
FILE_TOKEN_MAX_AGE_SECONDS = 3600
MIN_PIN_LENGTH = 6
MAX_PIN_LENGTH = 12
GLOBAL_FAIL_WINDOW_MINUTES = 10
GLOBAL_FAIL_LIMIT = 30

_hasher = PasswordHasher(
    time_cost=3,
    memory_cost=65536,
    parallelism=2,
)

_PLACEHOLDER_SECRETS = {
    "",
    "change-me",
    "change-me-to-a-long-random-hex-string",
}


def validate_pin_format(pin: str) -> tuple[bool, str]:
    if not pin or not pin.isdigit():
        return False, "PIN은 숫자로만 입력해야 합니다."
    if len(pin) < MIN_PIN_LENGTH or len(pin) > MAX_PIN_LENGTH:
        return False, f"PIN은 {MIN_PIN_LENGTH}~{MAX_PIN_LENGTH}자리 숫자여야 합니다."
    return True, ""


def hash_pin(pin: str) -> str:
    return _hasher.hash(pin)


def verify_pin(pin_hash: str, pin: str) -> bool:
    if not pin_hash:
        return False
    try:
        return _hasher.verify(pin_hash, pin)
    except (VerifyMismatchError, VerificationError, ValueError):
        return False


def pin_fingerprint(pin_hash: str) -> str:
    return hashlib.sha256(pin_hash.encode("utf-8")).hexdigest()[:16]


def get_client_ip(request: Request) -> str:
    cf_ip = request.headers.get("cf-connecting-ip", "").strip()
    if cf_ip:
        return cf_ip[:64]

    xff = request.headers.get("x-forwarded-for", "").strip()
    if xff:
        first_ip = xff.split(",")[0].strip()
        if first_ip:
            return first_ip[:64]

    if request.client and request.client.host:
        return request.client.host[:64]

    return "unknown"


def create_session_token(secret: str, pin_hash: str) -> str:
    serializer = URLSafeTimedSerializer(secret, salt=SESSION_SALT)
    return serializer.dumps({"pv": pin_fingerprint(pin_hash)})


def verify_session_token(
    secret: str,
    token: str,
    pin_hash: str,
    max_age_seconds: int,
) -> bool:
    if not secret or not token or not pin_hash:
        return False
    serializer = URLSafeTimedSerializer(secret, salt=SESSION_SALT)
    try:
        payload = serializer.loads(token, max_age=max_age_seconds)
    except (SignatureExpired, BadSignature):
        return False
    return isinstance(payload, dict) and payload.get("pv") == pin_fingerprint(pin_hash)


def create_file_token(secret: str, pin_hash: str, rel_path: str) -> str:
    serializer = URLSafeTimedSerializer(secret, salt=FILE_TOKEN_SALT)
    return serializer.dumps({"p": rel_path.lstrip("/"), "pv": pin_fingerprint(pin_hash)})


def verify_file_token(
    secret: str,
    token: str,
    pin_hash: str,
    rel_path: str,
    max_age_seconds: int = FILE_TOKEN_MAX_AGE_SECONDS,
) -> bool:
    if not secret or not token or not pin_hash:
        return False
    serializer = URLSafeTimedSerializer(secret, salt=FILE_TOKEN_SALT)
    try:
        payload = serializer.loads(token, max_age=max_age_seconds)
    except (SignatureExpired, BadSignature):
        return False
    return (
        isinstance(payload, dict)
        and payload.get("pv") == pin_fingerprint(pin_hash)
        and payload.get("p") == rel_path.lstrip("/")
    )


def set_session_cookie(response: Response, token: str) -> None:
    max_age = max(1, settings.session_expire_days) * 86400
    response.set_cookie(
        key=COOKIE_NAME,
        value=token,
        max_age=max_age,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )


def clear_session_cookie(response: Response) -> None:
    response.delete_cookie(
        key=COOKIE_NAME,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )


async def get_pin_hash(db: aiosqlite.Connection) -> str | None:
    cursor = await db.execute("SELECT value FROM app_settings WHERE key = 'pin_hash'")
    row = await cursor.fetchone()
    await cursor.close()
    return str(row["value"]) if row else None


async def get_effective_session_secret(db: aiosqlite.Connection) -> str:
    env_secret = settings.session_secret.strip()
    if env_secret not in _PLACEHOLDER_SECRETS:
        return env_secret

    cursor = await db.execute("SELECT value FROM app_settings WHERE key = 'session_secret'")
    row = await cursor.fetchone()
    await cursor.close()
    if row and row["value"]:
        return str(row["value"])
    return "fallback-ephemeral-secret"


async def check_lockout(
    db: aiosqlite.Connection,
    client_ip: str,
) -> tuple[bool, int]:
    now = settings.now()

    # 1. Per-IP lockout check
    cursor = await db.execute(
        "SELECT locked_until FROM auth_lockouts WHERE client_ip = ?",
        (client_ip,),
    )
    row = await cursor.fetchone()
    await cursor.close()

    if row and row["locked_until"]:
        try:
            locked_until = datetime.fromisoformat(str(row["locked_until"]))
            if locked_until > now:
                retry_after = max(1, math.ceil((locked_until - now).total_seconds()))
                return True, retry_after
        except ValueError:
            pass

    # 2. Global brute-force surge protection across IPs
    window_start = (now - timedelta(minutes=GLOBAL_FAIL_WINDOW_MINUTES)).isoformat(
        timespec="seconds"
    )
    cursor = await db.execute(
        """
        SELECT COUNT(*) AS cnt
        FROM auth_attempts
        WHERE success = 0 AND created_at >= ?
        """,
        (window_start,),
    )
    global_row = await cursor.fetchone()
    await cursor.close()
    if global_row and int(global_row["cnt"]) >= GLOBAL_FAIL_LIMIT:
        return True, GLOBAL_FAIL_WINDOW_MINUTES * 60

    return False, 0


async def record_auth_failure(
    db: aiosqlite.Connection,
    client_ip: str,
    user_agent: str,
    note: str = "invalid_pin",
) -> tuple[bool, int, int]:
    now = settings.now()
    now_iso = now.isoformat(timespec="seconds")

    await db.execute(
        """
        INSERT INTO auth_attempts (client_ip, success, user_agent, note, created_at)
        VALUES (?, 0, ?, ?, ?)
        """,
        (client_ip, user_agent[:255], note, now_iso),
    )

    cursor = await db.execute(
        """
        SELECT failed_count, lockout_strikes
        FROM auth_lockouts
        WHERE client_ip = ?
        """,
        (client_ip,),
    )
    row = await cursor.fetchone()
    await cursor.close()

    failed_count = (int(row["failed_count"]) if row else 0) + 1
    strikes = int(row["lockout_strikes"]) if row else 0
    max_attempts = max(1, settings.pin_max_attempts)

    if failed_count >= max_attempts:
        strikes += 1
        multiplier = min(2 ** (strikes - 1), 8)
        lock_minutes = max(1, settings.pin_lockout_minutes) * multiplier
        locked_until = now + timedelta(minutes=lock_minutes)
        locked_until_iso = locked_until.isoformat(timespec="seconds")
        await db.execute(
            """
            INSERT INTO auth_lockouts (client_ip, failed_count, lockout_strikes, locked_until, updated_at)
            VALUES (?, 0, ?, ?, ?)
            ON CONFLICT(client_ip) DO UPDATE SET
                failed_count = 0,
                lockout_strikes = excluded.lockout_strikes,
                locked_until = excluded.locked_until,
                updated_at = excluded.updated_at
            """,
            (client_ip, strikes, locked_until_iso, now_iso),
        )
        await db.commit()
        return True, 0, lock_minutes * 60

    await db.execute(
        """
        INSERT INTO auth_lockouts (client_ip, failed_count, lockout_strikes, locked_until, updated_at)
        VALUES (?, ?, ?, NULL, ?)
        ON CONFLICT(client_ip) DO UPDATE SET
            failed_count = excluded.failed_count,
            locked_until = NULL,
            updated_at = excluded.updated_at
        """,
        (client_ip, failed_count, strikes, now_iso),
    )
    await db.commit()
    return False, max(0, max_attempts - failed_count), 0


async def record_auth_success(
    db: aiosqlite.Connection,
    client_ip: str,
    user_agent: str,
) -> None:
    now_iso = settings.now_iso()
    await db.execute(
        """
        INSERT INTO auth_attempts (client_ip, success, user_agent, note, created_at)
        VALUES (?, 1, ?, 'pin_verified', ?)
        """,
        (client_ip, user_agent[:255], now_iso),
    )
    await db.execute("DELETE FROM auth_lockouts WHERE client_ip = ?", (client_ip,))
    await db.commit()


async def is_request_authenticated(
    request: Request,
    db: aiosqlite.Connection,
) -> bool:
    token = request.cookies.get(COOKIE_NAME)
    if not token:
        return False

    pin_hash = await get_pin_hash(db)
    if not pin_hash:
        return False

    secret = await get_effective_session_secret(db)
    max_age_seconds = max(1, settings.session_expire_days) * 86400
    return verify_session_token(secret, token, pin_hash, max_age_seconds)


async def is_file_request_authorized(
    request: Request,
    db: aiosqlite.Connection,
    rel_path: str,
) -> bool:
    if await is_request_authenticated(request, db):
        return True

    token = request.query_params.get("ft", "").strip()
    if not token:
        return False

    pin_hash = await get_pin_hash(db)
    if not pin_hash:
        return False

    secret = await get_effective_session_secret(db)
    return verify_file_token(secret, token, pin_hash, rel_path)


async def require_auth(request: Request) -> None:
    from app.db import get_db

    async with get_db() as db:
        authenticated = await is_request_authenticated(request, db)
    if not authenticated:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="인증이 필요합니다. PIN을 입력해 주세요.",
        )


def generate_api_key() -> tuple[str, str, str]:
    """Returns (raw_key, key_prefix, sha256_hash)."""
    raw_key = f"agyk_{secrets.token_urlsafe(32)}"
    prefix = raw_key[:13] + "..."
    key_hash = hash_api_key(raw_key)
    return raw_key, prefix, key_hash


def hash_api_key(raw_key: str) -> str:
    return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()


def extract_bearer_token(request: Request) -> str | None:
    auth_header = request.headers.get("authorization", "").strip()
    if auth_header.lower().startswith("bearer "):
        token = auth_header[7:].strip()
        return token or None
    x_api_key = request.headers.get("x-api-key", "").strip()
    return x_api_key or None


async def verify_api_key(
    db: aiosqlite.Connection,
    raw_key: str,
    required_scope: str,
) -> dict | None:
    key_hash = hash_api_key(raw_key)
    cursor = await db.execute(
        """
        SELECT id, name, key_prefix, scopes, is_active
        FROM api_keys
        WHERE key_hash = ? AND is_active = 1
        """,
        (key_hash,),
    )
    row = await cursor.fetchone()
    await cursor.close()
    if not row:
        return None

    scopes = {s.strip() for s in str(row["scopes"]).split(",") if s.strip()}
    if required_scope not in scopes and "*" not in scopes:
        return None

    await db.execute(
        "UPDATE api_keys SET last_used_at = ? WHERE id = ?",
        (settings.now_iso(), int(row["id"])),
    )
    await db.commit()
    return {
        "id": int(row["id"]),
        "name": str(row["name"]),
        "key_prefix": str(row["key_prefix"]),
        "scopes": sorted(scopes),
    }


async def require_push_auth(request: Request) -> dict:
    """Allows either a valid Bearer API key (push:write) or an authenticated PIN session."""
    from app.db import get_db

    token = extract_bearer_token(request)
    async with get_db() as db:
        if token:
            key_info = await verify_api_key(db, token, "push:write")
            if key_info:
                return {"type": "api_key", "actor": key_info["name"]}
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="유효하지 않거나 권한이 없는 API Key입니다.",
            )
        if await is_request_authenticated(request, db):
            return {"type": "session", "actor": "web-user"}

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Authorization: Bearer <API_KEY> 또는 PIN 세션 인증이 필요합니다.",
    )


async def require_worker_auth(request: Request) -> dict:
    """Requires a valid Bearer API key with agy:worker scope."""
    from app.db import get_db

    token = extract_bearer_token(request)
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Worker API Key (Bearer)가 필요합니다.",
        )
    async with get_db() as db:
        key_info = await verify_api_key(db, token, "agy:worker")
    if not key_info:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="유효하지 않거나 agy:worker 권한이 없는 API Key입니다.",
        )
    return key_info
