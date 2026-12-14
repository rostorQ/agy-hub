from __future__ import annotations

import asyncio
from datetime import datetime
import re
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db
from app.security import (
    extract_bearer_token,
    hash_api_key,
    is_request_authenticated,
    require_auth,
    require_worker_auth,
)

router = APIRouter(prefix="/api/ops", tags=["ops"])

# Strict blocklist: forbid all file/directory/container/volume/DB deletion & destructive commands.
_BLOCKED_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?:^|[;&|(`]\s*)(?:sudo\s+)?(?:/[\w/.-]*/)?(?:rm|rmdir|unlink|shred|srm|wipe)\b", re.IGNORECASE), "파일·폴더 삭제 명령(rm/rmdir/unlink/shred)은 차단되어 있습니다."),
    (re.compile(r"\bfind\b[^\n;|&]*\s-delete\b", re.IGNORECASE), "find -delete 삭제 옵션은 차단되어 있습니다."),
    (re.compile(r"\brsync\b[^\n;|&]*\s--delete(?:-[a-z]+)?\b", re.IGNORECASE), "rsync --delete 삭제 옵션은 차단되어 있습니다."),
    (re.compile(r"\b(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted|wipefs|truncate)\b", re.IGNORECASE), "디스크 포맷·파일 절단 명령은 차단되어 있습니다."),
    (re.compile(r"\bdd\b[^\n;|&]*\bof=", re.IGNORECASE), "dd 쓰기 명령은 차단되어 있습니다."),
    (re.compile(r"\bdocker\s+(?:container\s+|image\s+|volume\s+|network\s+)?(?:rm|rmi|prune)\b", re.IGNORECASE), "Docker 삭제·정리(rm/rmi/prune) 명령은 차단되어 있습니다."),
    (re.compile(r"\bdocker\s+system\s+prune\b", re.IGNORECASE), "Docker system prune 명령은 차단되어 있습니다."),
    (re.compile(r"\bdocker(?:\s+compose|-compose)\s+down\b[^\n;|&]*(?:-v|--volumes|--rmi)", re.IGNORECASE), "docker compose 볼륨/이미지 삭제 옵션은 차단되어 있습니다."),
    (re.compile(r"\bgit\s+(?:clean\b[^\n;|&]*-f|reset\s+--hard)\b", re.IGNORECASE), "git 파괴적 초기화/삭제 명령은 차단되어 있습니다."),
    (re.compile(r"\b(?:shutdown|reboot|poweroff|halt)\b", re.IGNORECASE), "호스트 전원/재부팅 명령은 차단되어 있습니다."),
    (re.compile(r"\b(?:drop\s+(?:table|database)|truncate\s+table)\b", re.IGNORECASE), "DB 테이블/데이터베이스 삭제 명령은 차단되어 있습니다."),
    (re.compile(r"(?:^|[;&|]\s*):\s*>", re.IGNORECASE), "파일 비우기(: >) 명령은 차단되어 있습니다."),
]


def validate_safe_command(command: str) -> str | None:
    """Return error reason if command is blocked (deletion/destructive), else None."""
    clean = (command or "").strip()
    if not clean:
        return "실행할 명령어가 비어 있습니다."
    for pattern, reason in _BLOCKED_PATTERNS:
        if pattern.search(clean):
            return reason
    return None


async def require_ops_caller(request: Request) -> dict:
    """Allow authenticated UI session OR API key with agy:worker / ops:exec / push:write."""
    async with get_db() as db:
        if await is_request_authenticated(request, db):
            return {"actor": "web-user", "via": "session"}

        raw_key = extract_bearer_token(request)
        if raw_key:
            key_hash = hash_api_key(raw_key)
            cur = await db.execute(
                "SELECT id, name, scopes, is_active FROM api_keys WHERE key_hash = ?",
                (key_hash,),
            )
            row = await cur.fetchone()
            await cur.close()
            if row and int(row["is_active"]) == 1:
                scopes = {s.strip() for s in str(row["scopes"] or "").split(",") if s.strip()}
                if scopes & {"agy:worker", "ops:exec", "push:write"}:
                    await db.execute(
                        "UPDATE api_keys SET last_used_at = ? WHERE id = ?",
                        (settings.now_iso(), int(row["id"])),
                    )
                    await db.commit()
                    return {"actor": f"api:{row['name']}", "via": "api_key"}

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="인증이 필요합니다. 로그인 세션 또는 API 키를 제공하세요.",
    )


class OpsExecRequest(BaseModel):
    command: str = Field(..., min_length=1, max_length=4000)
    workdir: str = Field(default="", max_length=255)
    wait: bool = Field(default=True)
    timeout: int = Field(default=30, ge=3, le=120)


class OpsAgentClaimRequest(BaseModel):
    agent_id: str = Field(default="host-main", min_length=1, max_length=64)
    hostname: str = Field(default="", max_length=120)
    workdir: str = Field(default="/", max_length=255)


class OpsAgentCompleteRequest(BaseModel):
    status: str = Field(..., pattern="^(done|failed|blocked)$")
    exit_code: int | None = None
    stdout: str = Field(default="", max_length=200000)
    stderr: str = Field(default="", max_length=200000)


def _row_to_cmd(row: Any) -> dict:
    return {
        "id": int(row["id"]),
        "command": str(row["command"]),
        "workdir": str(row["workdir"] or ""),
        "requested_by": str(row["requested_by"] or "user"),
        "status": str(row["status"]),
        "exit_code": int(row["exit_code"]) if row["exit_code"] is not None else None,
        "stdout": str(row["stdout"] or ""),
        "stderr": str(row["stderr"] or ""),
        "created_at": str(row["created_at"]),
        "started_at": str(row["started_at"]) if row["started_at"] else None,
        "finished_at": str(row["finished_at"]) if row["finished_at"] else None,
    }


def _parse_iso_dt(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None


@router.get("/commands", dependencies=[Depends(require_auth)])
async def list_ops_commands(limit: int = Query(default=30, ge=1, le=100)) -> dict:
    now = settings.now()
    async with get_db() as db:
        cur = await db.execute(
            "SELECT * FROM ops_commands ORDER BY id DESC LIMIT ?",
            (limit,),
        )
        rows = await cur.fetchall()
        await cur.close()

        a_cur = await db.execute("SELECT * FROM ops_agents ORDER BY last_seen_at DESC")
        agent_rows = await a_cur.fetchall()
        await a_cur.close()

    agents = []
    for a in agent_rows:
        last_seen = str(a["last_seen_at"] or "")
        dt = _parse_iso_dt(last_seen)
        if dt and dt.tzinfo is None and now.tzinfo is not None:
            dt = dt.replace(tzinfo=now.tzinfo)
        online = bool(dt and (now - dt).total_seconds() < 15)
        agents.append(
            {
                "agent_id": str(a["agent_id"]),
                "hostname": str(a["hostname"] or ""),
                "workdir": str(a["workdir"] or "/"),
                "last_seen_at": last_seen,
                "online": online,
            }
        )

    return {
        "agent_online": any(a["online"] for a in agents),
        "agents": agents,
        "items": [_row_to_cmd(r) for r in rows],
    }


@router.post("/exec")
async def exec_ops_command(
    payload: OpsExecRequest,
    caller: dict = Depends(require_ops_caller),
) -> dict:
    cmd_text = payload.command.strip()
    now_iso = settings.now_iso()
    actor = str(caller.get("actor", "user"))

    blocked_reason = validate_safe_command(cmd_text)
    if blocked_reason:
        async with get_db() as db:
            await db.execute(
                """
                INSERT INTO ops_commands
                    (command, workdir, requested_by, status, exit_code, stdout, stderr, created_at, finished_at)
                VALUES (?, ?, ?, 'blocked', 126, '', ?, ?, ?)
                """,
                (cmd_text, payload.workdir.strip(), actor, blocked_reason, now_iso, now_iso),
            )
            await db.commit()
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=blocked_reason,
        )

    async with get_db() as db:
        cur = await db.execute(
            """
            INSERT INTO ops_commands (command, workdir, requested_by, status, created_at)
            VALUES (?, ?, ?, 'queued', ?)
            """,
            (cmd_text, payload.workdir.strip(), actor, now_iso),
        )
        cmd_id = int(cur.lastrowid)
        await db.commit()

        row_cur = await db.execute("SELECT * FROM ops_commands WHERE id = ?", (cmd_id,))
        item = _row_to_cmd(await row_cur.fetchone())
        await row_cur.close()

    if not payload.wait:
        return item

    # Poll DB until host bridge finishes or timeout elapses
    deadline = asyncio.get_running_loop().time() + float(payload.timeout)
    while asyncio.get_running_loop().time() < deadline:
        await asyncio.sleep(0.35)
        async with get_db() as db:
            row_cur = await db.execute("SELECT * FROM ops_commands WHERE id = ?", (cmd_id,))
            row = await row_cur.fetchone()
            await row_cur.close()
        if row and str(row["status"]) in ("done", "failed", "blocked"):
            return _row_to_cmd(row)

    return item


@router.post("/agent/claim")
async def ops_agent_claim(
    payload: OpsAgentClaimRequest | None = Body(default=None),
    _worker: dict = Depends(require_worker_auth),
) -> dict:
    req = payload or OpsAgentClaimRequest()
    now_iso = settings.now_iso()
    agent_id = req.agent_id.strip() or "host-main"

    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO ops_agents (agent_id, hostname, workdir, last_seen_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(agent_id) DO UPDATE SET
                hostname = excluded.hostname,
                workdir = excluded.workdir,
                last_seen_at = excluded.last_seen_at
            """,
            (agent_id, req.hostname.strip(), req.workdir.strip() or "/", now_iso),
        )
        cur = await db.execute(
            """
            SELECT * FROM ops_commands
            WHERE status = 'queued'
            ORDER BY id ASC
            LIMIT 1
            """
        )
        row = await cur.fetchone()
        await cur.close()
        if not row:
            await db.commit()
            return {"command": None}

        cmd_id = int(row["id"])
        await db.execute(
            "UPDATE ops_commands SET status = 'running', started_at = ? WHERE id = ?",
            (now_iso, cmd_id),
        )
        await db.commit()

        upd_cur = await db.execute("SELECT * FROM ops_commands WHERE id = ?", (cmd_id,))
        cmd = _row_to_cmd(await upd_cur.fetchone())
        await upd_cur.close()

    return {"command": cmd}


@router.post("/agent/complete/{cmd_id}")
async def ops_agent_complete(
    cmd_id: int,
    payload: OpsAgentCompleteRequest,
    _worker: dict = Depends(require_worker_auth),
) -> dict:
    now_iso = settings.now_iso()
    async with get_db() as db:
        cur = await db.execute("SELECT id FROM ops_commands WHERE id = ?", (cmd_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Command not found")

        await db.execute(
            """
            UPDATE ops_commands
            SET status = ?, exit_code = ?, stdout = ?, stderr = ?, finished_at = ?
            WHERE id = ?
            """,
            (
                payload.status,
                payload.exit_code,
                payload.stdout,
                payload.stderr,
                now_iso,
                cmd_id,
            ),
        )
        await db.commit()
    return {"ok": True, "id": cmd_id}
