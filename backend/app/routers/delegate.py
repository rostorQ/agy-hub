from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field

from app.adapters.bridge_adapters import (
    EXTERNAL_BRIDGE_REGISTRY,
    manual_bridge_adapter,
    webhook_connector_adapter,
)
from app.db import get_db
from app.guardrails import guardrails
from app.queue_sync import enqueue_external_work_order
from app.routers.office import TaskCreateRequest, _row_to_agent, create_office_task
from app.security import require_auth

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/delegate", tags=["delegate"], dependencies=[Depends(require_auth)])

_LIVE_ENDPOINT_PREFIXES = ("peer://", "http://", "https://")


class DelegateRequest(BaseModel):
    agent_id: str = Field(..., min_length=1, max_length=64)
    prompt: str = Field(..., min_length=1, max_length=20000)
    title: str = Field(default="", max_length=120)
    require_approval: bool = Field(default=True)
    attachments: list[dict[str, str]] = Field(default_factory=list, max_length=10)
    ttl_minutes: int = Field(default=30, ge=1, le=1440)


def _classify_target(agent: dict[str, Any]) -> dict[str, str]:
    """Decide how an Office agent should receive work from the Agy Console.

    mode:
      - "task"            : live execution (Direct Peer / A2A HTTP / simulator) via office task engine
      - "handoff_manual"  : copy-paste bridge handoff (consumer apps without public API)
      - "handoff_webhook" : outbound webhook + signed callback
    """
    endpoint = str(agent.get("endpoint") or "").strip()
    preset = str(agent.get("preset_key") or "").strip().lower()
    conn_type = str(agent.get("conn_type") or "A2A")
    meta = EXTERNAL_BRIDGE_REGISTRY.get(preset)
    has_live_peer = endpoint.startswith("peer://")
    has_http = endpoint.startswith(("http://", "https://"))

    if has_live_peer:
        return {"mode": "task", "slug": "", "label": "즉시 실행 (OAuth Peer)"}

    if meta is not None:
        if meta.handoff_mode == "webhook":
            return {"mode": "handoff_webhook", "slug": meta.slug, "label": "웹훅 위임"}
        return {"mode": "handoff_manual", "slug": meta.slug, "label": "수동 핸드오프"}

    if has_http:
        return {"mode": "task", "slug": "", "label": "즉시 실행 (A2A HTTP)"}

    if conn_type in ("브릿지", "커넥터"):
        return {"mode": "handoff_manual", "slug": preset or "custom_bridge", "label": "수동 핸드오프"}

    return {"mode": "task", "slug": "", "label": "즉시 실행 (시뮬레이터)"}


@router.get("/targets")
async def list_delegation_targets() -> list[dict[str, Any]]:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_agents WHERE enabled = 1 ORDER BY created_at ASC, id ASC")
        rows = await cur.fetchall()
        await cur.close()
    items: list[dict[str, Any]] = []
    for r in rows:
        agent = _row_to_agent(r)
        cls = _classify_target(agent)
        items.append(
            {
                "agent_id": agent["id"],
                "name": agent["name"],
                "role": agent["role"],
                "conn_type": agent["conn_type"],
                "preset_key": agent["preset_key"],
                "endpoint": agent["endpoint"],
                "status": agent["status"],
                "mode": cls["mode"],
                "mode_label": cls["label"],
            }
        )
    return items


@router.post("", status_code=status.HTTP_201_CREATED)
async def delegate_to_external_agent(payload: DelegateRequest) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_agents WHERE id = ?", (payload.agent_id,))
        row = await cur.fetchone()
        await cur.close()
    if not row:
        raise HTTPException(status_code=404, detail="위임 대상 에이전트를 찾을 수 없습니다.")
    agent = _row_to_agent(row)
    if not agent["enabled"]:
        raise HTTPException(status_code=400, detail="비활성(OFF) 에이전트에는 작업을 위임할 수 없습니다.")

    prompt = payload.prompt.strip()
    if payload.attachments:
        lines = ["", "", "[첨부 파일 경로]"]
        for att in payload.attachments:
            saved = str(att.get("saved_path") or att.get("path") or "").strip()
            name = str(att.get("name") or "file")
            if saved:
                lines.append(f"- {name}: {saved}")
        if len(lines) > 3:
            prompt += "\n".join(lines)

    cls = _classify_target(agent)

    if cls["mode"] == "task":
        if guardrails.kill_switch_on:
            raise HTTPException(status_code=409, detail="긴급 정지(Kill Switch)가 활성화되어 위임할 수 없습니다.")
        title = payload.title.strip() or prompt.splitlines()[0][:60]
        task = await create_office_task(
            TaskCreateRequest(
                title=title,
                prompt=prompt,
                agent_id=agent["id"],
                require_approval=payload.require_approval,
            )
        )
        return {
            "kind": "task",
            "id": task["id"],
            "state": task["state"],
            "agent_id": agent["id"],
            "agent_name": agent["name"],
            "mode_label": cls["label"],
        }

    if cls["mode"] == "handoff_webhook":
        webhook_url = agent["endpoint"] if agent["endpoint"].startswith(("http://", "https://")) else None
        handoff, raw_token = await webhook_connector_adapter.dispatch(
            agent_slug=cls["slug"],
            prompt=prompt,
            webhook_url=webhook_url,
            ttl_minutes=payload.ttl_minutes,
            display_name_override=agent["name"],
        )
        att_paths = [
            str(a.get("saved_path") or a.get("path") or "").strip()
            for a in payload.attachments
            if str(a.get("saved_path") or a.get("path") or "").strip()
        ]
        wo = await enqueue_external_work_order(
            title=payload.title.strip() or f"[{agent['name']}] {prompt.splitlines()[0][:60]}",
            prompt=prompt,
            role_tag=cls["slug"],
            source_type="bridge_handoff",
            source_id=handoff["id"],
            agent_name=agent["name"],
            cost_tier="standard",
            input_files=att_paths,
            require_approval=payload.require_approval,
        )
        return {
            "kind": "handoff",
            "id": handoff["id"],
            "work_order_id": wo["id"],
            "state": handoff["status"],
            "mode": "webhook",
            "agent_id": agent["id"],
            "agent_name": agent["name"],
            "mode_label": cls["label"],
            "prompt_payload": handoff["prompt_payload"],
            "callback_path": f"/api/bridges/callback/{raw_token}",
            "expires_at": handoff["expires_at"],
        }

    handoff = await manual_bridge_adapter.dispatch(
        agent_slug=cls["slug"],
        prompt=prompt,
        ttl_minutes=payload.ttl_minutes,
        display_name_override=agent["name"],
    )
    att_paths = [
        str(a.get("saved_path") or a.get("path") or "").strip()
        for a in payload.attachments
        if str(a.get("saved_path") or a.get("path") or "").strip()
    ]
    wo = await enqueue_external_work_order(
        title=payload.title.strip() or f"[{agent['name']}] {prompt.splitlines()[0][:60]}",
        prompt=prompt,
        role_tag=cls["slug"],
        source_type="bridge_handoff",
        source_id=handoff["id"],
        agent_name=agent["name"],
        cost_tier="oauth_free",
        input_files=att_paths,
        require_approval=payload.require_approval,
    )
    return {
        "kind": "handoff",
        "id": handoff["id"],
        "work_order_id": wo["id"],
        "state": handoff["status"],
        "mode": "manual_copy",
        "agent_id": agent["id"],
        "agent_name": agent["name"],
        "mode_label": cls["label"],
        "prompt_payload": handoff["prompt_payload"],
        "expires_at": handoff["expires_at"],
    }


@router.get("/recent")
async def list_recent_delegations(limit: int = Query(default=8, ge=1, le=30)) -> list[dict[str, Any]]:
    """Merged recent Office tasks + bridge handoffs for the Agy Console delegation panel."""
    async with get_db() as db:
        t_cur = await db.execute(
            """
            SELECT t.id, t.title, t.state, t.progress, t.draft_output, t.created_at, t.agent_id, a.name AS agent_name
            FROM office_tasks t LEFT JOIN office_agents a ON a.id = t.agent_id
            ORDER BY t.created_at DESC LIMIT ?
            """,
            (limit,),
        )
        t_rows = await t_cur.fetchall()
        await t_cur.close()
        h_cur = await db.execute(
            "SELECT id, display_name, status, handoff_mode, result_payload, created_at, expires_at FROM bridge_handoffs ORDER BY created_at DESC LIMIT ?",
            (limit,),
        )
        h_rows = await h_cur.fetchall()
        await h_cur.close()

    items: list[dict[str, Any]] = []
    for r in t_rows:
        items.append(
            {
                "kind": "task",
                "id": str(r["id"]),
                "title": str(r["title"]),
                "agent_name": str(r["agent_name"] or "자동 배정"),
                "state": str(r["state"]),
                "progress": int(r["progress"] or 0),
                "preview": str(r["draft_output"] or "")[:200],
                "created_at": str(r["created_at"]),
            }
        )
    for r in h_rows:
        items.append(
            {
                "kind": "handoff",
                "id": str(r["id"]),
                "title": f"[{r['display_name']}] 외부 핸드오프",
                "agent_name": str(r["display_name"]),
                "state": str(r["status"]),
                "progress": 100 if str(r["status"]) == "completed" else 0,
                "preview": str(r["result_payload"] or "")[:200],
                "created_at": str(r["created_at"]),
                "mode": str(r["handoff_mode"]),
            }
        )
    items.sort(key=lambda x: x["created_at"], reverse=True)
    return items[:limit]
