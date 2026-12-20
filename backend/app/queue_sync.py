from __future__ import annotations

import asyncio
from dataclasses import dataclass
import json
import logging
from typing import Any
import uuid

from app.config import settings
from app.db import get_db
from app.events import broker
from app.guardrails import detect_action_risk
from app.queue_db import queue_db

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ExternalAgentMeta:
    slug: str
    display_name: str
    default_scope: str


EXTERNAL_BRIDGE_REGISTRY: dict[str, ExternalAgentMeta] = {
    "pickle": ExternalAgentMeta("pickle", "피클 (Pickle)", "전화 · 예약 · 일정 조율"),
    "adot_all": ExternalAgentMeta("adot_all", "에이닷올 (SKT)", "전화 대신 걸기 · 공공 증명서 · KTX"),
    "adotall": ExternalAgentMeta("adot_all", "에이닷올 (SKT)", "전화 대신 걸기 · 공공 증명서 · KTX"),
    "eum_cube": ExternalAgentMeta("eum_cube", "이음큐브 (KT)", "혜택알리미 · 생활정보 조회"),
    "eumcube": ExternalAgentMeta("eum_cube", "이음큐브 (KT)", "혜택알리미 · 생활정보 조회"),
    "instinct": ExternalAgentMeta("instinct", "인스팅트 (Instinct)", "문자 · 전화 선제 대행"),
    "bird": ExternalAgentMeta("bird", "버드 (네이버)", "네이버 쇼핑 · 예약 · 지도 · 캘린더 · 메일"),
    "muse": ExternalAgentMeta("muse", "뮤즈 (Meta)", "Zapier · 외부 앱 커넥터 · 백그라운드 VM"),
    "manus": ExternalAgentMeta("manus", "마누스 (Manus)", "클라우드 자율 실행 · 예약/트리거"),
}


def is_external_queue_agent(agent: dict[str, Any]) -> tuple[bool, str]:
    """Return (True, role_tag_slug) when an Office agent is an external bridge/connector agent."""
    endpoint = str(agent.get("endpoint") or "").strip()
    if endpoint.startswith("peer://"):
        return False, ""
    preset = str(agent.get("preset_key") or "").strip().lower()
    conn_type = str(agent.get("conn_type") or "").strip()

    if preset in EXTERNAL_BRIDGE_REGISTRY:
        return True, EXTERNAL_BRIDGE_REGISTRY[preset].slug
    if conn_type in ("DB브릿지", "이메일브릿지", "브릿지", "커넥터"):
        slug = preset or str(agent.get("id") or "external").strip().lower()
        return True, slug
    return False, ""


def is_email_bridge_agent(agent: dict[str, Any]) -> bool:
    return str(agent.get("conn_type") or "").strip() == "이메일브릿지" or str(agent.get("endpoint") or "").strip().startswith("mailto:")


async def enqueue_external_work_order(
    *,
    title: str,
    prompt: str,
    role_tag: str,
    source_type: str,  # 'office_task' | 'bridge_handoff'
    source_id: str,
    agent_name: str = "",
    cost_tier: str = "oauth_free",
    input_files: list[str] | None = None,
    require_approval: bool = False,
    revision_key: str = "",
    save_email_draft: bool = False,
    email_to: str = "",
) -> dict[str, Any]:
    """Automatically enqueue an external agent request into the dedicated queue-db."""
    from app.routers.work_orders import _log_event, _row_to_order, _sync_order_file

    rev = revision_key.strip()
    idem = f"{source_type}:{source_id}:{rev}" if rev else f"{source_type}:{source_id}"
    existing = await queue_db.fetch_one("SELECT * FROM work_orders WHERE idempotency_key = ?", (idem,))
    if existing:
        return _row_to_order(existing)

    now_iso = settings.now_iso()
    order_id = f"wo_{uuid.uuid4().hex[:8]}"
    files = [f.strip() for f in (input_files or []) if f and f.strip()]
    clean_title = title.strip()[:140] or f"[{agent_name or role_tag}] 외부 작업 요청"

    await queue_db.execute(
        """
        INSERT INTO work_orders(
            id, idempotency_key, parent_run_id, title, prompt, role_tag, required_capabilities_json,
            cost_tier, priority, depends_on_json, input_files_json, expected_output,
            acceptance_criteria, require_approval, status, claimed_by, lease_token, lease_until,
            retry_count, max_retries, result_markdown, output_file_path,
            quality_report_json, last_error, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, 7, '[]', ?, 'markdown_report', '', ?, 'pending', '', '', NULL, 0, 3, '', '', '{}', '', ?, ?, NULL)
        """,
        (
            order_id,
            idem,
            source_id,
            clean_title,
            prompt.strip(),
            role_tag.strip().lower() or "external",
            cost_tier,
            json.dumps(files, ensure_ascii=False),
            1 if require_approval else 0,
            now_iso,
            now_iso,
        ),
    )

    # Link back to office_task or bridge_handoff via channel_deliveries
    await queue_db.execute(
        """
        INSERT INTO channel_deliveries(
            id, order_id, channel_type, external_ref, callback_token_hash,
            direction, delivery_status, raw_payload, expires_at, created_at
        ) VALUES (?, ?, ?, ?, NULL, 'outbound', 'sent', ?, NULL, ?)
        """,
        (
            f"del_{uuid.uuid4().hex[:10]}",
            order_id,
            source_type,
            source_id,
            json.dumps({"agent_name": agent_name, "role_tag": role_tag}, ensure_ascii=False),
            now_iso,
        ),
    )

    for fp in files:
        await queue_db.execute(
            """
            INSERT INTO work_order_artifacts(id, order_id, direction, file_path, mime_type, source_channel, created_at)
            VALUES (?, ?, 'input', ?, 'application/octet-stream', ?, ?)
            """,
            (f"art_{uuid.uuid4().hex[:10]}", order_id, fp, source_type, now_iso),
        )

    await _log_event(
        order_id,
        "created",
        source_type,
        {"source_id": source_id, "role_tag": role_tag, "agent_name": agent_name},
    )

    row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    order = _row_to_order(row)  # type: ignore[arg-type]
    _sync_order_file(order)

    if save_email_draft:
        from app.email_bridge import send_work_order_email

        mail_res = await send_work_order_email(
            order_id=order_id,
            title=clean_title,
            role_tag=order["role_tag"],
            prompt=prompt.strip(),
            input_files=files,
            to_addr=email_to,
        )
        order["email_dispatch"] = mail_res

    await broker.publish(
        "queue.created",
        {"id": order_id, "status": "pending", "role_tag": order["role_tag"], "source_id": source_id},
    )
    return order


async def mark_linked_work_order_completed(
    source_type: str,
    source_id: str,
    result_markdown: str,
    actor: str = "operator",
) -> None:
    """When a user manually completes a handoff in the UI, close its linked queue-db order too."""
    from app.routers.work_orders import _log_event, _row_to_order, _sync_order_file

    deliv = await queue_db.fetch_one(
        """
        SELECT id, order_id FROM channel_deliveries
        WHERE channel_type = ? AND external_ref = ? AND direction = 'outbound'
        ORDER BY created_at DESC LIMIT 1
        """,
        (source_type, source_id),
    )
    if not deliv:
        return
    order_id = str(deliv["order_id"])
    row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    if not row or str(row["status"]) == "completed":
        return

    now_iso = settings.now_iso()
    await queue_db.execute(
        """
        UPDATE work_orders
        SET status = 'completed', claimed_by = CASE WHEN claimed_by = '' THEN ? ELSE claimed_by END,
            lease_until = NULL, result_markdown = ?, updated_at = ?, completed_at = ?
        WHERE id = ?
        """,
        (actor, result_markdown.strip(), now_iso, now_iso, order_id),
    )
    await queue_db.execute(
        "UPDATE channel_deliveries SET delivery_status = 'matched' WHERE id = ?",
        (deliv["id"],),
    )
    await _log_event(order_id, "completed", actor, {"synced_from": source_type, "source_id": source_id})
    updated_row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
    if updated_row:
        updated_order = _row_to_order(updated_row)
        _sync_order_file(updated_order)
        from app.routers.work_orders import _queue_root, _unlock_dependent_orders

        output_ref = updated_order.get("output_file_path") or str(_queue_root() / "done" / f"{order_id}.md")
        await _unlock_dependent_orders(order_id, output_ref, upstream_output=result_markdown.strip())


_ROLE_TAG_HINTS: dict[str, list[str]] = {
    "research": ["리서치", "데이터", "research", "agy-2", "총괄"],
    "writer": ["전략", "카피", "작성", "writer", "agy-3", "총괄"],
    "code": ["개발", "프론트엔드", "백엔드", "code", "agy-2"],
    "ops": ["qa", "테스트", "운영", "ops", "agy-3"],
    "synthesize": ["총괄", "director", "전략", "agy-1"],
}


async def dispatch_work_order_to_office(
    order: dict[str, Any],
    *,
    upstream_output: str = "",
) -> str | None:
    """Launch an internal `office_task` linked to a queue-db `work_order` so DAG template steps execute automatically."""
    from app.guardrails import guardrails
    from app.routers.office import _add_task_event, _row_to_agent, _run_office_task

    if guardrails.kill_switch_on:
        return None

    order_id = str(order["id"])
    # Avoid duplicate dispatch if already linked to an office_task
    existing = await queue_db.fetch_one(
        "SELECT id FROM channel_deliveries WHERE order_id = ? AND channel_type = 'office_task' LIMIT 1",
        (order_id,),
    )
    if existing:
        return None

    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_agents WHERE enabled = 1 ORDER BY created_at ASC")
        ag_rows = await cur.fetchall()
        await cur.close()

    agents = [_row_to_agent(r) for r in ag_rows]
    if not agents:
        return None

    # Prefer internal agents for oauth_free DAG steps
    role_tag = str(order.get("role_tag") or "general").strip().lower()
    hints = _ROLE_TAG_HINTS.get(role_tag, [role_tag, "총괄", "agy-1"])
    candidates = [a for a in agents if not is_external_queue_agent(a)[0]] or agents

    best = candidates[0]
    best_score = -1
    for ag in candidates:
        hay = f"{ag['id']} {ag['name']} {ag['role']} {ag['preset_key']} {ag['endpoint']}".lower()
        score = 0
        for idx, h in enumerate(hints):
            if h.lower() in hay:
                score += (len(hints) - idx) * 10
        if score > best_score:
            best_score = score
            best = ag

    full_prompt = str(order.get("prompt") or "").strip()
    if upstream_output.strip():
        full_prompt = (
            f"[선행 단계 결과물]\n{upstream_output.strip()[:6000]}\n\n"
            f"---\n[현재 단계 지시]\n{full_prompt}"
        )

    tid = f"tsk_{uuid.uuid4().hex[:8]}"
    now_iso = settings.now_iso()
    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO office_tasks
                (id, title, prompt, agent_id, state, progress, require_approval, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'submitted', 10, ?, ?, ?)
            """,
            (
                tid,
                str(order.get("title") or "DAG 작업")[:120],
                full_prompt,
                best["id"],
                1 if order.get("require_approval") else 0,
                now_iso,
                now_iso,
            ),
        )
        await _add_task_event(db, tid, "submitted", f"DAG 작업지시서({order_id}) 자동 실행 → {best['name']}")
        await db.commit()

    await queue_db.execute(
        """
        INSERT INTO channel_deliveries(
            id, order_id, channel_type, external_ref, callback_token_hash,
            direction, delivery_status, raw_payload, expires_at, created_at
        ) VALUES (?, ?, 'office_task', ?, NULL, 'outbound', 'sent', ?, NULL, ?)
        """,
        (
            f"del_{uuid.uuid4().hex[:10]}",
            order_id,
            tid,
            json.dumps({"agent_id": best["id"], "agent_name": best["name"]}, ensure_ascii=False),
            now_iso,
        ),
    )
    await queue_db.execute(
        "UPDATE work_orders SET status = 'working', claimed_by = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
        (best["id"], now_iso, order_id),
    )

    bg = asyncio.create_task(_run_office_task(tid))
    guardrails.register_task(bg)
    await broker.publish("office.task_state", {"task_id": tid, "agent_id": best["id"], "state": "submitted", "progress": 10})
    return tid


async def cancel_linked_work_order(source_type: str, source_id: str, reason: str = "cancelled") -> None:
    """Cancel any non-completed queue-db work orders linked to a cancelled/expired handoff or task."""
    from app.routers.work_orders import _log_event, _remove_order_files

    delivs = await queue_db.fetch_all(
        """
        SELECT id, order_id FROM channel_deliveries
        WHERE channel_type = ? AND external_ref = ? AND direction = 'outbound'
        """,
        (source_type, source_id),
    )
    if not delivs:
        return
    now_iso = settings.now_iso()
    for deliv in delivs:
        order_id = str(deliv["order_id"])
        cnt = await queue_db.execute(
            """
            UPDATE work_orders
            SET status = 'cancelled', lease_until = NULL, last_error = ?, updated_at = ?
            WHERE id = ? AND status NOT IN ('completed', 'cancelled')
            """,
            (reason[:300], now_iso, order_id),
        )
        await queue_db.execute(
            "UPDATE channel_deliveries SET delivery_status = 'expired' WHERE id = ? AND delivery_status <> 'matched'",
            (deliv["id"],),
        )
        if cnt > 0:
            _remove_order_files(order_id)
            await _log_event(order_id, "cancelled", "system", {"source_type": source_type, "source_id": source_id, "reason": reason})


async def sync_approval_resolution_to_queue(
    task_id: str,
    *,
    approved: bool,
    reviewer_note: str = "",
) -> None:
    """Propagate HITL approval/rejection from Office back into linked queue-db work orders & DAG."""
    from app.routers.work_orders import (
        _log_event,
        _queue_root,
        _remove_order_files,
        _row_to_order,
        _sync_order_file,
        _unlock_dependent_orders,
    )

    delivs = await queue_db.fetch_all(
        """
        SELECT d.order_id
        FROM channel_deliveries d
        JOIN work_orders w ON w.id = d.order_id
        WHERE d.channel_type = 'office_task'
          AND d.external_ref = ?
          AND d.direction = 'outbound'
          AND w.status IN ('review_pending', 'working', 'pending')
        ORDER BY d.created_at DESC
        """,
        (task_id,),
    )
    if not delivs:
        return
    now_iso = settings.now_iso()

    for deliv in delivs:
        order_id = str(deliv["order_id"])
        if approved:
            await queue_db.execute(
                """
                UPDATE work_orders
                SET status = 'completed', lease_until = NULL, updated_at = ?, completed_at = ?
                WHERE id = ? AND status <> 'completed'
                """,
                (now_iso, now_iso, order_id),
            )
            await _log_event(order_id, "approved", "operator", {"task_id": task_id, "note": reviewer_note})
            updated_row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
            if updated_row:
                order = _row_to_order(updated_row)
                _sync_order_file(order)
                output_ref = order["output_file_path"] or str(_queue_root() / "done" / f"{order_id}.md")
                await _unlock_dependent_orders(order_id, output_ref)
        else:
            await queue_db.execute(
                """
                UPDATE work_orders
                SET status = 'cancelled', lease_until = NULL, last_error = ?, updated_at = ?
                WHERE id = ? AND status <> 'completed'
                """,
                (f"결재 반려: {reviewer_note or '사유 없음'}", now_iso, order_id),
            )
            _remove_order_files(order_id)
            await _log_event(order_id, "rejected", "operator", {"task_id": task_id, "note": reviewer_note})


async def sync_completed_work_order_to_office(order_id: str) -> None:
    """Sync a completed queue-db work order back into linked Office Task / Bridge Handoff + Artifact."""
    try:
        row = await queue_db.fetch_one("SELECT * FROM work_orders WHERE id = ?", (order_id,))
        if not row:
            return
        if str(row["status"]) not in ("completed", "review_pending"):
            return

        result_md = str(row.get("result_markdown") or "").strip()
        if not result_md and row.get("output_file_path"):
            result_md = f"외부 에이전트가 결과 파일을 생성했습니다: `{row['output_file_path']}`"
        if not result_md:
            result_md = "(외부 에이전트가 작업을 완료했습니다.)"

        deliveries = await queue_db.fetch_all(
            """
            SELECT * FROM channel_deliveries
            WHERE order_id = ? AND direction = 'outbound' AND delivery_status = 'sent'
            """,
            (order_id,),
        )
        if not deliveries:
            return

        for deliv in deliveries:
            # Atomic claim to prevent duplicate sync between API complete and PG LISTEN queue_events
            claimed = await queue_db.execute(
                "UPDATE channel_deliveries SET delivery_status = 'matching' WHERE id = ? AND delivery_status = 'sent'",
                (deliv["id"],),
            )
            if claimed == 0:
                continue

            ch = str(deliv["channel_type"])
            ref = str(deliv.get("external_ref") or "").strip()
            if not ref:
                await queue_db.execute(
                    "UPDATE channel_deliveries SET delivery_status = 'matched' WHERE id = ?",
                    (deliv["id"],),
                )
                continue

            try:
                if ch == "bridge_handoff":
                    # Never resurrect already cancelled/timed-out handoffs
                    async with get_db() as db:
                        h_cur = await db.execute("SELECT status FROM bridge_handoffs WHERE id = ?", (ref,))
                        h_row = await h_cur.fetchone()
                        await h_cur.close()
                    if not h_row or str(h_row["status"]) in ("cancelled", "timeout", "completed"):
                        await queue_db.execute(
                            "UPDATE channel_deliveries SET delivery_status = 'matched' WHERE id = ?",
                            (deliv["id"],),
                        )
                        continue

                    from app.routers.bridges import _complete_handoff_and_create_report

                    await _complete_handoff_and_create_report(
                        ref,
                        result_md,
                        summary=f"전용 작업큐({order_id}) 외부 에이전트 응답 자동 수신",
                    )
                    await queue_db.execute(
                        "UPDATE channel_deliveries SET delivery_status = 'matched' WHERE id = ?",
                        (deliv["id"],),
                    )

                elif ch == "office_task":
                    await _sync_order_to_office_task(
                        task_id=ref,
                        order_id=order_id,
                        result_md=result_md,
                        claimed_by=str(row.get("claimed_by") or row.get("role_tag") or "external"),
                    )
                    await queue_db.execute(
                        "UPDATE channel_deliveries SET delivery_status = 'matched' WHERE id = ?",
                        (deliv["id"],),
                    )
            except Exception:
                # Roll back lock so a retry can succeed
                await queue_db.execute(
                    "UPDATE channel_deliveries SET delivery_status = 'sent' WHERE id = ? AND delivery_status = 'matching'",
                    (deliv["id"],),
                )
                raise
    except Exception as exc:
        logger.warning("Failed to sync completed work order %s to office: %s", order_id, exc)


async def _sync_order_to_office_task(
    *,
    task_id: str,
    order_id: str,
    result_md: str,
    claimed_by: str,
) -> None:
    from app.routers.office import (
        _add_task_event,
        _create_approval_checkpoint,
        _create_artifact,
        _row_to_task,
    )

    now_iso = settings.now_iso()
    artifact_created: dict[str, Any] | None = None
    approval_created: dict[str, Any] | None = None

    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_tasks WHERE id = ?", (task_id,))
        t_row = await cur.fetchone()
        await cur.close()
        if not t_row:
            return
        task = _row_to_task(t_row)
        if task["state"] == "completed":
            return

        _, risk_level = detect_action_risk(task["prompt"])
        must_approve = bool(task["require_approval"]) or risk_level == "high"

        if must_approve:
            await db.execute(
                """
                UPDATE office_tasks
                SET state = 'input-required', progress = 80, draft_output = ?, updated_at = ?
                WHERE id = ?
                """,
                (result_md, now_iso, task_id),
            )
            if task.get("agent_id"):
                await db.execute(
                    "UPDATE office_agents SET status = 'input-required' WHERE id = ?",
                    (task["agent_id"],),
                )
            approval_created = await _create_approval_checkpoint(
                db,
                task_id,
                task.get("agent_id") or "",
                task["prompt"],
                task["title"],
                result_md,
                mode=f"queue_db:{claimed_by}",
            )
            ev_msg = f"전용 작업큐({order_id}) 외부 에이전트({claimed_by}) 응답 수신 · 결재 대기 ({approval_created['id']})"
            await _add_task_event(db, task_id, "input-required", ev_msg, {"order_id": order_id, "claimed_by": claimed_by})
            await db.commit()
            next_state = "input-required"
            next_progress = 80
        else:
            await db.execute(
                """
                UPDATE office_tasks
                SET state = 'completed', progress = 100, draft_output = ?, updated_at = ?
                WHERE id = ?
                """,
                (result_md, now_iso, task_id),
            )
            if task.get("agent_id"):
                await db.execute("UPDATE office_agents SET status = 'idle' WHERE id = ?", (task["agent_id"],))
            artifact_created = await _create_artifact(
                db, task_id, task.get("agent_id"), task["title"], result_md
            )
            ev_msg = f"전용 작업큐({order_id}) 외부 에이전트({claimed_by}) 완료 및 산출물 저장됨"
            await _add_task_event(db, task_id, "completed", ev_msg, {"order_id": order_id, "claimed_by": claimed_by})
            await db.commit()
            next_state = "completed"
            next_progress = 100

    await broker.publish(
        "office.task_state",
        {
            "task_id": task_id,
            "agent_id": task.get("agent_id"),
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
    if next_state == "completed":
        from app.routers.office import dispatch_downstream_edges

        await dispatch_downstream_edges(
            task_id,
            task.get("agent_id"),
            task["title"],
            result_md,
            artifact=artifact_created,
        )


async def handle_pg_queue_notify(data: dict[str, Any]) -> None:
    """Invoked when PostgreSQL NOTIFY queue_events fires (including direct external SQL UPDATE)."""
    order_id = str(data.get("id") or "").strip()
    status_val = str(data.get("status") or "").strip()
    if order_id and status_val in ("completed", "review_pending"):
        await sync_completed_work_order_to_office(order_id)
