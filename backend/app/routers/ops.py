from __future__ import annotations

import asyncio
from datetime import datetime
import hmac
import json
import re
from typing import Any
import urllib.error
import urllib.request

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
    """Allow authenticated UI session OR API key with agy:worker / ops:exec (never push:write)."""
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
                if scopes & {"agy:worker", "ops:exec"}:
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


async def require_queue_caller(request: Request) -> dict:
    """Allow authenticated session, agy:worker/ops:exec API key, OR internal PEER_TOKEN (for queue-mcp.js)."""
    raw_token = extract_bearer_token(request)
    peer_secret = (settings.peer_token or "").strip()
    if raw_token and peer_secret and hmac.compare_digest(raw_token, peer_secret):
        return {"actor": "internal-peer", "via": "peer_token"}
    return await require_ops_caller(request)


class OpsExecRequest(BaseModel):
    command: str = Field(..., min_length=1, max_length=4000)
    agent_id: str = Field(default="", max_length=64)
    workdir: str = Field(default="", max_length=255)
    wait: bool = Field(default=True)
    timeout: int = Field(default=30, ge=3, le=120)


class OpsAgentRegisterRequest(BaseModel):
    agent_id: str = Field(..., min_length=1, max_length=64)
    display_name: str = Field(default="", max_length=64)
    agent_url: str = Field(..., min_length=7, max_length=255)
    agent_token: str = Field(..., min_length=1, max_length=255)
    workdir: str = Field(default="/workspace", max_length=255)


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
        "agent_id": str(row["agent_id"] or "") if "agent_id" in row.keys() else "",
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


def _http_dockfile_health(agent_url: str, agent_token: str, timeout: float = 2.5) -> tuple[bool, dict]:
    req = urllib.request.Request(
        f"{agent_url.rstrip('/')}/api/health",
        headers={"X-Agent-Token": agent_token},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw) if raw.strip() else {}
            return resp.status == 200, data if isinstance(data, dict) else {}
    except Exception:
        return False, {}


def _http_dockfile_exec(
    agent_url: str,
    agent_token: str,
    command: str,
    workdir: str,
    timeout: int,
) -> tuple[int, dict]:
    body = json.dumps(
        {"command": command, "workdir": workdir, "timeout": timeout}
    ).encode("utf-8")
    req = urllib.request.Request(
        f"{agent_url.rstrip('/')}/api/ops/exec",
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-Agent-Token": agent_token,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=float(timeout) + 5.0) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw) if raw.strip() else {}
            return resp.status, data if isinstance(data, dict) else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            data = json.loads(raw)
        except Exception:
            data = {"stderr": raw or str(err), "status": "failed", "exit_code": err.code}
        return err.code, data if isinstance(data, dict) else {"stderr": str(err)}
    except Exception as exc:
        return 502, {"status": "failed", "exit_code": 1, "stdout": "", "stderr": f"에이전트 연결 실패: {exc}"}


def _parse_iso_dt(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None


@router.post("/agents", dependencies=[Depends(require_auth)])
async def register_ops_agent(payload: OpsAgentRegisterRequest) -> dict:
    agent_id = re.sub(r"[^a-zA-Z0-9._-]", "-", payload.agent_id.strip())[:64]
    if not agent_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="유효한 서버 ID를 입력하세요.")
    agent_url = payload.agent_url.strip().rstrip("/")
    if not (agent_url.startswith("http://") or agent_url.startswith("https://")):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="에이전트 주소는 http:// 또는 https://로 시작해야 합니다.")
    agent_token = payload.agent_token.strip()
    display_name = payload.display_name.strip() or agent_id

    ok, info = await asyncio.to_thread(_http_dockfile_health, agent_url, agent_token, 3.0)
    hostname = str(info.get("nodeName") or display_name)
    workdir = str(info.get("rootDir") or payload.workdir.strip() or "/workspace")
    now_iso = settings.now_iso()

    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO ops_agents (agent_id, display_name, hostname, workdir, agent_url, agent_token, last_seen_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(agent_id) DO UPDATE SET
                display_name = excluded.display_name,
                hostname = excluded.hostname,
                workdir = excluded.workdir,
                agent_url = excluded.agent_url,
                agent_token = excluded.agent_token,
                last_seen_at = excluded.last_seen_at
            """,
            (agent_id, display_name, hostname, workdir, agent_url, agent_token, now_iso),
        )
        await db.commit()

    return {
        "ok": True,
        "agent_id": agent_id,
        "display_name": display_name,
        "hostname": hostname,
        "workdir": workdir,
        "agent_url": agent_url,
        "mode": "direct",
        "online": ok,
        "last_seen_at": now_iso,
    }


@router.delete("/agents/{agent_id}", dependencies=[Depends(require_auth)])
async def delete_ops_agent(agent_id: str) -> dict:
    async with get_db() as db:
        await db.execute("DELETE FROM ops_agents WHERE agent_id = ?", (agent_id,))
        await db.commit()
    return {"deleted": True, "agent_id": agent_id}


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

        a_cur = await db.execute("SELECT * FROM ops_agents ORDER BY agent_id ASC")
        agent_rows = await a_cur.fetchall()
        await a_cur.close()

    async def _resolve_agent(a: Any) -> dict:
        agent_url = str(a["agent_url"] or "") if "agent_url" in a.keys() else ""
        agent_token = str(a["agent_token"] or "") if "agent_token" in a.keys() else ""
        display_name = (str(a["display_name"] or "") if "display_name" in a.keys() else "") or str(a["agent_id"])
        last_seen = str(a["last_seen_at"] or "")

        if agent_url:
            online, info = await asyncio.to_thread(_http_dockfile_health, agent_url, agent_token, 2.0)
            hostname = str(info.get("nodeName") or a["hostname"] or display_name)
            return {
                "agent_id": str(a["agent_id"]),
                "display_name": display_name,
                "hostname": hostname,
                "workdir": str(a["workdir"] or "/workspace"),
                "agent_url": agent_url,
                "mode": "direct",
                "last_seen_at": settings.now_iso() if online else last_seen,
                "online": online,
            }

        dt = _parse_iso_dt(last_seen)
        if dt and dt.tzinfo is None and now.tzinfo is not None:
            dt = dt.replace(tzinfo=now.tzinfo)
        online = bool(dt and (now - dt).total_seconds() < 15)
        return {
            "agent_id": str(a["agent_id"]),
            "display_name": display_name,
            "hostname": str(a["hostname"] or ""),
            "workdir": str(a["workdir"] or "/"),
            "agent_url": "",
            "mode": "poll",
            "last_seen_at": last_seen,
            "online": online,
        }

    agents = list(await asyncio.gather(*(_resolve_agent(a) for a in agent_rows))) if agent_rows else []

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
    target_agent_id = payload.agent_id.strip()

    blocked_reason = validate_safe_command(cmd_text)
    if blocked_reason:
        async with get_db() as db:
            await db.execute(
                """
                INSERT INTO ops_commands
                    (agent_id, command, workdir, requested_by, status, exit_code, stdout, stderr, created_at, finished_at)
                VALUES (?, ?, ?, ?, 'blocked', 126, '', ?, ?, ?)
                """,
                (target_agent_id, cmd_text, payload.workdir.strip(), actor, blocked_reason, now_iso, now_iso),
            )
            await db.commit()
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=blocked_reason,
        )

    # Look up target direct dockfile-agent if registered
    direct_agent: dict | None = None
    async with get_db() as db:
        if target_agent_id:
            a_cur = await db.execute(
                "SELECT * FROM ops_agents WHERE agent_id = ?", (target_agent_id,)
            )
            a_row = await a_cur.fetchone()
            await a_cur.close()
            if a_row and str(a_row["agent_url"] or ""):
                direct_agent = dict(a_row)
        else:
            a_cur = await db.execute("SELECT * FROM ops_agents ORDER BY agent_id ASC")
            all_agents = await a_cur.fetchall()
            await a_cur.close()
            if len(all_agents) == 1:
                target_agent_id = str(all_agents[0]["agent_id"])
                if str(all_agents[0]["agent_url"] or ""):
                    direct_agent = dict(all_agents[0])

    if direct_agent is not None:
        http_code, res = await asyncio.to_thread(
            _http_dockfile_exec,
            str(direct_agent["agent_url"]),
            str(direct_agent["agent_token"]),
            cmd_text,
            payload.workdir.strip() or str(direct_agent.get("workdir") or ""),
            payload.timeout,
        )
        res_status = str(res.get("status") or ("blocked" if http_code == 403 else "done" if http_code == 200 else "failed"))
        if res_status not in ("done", "failed", "blocked"):
            res_status = "failed"
        exit_code = res.get("exit_code")
        if exit_code is None:
            exit_code = 0 if res_status == "done" else (126 if res_status == "blocked" else 1)
        stdout_text = str(res.get("stdout") or "")
        stderr_text = str(res.get("stderr") or res.get("error") or "")
        finished_iso = settings.now_iso()

        async with get_db() as db:
            cur = await db.execute(
                """
                INSERT INTO ops_commands
                    (agent_id, command, workdir, requested_by, status, exit_code, stdout, stderr, created_at, started_at, finished_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    target_agent_id,
                    cmd_text,
                    payload.workdir.strip(),
                    actor,
                    res_status,
                    int(exit_code),
                    stdout_text,
                    stderr_text,
                    now_iso,
                    now_iso,
                    finished_iso,
                ),
            )
            cmd_id = int(cur.lastrowid)
            if http_code in (200, 403):
                await db.execute(
                    "UPDATE ops_agents SET last_seen_at = ? WHERE agent_id = ?",
                    (finished_iso, target_agent_id),
                )
            await db.commit()
            row_cur = await db.execute("SELECT * FROM ops_commands WHERE id = ?", (cmd_id,))
            item = _row_to_cmd(await row_cur.fetchone())
            await row_cur.close()

        if http_code == 403:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=stderr_text or "에이전트에서 삭제·파괴 명령이 차단되었습니다.",
            )
        return item

    async with get_db() as db:
        cur = await db.execute(
            """
            INSERT INTO ops_commands (agent_id, command, workdir, requested_by, status, created_at)
            VALUES (?, ?, ?, ?, 'queued', ?)
            """,
            (target_agent_id, cmd_text, payload.workdir.strip(), actor, now_iso),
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
            INSERT INTO ops_agents (agent_id, display_name, hostname, workdir, last_seen_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(agent_id) DO UPDATE SET
                hostname = excluded.hostname,
                workdir = excluded.workdir,
                last_seen_at = excluded.last_seen_at
            """,
            (agent_id, agent_id, req.hostname.strip(), req.workdir.strip() or "/", now_iso),
        )
        cur = await db.execute(
            """
            SELECT * FROM ops_commands
            WHERE status = 'queued' AND (agent_id = '' OR agent_id = ?)
            ORDER BY id ASC
            LIMIT 1
            """,
            (agent_id,),
        )
        row = await cur.fetchone()
        await cur.close()
        if not row:
            await db.commit()
            return {"command": None}

        cmd_id = int(row["id"])
        upd = await db.execute(
            "UPDATE ops_commands SET status = 'running', agent_id = ?, started_at = ? WHERE id = ? AND status = 'queued'",
            (agent_id, now_iso, cmd_id),
        )
        await db.commit()
        if upd.rowcount == 0:
            return {"command": None}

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
