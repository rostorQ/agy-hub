from __future__ import annotations

import json
import logging
import os
from typing import Any
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from app.adapters.bridge_adapters import (
    EXTERNAL_BRIDGE_REGISTRY,
    _row_to_handoff,
    expire_overdue_handoffs,
    manual_bridge_adapter,
    sha256_hex,
    verify_hmac_signature,
    webhook_connector_adapter,
)
from app.config import settings
from app.db import get_db
from app.events import broker
from app.queue_sync import (
    cancel_linked_work_order,
    enqueue_external_work_order,
    mark_linked_work_order_completed,
)
from app.routers.office import _add_task_event, _create_artifact
from app.security import require_auth

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/bridges", tags=["bridges"])


class HandoffCreateRequest(BaseModel):
    agent_slug: str = Field(..., min_length=1, max_length=40)
    prompt: str = Field(..., min_length=1, max_length=20000)
    run_id: str | None = Field(default=None, max_length=64)
    handoff_mode: str | None = Field(default=None, pattern="^(manual_copy|webhook)$")
    display_name: str | None = Field(default=None, max_length=80)
    webhook_url: str | None = Field(default=None, max_length=500)
    ttl_minutes: int = Field(default=30, ge=1, le=1440)


class HandoffCompleteRequest(BaseModel):
    result_payload: str = Field(..., min_length=1, max_length=100000)
    summary: str = Field(default="", max_length=300)


async def _complete_handoff_and_create_report(
    handoff_id: str,
    result_payload: str,
    summary: str = "",
) -> tuple[dict[str, Any], dict[str, Any]]:
    now_iso = settings.now_iso()
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM bridge_handoffs WHERE id = ?", (handoff_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=404, detail="핸드오프를 찾을 수 없습니다.")

        existing = _row_to_handoff(row)
        if existing["status"] == "completed":
            # Idempotent completion
            return existing, {}

        await db.execute(
            """
            UPDATE bridge_handoffs
            SET status = 'completed', result_payload = ?, completed_at = ?, updated_at = ?
            WHERE id = ?
            """,
            (result_payload.strip(), now_iso, now_iso, handoff_id),
        )

        # Ensure a parent office_tasks row exists for office_artifacts FK + audit timeline
        task_id = existing["run_id"]
        if task_id:
            t_cur = await db.execute("SELECT id FROM office_tasks WHERE id = ?", (task_id,))
            t_exists = await t_cur.fetchone()
            await t_cur.close()
            if not t_exists:
                task_id = None

        if not task_id:
            task_id = f"tsk_br_{uuid.uuid4().hex[:6]}"
            await db.execute(
                """
                INSERT INTO office_tasks
                    (id, title, prompt, agent_id, state, progress, require_approval, draft_output, decision, created_at, updated_at)
                VALUES (?, ?, ?, NULL, 'completed', 100, 0, ?, 'bridge_completed', ?, ?)
                """,
                (
                    task_id,
                    f"[{existing['display_name']}] 외부 핸드오프 결과",
                    existing["prompt_payload"][:2000],
                    result_payload.strip(),
                    now_iso,
                    now_iso,
                ),
            )
            await db.execute(
                "UPDATE bridge_handoffs SET run_id = ? WHERE id = ?",
                (task_id, handoff_id),
            )
        else:
            await db.execute(
                "UPDATE office_tasks SET state = 'completed', progress = 100, draft_output = ?, updated_at = ? WHERE id = ?",
                (result_payload.strip(), now_iso, task_id),
            )

        await _add_task_event(
            db,
            task_id,
            "completed",
            f"외부 브릿지({existing['display_name']}) 결과 수신 및 Writer 최종 보고서 생성 완료",
            {"handoff_id": handoff_id, "mode": existing["handoff_mode"]},
        )

        report_md = (
            f"# [{existing['display_name']}] 외부 에이전트 핸드오프 보고서\n\n"
            f"- **핸드오프 ID**: `{handoff_id}`\n"
            f"- **연동 방식**: `{existing['adapter_type']}` / `{existing['handoff_mode']}`\n"
            f"- **완료 시각**: {now_iso}\n\n"
            f"## 핵심 요약\n"
            f"{summary.strip() or result_payload.strip().splitlines()[0][:140]}\n\n"
            f"## 외부 에이전트 실행 결과\n"
            f"{result_payload.strip()}\n"
        )
        artifact = await _create_artifact(
            db,
            task_id,
            None,
            f"{existing['display_name']}_핸드오프_보고서",
            report_md,
        )
        await db.commit()

        cur2 = await db.execute("SELECT * FROM bridge_handoffs WHERE id = ?", (handoff_id,))
        updated = _row_to_handoff(await cur2.fetchone())
        await cur2.close()

    await broker.publish(
        "handoff-completed",
        {
            "id": handoff_id,
            "agent_slug": updated["agent_slug"],
            "display_name": updated["display_name"],
            "mode": updated["handoff_mode"],
            "status": "completed",
            "summary": summary.strip() or f"{updated['display_name']} 결과 등록 완료",
            "artifact_id": artifact["id"],
        },
    )
    await broker.publish(
        "office.artifact_created",
        {
            "artifact_id": artifact["id"],
            "task_id": updated["run_id"],
            "title": artifact["title"],
            "mime_type": artifact["mime_type"],
        },
    )
    await mark_linked_work_order_completed("bridge_handoff", handoff_id, result_payload, actor=updated["agent_slug"])
    return updated, artifact


@router.get("/handoffs", dependencies=[Depends(require_auth)])
async def list_bridge_handoffs(
    status_filter: str | None = Query(default=None, alias="status"),
    agent_slug: str | None = Query(default=None),
    run_id: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
) -> list[dict[str, Any]]:
    await expire_overdue_handoffs()
    where_parts: list[str] = []
    params: list[Any] = []
    if status_filter and status_filter != "all":
        where_parts.append("status = ?")
        params.append(status_filter.strip())
    if agent_slug:
        where_parts.append("agent_slug = ?")
        params.append(agent_slug.strip())
    if run_id:
        where_parts.append("run_id = ?")
        params.append(run_id.strip())

    where_sql = f"WHERE {' AND '.join(where_parts)}" if where_parts else ""
    params.append(limit)
    async with get_db() as db:
        cur = await db.execute(
            f"SELECT * FROM bridge_handoffs {where_sql} ORDER BY created_at DESC LIMIT ?",
            params,
        )
        rows = await cur.fetchall()
        await cur.close()
    return [_row_to_handoff(r) for r in rows]


@router.post("/handoffs", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_auth)])
async def create_bridge_handoff(payload: HandoffCreateRequest) -> dict[str, Any]:
    slug = payload.agent_slug.strip().lower()
    meta = EXTERNAL_BRIDGE_REGISTRY.get(slug)
    mode = payload.handoff_mode or (meta.handoff_mode if meta else "manual_copy")

    if mode == "webhook":
        handoff, raw_token = await webhook_connector_adapter.dispatch(
            agent_slug=slug,
            prompt=payload.prompt,
            run_id=payload.run_id,
            webhook_url=payload.webhook_url,
            ttl_minutes=payload.ttl_minutes,
            display_name_override=payload.display_name,
        )
        wo = await enqueue_external_work_order(
            title=f"[{handoff['display_name']}] {payload.prompt.splitlines()[0][:60]}",
            prompt=payload.prompt,
            role_tag=slug,
            source_type="bridge_handoff",
            source_id=handoff["id"],
            agent_name=handoff["display_name"],
            cost_tier="standard",
        )
        return {
            **handoff,
            "work_order_id": wo["id"],
            "callback_token": raw_token,
            "callback_path": f"/api/bridges/callback/{raw_token}",
        }

    handoff = await manual_bridge_adapter.dispatch(
        agent_slug=slug,
        prompt=payload.prompt,
        run_id=payload.run_id,
        ttl_minutes=payload.ttl_minutes,
        display_name_override=payload.display_name,
    )
    wo = await enqueue_external_work_order(
        title=f"[{handoff['display_name']}] {payload.prompt.splitlines()[0][:60]}",
        prompt=payload.prompt,
        role_tag=slug,
        source_type="bridge_handoff",
        source_id=handoff["id"],
        agent_name=handoff["display_name"],
        cost_tier="oauth_free",
    )
    return {**handoff, "work_order_id": wo["id"]}


@router.post("/handoffs/{handoff_id}/complete", dependencies=[Depends(require_auth)])
async def complete_bridge_handoff(handoff_id: str, payload: HandoffCompleteRequest) -> dict[str, Any]:
    updated, artifact = await _complete_handoff_and_create_report(
        handoff_id, payload.result_payload, payload.summary
    )
    return {"handoff": updated, "artifact": artifact}


@router.post("/handoffs/{handoff_id}/cancel", dependencies=[Depends(require_auth)])
async def cancel_bridge_handoff(handoff_id: str) -> dict[str, Any]:
    now_iso = settings.now_iso()
    async with get_db() as db:
        cur = await db.execute(
            "UPDATE bridge_handoffs SET status = 'cancelled', updated_at = ? WHERE id = ?",
            (now_iso, handoff_id),
        )
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="핸드오프를 찾을 수 없습니다.")
    await cancel_linked_work_order("bridge_handoff", handoff_id, reason="핸드오프 수동 취소")
    await broker.publish("office.updated", {"handoff_cancelled": handoff_id})
    return {"ok": True, "id": handoff_id, "status": "cancelled"}


@router.post("/callback/{token}")
async def receive_bridge_callback(token: str, request: Request) -> dict[str, Any]:
    """Signed inbound webhook callback endpoint for Muse / Manus / external connectors.
    Authenticates via SHA-256 token hash + HMAC-SHA256 X-Bridge-Signature verification.
    """
    raw_body = await request.body()
    token_hash = sha256_hex(token.strip())

    async with get_db() as db:
        cur = await db.execute(
            "SELECT * FROM bridge_handoffs WHERE callback_token_hash = ? LIMIT 1",
            (token_hash,),
        )
        row = await cur.fetchone()
        await cur.close()

    if not row:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="유효하지 않은 콜백 토큰입니다.")

    sig_header = request.headers.get("x-bridge-signature", "").strip()
    require_sig = os.getenv("BRIDGE_REQUIRE_SIGNATURE", "false").strip().lower() == "true"
    if sig_header or require_sig:
        if not verify_hmac_signature(raw_body, sig_header):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="X-Bridge-Signature 서명이 일치하지 않습니다.")

    handoff = _row_to_handoff(row)
    if handoff["status"] == "completed":
        return {"ok": True, "idempotent": True, "handoff": handoff}

    now_iso = settings.now_iso()
    if handoff["expires_at"] <= now_iso or handoff["status"] == "timeout":
        async with get_db() as db:
            await db.execute(
                "UPDATE bridge_handoffs SET status = 'timeout', updated_at = ? WHERE id = ?",
                (now_iso, handoff["id"]),
            )
            await db.commit()
        await broker.publish(
            "handoff-timeout",
            {"id": handoff["id"], "agent_slug": handoff["agent_slug"], "mode": handoff["handoff_mode"], "status": "timeout", "reason": "callback_expired"},
        )
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="만료된 핸드오프 콜백입니다.")

    try:
        body = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    except json.JSONDecodeError:
        body = {"result_payload": raw_body.decode("utf-8", errors="replace")}

    result_text = str(
        body.get("result_payload") or body.get("result") or body.get("output") or body.get("text") or ""
    ).strip()
    if not result_text:
        raise HTTPException(status_code=400, detail="result_payload가 비어 있습니다.")
    summary = str(body.get("summary") or "").strip()

    updated, artifact = await _complete_handoff_and_create_report(handoff["id"], result_text, summary)
    return {"ok": True, "idempotent": False, "handoff": updated, "artifact": artifact}
