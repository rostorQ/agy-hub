from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
import logging
import re
import time
from typing import Any
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field

from app.adapters import default_adapter
from app.config import settings
from app.db import get_db
from app.events import broker
from app.guardrails import guardrails
from app.peer_direct import _peer_request, _pick_best_peer, parse_peer_nodes
from app.routers.work_orders import require_queue_caller

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api/automations",
    tags=["automations"],
    dependencies=[Depends(require_queue_caller)],
)

_WEEKDAY_MAP = {"mon": 0, "tue": 1, "wed": 2, "thu": 3, "fri": 4, "sat": 5, "sun": 6}
_WEEKDAY_KO = {0: "월", 1: "화", 2: "수", 3: "목", 4: "금", 5: "토", 6: "일"}
_running_automation_ids: set[str] = set()


class AutomationCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    description: str = Field(default="", max_length=1000)
    prompt: str = Field(..., min_length=1, max_length=20000)
    target_agent: str = Field(default="any", max_length=64)
    schedule_type: str = Field(default="daily", pattern="^(interval|daily|weekly|once)$")
    schedule_expr: str = Field(default="09:00", min_length=1, max_length=120)
    schedule_label: str = Field(default="", max_length=120)
    enabled: bool = Field(default=True)
    created_by: str = Field(default="user", max_length=64)


class AutomationPatchRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=1000)
    prompt: str | None = Field(default=None, min_length=1, max_length=20000)
    target_agent: str | None = Field(default=None, max_length=64)
    schedule_type: str | None = Field(default=None, pattern="^(interval|daily|weekly|once)$")
    schedule_expr: str | None = Field(default=None, min_length=1, max_length=120)
    schedule_label: str | None = Field(default=None, max_length=120)
    enabled: bool | None = None


def build_schedule_label(schedule_type: str, schedule_expr: str) -> str:
    expr = (schedule_expr or "").strip()
    if schedule_type == "interval":
        m = re.match(r"^(\d+)\s*([mhMH])$", expr)
        if m:
            n, unit = int(m.group(1)), m.group(2).lower()
            return f"매 {n}시간마다" if unit == "h" else f"매 {n}분마다"
        return f"주기 실행 ({expr})"
    if schedule_type == "daily":
        return f"매일 {expr}"
    if schedule_type == "weekly":
        if ":" in expr:
            days_part, time_part = expr.split(":", 1)
            day_labels = [_WEEKDAY_KO[_WEEKDAY_MAP[d.strip().lower()]] for d in days_part.split(",") if d.strip().lower() in _WEEKDAY_MAP]
            if day_labels:
                return f"매주 {','.join(day_labels)} {time_part}"
        return f"매주 ({expr})"
    if schedule_type == "once":
        return f"1회 예약 ({expr.replace('T', ' ')[:16]})"
    return expr


def compute_next_run_iso(schedule_type: str, schedule_expr: str, now_dt: datetime | None = None) -> str | None:
    now = now_dt or settings.now()
    expr = (schedule_expr or "").strip()

    if schedule_type == "interval":
        m = re.match(r"^(\d+)\s*([mhMH])$", expr)
        minutes = 60
        if m:
            val, unit = int(m.group(1)), m.group(2).lower()
            minutes = max(1, val * 60 if unit == "h" else val)
        return (now + timedelta(minutes=minutes)).isoformat(timespec="seconds")

    if schedule_type == "daily":
        m = re.match(r"^(\d{1,2}):(\d{2})$", expr)
        hh, mm = (int(m.group(1)) % 24, int(m.group(2)) % 60) if m else (9, 0)
        cand = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
        if cand <= now:
            cand += timedelta(days=1)
        return cand.isoformat(timespec="seconds")

    if schedule_type == "weekly":
        days: list[int] = [0]
        hh, mm = 9, 0
        if ":" in expr:
            days_part, time_part = expr.split(":", 1)
            parsed_days = [_WEEKDAY_MAP[d.strip().lower()] for d in days_part.split(",") if d.strip().lower() in _WEEKDAY_MAP]
            if parsed_days:
                days = sorted(set(parsed_days))
            tm = re.match(r"^(\d{1,2}):(\d{2})$", time_part.strip())
            if tm:
                hh, mm = int(tm.group(1)) % 24, int(tm.group(2)) % 60
        for offset in range(0, 8):
            cand = (now + timedelta(days=offset)).replace(hour=hh, minute=mm, second=0, microsecond=0)
            if cand.weekday() in days and cand > now:
                return cand.isoformat(timespec="seconds")
        return (now + timedelta(days=7)).isoformat(timespec="seconds")

    if schedule_type == "once":
        try:
            dt = datetime.fromisoformat(expr)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=settings.timezone)
            return dt.isoformat(timespec="seconds") if dt > now else None
        except Exception:
            return None

    return None


def _row_to_automation(r: Any) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "name": str(r["name"]),
        "description": str(r["description"] or ""),
        "prompt": str(r["prompt"]),
        "target_agent": str(r["target_agent"] or "any"),
        "schedule_type": str(r["schedule_type"] or "daily"),
        "schedule_expr": str(r["schedule_expr"] or "09:00"),
        "schedule_label": str(r["schedule_label"] or build_schedule_label(str(r["schedule_type"]), str(r["schedule_expr"]))),
        "enabled": bool(int(r["enabled"] or 0)),
        "last_run_at": r["last_run_at"],
        "next_run_at": r["next_run_at"],
        "last_status": str(r["last_status"] or "idle"),
        "last_error": str(r["last_error"] or ""),
        "run_count": int(r["run_count"] or 0),
        "created_by": str(r["created_by"] or "user"),
        "created_at": str(r["created_at"]),
        "updated_at": str(r["updated_at"]),
    }


def _row_to_run(r: Any) -> dict[str, Any]:
    return {
        "id": int(r["id"]),
        "automation_id": str(r["automation_id"]),
        "status": str(r["status"]),
        "trigger_type": str(r["trigger_type"] or "schedule"),
        "output_preview": str(r["output_preview"] or ""),
        "error_text": str(r["error_text"] or ""),
        "started_at": str(r["started_at"]),
        "finished_at": r["finished_at"],
        "duration_ms": int(r["duration_ms"] or 0),
    }


async def _execute_automation_bg(automation_id: str, trigger_type: str = "schedule") -> None:
    if automation_id in _running_automation_ids:
        return
    _running_automation_ids.add(automation_id)
    t0 = time.monotonic()
    started_iso = settings.now_iso()
    run_id: int | None = None

    try:
        async with get_db() as db:
            cur = await db.execute("SELECT * FROM automations WHERE id = ?", (automation_id,))
            row = await cur.fetchone()
            await cur.close()
            if not row:
                return
            auto = _row_to_automation(row)

            await db.execute(
                "UPDATE automations SET last_status = 'running', updated_at = ? WHERE id = ?",
                (started_iso, automation_id),
            )
            r_cur = await db.execute(
                """
                INSERT INTO automation_runs (automation_id, status, trigger_type, started_at)
                VALUES (?, 'running', ?, ?)
                """,
                (automation_id, trigger_type, started_iso),
            )
            run_id = int(r_cur.lastrowid or 0)
            await db.commit()

        await broker.publish("automation.updated", {"id": automation_id, "status": "running"})

        target = auto["target_agent"].strip() or "any"
        prompt = auto["prompt"].strip()
        output_text = ""
        err_text = ""
        ok = False

        # 1) Try Direct Peer (agy-1/2/3) if target is 'any' or a known peer
        peers = parse_peer_nodes()
        if peers and (target in ("any", "auto") or target in peers):
            chosen = _pick_best_peer(peers) if target in ("any", "auto") else target
            if chosen and chosen in peers:
                try:
                    res = await default_adapter._execute_peer_direct(chosen, peers[chosen], prompt)  # type: ignore[attr-defined]
                    ok = res.ok
                    output_text = res.output
                    err_text = res.error or ""
                except Exception as exc:
                    err_text = str(exc)
        else:
            # 2) Fallback: check if target matches an Office agent
            async with get_db() as db:
                a_cur = await db.execute("SELECT * FROM office_agents WHERE id = ? OR LOWER(name) = LOWER(?) LIMIT 1", (target, target))
                ag_row = await a_cur.fetchone()
                await a_cur.close()
            if ag_row:
                from app.queue_sync import enqueue_external_work_order, is_email_bridge_agent, is_external_queue_agent

                ag = {
                    "id": str(ag_row["id"]),
                    "name": str(ag_row["name"]),
                    "role": str(ag_row["role"]),
                    "preset_key": str(ag_row["preset_key"] or ""),
                    "conn_type": str(ag_row["conn_type"] or "A2A"),
                    "endpoint": str(ag_row["endpoint"] or ""),
                }
                is_ext, slug = is_external_queue_agent(ag)
                if is_ext:
                    is_email = is_email_bridge_agent(ag)
                    email_to = ag["endpoint"][len("mailto:") :].strip() if ag["endpoint"].startswith("mailto:") else ""
                    wo = await enqueue_external_work_order(
                        title=f"[자동화] {auto['name']}",
                        prompt=prompt,
                        role_tag=slug,
                        source_type="automation",
                        source_id=f"{automation_id}:{run_id}",
                        agent_name=ag["name"],
                        cost_tier="standard",
                        save_email_draft=is_email,
                        email_to=email_to,
                    )
                    ok = True
                    output_text = f"외부 에이전트({ag['name']})로 작업 {wo['id']} 발송 완료"
                else:
                    res = await default_adapter.execute(ag, prompt)
                    ok = res.ok
                    output_text = res.output
                    err_text = res.error or ""
            else:
                # 3) No peer online: fallback via default_adapter simulator if mock enabled, else clean notice
                if settings.use_mock_agents:
                    res = await default_adapter.execute(
                        {"name": target, "role": auto["name"], "conn_type": "MCP", "endpoint": ""},
                        prompt,
                    )
                    ok = res.ok
                    output_text = res.output
                    err_text = res.error or ""
                else:
                    err_text = f"실행 대상({target})이 온라인 상태가 아닙니다."

        finished_iso = settings.now_iso()
        duration_ms = int((time.monotonic() - t0) * 1000)
        final_status = "success" if ok else "failed"
        next_run = (
            None
            if auto["schedule_type"] == "once"
            else compute_next_run_iso(auto["schedule_type"], auto["schedule_expr"])
        )
        next_enabled = 0 if auto["schedule_type"] == "once" else (1 if auto["enabled"] else 0)

        async with get_db() as db:
            if run_id:
                await db.execute(
                    """
                    UPDATE automation_runs
                    SET status = ?, output_preview = ?, error_text = ?, finished_at = ?, duration_ms = ?
                    WHERE id = ?
                    """,
                    (final_status, output_text[:4000], err_text[:1000], finished_iso, duration_ms, run_id),
                )
            await db.execute(
                """
                UPDATE automations
                SET last_run_at = ?, next_run_at = ?, last_status = ?, last_error = ?,
                    run_count = run_count + 1, enabled = ?, updated_at = ?
                WHERE id = ?
                """,
                (finished_iso, next_run, final_status, err_text[:500], next_enabled, finished_iso, automation_id),
            )
            await db.commit()

        await broker.publish(
            "automation.updated",
            {"id": automation_id, "status": final_status, "run_id": run_id},
        )
    except Exception as exc:
        logger.exception("Automation %s crashed: %s", automation_id, exc)
        finished_iso = settings.now_iso()
        duration_ms = int((time.monotonic() - t0) * 1000)
        try:
            async with get_db() as db:
                if run_id:
                    await db.execute(
                        "UPDATE automation_runs SET status = 'failed', error_text = ?, finished_at = ?, duration_ms = ? WHERE id = ?",
                        (str(exc)[:1000], finished_iso, duration_ms, run_id),
                    )
                await db.execute(
                    "UPDATE automations SET last_status = 'failed', last_error = ?, updated_at = ? WHERE id = ?",
                    (str(exc)[:500], finished_iso, automation_id),
                )
                await db.commit()
        except Exception:
            pass
    finally:
        _running_automation_ids.discard(automation_id)


async def tick_due_automations() -> int:
    """Called every 30s from background sweeper to launch due enabled automations."""
    if guardrails.kill_switch_on:
        return 0
    now_iso = settings.now_iso()
    async with get_db() as db:
        cur = await db.execute(
            """
            SELECT id FROM automations
            WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
            ORDER BY next_run_at ASC
            LIMIT 10
            """,
            (now_iso,),
        )
        rows = await cur.fetchall()
        await cur.close()

    launched = 0
    for r in rows:
        aid = str(r["id"])
        if aid in _running_automation_ids:
            continue
        t = asyncio.create_task(_execute_automation_bg(aid, trigger_type="schedule"))
        guardrails.register_task(t)
        launched += 1
    return launched


@router.get("")
async def list_automations() -> list[dict[str, Any]]:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM automations ORDER BY enabled DESC, updated_at DESC")
        rows = await cur.fetchall()
        await cur.close()
    return [_row_to_automation(r) for r in rows]


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_automation(payload: AutomationCreateRequest) -> dict[str, Any]:
    aid = f"auto_{uuid.uuid4().hex[:8]}"
    now_iso = settings.now_iso()
    label = payload.schedule_label.strip() or build_schedule_label(payload.schedule_type, payload.schedule_expr)
    next_run = compute_next_run_iso(payload.schedule_type, payload.schedule_expr) if payload.enabled else None

    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO automations (
                id, name, description, prompt, target_agent,
                schedule_type, schedule_expr, schedule_label, enabled,
                next_run_at, last_status, created_by, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)
            """,
            (
                aid,
                payload.name.strip(),
                payload.description.strip(),
                payload.prompt.strip(),
                payload.target_agent.strip() or "any",
                payload.schedule_type,
                payload.schedule_expr.strip(),
                label,
                1 if payload.enabled else 0,
                next_run,
                payload.created_by.strip() or "user",
                now_iso,
                now_iso,
            ),
        )
        await db.commit()
        cur = await db.execute("SELECT * FROM automations WHERE id = ?", (aid,))
        item = _row_to_automation(await cur.fetchone())
        await cur.close()

    await broker.publish("automation.updated", {"id": aid, "created": True})
    return item


@router.patch("/{automation_id}")
async def patch_automation(automation_id: str, payload: AutomationPatchRequest) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM automations WHERE id = ?", (automation_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=404, detail="자동화 작업을 찾을 수 없습니다.")

        name = payload.name.strip() if payload.name is not None else str(row["name"])
        desc = payload.description.strip() if payload.description is not None else str(row["description"] or "")
        prompt = payload.prompt.strip() if payload.prompt is not None else str(row["prompt"])
        target = payload.target_agent.strip() if payload.target_agent is not None else str(row["target_agent"] or "any")
        stype = payload.schedule_type if payload.schedule_type is not None else str(row["schedule_type"])
        sexpr = payload.schedule_expr.strip() if payload.schedule_expr is not None else str(row["schedule_expr"])
        slabel = (
            payload.schedule_label.strip()
            if payload.schedule_label is not None and payload.schedule_label.strip()
            else build_schedule_label(stype, sexpr)
        )
        enabled = payload.enabled if payload.enabled is not None else bool(int(row["enabled"] or 0))
        next_run = compute_next_run_iso(stype, sexpr) if enabled else None
        now_iso = settings.now_iso()

        await db.execute(
            """
            UPDATE automations
            SET name = ?, description = ?, prompt = ?, target_agent = ?,
                schedule_type = ?, schedule_expr = ?, schedule_label = ?,
                enabled = ?, next_run_at = ?, updated_at = ?
            WHERE id = ?
            """,
            (name, desc, prompt, target, stype, sexpr, slabel, 1 if enabled else 0, next_run, now_iso, automation_id),
        )
        await db.commit()
        cur2 = await db.execute("SELECT * FROM automations WHERE id = ?", (automation_id,))
        updated = _row_to_automation(await cur2.fetchone())
        await cur2.close()

    await broker.publish("automation.updated", {"id": automation_id, "enabled": enabled})
    return updated


@router.delete("/{automation_id}")
async def delete_automation(automation_id: str) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM automations WHERE id = ?", (automation_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="자동화 작업을 찾을 수 없습니다.")
    await broker.publish("automation.updated", {"id": automation_id, "deleted": True})
    return {"ok": True, "id": automation_id}


@router.post("/{automation_id}/run")
async def trigger_automation_now(automation_id: str) -> dict[str, Any]:
    async with get_db() as db:
        cur = await db.execute("SELECT id FROM automations WHERE id = ?", (automation_id,))
        row = await cur.fetchone()
        await cur.close()
    if not row:
        raise HTTPException(status_code=404, detail="자동화 작업을 찾을 수 없습니다.")
    if automation_id in _running_automation_ids:
        return {"ok": True, "id": automation_id, "status": "already_running"}
    t = asyncio.create_task(_execute_automation_bg(automation_id, trigger_type="manual"))
    guardrails.register_task(t)
    return {"ok": True, "id": automation_id, "status": "started"}


@router.get("/{automation_id}/runs")
async def list_automation_runs(
    automation_id: str,
    limit: int = Query(default=30, ge=1, le=100),
) -> list[dict[str, Any]]:
    async with get_db() as db:
        cur = await db.execute(
            "SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY id DESC LIMIT ?",
            (automation_id, limit),
        )
        rows = await cur.fetchall()
        await cur.close()
    return [_row_to_run(r) for r in rows]
