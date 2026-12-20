from __future__ import annotations

from datetime import timedelta
import hmac
import json
import logging
from pathlib import Path
from typing import Any
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db, get_setting, set_setting
from app.events import broker
from app.guardrails import guardrails
from app.queue_db import queue_db
from app.queue_sync import sync_completed_work_order_to_office
from app.security import (
    extract_bearer_token,
    hash_api_key,
    is_request_authenticated,
    require_auth,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/queue", tags=["queue"])


async def require_queue_caller(request: Request) -> dict:
    """Allow authenticated session, agy:worker API key, OR internal PEER_TOKEN (for queue-mcp.js)."""
    raw_token = extract_bearer_token(request)
    peer_secret = (settings.peer_token or "").strip()
    if raw_token and peer_secret and hmac.compare_digest(raw_token, peer_secret):
        return {"actor": "internal-peer", "via": "peer_token"}

    async with get_db() as db:
        if await is_request_authenticated(request, db):
            return {"actor": "web-user", "via": "session"}
        if raw_token:
            key_hash = hash_api_key(raw_token)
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

TIER_RANK = {"oauth_free": 0, "standard": 1, "premium": 2}
TIER_ESCALATION = {"oauth_free": "standard", "standard": "premium", "premium": "premium"}


class WorkOrderCreateRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=140)
    prompt: str = Field(..., min_length=1, max_length=20000)
    idempotency_key: str | None = Field(default=None, max_length=120)
    parent_run_id: str | None = Field(default=None, max_length=120)
    role_tag: str = Field(default="general", max_length=40)
    required_capabilities: list[str] = Field(default_factory=list, max_length=12)
    cost_tier: str = Field(default="oauth_free", pattern="^(oauth_free|standard|premium)$")
    priority: int = Field(default=5, ge=1, le=10)
    depends_on: list[str] = Field(default_factory=list, max_length=10)
    input_files: list[str] = Field(default_factory=list, max_length=20)
    expected_output: str = Field(default="markdown_report", max_length=120)
    acceptance_criteria: str = Field(default="", max_length=1000)
    require_approval: bool = Field(default=False)
    max_retries: int = Field(default=3, ge=1, le=10)


class WorkOrderClaimRequest(BaseModel):
    agent_id: str = Field(..., min_length=1, max_length=64)
    role_tags: list[str] = Field(default_factory=list, max_length=20)
    capabilities: list[str] = Field(default_factory=list, max_length=20)
    max_cost_tier: str = Field(default="premium", pattern="^(oauth_free|standard|premium)$")
    lease_seconds: int = Field(default=600, ge=30, le=3600)


class WorkOrderHeartbeatRequest(BaseModel):
    agent_id: str = Field(..., min_length=1, max_length=64)
    lease_token: str | None = Field(default=None, max_length=64)
    extend_seconds: int = Field(default=600, ge=30, le=3600)


class WorkOrderCompleteRequest(BaseModel):
    agent_id: str = Field(..., min_length=1, max_length=64)
    lease_token: str | None = Field(default=None, max_length=64)
    result_markdown: str = Field(default="", max_length=200000)
    output_file_path: str = Field(default="", max_length=500)
    tokens_used: int = Field(default=0, ge=0)
    cost_usd: float = Field(default=0.0, ge=0.0)


class WorkOrderFailRequest(BaseModel):
    agent_id: str = Field(..., min_length=1, max_length=64)
    lease_token: str | None = Field(default=None, max_length=64)
    error: str = Field(default="unknown error", max_length=4000)


class QueueAgentRegisterRequest(BaseModel):
    id: str = Field(..., min_length=1, max_length=64)
    display_name: str = Field(..., min_length=1, max_length=120)
    channel_type: str = Field(default="api", pattern="^(api|mcp|webui|webhook|mobile|chat|email)$")
    role_tags: list[str] = Field(default_factory=list, max_length=20)
    capabilities: list[str] = Field(default_factory=list, max_length=20)
    cost_tier: str = Field(default="oauth_free", pattern="^(oauth_free|standard|premium)$")
    max_concurrency: int = Field(default=1, ge=1, le=20)
    meta: dict[str, Any] = Field(default_factory=dict)


def _queue_root() -> Path:
    base = Path(settings.workspace_root_dir)
    if not base.exists():
        base = Path(settings.workspace_work_dir)
    root = base / "_queue"
    for sub in ("inbox", "working", "done", "dead"):
        (root / sub).mkdir(parents=True, exist_ok=True)
    return root


def _parse_json_list(raw: Any) -> list[str]:
    try:
        v = json.loads(str(raw or "[]"))
        return [str(x) for x in v] if isinstance(v, list) else []
    except json.JSONDecodeError:
        return []


def _parse_json_dict(raw: Any) -> dict[str, Any]:
    try:
        v = json.loads(str(raw or "{}"))
        return v if isinstance(v, dict) else {}
    except json.JSONDecodeError:
        return {}


def _row_to_order(r: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "idempotency_key": str(r["idempotency_key"]) if r.get("idempotency_key") else None,
        "parent_run_id": str(r["parent_run_id"]) if r.get("parent_run_id") else None,
        "title": str(r["title"]),
        "prompt": str(r["prompt"]),
        "role_tag": str(r["role_tag"]),
        "required_capabilities": _parse_json_list(r.get("required_capabilities_json")),
        "cost_tier": str(r["cost_tier"]),
        "priority": int(r.get("priority") or 5),
        "depends_on": _parse_json_list(r.get("depends_on_json")),
        "input_files": _parse_json_list(r.get("input_files_json")),
        "expected_output": str(r.get("expected_output") or "markdown_report"),
        "acceptance_criteria": str(r.get("acceptance_criteria") or ""),
        "require_approval": bool(int(r.get("require_approval") or 0)),
        "status": str(r["status"]),
        "claimed_by": str(r.get("claimed_by") or ""),
        "lease_token": str(r.get("lease_token") or ""),
        "lease_until": str(r["lease_until"]) if r.get("lease_until") else None,
        "retry_count": int(r.get("retry_count") or 0),
        "max_retries": int(r.get("max_retries") or 3),
        "result_markdown": str(r.get("result_markdown") or ""),
        "output_file_path": str(r.get("output_file_path") or ""),
        "quality_report": _parse_json_dict(r.get("quality_report_json")),
        "last_error": str(r.get("last_error") or ""),
        "created_at": str(r["created_at"]),
        "updated_at": str(r["updated_at"]),
        "completed_at": str(r["completed_at"]) if r.get("completed_at") else None,
    }


def _sync_order_file(order: dict[str, Any]) -> None:
    """Mirror work order into /workspace/_queue/{inbox,working,done,dead}/{id}.md."""
    try:
        qroot = _queue_root()
        target_sub = {
            "pending": "inbox",
            "working": "working",
            "completed": "done",
            "dead": "dead",
        }.get(order["status"])

        for sub in ("inbox", "working", "done", "dead"):
            p = qroot / sub / f"{order['id']}.md"
            if p.exists() and sub != target_sub:
                p.unlink()

        if not target_sub:
            return

        fm = (
            "---\n"
            f"id: {order['id']}\n"
            f"title: {json.dumps(order['title'], ensure_ascii=False)}\n"
            f"role_tag: {order['role_tag']}\n"
            f"cost_tier: {order['cost_tier']}\n"
            f"priority: {order['priority']}\n"
            f"status: {order['status']}\n"
            f"claimed_by: {order['claimed_by']}\n"
            f"expected_output: {order['expected_output']}\n"
            f"input_files: {json.dumps(order['input_files'], ensure_ascii=False)}\n"
            f"acceptance_criteria: {json.dumps(order['acceptance_criteria'], ensure_ascii=False)}\n"
            "---\n\n"
            f"# {order['title']}\n\n"
            f"## 지시 사항\n{order['prompt']}\n"
        )
        if order["last_error"]:
            fm += f"\n## 이전 피드백 / 오류\n{order['last_error']}\n"
        if order["result_markdown"]:
            fm += f"\n## 결과물\n{order['result_markdown']}\n"
        (qroot / target_sub / f"{order['id']}.md").write_text(fm, encoding="utf-8")
    except Exception as exc:
        logger.debug("Queue file mirror skipped for %s: %s", order.get("id"), exc)


def _remove_order_files(order_id: str) -> None:
    try:
        qroot = _queue_root()
        for sub in ("inbox", "working", "done", "dead"):
            p = qroot / sub / f"{order_id}.md"
            if p.exists():
                p.unlink()
    except Exception:
        pass


async def _log_event(order_id: str, event_type: str, actor: str = "system", payload: dict[str, Any] | None = None) -> None:
    try:
        await queue_db.execute(
            "INSERT INTO work_order_events(order_id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
            (order_id, event_type, actor, json.dumps(payload or {}, ensure_ascii=False), settings.now_iso()),
        )
    except Exception as exc:
        logger.debug("Failed to log queue event for %s: %s", order_id, exc)


def _evaluate_quality_gate(order: dict[str, Any], result_markdown: str, output_file_path: str) -> dict[str, Any]:
    """Automatic 1st-pass quality gate before accepting completion."""
    reasons: list[str] = []
    text = (result_markdown or "").strip()

    if len(text) < 20 and not output_file_path.strip():
        reasons.append("응답 내용이 너무 짧습니다 (최소 20자 이상 필요).")

    if output_file_path.strip():
        p = Path(output_file_path.strip())
        if not p.is_absolute():
            ws_candidate = Path(settings.workspace_root_dir) / p
            if ws_candidate.exists():
                p = ws_candidate
        if not p.exists():
            reasons.append(f"지정한 출력 파일이 존재하지 않습니다: {output_file_path}")

    criteria = (order.get("acceptance_criteria") or "").strip()
    if criteria:
        tokens = [
            t.strip()
            for t in criteria.replace("\n", ",").replace(";", ",").split(",")
            if t.strip()
        ]
        missing = [t for t in tokens if t.lower() not in text.lower()]
        if missing:
            reasons.append(f"필수 기준 항목 누락: {', '.join(missing[:5])}")

    return {"passed": len(reasons) == 0, "reasons": reasons}


async def reclaim_expired_leases() -> int:
    """Reclaim expired working leases: escalate cost_tier or move to dead-letter."""
    now_iso = settings.now_iso()
    rows = await queue_db.fetch_all(
        "SELECT * FROM work_orders WHERE status = 'working' AND lease_until IS NOT NULL AND lease_until < ?",
        (now_iso,),
    )
    reclaimed = 0
    for r in rows:
        order = _row_to_order(r)
        next_retry = order["retry_count"] + 1
        if next_retry >= order["max_retries"]:
            new_status = "dead"
            new_tier = order["cost_tier"]
            err = f"리스 만료(최대 재시도 {order['max_retries']}회 초과): 마지막 담당 {order['claimed_by']}"
        else:
            new_status = "pending"
            new_tier = TIER_ESCALATION.get(order["cost_tier"], "premium")
            err = f"리스 만료로 재큐잉(티어 {order['cost_tier']} -> {new_tier})"

        cnt = await queue_db.execute(
            """
            UPDATE work_orders
            SET status = ?, cost_tier = ?, claimed_by = '', lease_token = '', lease_until = NULL,
                retry_count = ?, last_error = ?, updated_at = ?
            WHERE id = ? AND status = 'working'
            """,
            (new_status, new_tier, next_retry, err, now_iso, order["id"]),
        )
        if cnt == 0:
            continue
        await queue_db.execute(
            """
            UPDATE work_order_attempts
            SET status = 'expired', error_message = ?, finished_at = ?
            WHERE order_id = ? AND status = 'running'
            """,
            (err, now_iso, order["id"]),
        )
        await _log_event(order["id"], "lease_expired", "system", {"new_status": new_status, "cost_tier": new_tier})
        order["status"] = new_status
        order["cost_tier"] = new_tier
        order["claimed_by"] = ""
        order["retry_count"] = next_retry
        order["last_error"] = err
        _sync_order_file(order)
        reclaimed += 1
        await broker.publish(
            "queue.dead" if new_status == "dead" else "queue.requeued",
            {"id": order["id"], "status": new_status, "cost_tier": new_tier, "reason": err},
        )
    return reclaimed


async def _unlock_dependent_orders(
    completed_id: str,
    output_ref: str,
    *,
    upstream_output: str = "",
) -> list[str]:
    """Unlock blocked orders in work_order_deps when all their upstream dependencies are completed."""
    from app.queue_sync import dispatch_work_order_to_office

    now_iso = settings.now_iso()
    rows = await queue_db.fetch_all(
        """
        SELECT child.*
        FROM work_order_deps d
        JOIN work_orders child ON child.id = d.order_id
        WHERE d.depends_on_id = ? AND child.status IN ('blocked', 'pending')
        """,
        (completed_id,),
    )
    unlocked: list[str] = []
    unlocked_orders: list[dict[str, Any]] = []
    for r in rows:
        order = _row_to_order(r)
        dep_rows = await queue_db.fetch_all(
            """
            SELECT p.status
            FROM work_order_deps d
            JOIN work_orders p ON p.id = d.depends_on_id
            WHERE d.order_id = ?
            """,
            (order["id"],),
        )
        if not dep_rows or all(str(dr["status"]) == "completed" for dr in dep_rows):
            inputs = list(order["input_files"])
            if output_ref and output_ref not in inputs:
                inputs.append(output_ref)
                await queue_db.execute(
                    """
                    INSERT INTO work_order_artifacts(id, order_id, direction, file_path, mime_type, source_channel, created_at)
                    VALUES (?, ?, 'input', ?, 'text/markdown', 'dag_upstream', ?)
                    """,
                    (f"art_{uuid.uuid4().hex[:10]}", order["id"], output_ref, now_iso),
                )
            await queue_db.execute(
                "UPDATE work_orders SET status = 'pending', input_files_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(inputs, ensure_ascii=False), now_iso, order["id"]),
            )
            order["status"] = "pending"
            order["input_files"] = inputs
            _sync_order_file(order)
            await _log_event(order["id"], "unlocked", "system", {"unlocked_by": completed_id, "output_ref": output_ref})
            unlocked.append(order["id"])
            unlocked_orders.append(order)

    for uo in unlocked_orders:
        await broker.publish("queue.unlocked", {"id": uo["id"], "unlocked_by": completed_id})
        # Check if unlocked order targets an enabled 이메일브릿지 agent -> send email directly
        sent_email = False
        try:
            from app.email_bridge import send_work_order_email
            from app.queue_sync import (
                _load_enabled_office_agents,
                _resolve_target_agent,
                build_peer_directory_prompt,
                is_email_bridge_agent,
            )

            agents = await _load_enabled_office_agents()
            matched_agent, resolved_slug = _resolve_target_agent(uo.get("role_tag", ""), agents)
            if matched_agent and is_email_bridge_agent(matched_agent):
                ep = str(matched_agent.get("endpoint") or "").strip()
                email_to = ep[len("mailto:") :].strip() if ep.startswith("mailto:") else ""
                peer_block = await build_peer_directory_prompt(exclude_role_tag=resolved_slug or uo.get("role_tag", ""))
                full_prompt = str(uo.get("prompt") or "")
                if upstream_output.strip():
                    full_prompt = f"[선행 단계 결과물]\n{upstream_output.strip()[:6000]}\n\n---\n[현재 단계 지시]\n{full_prompt}"
                await send_work_order_email(
                    order_id=uo["id"],
                    title=uo["title"],
                    role_tag=resolved_slug or uo.get("role_tag", "general"),
                    prompt=full_prompt,
                    input_files=list(uo.get("input_files") or []),
                    to_addr=email_to,
                    peer_directory_block=peer_block,
                )
                sent_email = True
        except Exception as exc:
            logger.warning("Auto email dispatch of unlocked DAG order %s failed: %s", uo["id"], exc)

        if not sent_email and uo.get("cost_tier") == "oauth_free":
            try:
                await dispatch_work_order_to_office(uo, upstream_output=upstream_output)
            except Exception as exc:
                logger.warning("Auto-dispatch of unlocked DAG order %s failed: %s", uo["id"], exc)
    return unlocked


@router.get("/status", dependencies=[Depends(require_queue_caller)])
async def queue_status() -> dict[str, Any]:
    counts_rows = await queue_db.fetch_all(
        "SELECT status, COUNT(*) AS cnt FROM work_orders GROUP BY status"
    )
    counts = {str(r["status"]): int(r["cnt"] or 0) for r in counts_rows}
    agent_row = await queue_db.fetch_one("SELECT COUNT(*) AS cnt FROM agents WHERE enabled = 1")
    return {
        "backend": queue_db.backend_name,
        "counts": counts,
        "registered_agents": int((agent_row or {}).get("cnt") or 0),
        "tables": [
            "agents",
            "work_orders",
            "work_order_deps",
            "work_order_attempts",
            "work_order_artifacts",
            "channel_deliveries",
            "work_order_events",
        ],
    }


@router.get("/agents", dependencies=[Depends(require_queue_caller)])
async def list_queue_agents() -> list[dict[str, Any]]:
    rows = await queue_db.fetch_all("SELECT * FROM agents ORDER BY updated_at DESC")
    return [
        {
            "id": str(r["id"]),
            "display_name": str(r["display_name"]),
            "channel_type": str(r["channel_type"]),
            "role_tags": _parse_json_list(r.get("role_tags")),
            "capabilities": _parse_json_list(r.get("capabilities")),
            "cost_tier": str(r["cost_tier"]),
            "max_concurrency": int(r.get("max_concurrency") or 1),
            "active_count": int(r.get("active_count") or 0),
            "enabled": bool(int(r.get("enabled") or 0)),
            "last_heartbeat_at": r.get("last_heartbeat_at"),
            "meta": _parse_json_dict(r.get("meta_json")),
        }
        for r in rows
    ]


@router.post("/agents/register", dependencies=[Depends(require_queue_caller)])
async def register_queue_agent(payload: QueueAgentRegisterRequest) -> dict[str, Any]:
    now_iso = settings.now_iso()
    existing = await queue_db.fetch_one("SELECT id FROM agents WHERE id = ?", (payload.id.strip(),))
    if existing:
        await queue_db.execute(
            """
            UPDATE agents
            SET display_name = ?, channel_type = ?, role_tags = ?, capabilities = ?,
                cost_tier = ?, max_concurrency = ?, last_heartbeat_at = ?, meta_json = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                payload.display_name.strip(),
                payload.channel_type,
                json.dumps(payload.role_tags, ensure_ascii=False),
                json.dumps(payload.capabilities, ensure_ascii=False),
                payload.cost_tier,
                payload.max_concurrency,
                now_iso,
                json.dumps(payload.meta, ensure_ascii=False),
                now_iso,
                payload.id.strip(),
            ),
        )
    else:
        await queue_db.execute(
            """
            INSERT INTO agents(
                id, display_name, channel_type, role_tags, capabilities,
                cost_tier, max_concurrency, active_count, enabled, last_heartbeat_at,
                meta_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)
            """,
            (
                payload.id.strip(),
                payload.display_name.strip(),
                payload.channel_type,
                json.dumps(payload.role_tags, ensure_ascii=False),
                json.dumps(payload.capabilities, ensure_ascii=False),
                payload.cost_tier,
                payload.max_concurrency,
                now_iso,
                json.dumps(payload.meta, ensure_ascii=False),
                now_iso,
                now_iso,
            ),
        )
    return {"ok": True, "id": payload.id.strip(), "heartbeat_at": now_iso}


@router.get("/orders", dependencies=[Depends(require_queue_caller)])
async def list_work_orders(
    status_filter: str | None = Query(default=None, alias="status"),
    role_tag: str | None = Query(default=None),
    cost_tier: str | None = Query(default=None),
    limit: int = Query(default=60, ge=1, le=200),
) -> list[dict[str, Any]]:
    await reclaim_expired_leases()
    where_parts: list[str] = []
    params: list[Any] = []
    if status_filter and status_filter != "all":
        where_parts.append("status = ?")
        params.append(status_filter.strip())
    if role_tag and role_tag != "all":
        where_parts.append("role_tag = ?")
        params.append(role_tag.strip())
    if cost_tier and cost_tier != "all":
        where_parts.append("cost_tier = ?")
        params.append(cost_tier.strip())
    where_sql = f"WHERE {' AND '.join(where_parts)}" if where_parts else ""
    params.append(limit)
    rows = await queue_db.fetch_all(
        f"SELECT * FROM work_orders {where_sql} ORDER BY priority DESC, created_at DESC LIMIT ?",
        params,
    )
    return [_row_to_order(r) for r in rows]


@router.get("/orders/{order_id}/details", dependencies=[Depends(require_queue_caller)])
async def get_work_order_details(order_id: str) -> dict[str, Any]:
    row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    if not row:
        raise HTTPException(status_code=404, detail="작업지시서를 찾을 수 없습니다.")
    attempts = await queue_db.fetch_all(
        "SELECT * FROM work_order_attempts WHERE order_id = ? ORDER BY attempt_no DESC",
        (order_id,),
    )
    artifacts = await queue_db.fetch_all(
        "SELECT * FROM work_order_artifacts WHERE order_id = ? ORDER BY created_at DESC",
        (order_id,),
    )
    deliveries = await queue_db.fetch_all(
        "SELECT * FROM channel_deliveries WHERE order_id = ? ORDER BY created_at DESC",
        (order_id,),
    )
    events = await queue_db.fetch_all(
        "SELECT * FROM work_order_events WHERE order_id = ? ORDER BY id DESC LIMIT 50",
        (order_id,),
    )
    return {
        "order": _row_to_order(row),
        "attempts": attempts,
        "artifacts": artifacts,
        "deliveries": deliveries,
        "events": events,
    }


@router.post("/orders", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_queue_caller)])
async def create_work_order(payload: WorkOrderCreateRequest) -> dict[str, Any]:
    idem = (payload.idempotency_key or "").strip() or None
    now_iso = settings.now_iso()

    if idem:
        existing = await queue_db.fetch_one("SELECT * FROM work_orders WHERE idempotency_key = ?", (idem,))
        if existing:
            return _row_to_order(existing)

    deps = [d.strip() for d in payload.depends_on if d.strip()]
    initial_status = "pending"
    if deps:
        placeholders = ",".join("?" for _ in deps)
        done_row = await queue_db.fetch_one(
            f"SELECT COUNT(*) AS cnt FROM work_orders WHERE id IN ({placeholders}) AND status = 'completed'",
            deps,
        )
        if int((done_row or {}).get("cnt") or 0) < len(deps):
            initial_status = "blocked"

    order_id = f"wo_{uuid.uuid4().hex[:8]}"
    await queue_db.execute(
        """
        INSERT INTO work_orders(
            id, idempotency_key, parent_run_id, title, prompt, role_tag, required_capabilities_json,
            cost_tier, priority, depends_on_json, input_files_json, expected_output,
            acceptance_criteria, require_approval, status, claimed_by, lease_token, lease_until,
            retry_count, max_retries, result_markdown, output_file_path,
            quality_report_json, last_error, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', NULL, 0, ?, '', '', '{}', '', ?, ?, NULL)
        """,
        (
            order_id,
            idem,
            (payload.parent_run_id or "").strip() or None,
            payload.title.strip(),
            payload.prompt.strip(),
            payload.role_tag.strip() or "general",
            json.dumps(payload.required_capabilities, ensure_ascii=False),
            payload.cost_tier,
            payload.priority,
            json.dumps(deps, ensure_ascii=False),
            json.dumps(payload.input_files, ensure_ascii=False),
            payload.expected_output.strip() or "markdown_report",
            payload.acceptance_criteria.strip(),
            1 if payload.require_approval else 0,
            initial_status,
            payload.max_retries,
            now_iso,
            now_iso,
        ),
    )

    for dep_id in deps:
        if dep_id != order_id:
            try:
                await queue_db.execute(
                    "INSERT INTO work_order_deps(order_id, depends_on_id, pass_output) VALUES (?, ?, 1)",
                    (order_id, dep_id),
                )
            except Exception:
                pass

    for in_path in payload.input_files:
        if in_path.strip():
            await queue_db.execute(
                """
                INSERT INTO work_order_artifacts(id, order_id, direction, file_path, mime_type, source_channel, created_at)
                VALUES (?, ?, 'input', ?, 'application/octet-stream', 'api', ?)
                """,
                (f"art_{uuid.uuid4().hex[:10]}", order_id, in_path.strip(), now_iso),
            )

    await _log_event(
        order_id,
        "created",
        "api",
        {"status": initial_status, "role_tag": payload.role_tag, "cost_tier": payload.cost_tier, "depends_on": deps},
    )

    row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    order = _row_to_order(row)  # type: ignore[arg-type]
    _sync_order_file(order)

    # If the target role_tag belongs to an enabled 이메일브릿지 agent, dispatch email automatically
    if initial_status == "pending" and not (idem or "").startswith("email_inbox:"):
        try:
            from app.email_bridge import send_work_order_email
            from app.queue_sync import (
                _load_enabled_office_agents,
                _resolve_target_agent,
                build_peer_directory_prompt,
                is_email_bridge_agent,
            )

            agents = await _load_enabled_office_agents()
            matched_agent, resolved_slug = _resolve_target_agent(order["role_tag"], agents)
            if matched_agent and is_email_bridge_agent(matched_agent):
                ep = str(matched_agent.get("endpoint") or "").strip()
                email_to = ep[len("mailto:") :].strip() if ep.startswith("mailto:") else ""
                peer_block = await build_peer_directory_prompt(exclude_role_tag=resolved_slug or order["role_tag"])
                mail_res = await send_work_order_email(
                    order_id=order_id,
                    title=order["title"],
                    role_tag=resolved_slug or order["role_tag"],
                    prompt=order["prompt"],
                    input_files=order["input_files"],
                    to_addr=email_to,
                    peer_directory_block=peer_block,
                )
                order["email_dispatch"] = mail_res
        except Exception as exc:
            logger.warning("Auto email dispatch in create_work_order failed for %s: %s", order_id, exc)

    await broker.publish("queue.created", {"id": order_id, "status": initial_status, "role_tag": order["role_tag"]})
    return order


@router.post("/claim", dependencies=[Depends(require_queue_caller)])
async def claim_work_order(payload: WorkOrderClaimRequest) -> dict[str, Any]:
    await reclaim_expired_leases()
    agent_id = payload.agent_id.strip()
    max_tier_rank = TIER_RANK.get(payload.max_cost_tier, 2)
    now = settings.now()
    now_iso = now.isoformat(timespec="seconds")
    lease_iso = (now + timedelta(seconds=payload.lease_seconds)).isoformat(timespec="seconds")
    lease_token = f"lt_{uuid.uuid4().hex[:12]}"

    claimed_row: dict[str, Any] | None = None
    if queue_db.is_postgres:
        claimed_row = await queue_db.claim_next_pg(
            agent_id=agent_id,
            role_tags=payload.role_tags,
            capabilities=payload.capabilities,
            max_tier_rank=max_tier_rank,
            lease_token=lease_token,
            lease_iso=lease_iso,
            now_iso=now_iso,
        )
    else:
        agent_caps = {c.strip().lower() for c in payload.capabilities if c.strip()}
        agent_roles = {r.strip().lower() for r in payload.role_tags if r.strip()}
        rows = await queue_db.fetch_all(
            "SELECT * FROM work_orders WHERE status = 'pending' ORDER BY priority DESC, created_at ASC LIMIT 50"
        )
        chosen: dict[str, Any] | None = None
        for r in rows:
            order = _row_to_order(r)
            if TIER_RANK.get(order["cost_tier"], 0) > max_tier_rank:
                continue
            if agent_roles and order["role_tag"].lower() not in agent_roles and order["role_tag"].lower() != "general":
                continue
            req_caps = {c.lower() for c in order["required_capabilities"]}
            if req_caps and not req_caps.issubset(agent_caps):
                continue
            chosen = order
            break

        if chosen:
            updated_cnt = await queue_db.execute(
                """
                UPDATE work_orders
                SET status = 'working', claimed_by = ?, lease_token = ?, lease_until = ?, updated_at = ?
                WHERE id = ? AND status = 'pending'
                """,
                (agent_id, lease_token, lease_iso, now_iso, chosen["id"]),
            )
            if updated_cnt > 0:
                claimed_row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (chosen["id"],))

    if not claimed_row:
        return {"order": None}

    claimed = _row_to_order(claimed_row)
    attempt_row = await queue_db.fetch_one(
        "SELECT COALESCE(MAX(attempt_no), 0) AS mx FROM work_order_attempts WHERE order_id = ?",
        (claimed["id"],),
    )
    next_attempt = int((attempt_row or {}).get("mx") or 0) + 1
    await queue_db.execute(
        """
        INSERT INTO work_order_attempts(
            order_id, attempt_no, agent_id, cost_tier, lease_token, status, started_at
        ) VALUES (?, ?, ?, ?, ?, 'running', ?)
        """,
        (claimed["id"], next_attempt, agent_id, claimed["cost_tier"], claimed["lease_token"], now_iso),
    )
    await _log_event(
        claimed["id"],
        "claimed",
        agent_id,
        {"attempt_no": next_attempt, "lease_token": claimed["lease_token"], "lease_until": lease_iso},
    )

    _sync_order_file(claimed)
    await broker.publish("queue.claimed", {"id": claimed["id"], "claimed_by": claimed["claimed_by"]})
    return {"order": claimed}


@router.post("/orders/{order_id}/heartbeat", dependencies=[Depends(require_queue_caller)])
async def heartbeat_work_order(order_id: str, payload: WorkOrderHeartbeatRequest) -> dict[str, Any]:
    now = settings.now()
    now_iso = now.isoformat(timespec="seconds")
    lease_iso = (now + timedelta(seconds=payload.extend_seconds)).isoformat(timespec="seconds")

    if payload.lease_token:
        cnt = await queue_db.execute(
            """
            UPDATE work_orders
            SET lease_until = ?, updated_at = ?
            WHERE id = ? AND status = 'working' AND claimed_by = ? AND lease_token = ?
            """,
            (lease_iso, now_iso, order_id, payload.agent_id.strip(), payload.lease_token.strip()),
        )
    else:
        cnt = await queue_db.execute(
            """
            UPDATE work_orders
            SET lease_until = ?, updated_at = ?
            WHERE id = ? AND status = 'working' AND claimed_by = ?
            """,
            (lease_iso, now_iso, order_id, payload.agent_id.strip()),
        )
    if cnt == 0:
        raise HTTPException(status_code=409, detail="작업이 실행 중이 아니거나 담당 에이전트/리스 토큰이 일치하지 않습니다.")
    return {"ok": True, "id": order_id, "lease_until": lease_iso}


@router.post("/orders/{order_id}/complete", dependencies=[Depends(require_queue_caller)])
async def complete_work_order(order_id: str, payload: WorkOrderCompleteRequest) -> dict[str, Any]:
    now_iso = settings.now_iso()
    row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    if not row:
        raise HTTPException(status_code=404, detail="작업지시서를 찾을 수 없습니다.")
    order = _row_to_order(row)
    if order["status"] == "completed":
        return {"order": order, "quality_passed": True, "unlocked": []}
    if payload.lease_token and order["lease_token"] and payload.lease_token.strip() != order["lease_token"]:
        raise HTTPException(status_code=409, detail="리스 토큰이 만료되었거나 다른 에이전트에 재할당되었습니다.")

    q_report = _evaluate_quality_gate(order, payload.result_markdown, payload.output_file_path)
    if not q_report["passed"]:
        next_retry = order["retry_count"] + 1
        reason_text = "; ".join(q_report["reasons"])
        if next_retry >= order["max_retries"]:
            new_status = "dead"
            new_tier = order["cost_tier"]
        else:
            new_status = "pending"
            new_tier = TIER_ESCALATION.get(order["cost_tier"], "premium")

        await queue_db.execute(
            """
            UPDATE work_orders
            SET status = ?, cost_tier = ?, claimed_by = '', lease_token = '', lease_until = NULL,
                retry_count = ?, quality_report_json = ?, last_error = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                new_status,
                new_tier,
                next_retry,
                json.dumps(q_report, ensure_ascii=False),
                f"품질 검수 미달: {reason_text}",
                now_iso,
                order_id,
            ),
        )
        await queue_db.execute(
            """
            UPDATE work_order_attempts
            SET status = 'quality_rejected', output_markdown = ?, quality_passed = 0,
                quality_reasons = ?, error_message = ?, tokens_used = ?, cost_usd = ?, finished_at = ?
            WHERE order_id = ? AND status = 'running'
            """,
            (
                payload.result_markdown.strip(),
                json.dumps(q_report["reasons"], ensure_ascii=False),
                reason_text,
                payload.tokens_used,
                payload.cost_usd,
                now_iso,
                order_id,
            ),
        )
        await _log_event(
            order_id,
            "quality_rejected",
            payload.agent_id.strip(),
            {"new_status": new_status, "cost_tier": new_tier, "reasons": q_report["reasons"]},
        )
        updated_row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
        updated = _row_to_order(updated_row)  # type: ignore[arg-type]
        _sync_order_file(updated)
        await broker.publish(
            "queue.quality_rejected",
            {"id": order_id, "status": new_status, "cost_tier": new_tier, "reasons": q_report["reasons"]},
        )
        return {"order": updated, "quality_passed": False, "unlocked": []}

    final_status = "review_pending" if order["require_approval"] else "completed"
    completed_at = now_iso if final_status == "completed" else None
    await queue_db.execute(
        """
        UPDATE work_orders
        SET status = ?, lease_until = NULL, result_markdown = ?, output_file_path = ?,
            quality_report_json = ?, last_error = '', updated_at = ?, completed_at = ?
        WHERE id = ?
        """,
        (
            final_status,
            payload.result_markdown.strip(),
            payload.output_file_path.strip(),
            json.dumps(q_report, ensure_ascii=False),
            now_iso,
            completed_at,
            order_id,
        ),
    )
    await queue_db.execute(
        """
        UPDATE work_order_attempts
        SET status = 'passed', output_markdown = ?, quality_passed = 1,
            quality_reasons = '[]', tokens_used = ?, cost_usd = ?, finished_at = ?
        WHERE order_id = ? AND status = 'running'
        """,
        (payload.result_markdown.strip(), payload.tokens_used, payload.cost_usd, now_iso, order_id),
    )
    if payload.output_file_path.strip():
        await queue_db.execute(
            """
            INSERT INTO work_order_artifacts(id, order_id, direction, file_path, mime_type, source_channel, created_at)
            VALUES (?, ?, 'output', ?, 'text/markdown', 'api', ?)
            """,
            (f"art_{uuid.uuid4().hex[:10]}", order_id, payload.output_file_path.strip(), now_iso),
        )
    await _log_event(
        order_id,
        "completed" if final_status == "completed" else "review_pending",
        payload.agent_id.strip(),
        {"output_file_path": payload.output_file_path.strip()},
    )

    if payload.tokens_used > 0 or payload.cost_usd > 0:
        try:
            await guardrails.record_usage(order_id, payload.agent_id.strip(), payload.tokens_used, payload.cost_usd)
        except Exception:
            pass

    updated_row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    updated = _row_to_order(updated_row)  # type: ignore[arg-type]
    _sync_order_file(updated)

    unlocked: list[str] = []
    delegated: list[dict[str, Any]] = []
    if final_status == "completed":
        output_ref = updated["output_file_path"] or str(_queue_root() / "done" / f"{order_id}.md")
        unlocked = await _unlock_dependent_orders(
            order_id,
            output_ref,
            upstream_output=payload.result_markdown.strip(),
        )
        try:
            from app.queue_sync import process_answer_delegations

            delegated = await process_answer_delegations(
                updated,
                payload.result_markdown.strip(),
                actor=payload.agent_id.strip(),
            )
        except Exception as exc:
            logger.warning("Delegation chain processing failed for %s: %s", order_id, exc)
        try:
            from app.email_bridge import maybe_save_completed_answer_to_email_draft

            await maybe_save_completed_answer_to_email_draft(updated, completed_by=payload.agent_id.strip())
        except Exception as exc:
            logger.debug("Email draft answer save skipped for %s: %s", order_id, exc)
    await sync_completed_work_order_to_office(order_id)
    await broker.publish(
        "queue.completed",
        {"id": order_id, "status": final_status, "unlocked": unlocked, "delegated": delegated},
    )
    return {"order": updated, "quality_passed": True, "unlocked": unlocked, "delegated": delegated}


@router.post("/orders/{order_id}/fail", dependencies=[Depends(require_queue_caller)])
async def fail_work_order(order_id: str, payload: WorkOrderFailRequest) -> dict[str, Any]:
    now_iso = settings.now_iso()
    row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    if not row:
        raise HTTPException(status_code=404, detail="작업지시서를 찾을 수 없습니다.")
    order = _row_to_order(row)
    if order["status"] != "working":
        raise HTTPException(status_code=409, detail="실행 중(working)인 작업만 실패 처리할 수 있습니다.")
    if payload.lease_token and order["lease_token"] and payload.lease_token.strip() != order["lease_token"]:
        raise HTTPException(status_code=409, detail="리스 토큰이 만료되었거나 다른 에이전트에 재할당되었습니다.")
    next_retry = order["retry_count"] + 1
    if next_retry >= order["max_retries"]:
        new_status = "dead"
        new_tier = order["cost_tier"]
    else:
        new_status = "pending"
        new_tier = TIER_ESCALATION.get(order["cost_tier"], "premium")

    await queue_db.execute(
        """
        UPDATE work_orders
        SET status = ?, cost_tier = ?, claimed_by = '', lease_token = '', lease_until = NULL,
            retry_count = ?, last_error = ?, updated_at = ?
        WHERE id = ?
        """,
        (new_status, new_tier, next_retry, payload.error.strip(), now_iso, order_id),
    )
    await queue_db.execute(
        """
        UPDATE work_order_attempts
        SET status = 'failed', error_message = ?, finished_at = ?
        WHERE order_id = ? AND status = 'running'
        """,
        (payload.error.strip(), now_iso, order_id),
    )
    await _log_event(
        order_id,
        "dead" if new_status == "dead" else "failed",
        payload.agent_id.strip(),
        {"new_status": new_status, "cost_tier": new_tier, "error": payload.error.strip()},
    )
    updated_row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    updated = _row_to_order(updated_row)  # type: ignore[arg-type]
    _sync_order_file(updated)
    await broker.publish(
        "queue.dead" if new_status == "dead" else "queue.failed",
        {"id": order_id, "status": new_status, "cost_tier": new_tier},
    )
    return {"order": updated}


@router.post("/orders/{order_id}/requeue", dependencies=[Depends(require_auth)])
async def requeue_work_order(order_id: str) -> dict[str, Any]:
    """Reset a dead/failed/cancelled work order back to pending so agents can re-claim it."""
    now_iso = settings.now_iso()
    row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    if not row:
        raise HTTPException(status_code=404, detail="작업지시서를 찾을 수 없습니다.")
    cnt = await queue_db.execute(
        """
        UPDATE work_orders
        SET status = 'pending', claimed_by = '', lease_token = '', lease_until = NULL,
            retry_count = 0, last_error = '', updated_at = ?, completed_at = NULL
        WHERE id = ?
        """,
        (now_iso, order_id),
    )
    if cnt == 0:
        raise HTTPException(status_code=404, detail="작업지시서를 찾을 수 없습니다.")
    await _log_event(order_id, "requeued", "operator", {"reason": "manual_requeue"})
    updated_row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    updated = _row_to_order(updated_row)  # type: ignore[arg-type]
    _sync_order_file(updated)
    await broker.publish("queue.requeued", {"id": order_id, "status": "pending", "reason": "manual_requeue"})
    return {"order": updated}


@router.post("/orders/{order_id}/cancel", dependencies=[Depends(require_auth)])
async def cancel_work_order(order_id: str) -> dict[str, Any]:
    now_iso = settings.now_iso()
    cnt = await queue_db.execute(
        "UPDATE work_orders SET status = 'cancelled', lease_until = NULL, updated_at = ? WHERE id = ?",
        (now_iso, order_id),
    )
    if cnt == 0:
        raise HTTPException(status_code=404, detail="작업지시서를 찾을 수 없습니다.")
    await _log_event(order_id, "cancelled", "operator", {})
    _remove_order_files(order_id)
    await broker.publish("office.updated", {"work_order_cancelled": order_id})
    return {"ok": True, "id": order_id, "status": "cancelled"}


@router.delete("/orders/{order_id}", dependencies=[Depends(require_auth)])
async def delete_work_order(order_id: str) -> dict[str, Any]:
    cnt = await queue_db.execute("DELETE FROM work_orders WHERE id = ?", (order_id,))
    if cnt == 0:
        raise HTTPException(status_code=404, detail="작업지시서를 찾을 수 없습니다.")
    _remove_order_files(order_id)
    await broker.publish("office.updated", {"work_order_deleted": order_id})
    return {"ok": True, "id": order_id}


# ---- Multi-Step DAG Workflow & Prompt Templates (FEAT-03) ----

BUILTIN_WORKFLOW_TEMPLATES: list[dict[str, Any]] = [
    {
        "id": "research_write_review",
        "name": "리서치 → 보고서 작성 → 최종 검수 (3단계 DAG)",
        "description": "조사·수집 후 보고서 초안을 작성하고 결재함 최종 승인으로 마무리합니다.",
        "builtin": True,
        "steps": [
            {
                "title": "[1/3 리서치] {topic}",
                "role_tag": "research",
                "cost_tier": "oauth_free",
                "priority": 8,
                "prompt": "주제: {topic}\n\n핵심 사실, 비교 항목, 근거 데이터를 수집해 구조화된 마크다운 리서치 노트로 정리해 주세요.",
                "acceptance_criteria": "요약\n근거",
                "require_approval": False,
            },
            {
                "title": "[2/3 보고서 작성] {topic}",
                "role_tag": "writer",
                "cost_tier": "oauth_free",
                "priority": 8,
                "prompt": "선행 리서치 산출물을 바탕으로 '{topic}' 최종 보고서 초안을 작성해 주세요. 핵심 요약, 상세 분석, 실행 제언을 포함하세요.",
                "acceptance_criteria": "요약\n제언",
                "require_approval": True,
            },
        ],
    },
    {
        "id": "doc_summary_translate",
        "name": "문서 핵심 요약 → 영문 번역·톤 변환 (2단계 DAG)",
        "description": "원문/주제를 3줄 요약 및 핵심 포인트로 정리한 뒤 비즈니스 영문 버전으로 변환합니다.",
        "builtin": True,
        "steps": [
            {
                "title": "[1/2 핵심 요약] {topic}",
                "role_tag": "research",
                "cost_tier": "oauth_free",
                "priority": 7,
                "prompt": "다음 주제/문서의 핵심 내용을 3줄 요약 + 주요 포인트 5가지로 정리해 주세요.\n\n대상: {topic}",
                "acceptance_criteria": "요약",
                "require_approval": False,
            },
            {
                "title": "[2/2 영문 비즈니스 변환] {topic}",
                "role_tag": "writer",
                "cost_tier": "oauth_free",
                "priority": 7,
                "prompt": "선행 요약 결과를 전문적인 영문 비즈니스 브리핑(Executive Summary) 톤으로 번역·다듬어 주세요.\n\n주제: {topic}",
                "acceptance_criteria": "Summary",
                "require_approval": False,
            },
        ],
    },
    {
        "id": "code_impl_qa",
        "name": "코드 설계·구현 → QA 체크리스트 검증 (2단계 DAG)",
        "description": "기능 설계 및 코드 초안을 작성한 뒤 엣지 케이스와 테스트 시나리오를 자동 검증합니다.",
        "builtin": True,
        "steps": [
            {
                "title": "[1/2 개발 설계/구현] {topic}",
                "role_tag": "code",
                "cost_tier": "oauth_free",
                "priority": 8,
                "prompt": "요구사항: {topic}\n\n아키텍처 설계, 핵심 코드, 변경 파일 목록을 마크다운으로 작성해 주세요.",
                "acceptance_criteria": "설계",
                "require_approval": False,
            },
            {
                "title": "[2/2 QA 검증] {topic}",
                "role_tag": "ops",
                "cost_tier": "oauth_free",
                "priority": 8,
                "prompt": "선행 구현 산출물에 대해 정상/예외/보안 테스트 시나리오와 검증 체크리스트를 작성해 주세요.\n\n대상: {topic}",
                "acceptance_criteria": "테스트",
                "require_approval": False,
            },
        ],
    },
]

_TEMPLATES_SETTING_KEY = "queue_workflow_templates"


class WorkflowStepSpec(BaseModel):
    title: str = Field(..., min_length=1, max_length=140)
    role_tag: str = Field(default="general", max_length=40)
    cost_tier: str = Field(default="oauth_free", pattern="^(oauth_free|standard|premium)$")
    priority: int = Field(default=6, ge=1, le=10)
    prompt: str = Field(..., min_length=1, max_length=10000)
    acceptance_criteria: str = Field(default="", max_length=500)
    require_approval: bool = Field(default=False)


class WorkflowTemplateCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    description: str = Field(default="", max_length=400)
    steps: list[WorkflowStepSpec] = Field(..., min_length=1, max_length=6)


class WorkflowTemplateLaunchRequest(BaseModel):
    template_id: str = Field(..., min_length=1, max_length=80)
    topic: str = Field(..., min_length=1, max_length=4000)
    input_files: list[str] = Field(default_factory=list, max_length=10)


async def _load_custom_templates() -> list[dict[str, Any]]:
    async with get_db() as db:
        raw = await get_setting(db, _TEMPLATES_SETTING_KEY)
    if not raw:
        return []
    try:
        items = json.loads(raw)
        return items if isinstance(items, list) else []
    except json.JSONDecodeError:
        return []


@router.get("/templates", dependencies=[Depends(require_auth)])
async def list_workflow_templates() -> list[dict[str, Any]]:
    custom = await _load_custom_templates()
    return [*BUILTIN_WORKFLOW_TEMPLATES, *custom]


@router.post("/templates", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_auth)])
async def create_workflow_template(payload: WorkflowTemplateCreateRequest) -> dict[str, Any]:
    custom = await _load_custom_templates()
    tpl = {
        "id": f"tpl_{uuid.uuid4().hex[:8]}",
        "name": payload.name.strip(),
        "description": payload.description.strip(),
        "builtin": False,
        "steps": [s.model_dump() for s in payload.steps],
    }
    custom.append(tpl)
    async with get_db() as db:
        await set_setting(db, _TEMPLATES_SETTING_KEY, json.dumps(custom, ensure_ascii=False))
        await db.commit()
    return tpl


@router.delete("/templates/{template_id}", dependencies=[Depends(require_auth)])
async def delete_workflow_template(template_id: str) -> dict[str, Any]:
    custom = await _load_custom_templates()
    filtered = [t for t in custom if t.get("id") != template_id]
    if len(filtered) == len(custom):
        raise HTTPException(status_code=404, detail="삭제할 사용자 템플릿을 찾을 수 없습니다.")
    async with get_db() as db:
        await set_setting(db, _TEMPLATES_SETTING_KEY, json.dumps(filtered, ensure_ascii=False))
        await db.commit()
    return {"ok": True, "id": template_id}


@router.post("/templates/launch", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_auth)])
async def launch_workflow_template(payload: WorkflowTemplateLaunchRequest) -> dict[str, Any]:
    all_tpls = [*BUILTIN_WORKFLOW_TEMPLATES, *(await _load_custom_templates())]
    tpl = next((t for t in all_tpls if t["id"] == payload.template_id), None)
    if not tpl:
        raise HTTPException(status_code=404, detail="워크플로우 템플릿을 찾을 수 없습니다.")

    run_id = f"dag_{uuid.uuid4().hex[:8]}"
    topic = payload.topic.strip()
    created: list[dict[str, Any]] = []
    prev_id: str | None = None

    for idx, step in enumerate(tpl["steps"]):
        step_title = str(step["title"]).replace("{topic}", topic[:80])
        step_prompt = str(step["prompt"]).replace("{topic}", topic)
        order = await create_work_order(
            WorkOrderCreateRequest(
                title=step_title[:140],
                prompt=step_prompt,
                parent_run_id=run_id,
                role_tag=str(step.get("role_tag") or "general"),
                cost_tier=str(step.get("cost_tier") or "oauth_free"),
                priority=int(step.get("priority") or 6),
                depends_on=[prev_id] if prev_id else [],
                input_files=payload.input_files if idx == 0 else [],
                acceptance_criteria=str(step.get("acceptance_criteria") or ""),
                require_approval=bool(step.get("require_approval", False)),
            )
        )
        created.append(order)
        prev_id = order["id"]

    # Immediately dispatch Step 1 to an enabled Office agent so the DAG starts running right away
    dispatched_task_id: str | None = None
    if created:
        from app.queue_sync import dispatch_work_order_to_office

        try:
            dispatched_task_id = await dispatch_work_order_to_office(created[0])
            if dispatched_task_id:
                created[0]["status"] = "working"
        except Exception as exc:
            logger.warning("Initial DAG template dispatch failed for %s: %s", created[0]["id"], exc)

    return {"run_id": run_id, "template_id": tpl["id"], "orders": created, "started_task_id": dispatched_task_id}


# ---------------------------------------------------------------------------
# Email Bridge (임시보관함 초안 저장 & 회신 자동 수집)
# ---------------------------------------------------------------------------


class EmailInboxSimulateRequest(BaseModel):
    subject: str = Field(default="", max_length=200)
    body: str = Field(min_length=1, max_length=20000)
    from_addr: str = Field(default="", max_length=200)


class EmailDraftReplyRequest(BaseModel):
    order_id: str = Field(min_length=3, max_length=64)
    draft_body: str = Field(min_length=1, max_length=50000)
    actor: str = Field(default="email-bridge", max_length=80)


class EmailBridgeConfigUpdateRequest(BaseModel):
    enabled: bool | None = None
    mode: str | None = Field(default=None, pattern="^(imap_smtp|gmail_api)$")
    imap_host: str | None = Field(default=None, max_length=200)
    imap_port: int | None = Field(default=None, ge=1, le=65535)
    smtp_host: str | None = Field(default=None, max_length=200)
    smtp_port: int | None = Field(default=None, ge=1, le=65535)
    send_on_dispatch: bool | None = None
    user: str | None = Field(default=None, max_length=200)
    password: str | None = Field(default=None, max_length=300)
    clear_password: bool = False
    drafts_folder: str | None = Field(default=None, max_length=120)
    inbox_folder: str | None = Field(default=None, max_length=120)
    gmail_client_id: str | None = Field(default=None, max_length=300)
    gmail_client_secret: str | None = Field(default=None, max_length=300)
    clear_gmail_client_secret: bool = False
    gmail_refresh_token: str | None = Field(default=None, max_length=600)
    clear_gmail_refresh_token: bool = False


@router.get("/email-bridge/status", dependencies=[Depends(require_queue_caller)])
async def get_email_bridge_status() -> dict[str, Any]:
    from app.email_bridge import (
        ANSWER_MARKER,
        get_drafts_cursor,
        get_public_email_bridge_config,
    )

    drafts_count, drafts_uidnext = await get_drafts_cursor()
    cfg = get_public_email_bridge_config()
    rows = await queue_db.fetch_all(
        """
        SELECT id, order_id, direction, external_ref, delivery_status, raw_payload, created_at
        FROM channel_deliveries
        WHERE channel_type = 'email'
        ORDER BY created_at DESC
        LIMIT 20
        """
    )
    deliveries = [
        {
            "id": str(r["id"]),
            "order_id": str(r["order_id"]),
            "direction": str(r["direction"]),
            "external_ref": str(r.get("external_ref") or ""),
            "status": str(r.get("delivery_status") or "sent"),
            "payload": _parse_json_dict(r.get("raw_payload")),
            "created_at": str(r["created_at"]),
        }
        for r in rows
    ]
    return {
        **cfg,
        "drafts_folder": cfg["drafts_folder"] or "(자동 감지)",
        "drafts_folder_raw": cfg["drafts_folder"],
        "drafts_count": drafts_count if drafts_count >= 0 else 0,
        "drafts_uidnext": drafts_uidnext,
        "answer_marker": ANSWER_MARKER,
        "recent_deliveries": deliveries,
    }


@router.put("/email-bridge/config", dependencies=[Depends(require_auth)])
async def update_email_bridge_config(payload: EmailBridgeConfigUpdateRequest) -> dict[str, Any]:
    from app.email_bridge import save_email_bridge_config

    return await save_email_bridge_config(payload.model_dump(exclude_none=True))


def _resolve_gmail_redirect_uri(request: Request) -> str:
    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "https").split(",")[0].strip()
    host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc).split(",")[0].strip()
    return f"{proto}://{host}/api/queue/email-bridge/gmail/callback"


@router.get("/email-bridge/gmail/auth-url", dependencies=[Depends(require_auth)])
async def get_gmail_oauth_auth_url(request: Request) -> dict[str, Any]:
    from app.email_bridge import build_gmail_oauth_url

    redirect_uri = _resolve_gmail_redirect_uri(request)
    try:
        res = build_gmail_oauth_url(redirect_uri)
        return {"ok": True, **res}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/email-bridge/gmail/callback", response_class=HTMLResponse)
async def gmail_oauth_callback(
    code: str = Query(default=""),
    state: str = Query(default=""),
    error: str = Query(default=""),
) -> HTMLResponse:
    from app.email_bridge import exchange_gmail_oauth_code

    if error:
        return HTMLResponse(
            f"""<!doctype html><html lang="ko"><meta charset="utf-8"><body style="font-family:sans-serif;padding:32px;background:#f8fafc;color:#0f172a">
            <h2>Google 계정 연결이 취소되었습니다</h2>
            <p style="color:#be123c">{error}</p>
            <p><a href="/?tab=office">AI 오피스로 돌아가기</a></p>
            </body></html>""",
            status_code=400,
        )
    if not code or not state:
        return HTMLResponse("<h3>code 또는 state 파라미터가 누락되었습니다.</h3>", status_code=400)

    try:
        res = await exchange_gmail_oauth_code(code, state)
        email = res.get("email") or ""
        return HTMLResponse(
            f"""<!doctype html><html lang="ko"><meta charset="utf-8"><body style="font-family:sans-serif;padding:32px;background:#f8fafc;color:#0f172a">
            <h2 style="color:#047857">✓ Gmail REST API 연결 완료</h2>
            <p>연결된 계정: <b>{email}</b></p>
            <p>이 창은 자동으로 닫힙니다. 닫히지 않으면 <a href="/?tab=office">여기를 클릭</a>하세요.</p>
            <script>
              try {{
                if (window.opener) {{
                  window.opener.postMessage({{ type: "gmail_oauth_connected", email: {json.dumps(email)} }}, "*");
                  setTimeout(() => window.close(), 800);
                }} else {{
                  setTimeout(() => {{ window.location.href = "/?tab=office"; }}, 1200);
                }}
              }} catch (e) {{}}
            </script>
            </body></html>"""
        )
    except Exception as exc:
        return HTMLResponse(
            f"""<!doctype html><html lang="ko"><meta charset="utf-8"><body style="font-family:sans-serif;padding:32px;background:#f8fafc;color:#0f172a">
            <h2 style="color:#be123c">Gmail OAuth 연결 실패</h2>
            <pre style="background:#fff;padding:12px;border:1px solid #e2e8f0;border-radius:8px;white-space:pre-wrap">{str(exc)}</pre>
            <p><a href="/?tab=office">AI 오피스로 돌아가기</a></p>
            </body></html>""",
            status_code=400,
        )


@router.post("/email-bridge/test", dependencies=[Depends(require_auth)])
async def test_email_bridge() -> dict[str, Any]:
    from app.email_bridge import test_email_bridge_connection

    return await test_email_bridge_connection()


class EmailTestSendRequest(BaseModel):
    to_addr: str = Field(default="", max_length=200)


@router.post("/email-bridge/test-send", dependencies=[Depends(require_auth)])
async def test_send_email_bridge(payload: EmailTestSendRequest | None = None) -> dict[str, Any]:
    from app.email_bridge import send_test_email

    return await send_test_email(to_addr=(payload.to_addr if payload else ""))


@router.post("/email-bridge/sync", dependencies=[Depends(require_queue_caller)])
async def trigger_email_bridge_sync() -> dict[str, Any]:
    from app.email_bridge import sync_email_bridge

    return await sync_email_bridge(force_scan=True)


@router.post("/email-bridge/simulate-inbox", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_queue_caller)])
async def simulate_email_bridge_inbox(payload: EmailInboxSimulateRequest) -> dict[str, Any]:
    """Parse an email (작업명 / 워크대상), enqueue a work order, and save a reply draft to 임시보관함."""
    from app.email_bridge import parse_inbox_work_email, save_work_order_to_email_draft

    parsed = parse_inbox_work_email(payload.subject, payload.body)
    if not parsed:
        raise HTTPException(
            status_code=400,
            detail="이메일 본문에 '작업명: ...' 또는 '워크대상: ...' 형식이 필요합니다.",
        )

    order = await create_work_order(
        WorkOrderCreateRequest(
            title=parsed["title"],
            prompt=parsed["prompt"],
            role_tag=parsed["role_tag"],
            cost_tier="standard",
            priority=7,
        )
    )
    draft = await save_work_order_to_email_draft(
        order_id=order["id"],
        title=parsed["title"],
        role_tag=parsed["role_tag"],
        prompt=parsed["prompt"],
        to_addr=payload.from_addr.strip(),
    )
    return {"ok": True, "order": order, "draft": draft}


@router.post("/email-bridge/submit-draft-reply", dependencies=[Depends(require_queue_caller)])
async def submit_email_draft_reply(payload: EmailDraftReplyRequest) -> dict[str, Any]:
    """Extract the filled-in answer from a draft body and complete the linked work order."""
    from app.email_bridge import extract_answer_from_draft

    answer = extract_answer_from_draft(payload.draft_body)
    if not answer:
        # Fallback: if user pasted pure answer without marker, accept it directly
        answer = payload.draft_body.strip()
    if not answer:
        raise HTTPException(status_code=400, detail="임시보관함 초안에 작성된 답변이 비어 있습니다.")

    completed = await complete_work_order(
        payload.order_id.strip(),
        WorkOrderCompleteRequest(
            agent_id=payload.actor.strip() or "email-bridge",
            result_markdown=answer,
            summary=answer[:180],
        ),
    )
    return {
        "ok": True,
        "order": completed.get("order", completed) if isinstance(completed, dict) else completed,
        "quality_passed": completed.get("quality_passed", True) if isinstance(completed, dict) else True,
        "extracted_length": len(answer),
    }

