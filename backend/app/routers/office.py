from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
import re
from typing import Any
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
import html as html_lib
from urllib.parse import quote
from pydantic import BaseModel, Field

from app.a2a_client import A2AClientError, AsyncA2AClient
from app.adapters import default_adapter
from app.config import settings
from app.db import get_db
from app.events import broker
from app.guardrails import (
    AgentQuota,
    BudgetExceededError,
    KillSwitchActiveError,
    detect_action_risk,
    estimate_tokens,
    guardrails,
)
from app.peer_direct import _peer_request, _pick_best_peer, parse_peer_nodes
from app.queue_sync import (
    cancel_linked_work_order,
    enqueue_external_work_order,
    is_external_queue_agent,
    sync_approval_resolution_to_queue,
)
from app.security import require_auth

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/office", tags=["office"], dependencies=[Depends(require_auth)])

VALID_CONN_TYPES = {"A2A", "MCP", "DB브릿지", "브릿지", "커넥터"}
VALID_AGENT_STATUSES = {"idle", "working", "input-required", "paused", "failed"}
VALID_TASK_STATES = {"submitted", "working", "input-required", "completed", "failed", "paused"}
SAFE_FILENAME_RE = re.compile(r"[^a-zA-Z0-9가-힣._-]+")


class AgentCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    role: str = Field(..., min_length=1, max_length=80)
    preset_key: str = Field(default="", max_length=40)
    conn_type: str = Field(default="A2A", max_length=20)
    endpoint: str = Field(default="", max_length=255)
    pos_x: float = Field(default=120.0)
    pos_y: float = Field(default=120.0)


class AgentPatchRequest(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    role: str | None = Field(default=None, max_length=80)
    conn_type: str | None = Field(default=None, max_length=20)
    endpoint: str | None = Field(default=None, max_length=255)
    enabled: bool | None = None
    pos_x: float | None = None
    pos_y: float | None = None
    status: str | None = Field(default=None, max_length=20)


class EdgeCreateRequest(BaseModel):
    source_id: str = Field(..., min_length=1, max_length=64)
    target_id: str = Field(..., min_length=1, max_length=64)
    label: str = Field(default="handoff", max_length=40)
    style: str = Field(default="dotted", max_length=20)


class TaskCreateRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=120)
    prompt: str = Field(..., min_length=1, max_length=20000)
    agent_id: str | None = Field(default=None, max_length=64)
    require_approval: bool = Field(default=True)


class ApprovalDecisionRequest(BaseModel):
    action: str = Field(..., pattern="^(approve|request_edits)$")
    comment: str = Field(default="", max_length=4000)


class ApprovalNoteRequest(BaseModel):
    reviewer_note: str = Field(default="", max_length=4000)
    comment: str = Field(default="", max_length=4000)


class KillSwitchRequest(BaseModel):
    active: bool = Field(default=True)
    reason: str = Field(default="operator", max_length=200)


class QuotaUpdateRequest(BaseModel):
    max_concurrency: int | None = Field(default=None, ge=1, le=20)
    daily_token_limit: int | None = Field(default=None, ge=100, le=10_000_000)
    run_token_limit: int | None = Field(default=None, ge=50, le=2_000_000)
    daily_cost_limit_usd: float | None = Field(default=None, ge=0.01, le=1000.0)


class A2APipelineRunRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=20000)
    title: str = Field(default="", max_length=120)
    require_approval: bool = Field(default=False)
    force_mode: str = Field(default="auto", pattern="^(auto|peer|mock|a2a)$")


def _row_to_agent(r: Any) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "name": str(r["name"]),
        "role": str(r["role"]),
        "preset_key": str(r["preset_key"] or ""),
        "conn_type": str(r["conn_type"] or "A2A"),
        "endpoint": str(r["endpoint"] or ""),
        "status": str(r["status"] or "idle"),
        "enabled": bool(int(r["enabled"] or 0)),
        "pos_x": float(r["pos_x"]),
        "pos_y": float(r["pos_y"]),
        "created_at": str(r["created_at"]),
    }


def _row_to_edge(r: Any) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "source_id": str(r["source_id"]),
        "target_id": str(r["target_id"]),
        "label": str(r["label"] or "handoff"),
        "style": str(r["style"] or "dotted"),
    }


def _row_to_task(r: Any) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "title": str(r["title"]),
        "prompt": str(r["prompt"]),
        "agent_id": str(r["agent_id"]) if r["agent_id"] else None,
        "state": str(r["state"]),
        "progress": int(r["progress"] or 0),
        "require_approval": bool(int(r["require_approval"] or 0)),
        "draft_output": str(r["draft_output"] or ""),
        "decision": str(r["decision"] or ""),
        "conversation_id": str(r["conversation_id"] or ""),
        "created_at": str(r["created_at"]),
        "updated_at": str(r["updated_at"]),
    }


def _row_to_event(r: Any) -> dict[str, Any]:
    return {
        "id": int(r["id"]),
        "task_id": str(r["task_id"]),
        "state": str(r["state"]),
        "message": str(r["message"]),
        "payload": str(r["payload"] or ""),
        "created_at": str(r["created_at"]),
    }


def _row_to_artifact(r: Any) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "task_id": str(r["task_id"]),
        "agent_id": str(r["agent_id"]) if r["agent_id"] else None,
        "title": str(r["title"]),
        "mime_type": str(r["mime_type"] or "text/markdown"),
        "content": str(r["content"] or ""),
        "created_at": str(r["created_at"]),
    }


async def _add_task_event(db: Any, task_id: str, state: str, message: str, payload: dict[str, Any] | None = None) -> None:
    await db.execute(
        "INSERT INTO office_task_events (task_id, state, message, payload, created_at) VALUES (?, ?, ?, ?, ?)",
        (
            task_id,
            state,
            message,
            json.dumps(payload, ensure_ascii=False) if payload else "",
            settings.now_iso(),
        ),
    )


def _save_artifact_to_workspace(title: str, content: str) -> None:
    try:
        office_dir = Path(settings.workspace_work_dir) / "office"
        office_dir.mkdir(parents=True, exist_ok=True)
        clean = SAFE_FILENAME_RE.sub("_", title).strip("._") or "artifact"
        if not clean.endswith(".md"):
            clean += ".md"
        stamp = settings.now().strftime("%Y%m%d_%H%M%S")
        (office_dir / f"{stamp}_{clean[:70]}").write_text(content, encoding="utf-8")
    except OSError as exc:
        logger.debug("Skipping workspace mirror for office artifact %s: %s", title, exc)


async def _create_artifact(
    db: Any,
    task_id: str,
    agent_id: str | None,
    title: str,
    content: str,
    mime_type: str = "text/markdown",
) -> dict[str, Any]:
    aid = f"art_{uuid.uuid4().hex[:8]}"
    now_iso = settings.now_iso()
    clean_title = title if title.endswith(".md") else f"{title}.md"
    await db.execute(
        """
        INSERT INTO office_artifacts (id, task_id, agent_id, title, mime_type, content, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (aid, task_id, agent_id, clean_title, mime_type, content, now_iso),
    )
    await db.execute(
        """
        INSERT INTO office_artifact_versions (artifact_id, task_id, version_no, title, content, note, created_at)
        VALUES (?, ?, 1, ?, ?, '초기 생성', ?)
        """,
        (aid, task_id, clean_title, content, now_iso),
    )
    _save_artifact_to_workspace(clean_title, content)
    return {
        "id": aid,
        "task_id": task_id,
        "agent_id": agent_id,
        "title": clean_title,
        "mime_type": mime_type,
        "content": content,
        "created_at": now_iso,
    }


async def _create_approval_checkpoint(
    db: Any,
    task_id: str,
    agent_id: str,
    prompt: str,
    title: str,
    draft_output: str,
    mode: str = "",
) -> dict[str, Any]:
    ap_id = f"apr_{uuid.uuid4().hex[:8]}"
    action_type, risk_level = detect_action_risk(prompt)
    now_iso = settings.now_iso()
    payload = json.dumps(
        {
            "task_id": task_id,
            "title": title,
            "agent_id": agent_id,
            "mode": mode,
            "draft_preview": draft_output[:500],
        },
        ensure_ascii=False,
    )
    await db.execute(
        """
        INSERT INTO office_approvals
            (id, run_id, agent_id, action_type, risk_level, status, checkpoint_payload, reviewer_note, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, '', ?)
        """,
        (ap_id, task_id, agent_id, action_type, risk_level, payload, now_iso),
    )
    return {
        "id": ap_id,
        "run_id": task_id,
        "agent_id": agent_id,
        "action_type": action_type,
        "risk_level": risk_level,
        "status": "pending",
        "created_at": now_iso,
    }


async def _run_office_task(task_id: str, revision_comment: str = "") -> None:
    agent_key = "_default"
    try:
        async with get_db() as db:
            t_cur = await db.execute("SELECT * FROM office_tasks WHERE id = ?", (task_id,))
            t_row = await t_cur.fetchone()
            await t_cur.close()
            if not t_row:
                return
            task = _row_to_task(t_row)

            agent: dict[str, Any] = {
                "id": task["agent_id"] or "",
                "name": "자동 배정 에이전트",
                "role": "총괄 디렉터",
                "conn_type": "MCP",
                "endpoint": "peer://auto",
            }
            if task["agent_id"]:
                a_cur = await db.execute("SELECT * FROM office_agents WHERE id = ?", (task["agent_id"],))
                a_row = await a_cur.fetchone()
                await a_cur.close()
                if a_row:
                    agent = _row_to_agent(a_row)

            agent_key = agent.get("id") or "_default"
            action_type, risk_level = detect_action_risk(task["prompt"])
            # Force HITL approval for high-risk actions even if require_approval was unchecked
            must_approve = bool(task["require_approval"]) or risk_level == "high"

            # Guardrail: check Kill Switch and token/cost quota before executing
            est_in = estimate_tokens(task["prompt"] + revision_comment)
            await guardrails.check_quota(agent_key, est_in)

            # External bridge/connector agent: automatically push to dedicated queue-db and await response
            is_ext, ext_slug = is_external_queue_agent(agent)
            if is_ext:
                full_prompt = task["prompt"]
                if revision_comment.strip():
                    full_prompt += f"\n\n[수정 요청 피드백]\n{revision_comment.strip()}"
                wo = await enqueue_external_work_order(
                    title=task["title"],
                    prompt=full_prompt,
                    role_tag=ext_slug,
                    source_type="office_task",
                    source_id=task_id,
                    agent_name=agent.get("name") or ext_slug,
                    cost_tier="oauth_free",
                    require_approval=must_approve,
                    revision_key=f"rev_{uuid.uuid4().hex[:6]}" if revision_comment.strip() else "",
                )
                now_iso = settings.now_iso()
                wait_msg = f"전용 작업큐(queue-db)에 자동 등록됨 · 외부 에이전트({agent['name']}) 처리 대기 중 ({wo['id']})"
                await db.execute(
                    "UPDATE office_tasks SET state = 'working', progress = 25, draft_output = ?, updated_at = ? WHERE id = ?",
                    (f"외부 에이전트({agent['name']})가 전용 작업큐 `{wo['id']}`를 처리 중입니다.", now_iso, task_id),
                )
                if agent.get("id"):
                    await db.execute(
                        "UPDATE office_agents SET status = 'working' WHERE id = ?",
                        (agent["id"],),
                    )
                await _add_task_event(
                    db,
                    task_id,
                    "working",
                    wait_msg,
                    {"work_order_id": wo["id"], "role_tag": ext_slug, "mode": "queue_db"},
                )
                await db.commit()
                await broker.publish(
                    "office.task_state",
                    {
                        "task_id": task_id,
                        "agent_id": agent.get("id"),
                        "state": "working",
                        "progress": 25,
                        "message": wait_msg,
                        "work_order_id": wo["id"],
                    },
                )
                return

            now_iso = settings.now_iso()
            await db.execute(
                "UPDATE office_tasks SET state = 'working', progress = 35, updated_at = ? WHERE id = ?",
                (now_iso, task_id),
            )
            if agent.get("id"):
                await db.execute(
                    "UPDATE office_agents SET status = 'working' WHERE id = ?",
                    (agent["id"],),
                )
            start_msg = (
                f"수정 요청 반영 재실행 시작 ({agent['name']})"
                if revision_comment
                else f"작업 실행 시작 ({agent['name']} · risk={risk_level})"
            )
            await _add_task_event(db, task_id, "working", start_msg, {"action_type": action_type, "risk_level": risk_level})
            await db.commit()

        await broker.publish(
            "office.task_state",
            {"task_id": task_id, "agent_id": agent.get("id"), "state": "working", "progress": 35, "message": start_msg},
        )

        result = await guardrails.run_guarded(
            agent_key,
            lambda: default_adapter.execute(
                agent,
                task["prompt"],
                conversation_id=task["conversation_id"],
                revision_comment=revision_comment,
            ),
            timeout_s=120.0,
            retries=1,
        )

        total_tokens = estimate_tokens(task["prompt"] + revision_comment + (result.output or ""))
        # OAuth Peer uses $0 API cost; external/estimated cost tracked at nominal rate for quota guard visibility
        est_cost = 0.0 if result.mode == "peer_direct" else round(total_tokens * 0.000001, 6)
        await guardrails.record_usage(task_id, agent_key, total_tokens, est_cost)

        now_iso = settings.now_iso()
        artifact_created: dict[str, Any] | None = None
        approval_created: dict[str, Any] | None = None

        async with get_db() as db:
            if not result.ok:
                await db.execute(
                    "UPDATE office_tasks SET state = 'failed', progress = 100, draft_output = ?, updated_at = ? WHERE id = ?",
                    (result.error, now_iso, task_id),
                )
                if agent.get("id"):
                    await db.execute("UPDATE office_agents SET status = 'failed' WHERE id = ?", (agent["id"],))
                await _add_task_event(db, task_id, "failed", f"실행 실패: {result.error}")
                await db.commit()
                next_state = "failed"
                next_progress = 100
                ev_msg = f"실행 실패: {result.error}"
            elif must_approve:
                mode_label = (
                    f"Direct Peer ({result.peer_id})"
                    if result.mode == "peer_direct"
                    else ("외부 A2A" if result.mode == "a2a_http" else "시뮬레이터")
                )
                await db.execute(
                    """
                    UPDATE office_tasks
                    SET state = 'input-required', progress = 75, draft_output = ?, conversation_id = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (result.output, result.conversation_id or task["conversation_id"], now_iso, task_id),
                )
                if agent.get("id"):
                    await db.execute("UPDATE office_agents SET status = 'input-required' WHERE id = ?", (agent["id"],))
                approval_created = await _create_approval_checkpoint(
                    db, task_id, agent.get("id") or "", task["prompt"], task["title"], result.output, mode=result.mode
                )
                ev_msg = f"'{task['title']}' 초안 생성 완료 [{mode_label}] · 결재 대기 ({approval_created['id']})"
                await _add_task_event(db, task_id, "input-required", ev_msg, {"mode": result.mode, "approval_id": approval_created["id"]})
                await db.commit()
                next_state = "input-required"
                next_progress = 75
            else:
                await db.execute(
                    """
                    UPDATE office_tasks
                    SET state = 'completed', progress = 100, draft_output = ?, conversation_id = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (result.output, result.conversation_id or task["conversation_id"], now_iso, task_id),
                )
                if agent.get("id"):
                    await db.execute("UPDATE office_agents SET status = 'idle' WHERE id = ?", (agent["id"],))
                artifact_created = await _create_artifact(
                    db, task_id, task["agent_id"], task["title"], result.output
                )
                ev_msg = f"'{task['title']}' 완료 및 산출물 저장됨"
                await _add_task_event(db, task_id, "completed", ev_msg, {"mode": result.mode})
                await db.commit()
                next_state = "completed"
                next_progress = 100

        await broker.publish(
            "office.task_state",
            {
                "task_id": task_id,
                "agent_id": agent.get("id"),
                "state": next_state,
                "progress": next_progress,
                "message": ev_msg,
            },
        )
        if approval_created:
            await broker.publish("office.input_required", approval_created)
            await broker.publish("office.paused", {"task_id": task_id, "approval_id": approval_created["id"]})
        if artifact_created:
            await broker.publish(
                "office.artifact_created",
                {
                    "artifact_id": artifact_created["id"],
                    "task_id": task_id,
                    "title": artifact_created["title"],
                    "mime_type": artifact_created["mime_type"],
                },
            )
    except (BudgetExceededError, KillSwitchActiveError) as g_exc:
        async with get_db() as db:
            st = "paused" if isinstance(g_exc, KillSwitchActiveError) else "failed"
            await db.execute(
                "UPDATE office_tasks SET state = ?, draft_output = ?, updated_at = ? WHERE id = ?",
                (st, str(g_exc), settings.now_iso(), task_id),
            )
            if agent_key != "_default":
                await db.execute("UPDATE office_agents SET status = ? WHERE id = ?", (st, agent_key))
            await _add_task_event(db, task_id, st, str(g_exc))
            await db.commit()
        await broker.publish("office.task_state", {"task_id": task_id, "agent_id": agent_key, "state": st, "message": str(g_exc)})
    except asyncio.CancelledError:
        async with get_db() as db:
            await db.execute(
                "UPDATE office_tasks SET state = 'paused', updated_at = ? WHERE id = ?",
                (settings.now_iso(), task_id),
            )
            if agent_key != "_default":
                await db.execute("UPDATE office_agents SET status = 'paused' WHERE id = ?", (agent_key,))
            await _add_task_event(db, task_id, "paused", "Kill Switch로 실행이 즉시 중단되었습니다.")
            await db.commit()
        raise
    except Exception as exc:
        logger.exception("Office task %s crashed: %s", task_id, exc)


# ---- Agents ----

@router.get("/agents")
async def list_office_agents() -> list[dict[str, Any]]:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_agents ORDER BY created_at ASC, id ASC")
        rows = await cur.fetchall()
        await cur.close()
    return [_row_to_agent(r) for r in rows]


@router.post("/agents", status_code=status.HTTP_201_CREATED)
async def create_office_agent(payload: AgentCreateRequest) -> dict[str, Any]:
    conn_type = payload.conn_type.strip()
    if conn_type not in VALID_CONN_TYPES:
        raise HTTPException(status_code=400, detail="유효하지 않은 연결 타입입니다.")
    aid = f"agt_{uuid.uuid4().hex[:8]}"
    now_iso = settings.now_iso()
    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO office_agents
                (id, name, role, preset_key, conn_type, endpoint, status, enabled, pos_x, pos_y, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'idle', 1, ?, ?, ?)
            """,
            (
                aid,
                payload.name.strip(),
                payload.role.strip(),
                payload.preset_key.strip(),
                conn_type,
                payload.endpoint.strip(),
                payload.pos_x,
                payload.pos_y,
                now_iso,
            ),
        )
        await db.commit()
        cur = await db.execute("SELECT * FROM office_agents WHERE id = ?", (aid,))
        agent = _row_to_agent(await cur.fetchone())
        await cur.close()
    await broker.publish("office.updated", {"agent_created": aid})
    return agent


@router.patch("/agents/{agent_id}")
async def patch_office_agent(agent_id: str, payload: AgentPatchRequest) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_agents WHERE id = ?", (agent_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=404, detail="에이전트를 찾을 수 없습니다.")

        name = payload.name.strip() if payload.name is not None else str(row["name"])
        role = payload.role.strip() if payload.role is not None else str(row["role"])
        conn_type = payload.conn_type.strip() if payload.conn_type is not None else str(row["conn_type"])
        if conn_type not in VALID_CONN_TYPES:
            raise HTTPException(status_code=400, detail="유효하지 않은 연결 타입입니다.")
        endpoint = payload.endpoint.strip() if payload.endpoint is not None else str(row["endpoint"] or "")
        enabled = int(payload.enabled) if payload.enabled is not None else int(row["enabled"])
        pos_x = float(payload.pos_x) if payload.pos_x is not None else float(row["pos_x"])
        pos_y = float(payload.pos_y) if payload.pos_y is not None else float(row["pos_y"])
        ag_status = payload.status.strip() if payload.status is not None else str(row["status"])
        if ag_status not in VALID_AGENT_STATUSES:
            raise HTTPException(status_code=400, detail="유효하지 않은 에이전트 상태입니다.")

        await db.execute(
            """
            UPDATE office_agents
            SET name = ?, role = ?, conn_type = ?, endpoint = ?, enabled = ?, pos_x = ?, pos_y = ?, status = ?
            WHERE id = ?
            """,
            (name, role, conn_type, endpoint, enabled, pos_x, pos_y, ag_status, agent_id),
        )
        await db.commit()
        cur2 = await db.execute("SELECT * FROM office_agents WHERE id = ?", (agent_id,))
        updated = _row_to_agent(await cur2.fetchone())
        await cur2.close()
    await broker.publish("office.updated", {"agent_updated": agent_id})
    return updated


@router.delete("/agents/{agent_id}")
async def delete_office_agent(agent_id: str) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM office_agents WHERE id = ?", (agent_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="에이전트를 찾을 수 없습니다.")
    await broker.publish("office.updated", {"agent_deleted": agent_id})
    return {"ok": True, "id": agent_id}


# ---- Edges ----

@router.get("/edges")
async def list_office_edges() -> list[dict[str, Any]]:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_edges ORDER BY id ASC")
        rows = await cur.fetchall()
        await cur.close()
    return [_row_to_edge(r) for r in rows]


@router.post("/edges", status_code=status.HTTP_201_CREATED)
async def create_office_edge(payload: EdgeCreateRequest) -> dict[str, Any]:
    if payload.source_id == payload.target_id:
        raise HTTPException(status_code=400, detail="자기 자신과는 연결할 수 없습니다.")
    eid = f"edg_{uuid.uuid4().hex[:8]}"
    async with get_db() as db:
        dup_cur = await db.execute(
            "SELECT * FROM office_edges WHERE source_id = ? AND target_id = ?",
            (payload.source_id, payload.target_id),
        )
        dup = await dup_cur.fetchone()
        await dup_cur.close()
        if dup:
            return _row_to_edge(dup)
        await db.execute(
            "INSERT INTO office_edges (id, source_id, target_id, label, style) VALUES (?, ?, ?, ?, ?)",
            (eid, payload.source_id, payload.target_id, payload.label.strip() or "handoff", payload.style.strip() or "dotted"),
        )
        await db.commit()
        cur = await db.execute("SELECT * FROM office_edges WHERE id = ?", (eid,))
        edge = _row_to_edge(await cur.fetchone())
        await cur.close()
    await broker.publish("office.updated", {"edge_created": eid})
    return edge


@router.delete("/edges/{edge_id}")
async def delete_office_edge(edge_id: str) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM office_edges WHERE id = ?", (edge_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="엣지를 찾을 수 없습니다.")
    await broker.publish("office.updated", {"edge_deleted": edge_id})
    return {"ok": True, "id": edge_id}


# ---- Tasks ----

@router.get("/tasks")
async def list_office_tasks(
    state: str | None = Query(default=None),
    limit: int = Query(default=60, ge=1, le=200),
) -> list[dict[str, Any]]:
    async with get_db() as db:
        if state and state in VALID_TASK_STATES:
            cur = await db.execute(
                "SELECT * FROM office_tasks WHERE state = ? ORDER BY created_at DESC LIMIT ?",
                (state, limit),
            )
        else:
            cur = await db.execute(
                "SELECT * FROM office_tasks ORDER BY created_at DESC LIMIT ?",
                (limit,),
            )
        rows = await cur.fetchall()
        await cur.close()
    return [_row_to_task(r) for r in rows]


@router.post("/tasks", status_code=status.HTTP_201_CREATED)
async def create_office_task(payload: TaskCreateRequest) -> dict[str, Any]:
    tid = f"tsk_{uuid.uuid4().hex[:8]}"
    now_iso = settings.now_iso()
    agent_id = payload.agent_id.strip() if payload.agent_id else None
    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO office_tasks
                (id, title, prompt, agent_id, state, progress, require_approval, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'submitted', 10, ?, ?, ?)
            """,
            (
                tid,
                payload.title.strip(),
                payload.prompt.strip(),
                agent_id,
                1 if payload.require_approval else 0,
                now_iso,
                now_iso,
            ),
        )
        await _add_task_event(db, tid, "submitted", "작업이 접수되었습니다.")
        await db.commit()
        cur = await db.execute("SELECT * FROM office_tasks WHERE id = ?", (tid,))
        task = _row_to_task(await cur.fetchone())
        await cur.close()

    await broker.publish(
        "office.task_state",
        {"task_id": tid, "agent_id": agent_id, "state": "submitted", "progress": 10, "message": "작업이 접수되었습니다."},
    )
    bg_task = asyncio.create_task(_run_office_task(tid))
    guardrails.register_task(bg_task)
    return task


@router.get("/tasks/{task_id}/events")
async def get_office_task_events(task_id: str) -> list[dict[str, Any]]:
    async with get_db() as db:
        cur = await db.execute(
            "SELECT * FROM office_task_events WHERE task_id = ? ORDER BY id ASC",
            (task_id,),
        )
        rows = await cur.fetchall()
        await cur.close()
    return [_row_to_event(r) for r in rows]


@router.post("/tasks/{task_id}/cancel")
async def cancel_office_task(task_id: str) -> dict[str, Any]:
    now_iso = settings.now_iso()
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_tasks WHERE id = ?", (task_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다.")
        task = _row_to_task(row)
        await db.execute(
            "UPDATE office_tasks SET state = 'paused', decision = '사용자 중단', updated_at = ? WHERE id = ?",
            (now_iso, task_id),
        )
        if task.get("agent_id"):
            await db.execute("UPDATE office_agents SET status = 'idle' WHERE id = ?", (task["agent_id"],))
        await _add_task_event(db, task_id, "paused", "사용자가 작업을 중단했습니다.")
        await db.commit()
    await cancel_linked_work_order("office_task", task_id, reason="오피스 작업 수동 중단")
    await broker.publish(
        "office.task_state",
        {"task_id": task_id, "agent_id": task.get("agent_id"), "state": "paused", "progress": task["progress"]},
    )
    return {"ok": True, "id": task_id, "state": "paused"}


@router.post("/tasks/{task_id}/retry")
async def retry_office_task(task_id: str) -> dict[str, Any]:
    if guardrails.kill_switch_on:
        raise HTTPException(status_code=409, detail="긴급 정지(Kill Switch)가 활성화되어 재실행할 수 없습니다.")
    now_iso = settings.now_iso()
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_tasks WHERE id = ?", (task_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다.")
        task = _row_to_task(row)
        await db.execute(
            "UPDATE office_tasks SET state = 'submitted', progress = 10, decision = '', updated_at = ? WHERE id = ?",
            (now_iso, task_id),
        )
        await _add_task_event(db, task_id, "submitted", "사용자가 작업 재실행을 요청했습니다.")
        await db.commit()
    await broker.publish(
        "office.task_state",
        {"task_id": task_id, "agent_id": task.get("agent_id"), "state": "submitted", "progress": 10},
    )
    bg = asyncio.create_task(_run_office_task(task_id, revision_comment="재실행 요청"))
    guardrails.register_task(bg)
    return {"ok": True, "id": task_id, "state": "submitted"}


@router.delete("/tasks/{task_id}")
async def delete_office_task(task_id: str) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM office_tasks WHERE id = ?", (task_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="작업을 찾을 수 없습니다.")
    await broker.publish("office.updated", {"task_deleted": task_id})
    return {"ok": True, "id": task_id}


# ---- Approvals (HITL Phase 3) ----

@router.get("/approvals")
async def list_office_approvals(
    status_filter: str = Query(default="pending", alias="status"),
) -> list[dict[str, Any]]:
    async with get_db() as db:
        if status_filter == "all":
            cur = await db.execute(
                """
                SELECT a.*, t.title AS task_title, t.prompt AS task_prompt, t.draft_output AS task_draft,
                       t.state AS task_state, ag.name AS agent_name, ag.role AS agent_role
                FROM office_approvals a
                LEFT JOIN office_tasks t ON t.id = a.run_id
                LEFT JOIN office_agents ag ON ag.id = a.agent_id
                ORDER BY a.created_at DESC
                LIMIT 100
                """
            )
        else:
            cur = await db.execute(
                """
                SELECT a.*, t.title AS task_title, t.prompt AS task_prompt, t.draft_output AS task_draft,
                       t.state AS task_state, ag.name AS agent_name, ag.role AS agent_role
                FROM office_approvals a
                LEFT JOIN office_tasks t ON t.id = a.run_id
                LEFT JOIN office_agents ag ON ag.id = a.agent_id
                WHERE a.status = ?
                ORDER BY a.created_at DESC
                LIMIT 100
                """,
                (status_filter,),
            )
        rows = await cur.fetchall()
        await cur.close()
    items = []
    for r in rows:
        items.append(
            {
                "id": str(r["id"]),
                "run_id": str(r["run_id"]),
                "task_id": str(r["run_id"]),
                "agent_id": str(r["agent_id"] or ""),
                "agent_name": str(r["agent_name"] or "자동 배정"),
                "agent_role": str(r["agent_role"] or ""),
                "action_type": str(r["action_type"]),
                "risk_level": str(r["risk_level"]),
                "status": str(r["status"]),
                "reviewer_note": str(r["reviewer_note"] or ""),
                "title": str(r["task_title"] or r["run_id"]),
                "prompt": str(r["task_prompt"] or ""),
                "draft_output": str(r["task_draft"] or ""),
                "created_at": str(r["created_at"]),
                "resolved_at": str(r["resolved_at"]) if r["resolved_at"] else None,
            }
        )
    return items


async def _resolve_approval_core(
    approval_or_task_id: str,
    action: str,
    note: str,
) -> dict[str, Any]:
    now_iso = settings.now_iso()
    artifact_created: dict[str, Any] | None = None

    async with get_db() as db:
        ap_cur = await db.execute(
            "SELECT * FROM office_approvals WHERE id = ? OR (run_id = ? AND status = 'pending') ORDER BY created_at DESC LIMIT 1",
            (approval_or_task_id, approval_or_task_id),
        )
        ap_row = await ap_cur.fetchone()
        await ap_cur.close()

        task_id = str(ap_row["run_id"]) if ap_row else approval_or_task_id
        ap_id = str(ap_row["id"]) if ap_row else None

        cur = await db.execute("SELECT * FROM office_tasks WHERE id = ?", (task_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=404, detail="결재 대상 작업을 찾을 수 없습니다.")
        task = _row_to_task(row)

        if ap_row and str(ap_row["status"]) != "pending":
            return {"id": ap_id or task_id, "task_id": task_id, "state": task["state"], "artifact": None}

        if action == "approve":
            content = task["draft_output"].strip() or f"# {task['title']}\n\n승인 완료 산출물입니다."
            if note:
                content += f"\n\n---\n**승인 코멘트**: {note}"
            await db.execute(
                "UPDATE office_tasks SET state = 'completed', progress = 100, decision = ?, updated_at = ? WHERE id = ?",
                (note or "승인됨", now_iso, task_id),
            )
            if ap_id:
                await db.execute(
                    "UPDATE office_approvals SET status = 'approved', reviewer_note = ?, resolved_at = ? WHERE id = ?",
                    (note, now_iso, ap_id),
                )
            if task["agent_id"]:
                await db.execute("UPDATE office_agents SET status = 'idle' WHERE id = ?", (task["agent_id"],))
            artifact_created = await _create_artifact(db, task_id, task["agent_id"], task["title"], content)
            await _add_task_event(db, task_id, "completed", f"결재 승인 완료 · 산출물({artifact_created['title']}) 저장")
            await db.commit()
            next_state = "completed"
            next_progress = 100
        elif action == "reject":
            await db.execute(
                "UPDATE office_tasks SET state = 'paused', decision = ?, updated_at = ? WHERE id = ?",
                (note or "반려됨", now_iso, task_id),
            )
            if ap_id:
                await db.execute(
                    "UPDATE office_approvals SET status = 'rejected', reviewer_note = ?, resolved_at = ? WHERE id = ?",
                    (note, now_iso, ap_id),
                )
            if task["agent_id"]:
                await db.execute("UPDATE office_agents SET status = 'idle' WHERE id = ?", (task["agent_id"],))
            await _add_task_event(db, task_id, "paused", f"결재 반려됨: {note or '사유 없음'}")
            await db.commit()
            next_state = "paused"
            next_progress = task["progress"]
        else:
            if not note:
                raise HTTPException(status_code=400, detail="수정 요청 시 피드백(reviewer_note)을 입력해 주세요.")
            await db.execute(
                "UPDATE office_tasks SET state = 'working', progress = 55, decision = ?, updated_at = ? WHERE id = ?",
                (note, now_iso, task_id),
            )
            if ap_id:
                await db.execute(
                    "UPDATE office_approvals SET status = 'revision_requested', reviewer_note = ?, resolved_at = ? WHERE id = ?",
                    (note, now_iso, ap_id),
                )
            if task["agent_id"]:
                await db.execute("UPDATE office_agents SET status = 'working' WHERE id = ?", (task["agent_id"],))
            await _add_task_event(db, task_id, "working", f"수정 요청 접수: {note}")
            await db.commit()
            next_state = "working"
            next_progress = 55

    await broker.publish(
        "office.task_state",
        {"task_id": task_id, "agent_id": task["agent_id"], "state": next_state, "progress": next_progress},
    )
    if artifact_created:
        await broker.publish(
            "office.artifact_created",
            {
                "artifact_id": artifact_created["id"],
                "task_id": task_id,
                "title": artifact_created["title"],
                "mime_type": artifact_created["mime_type"],
            },
        )
    elif action == "request_edits":
        bg = asyncio.create_task(_run_office_task(task_id, revision_comment=note))
        guardrails.register_task(bg)

    if action == "approve":
        await sync_approval_resolution_to_queue(task_id, approved=True, reviewer_note=note)
    elif action == "reject":
        await sync_approval_resolution_to_queue(task_id, approved=False, reviewer_note=note)

    return {"id": ap_id or task_id, "task_id": task_id, "state": next_state, "artifact": artifact_created}


@router.post("/approvals/{approval_id}/approve")
async def approve_office_item(approval_id: str, payload: ApprovalNoteRequest | None = None) -> dict[str, Any]:
    note = ((payload.reviewer_note or payload.comment) if payload else "").strip()
    return await _resolve_approval_core(approval_id, "approve", note)


@router.post("/approvals/{approval_id}/request-edits")
async def request_edits_office_item(approval_id: str, payload: ApprovalNoteRequest) -> dict[str, Any]:
    note = (payload.reviewer_note or payload.comment).strip()
    return await _resolve_approval_core(approval_id, "request_edits", note)


@router.post("/approvals/{approval_id}/reject")
async def reject_office_item(approval_id: str, payload: ApprovalNoteRequest | None = None) -> dict[str, Any]:
    note = ((payload.reviewer_note or payload.comment) if payload else "").strip()
    return await _resolve_approval_core(approval_id, "reject", note)


@router.post("/approvals/{task_id}/decision")
async def decide_office_approval(task_id: str, payload: ApprovalDecisionRequest) -> dict[str, Any]:
    return await _resolve_approval_core(task_id, payload.action, payload.comment.strip())


# ---- Guardrails & Kill Switch (Phase 3) ----

@router.get("/guardrails/status")
async def get_guardrails_status() -> dict[str, Any]:
    day = settings.now().strftime("%Y-%m-%d")
    async with get_db() as db:
        a_cur = await db.execute("SELECT id, name FROM office_agents ORDER BY created_at ASC")
        ag_rows = await a_cur.fetchall()
        await a_cur.close()
        u_cur = await db.execute(
            """
            SELECT agent_id, COALESCE(SUM(tokens_used), 0) AS toks, COALESCE(SUM(cost_usd), 0.0) AS cost
            FROM office_usage_ledger
            WHERE usage_date = ?
            GROUP BY agent_id
            """,
            (day,),
        )
        u_rows = await u_cur.fetchall()
        await u_cur.close()

    usage_map = {str(r["agent_id"]): (int(r["toks"] or 0), float(r["cost"] or 0.0)) for r in u_rows}
    agents_usage = []
    for ag in ag_rows:
        aid = str(ag["id"])
        q = guardrails.get_quota(aid)
        toks, cost = usage_map.get(aid, (0, 0.0))
        pct = round(min(100.0, (toks / max(1, q.daily_token_limit)) * 100.0), 1)
        agents_usage.append(
            {
                "agent_id": aid,
                "name": str(ag["name"]),
                "tokens_used": toks,
                "daily_token_limit": q.daily_token_limit,
                "run_token_limit": q.run_token_limit,
                "cost_usd": round(cost, 4),
                "daily_cost_limit_usd": q.daily_cost_limit_usd,
                "max_concurrency": q.max_concurrency,
                "usage_pct": pct,
            }
        )
    return {
        "usage_date": day,
        "kill_switch_on": guardrails.kill_switch_on,
        "kill_reason": guardrails.kill_reason,
        "active_tasks": guardrails.active_task_count,
        "agents": agents_usage,
    }


@router.patch("/guardrails/quota/{agent_id}")
async def update_agent_quota(agent_id: str, payload: QuotaUpdateRequest) -> dict[str, Any]:
    cur = guardrails.get_quota(agent_id)
    updated = AgentQuota(
        max_concurrency=payload.max_concurrency if payload.max_concurrency is not None else cur.max_concurrency,
        daily_token_limit=payload.daily_token_limit if payload.daily_token_limit is not None else cur.daily_token_limit,
        run_token_limit=payload.run_token_limit if payload.run_token_limit is not None else cur.run_token_limit,
        daily_cost_limit_usd=(
            payload.daily_cost_limit_usd if payload.daily_cost_limit_usd is not None else cur.daily_cost_limit_usd
        ),
    )
    guardrails.set_quota(agent_id, updated)
    return {
        "agent_id": agent_id,
        "max_concurrency": updated.max_concurrency,
        "daily_token_limit": updated.daily_token_limit,
        "run_token_limit": updated.run_token_limit,
        "daily_cost_limit_usd": updated.daily_cost_limit_usd,
    }


@router.post("/system/kill-switch")
async def toggle_kill_switch(payload: KillSwitchRequest | None = None) -> dict[str, Any]:
    active = payload.active if payload is not None else True
    reason = (payload.reason if payload is not None else "operator").strip() or "operator"
    if active:
        cancelled = await guardrails.trigger_kill_switch(reason=reason)
        return {"kill_switch_on": True, "reason": reason, "cancelled_tasks": cancelled}
    await guardrails.reset_kill_switch()
    return {"kill_switch_on": False, "reason": "", "cancelled_tasks": 0}


# ---- Artifacts ----

@router.get("/artifacts")
async def list_office_artifacts(limit: int = Query(default=100, ge=1, le=200)) -> list[dict[str, Any]]:
    async with get_db() as db:
        cur = await db.execute(
            "SELECT * FROM office_artifacts ORDER BY created_at DESC LIMIT ?",
            (limit,),
        )
        rows = await cur.fetchall()
        await cur.close()
    return [_row_to_artifact(r) for r in rows]


@router.get("/artifacts/{artifact_id}/download")
async def download_office_artifact(
    artifact_id: str,
    fmt: str = Query(default="md", alias="format", pattern="^(md|html)$"),
) -> Response:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_artifacts WHERE id = ?", (artifact_id,))
        row = await cur.fetchone()
        await cur.close()
    if not row:
        raise HTTPException(status_code=404, detail="산출물을 찾을 수 없습니다.")
    art = _row_to_artifact(row)
    safe_base = re.sub(r'[\\/:*?"<>|\r\n]+', "_", art["title"] or art["id"]).strip(" ._")[:80] or art["id"]

    if fmt == "html":
        escaped_title = html_lib.escape(art["title"])
        escaped_body = html_lib.escape(art["content"])
        html_doc = (
            "<!doctype html><html lang='ko'><head><meta charset='utf-8'>"
            f"<title>{escaped_title}</title>"
            "<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Noto Sans KR',sans-serif;"
            "max-width:860px;margin:32px auto;padding:0 20px;line-height:1.65;color:#0f172a;}"
            "pre{white-space:pre-wrap;word-break:break-word;background:#f8fafc;border:1px solid #e2e8f0;"
            "padding:20px;border-radius:12px;font-family:inherit;font-size:15px;}"
            "@media print{body{margin:0;padding:0;}pre{border:0;background:#fff;}}</style>"
            f"</head><body><h1>{escaped_title}</h1>"
            f"<p style='color:#64748b;font-size:12px'>ID: {html_lib.escape(art['id'])} · {html_lib.escape(art['created_at'])}</p>"
            f"<pre>{escaped_body}</pre></body></html>"
        )
        filename = f"{safe_base}.html"
        return Response(
            content=html_doc.encode("utf-8"),
            media_type="text/html; charset=utf-8",
            headers={
                "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}",
                "Content-Security-Policy": "sandbox",
                "X-Content-Type-Options": "nosniff",
            },
        )

    filename = f"{safe_base}.md"
    return Response(
        content=art["content"].encode("utf-8"),
        media_type="text/markdown; charset=utf-8",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename)}",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/artifacts/{artifact_id}/versions")
async def list_artifact_versions(artifact_id: str) -> list[dict[str, Any]]:
    async with get_db() as db:
        cur = await db.execute(
            """
            SELECT id, artifact_id, task_id, version_no, title, content, note, created_at
            FROM office_artifact_versions
            WHERE artifact_id = ?
            ORDER BY version_no DESC, id DESC
            """,
            (artifact_id,),
        )
        rows = await cur.fetchall()
        await cur.close()
        if not rows:
            a_cur = await db.execute("SELECT * FROM office_artifacts WHERE id = ?", (artifact_id,))
            a_row = await a_cur.fetchone()
            await a_cur.close()
            if a_row:
                art = _row_to_artifact(a_row)
                return [
                    {
                        "id": 0,
                        "artifact_id": art["id"],
                        "task_id": art["task_id"],
                        "version_no": 1,
                        "title": art["title"],
                        "content": art["content"],
                        "note": "현재 버전",
                        "created_at": art["created_at"],
                    }
                ]
    return [
        {
            "id": int(r["id"]),
            "artifact_id": str(r["artifact_id"]),
            "task_id": str(r["task_id"]),
            "version_no": int(r["version_no"]),
            "title": str(r["title"]),
            "content": str(r["content"]),
            "note": str(r["note"] or ""),
            "created_at": str(r["created_at"]),
        }
        for r in rows
    ]


@router.post("/artifacts/{artifact_id}/versions/{version_id}/restore")
async def restore_artifact_version(artifact_id: str, version_id: int) -> dict[str, Any]:
    now_iso = settings.now_iso()
    async with get_db() as db:
        v_cur = await db.execute(
            "SELECT * FROM office_artifact_versions WHERE id = ? AND artifact_id = ?",
            (version_id, artifact_id),
        )
        v_row = await v_cur.fetchone()
        await v_cur.close()
        if not v_row:
            raise HTTPException(status_code=404, detail="복원할 버전을 찾을 수 없습니다.")

        mx_cur = await db.execute(
            "SELECT COALESCE(MAX(version_no), 0) AS mx FROM office_artifact_versions WHERE artifact_id = ?",
            (artifact_id,),
        )
        mx_row = await mx_cur.fetchone()
        await mx_cur.close()
        next_ver = int((mx_row["mx"] if mx_row else 0) or 0) + 1

        content = str(v_row["content"])
        title = str(v_row["title"])
        await db.execute(
            "UPDATE office_artifacts SET content = ?, title = ? WHERE id = ?",
            (content, title, artifact_id),
        )
        await db.execute(
            """
            INSERT INTO office_artifact_versions (artifact_id, task_id, version_no, title, content, note, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (artifact_id, str(v_row["task_id"]), next_ver, title, content, f"v{v_row['version_no']}에서 복원됨", now_iso),
        )
        await db.commit()
    _save_artifact_to_workspace(title, content)
    await broker.publish("office.updated", {"artifact_restored": artifact_id, "version_no": next_ver})
    return {"ok": True, "artifact_id": artifact_id, "version_no": next_ver}


@router.delete("/artifacts/{artifact_id}")
async def delete_office_artifact(artifact_id: str) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM office_artifacts WHERE id = ?", (artifact_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="산출물을 찾을 수 없습니다.")
    await broker.publish("office.updated", {"artifact_deleted": artifact_id})
    return {"ok": True, "id": artifact_id}


# ---- Phase 2: Google ADK + A2A Collector -> Writer Pipeline ----

async def _probe_a2a_agent(url: str) -> dict[str, Any]:
    client = AsyncA2AClient(url, timeout=8.0)
    try:
        card = await client.discover()
        return {"url": url, "online": True, "name": card.get("name", ""), "card": card, "error": None}
    except A2AClientError as exc:
        return {"url": url, "online": False, "name": "", "card": None, "error": str(exc)}


@router.get("/a2a/status")
async def get_a2a_status() -> dict[str, Any]:
    peers = parse_peer_nodes()
    collector_info, writer_info = await asyncio.gather(
        _probe_a2a_agent(settings.collector_agent_url),
        _probe_a2a_agent(settings.writer_agent_url),
    )
    return {
        "auth_mode": "oauth_peer" if peers else ("a2a_local" if not settings.use_mock_agents else "mock"),
        "direct_peers": list(peers.keys()),
        "use_mock_agents": settings.use_mock_agents,
        "collector": collector_info,
        "writer": writer_info,
    }


async def _call_oauth_peer(peer_id: str, base_url: str, prompt: str) -> str:
    res = await _peer_request(
        base_url,
        "POST",
        "/ask",
        {"prompt": prompt, "wait_sec": 240, "depth": 0},
        timeout=260.0,
    )
    if res.get("status") == "done":
        return str(res.get("output_markdown") or res.get("output") or "").strip() or "(응답 없음)"
    if res.get("status") == "running" and res.get("task_id"):
        task_id = str(res["task_id"])
        for _ in range(30):
            polled = await _peer_request(base_url, "GET", f"/tasks/{task_id}?wait_sec=20", timeout=35.0)
            if polled.get("status") == "done":
                return str(polled.get("output_markdown") or polled.get("output") or "").strip() or "(응답 없음)"
            if polled.get("status") in ("failed", "cancelled"):
                raise A2AClientError(f"OAuth Peer {peer_id} 실패: {polled.get('error_text') or polled.get('error')}")
    raise A2AClientError(f"OAuth Peer {peer_id} 실패: {res.get('error_text') or res.get('error') or res.get('status')}")


async def _run_a2a_pipeline(task_id: str, title: str, prompt: str, mode: str, require_approval: bool) -> None:
    try:
        if mode == "peer":
            peers = parse_peer_nodes()
            peer_ids = list(peers.keys())
            if not peer_ids:
                raise A2AClientError("OAuth Direct Peer(PEER_NODES/PEER_TOKEN)가 설정되지 않았습니다.")
            collector_id = "agy-2" if "agy-2" in peers else (_pick_best_peer(peers) or peer_ids[0])
            writer_id = "agy-3" if "agy-3" in peers else (peer_ids[-1] if len(peer_ids) > 1 else collector_id)

            async with get_db() as db:
                await db.execute(
                    "UPDATE office_tasks SET state = 'working', progress = 30, updated_at = ? WHERE id = ?",
                    (settings.now_iso(), task_id),
                )
                await _add_task_event(db, task_id, "working", f"[OAuth Peer] {collector_id} 수집·조사 실행 중")
                await db.commit()
            await broker.publish("office.task_state", {"task_id": task_id, "agent": collector_id, "state": "working", "progress": 30})

            collector_prompt = (
                "당신은 자료 수집 전문 에이전트입니다. 아래 주제를 분석해 핵심 배경, 주요 팩트 3~5개, "
                f"주의사항, 추천 목차를 한국어 구조화 텍스트로 간결하게 정리하세요.\n\n주제: {prompt}"
            )
            collected = await _call_oauth_peer(collector_id, peers[collector_id], collector_prompt)

            async with get_db() as db:
                await db.execute(
                    "UPDATE office_tasks SET state = 'working', progress = 65, updated_at = ? WHERE id = ?",
                    (settings.now_iso(), task_id),
                )
                await _add_task_event(db, task_id, "working", f"[OAuth Peer] {writer_id} Markdown 리포트 작성 중")
                await db.commit()
            await broker.publish("office.task_state", {"task_id": task_id, "agent": writer_id, "state": "working", "progress": 65})

            writer_prompt = (
                "당신은 한국어 리포트 작성 전문 에이전트입니다. 전달받은 수집 노트를 바탕으로 "
                "# 제목, ## 핵심 요약, ## 세부 분석, ## 실행 체크리스트 형식의 명확한 Markdown 문서를 작성하세요.\n\n"
                f"원본 주제: {prompt}\n\n[수집 노트 ({collector_id})]\n{collected}"
            )
            report_md = await _call_oauth_peer(writer_id, peers[writer_id], writer_prompt)
        elif mode == "mock":
            async with get_db() as db:
                await db.execute(
                    "UPDATE office_tasks SET state = 'working', progress = 35, updated_at = ? WHERE id = ?",
                    (settings.now_iso(), task_id),
                )
                await _add_task_event(db, task_id, "working", "[MOCK] Collector 수집 실행 중")
                await db.commit()
            await broker.publish("office.task_state", {"task_id": task_id, "agent": "collector", "state": "working", "progress": 35})
            await asyncio.sleep(0.6)
            collected = f"[MOCK 수집] {prompt}\n- 핵심 포인트 1: 배경 및 요구사항 정리\n- 핵심 포인트 2: A2A 파이프라인 구조화\n- 핵심 포인트 3: 실행 체크리스트 도출"

            async with get_db() as db:
                await db.execute(
                    "UPDATE office_tasks SET state = 'working', progress = 70, updated_at = ? WHERE id = ?",
                    (settings.now_iso(), task_id),
                )
                await _add_task_event(db, task_id, "working", "[MOCK] Writer Markdown 리포트 작성 중")
                await db.commit()
            await broker.publish("office.task_state", {"task_id": task_id, "agent": "writer", "state": "working", "progress": 70})
            await asyncio.sleep(0.6)
            report_md = f"# {title}\n\n## 핵심 요약\n{collected}\n\n## 실행 체크리스트\n- [x] MOCK 모드 A2A 파이프라인 검증 완료"
        else:
            collector = AsyncA2AClient(settings.collector_agent_url, timeout=45.0)
            writer = AsyncA2AClient(settings.writer_agent_url, timeout=45.0)

            await collector.discover()
            async with get_db() as db:
                await db.execute(
                    "UPDATE office_tasks SET state = 'working', progress = 30, updated_at = ? WHERE id = ?",
                    (settings.now_iso(), task_id),
                )
                await _add_task_event(db, task_id, "working", f"Collector A2A ({settings.collector_agent_url}) 수집 실행 중")
                await db.commit()
            await broker.publish("office.task_state", {"task_id": task_id, "agent": "collector", "state": "working", "progress": 30})

            collected = await collector.send_task(prompt, task_id=f"{task_id}-collect")

            await writer.discover()
            async with get_db() as db:
                await db.execute(
                    "UPDATE office_tasks SET state = 'working', progress = 65, updated_at = ? WHERE id = ?",
                    (settings.now_iso(), task_id),
                )
                await _add_task_event(db, task_id, "working", f"Writer A2A ({settings.writer_agent_url}) Markdown 리포트 작성 중")
                await db.commit()
            await broker.publish("office.task_state", {"task_id": task_id, "agent": "writer", "state": "working", "progress": 65})

            report_md = await writer.send_task(
                f"원본 주제: {prompt}\n\n[Collector 수집 노트]\n{collected}",
                task_id=f"{task_id}-write",
            )

        now_iso = settings.now_iso()
        artifact_created: dict[str, Any] | None = None
        approval_created: dict[str, Any] | None = None
        await guardrails.record_usage(task_id, "writer", estimate_tokens(prompt + report_md), 0.0)
        async with get_db() as db:
            if require_approval:
                await db.execute(
                    "UPDATE office_tasks SET state = 'input-required', progress = 85, draft_output = ?, updated_at = ? WHERE id = ?",
                    (report_md, now_iso, task_id),
                )
                approval_created = await _create_approval_checkpoint(
                    db, task_id, "writer", prompt, title, report_md, mode=mode
                )
                await _add_task_event(db, task_id, "input-required", f"파이프라인({mode}) 초안 완료 · 결재 대기 ({approval_created['id']})")
                await db.commit()
                final_state = "input-required"
                final_progress = 85
            else:
                await db.execute(
                    "UPDATE office_tasks SET state = 'completed', progress = 100, draft_output = ?, updated_at = ? WHERE id = ?",
                    (report_md, now_iso, task_id),
                )
                artifact_created = await _create_artifact(db, task_id, None, title, report_md)
                await _add_task_event(db, task_id, "completed", f"파이프라인({mode}) 완료 · 산출물({artifact_created['title']}) 저장")
                await db.commit()
                final_state = "completed"
                final_progress = 100

        await broker.publish(
            "office.task_state",
            {"task_id": task_id, "agent": "writer", "state": final_state, "progress": final_progress},
        )
        if approval_created:
            await broker.publish("office.input_required", approval_created)
            await broker.publish("office.paused", {"task_id": task_id, "approval_id": approval_created["id"]})
        if artifact_created:
            await broker.publish(
                "office.artifact_created",
                {"artifact_id": artifact_created["id"], "task_id": task_id, "title": artifact_created["title"], "mime_type": "text/markdown"},
            )
    except asyncio.CancelledError:
        async with get_db() as db:
            await db.execute(
                "UPDATE office_tasks SET state = 'paused', updated_at = ? WHERE id = ?",
                (settings.now_iso(), task_id),
            )
            await _add_task_event(db, task_id, "paused", "Kill Switch로 파이프라인이 즉시 중단되었습니다.")
            await db.commit()
        raise
    except A2AClientError as exc:
        logger.warning("A2A pipeline %s failed: %s", task_id, exc)
        async with get_db() as db:
            await db.execute(
                "UPDATE office_tasks SET state = 'failed', progress = 100, draft_output = ?, updated_at = ? WHERE id = ?",
                (str(exc), settings.now_iso(), task_id),
            )
            await _add_task_event(db, task_id, "failed", f"A2A 오류: {exc}")
            await db.commit()
        await broker.publish("office.task_state", {"task_id": task_id, "agent": "gateway", "state": "failed", "error": str(exc)})
    except Exception as exc:
        logger.exception("A2A pipeline %s crashed: %s", task_id, exc)


@router.post("/tasks/run", status_code=status.HTTP_201_CREATED)
async def run_office_a2a_pipeline(payload: A2APipelineRunRequest) -> dict[str, Any]:
    if guardrails.kill_switch_on:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="긴급 정지(Kill Switch)가 활성화되어 새 파이프라인을 실행할 수 없습니다.",
        )
    try:
        await guardrails.check_quota("_pipeline", estimate_tokens(payload.prompt))
    except BudgetExceededError as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc

    has_peers = bool(parse_peer_nodes())
    if payload.force_mode in ("peer", "mock", "a2a"):
        mode = payload.force_mode
    elif has_peers:
        mode = "peer"
    elif not settings.use_mock_agents:
        mode = "a2a"
    else:
        mode = "mock"
    tid = f"run_{uuid.uuid4().hex[:8]}"
    title = payload.title.strip() or payload.prompt.strip().splitlines()[0][:60]
    now_iso = settings.now_iso()

    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO office_tasks
                (id, title, prompt, agent_id, state, progress, require_approval, created_at, updated_at)
            VALUES (?, ?, ?, NULL, 'submitted', 10, ?, ?, ?)
            """,
            (tid, title, payload.prompt.strip(), 1 if payload.require_approval else 0, now_iso, now_iso),
        )
        await _add_task_event(db, tid, "submitted", f"A2A 파이프라인 접수 (mode={mode})")
        await db.commit()

    await broker.publish("office.task_state", {"task_id": tid, "agent": "gateway", "state": "submitted", "progress": 10})
    bg_pipe = asyncio.create_task(_run_a2a_pipeline(tid, title, payload.prompt.strip(), mode, payload.require_approval))
    guardrails.register_task(bg_pipe)
    return {"task_id": tid, "id": tid, "state": "submitted", "mode": mode}
