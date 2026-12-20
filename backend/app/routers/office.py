from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
import re
from typing import Any
import uuid

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile, status
import html as html_lib
from urllib.parse import quote
from pydantic import BaseModel, Field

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
from app.queue_sync import (
    cancel_linked_work_order,
    enqueue_external_work_order,
    is_email_bridge_agent,
    is_external_queue_agent,
    mark_linked_work_order_completed,
    sync_approval_resolution_to_queue,
)
from app.security import require_auth

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/office", tags=["office"], dependencies=[Depends(require_auth)])

VALID_CONN_TYPES = {"A2A", "MCP", "DB브릿지", "이메일브릿지", "브릿지", "커넥터"}
VALID_AGENT_STATUSES = {"idle", "working", "input-required", "paused", "failed"}
VALID_TASK_STATES = {"submitted", "working", "input-required", "completed", "failed", "paused"}
SAFE_FILENAME_RE = re.compile(r"[^a-zA-Z0-9가-힣._-]+")


class AgentCreateRequest(BaseModel):
    id: str = Field(default="", max_length=48)
    name: str = Field(..., min_length=1, max_length=80)
    role: str = Field(..., min_length=1, max_length=80)
    preset_key: str = Field(default="", max_length=40)
    conn_type: str = Field(default="A2A", max_length=20)
    endpoint: str = Field(default="", max_length=255)
    pos_x: float = Field(default=120.0)
    pos_y: float = Field(default=120.0)


class AgentPatchRequest(BaseModel):
    new_id: str | None = Field(default=None, max_length=48)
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


_MEDIA_IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"}
_MEDIA_AUD_EXTS = {".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac"}
_MEDIA_VID_EXTS = {".mp4", ".webm", ".mov"}
_MD_MEDIA_RE = re.compile(r"!?\[([^\]]*)\]\(([^)\s]+)\)")
_BARE_MEDIA_URL_RE = re.compile(
    r"(?<!\()(?:https?://[^\s<>'\")\]]+|/api/files/(?:upload|work|download)/[^\s<>'\")\]]+)",
    re.IGNORECASE,
)


def _classify_media_url(url: str) -> str | None:
    clean = url.split("?", 1)[0].split("#", 1)[0].lower()
    for ext in _MEDIA_IMG_EXTS:
        if clean.endswith(ext):
            return "image"
    for ext in _MEDIA_AUD_EXTS:
        if clean.endswith(ext):
            return "audio"
    for ext in _MEDIA_VID_EXTS:
        if clean.endswith(ext):
            return "video"
    return None


def _extract_media_items(content: str) -> list[dict[str, str]]:
    text = content or ""
    items: list[dict[str, str]] = []
    seen: set[str] = set()

    for m in _MD_MEDIA_RE.finditer(text):
        label = (m.group(1) or "").strip()
        url = (m.group(2) or "").strip()
        kind = _classify_media_url(url)
        if kind and url not in seen:
            seen.add(url)
            fallback_name = url.split("?", 1)[0].rsplit("/", 1)[-1]
            items.append({"kind": kind, "label": label or fallback_name, "url": url})

    for m in _BARE_MEDIA_URL_RE.finditer(text):
        url = (m.group(0) or "").strip().rstrip(".,;:")
        kind = _classify_media_url(url)
        if kind and url not in seen:
            seen.add(url)
            fallback_name = url.split("?", 1)[0].rsplit("/", 1)[-1]
            items.append({"kind": kind, "label": fallback_name, "url": url})

    return items


def _row_to_artifact(r: Any) -> dict[str, Any]:
    content = str(r["content"] or "")
    return {
        "id": str(r["id"]),
        "task_id": str(r["task_id"]),
        "agent_id": str(r["agent_id"]) if r["agent_id"] else None,
        "title": str(r["title"]),
        "mime_type": str(r["mime_type"] or "text/markdown"),
        "content": content,
        "media_items": _extract_media_items(content),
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


def _save_artifact_to_workspace(title: str, content: str) -> str:
    try:
        office_dir = Path(settings.workspace_work_dir) / "office"
        office_dir.mkdir(parents=True, exist_ok=True)
        clean = SAFE_FILENAME_RE.sub("_", title).strip("._") or "artifact"
        if not clean.endswith(".md"):
            clean += ".md"
        stamp = settings.now().strftime("%Y%m%d_%H%M%S")
        dest = office_dir / f"{stamp}_{clean[:70]}"
        dest.write_text(content, encoding="utf-8")
        return str(dest)
    except OSError as exc:
        logger.debug("Skipping workspace mirror for office artifact %s: %s", title, exc)
        return ""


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
    file_path = _save_artifact_to_workspace(clean_title, content)
    return {
        "id": aid,
        "task_id": task_id,
        "agent_id": agent_id,
        "title": clean_title,
        "mime_type": mime_type,
        "content": content,
        "file_path": file_path,
        "download_url": f"/api/office/artifacts/{aid}/download?format=md",
        "created_at": now_iso,
    }


_MAX_HANDOFF_DEPTH = 5


async def dispatch_downstream_edges(
    source_task_id: str,
    source_agent_id: str | None,
    source_title: str,
    upstream_output: str,
    artifact: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Automatically forward a completed task's output and .md artifact link/path
    to all enabled downstream agents connected via `office_edges` (`source_id -> target_id`).
    Works identically for internal agents and external `DB브릿지` (`queue-db`) agents.
    """
    if not source_agent_id or guardrails.kill_switch_on:
        return []

    async with get_db() as db:
        # Determine current handoff chain depth to prevent infinite cycles (A -> B -> A)
        depth = 0
        ev_cur = await db.execute(
            "SELECT payload FROM office_task_events WHERE task_id = ? AND payload LIKE '%handoff_depth%' ORDER BY id ASC LIMIT 1",
            (source_task_id,),
        )
        ev_row = await ev_cur.fetchone()
        await ev_cur.close()
        if ev_row and ev_row["payload"]:
            try:
                depth = int(json.loads(str(ev_row["payload"])).get("handoff_depth", 0))
            except Exception:
                depth = 0
        if depth >= _MAX_HANDOFF_DEPTH:
            logger.info("Skipping downstream handoff for %s: max depth %s reached", source_task_id, _MAX_HANDOFF_DEPTH)
            return []

        src_cur = await db.execute("SELECT name, role FROM office_agents WHERE id = ?", (source_agent_id,))
        src_row = await src_cur.fetchone()
        await src_cur.close()
        src_name = str(src_row["name"]) if src_row else source_agent_id
        src_role = str(src_row["role"]) if src_row else ""

        edge_cur = await db.execute(
            """
            SELECT e.id AS edge_id, e.label AS edge_label, a.*
            FROM office_edges e
            JOIN office_agents a ON a.id = e.target_id
            WHERE e.source_id = ? AND a.enabled = 1 AND a.id <> ?
            """,
            (source_agent_id, source_agent_id),
        )
        edge_rows = await edge_cur.fetchall()
        await edge_cur.close()

    if not edge_rows:
        return []

    art_id = str((artifact or {}).get("id") or "")
    art_path = str((artifact or {}).get("file_path") or "")
    rel_dl = str((artifact or {}).get("download_url") or (f"/api/office/artifacts/{art_id}/download?format=md" if art_id else ""))
    domain = (settings.app_domain or "").strip()
    if rel_dl and domain and domain not in ("localhost", "127.0.0.1"):
        scheme = "https" if settings.cookie_secure else "http"
        dl_path = f"{scheme}://{domain}{rel_dl}"
    else:
        dl_path = rel_dl
    snippet = (upstream_output or "").strip()
    if len(snippet) > 4000:
        snippet = snippet[:4000] + "\n\n...(이하 전체 내용은 위 산출물 파일/링크에서 확인)"

    spawned: list[dict[str, Any]] = []
    now_iso = settings.now_iso()
    next_depth = depth + 1

    for er in edge_rows:
        target = _row_to_agent(er)
        edge_label = str(er["edge_label"] or "handoff")
        child_tid = f"tsk_{uuid.uuid4().hex[:8]}"
        child_title = f"[{edge_label}] {source_title}"[:120]

        lines = [
            "[연계 작업 자동 전달]",
            f"- 선행 에이전트: {src_name}" + (f" ({src_role})" if src_role else ""),
            f"- 선행 작업: {source_title} ({source_task_id})",
            f"- 연결 라벨: {edge_label}",
        ]
        if art_path:
            lines.append(f"- 산출물 파일(.md): {art_path}")
        if dl_path:
            lines.append(f"- 산출물 다운로드 링크: {dl_path}")
        lines.extend(
            [
                "",
                "## 선행 작업 결과물",
                snippet or "(본문 없음 — 위 산출물 파일을 확인하세요)",
                "",
                f"위 선행 결과물과 `.md` 파일을 바탕으로 '{target['role']}' 역할에 맞는 후속 작업을 수행해 주세요.",
            ]
        )
        child_prompt = "\n".join(lines)

        is_ext, ext_slug = is_external_queue_agent(target)
        input_files = [art_path] if art_path else []
        wo_id = ""

        if is_ext:
            use_email = is_email_bridge_agent(target)
            ep = str(target.get("endpoint") or "").strip()
            email_to = ep[len("mailto:"):].strip() if ep.startswith("mailto:") else ""
            wo = await enqueue_external_work_order(
                title=child_title,
                prompt=child_prompt,
                role_tag=ext_slug,
                source_type="office_task",
                source_id=child_tid,
                agent_name=target["name"],
                cost_tier="standard" if ext_slug in ("muse", "manus") else "oauth_free",
                input_files=input_files,
                require_approval=False,
                save_email_draft=use_email,
                email_to=email_to,
            )
            wo_id = wo["id"]

        async with get_db() as db:
            init_state = "working" if is_ext else "submitted"
            init_prog = 25 if is_ext else 10
            draft_note = (
                f"선행 에이전트({src_name}) 결과물과 .md 링크를 받아 DB브릿지(`{wo_id}` · `@{ext_slug}`)에 자동 등록됨."
                if is_ext
                else ""
            )
            await db.execute(
                """
                INSERT INTO office_tasks
                    (id, title, prompt, agent_id, state, progress, require_approval, draft_output, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
                """,
                (child_tid, child_title, child_prompt, target["id"], init_state, init_prog, draft_note, now_iso, now_iso),
            )
            if is_ext:
                await db.execute("UPDATE office_agents SET status = 'working' WHERE id = ?", (target["id"],))
            ev_msg = (
                f"선행({src_name}) 완료 → DB브릿지({target['name']} · {wo_id})에 결과물/.md 자동 전달됨"
                if is_ext
                else f"선행({src_name}) 완료 → {target['name']} 연계 작업 자동 시작됨"
            )
            await _add_task_event(
                db,
                child_tid,
                init_state,
                ev_msg,
                {
                    "handoff_depth": next_depth,
                    "from_task_id": source_task_id,
                    "from_agent_id": source_agent_id,
                    "artifact_id": art_id,
                    "artifact_file_path": art_path,
                    "work_order_id": wo_id,
                },
            )
            await _add_task_event(
                db,
                source_task_id,
                "handoff",
                f"연결된 '{target['name']}'에게 산출물(.md) 및 결과 전달 → {child_tid}" + (f" (queue:{wo_id})" if wo_id else ""),
                {"target_agent_id": target["id"], "child_task_id": child_tid, "work_order_id": wo_id},
            )
            await db.commit()

        await broker.publish(
            "office.task_state",
            {
                "task_id": child_tid,
                "agent_id": target["id"],
                "state": init_state,
                "progress": init_prog,
                "message": ev_msg,
                "work_order_id": wo_id or None,
            },
        )
        if not is_ext:
            bg = asyncio.create_task(_run_office_task(child_tid))
            guardrails.register_task(bg)

        spawned.append(
            {
                "child_task_id": child_tid,
                "target_agent_id": target["id"],
                "target_name": target["name"],
                "work_order_id": wo_id or None,
                "is_db_bridge": is_ext,
            }
        )

    return spawned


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

            # External DB브릿지 / 이메일브릿지 agent: automatically push to dedicated queue-db (and email Drafts)
            is_ext, ext_slug = is_external_queue_agent(agent)
            if is_ext:
                use_email = is_email_bridge_agent(agent)
                ep = str(agent.get("endpoint") or "").strip()
                email_to = ep[len("mailto:"):].strip() if ep.startswith("mailto:") else ""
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
                    save_email_draft=use_email,
                    email_to=email_to,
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
        if next_state == "completed":
            await mark_linked_work_order_completed("office_task", task_id, result.output, actor=agent_key)
            await dispatch_downstream_edges(
                task_id,
                task.get("agent_id"),
                task["title"],
                result.output,
                artifact=artifact_created,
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
    raw_id = re.sub(r"[^a-zA-Z0-9_-]+", "-", (payload.id or "").strip()).strip("-")
    aid = raw_id[:48] if raw_id else f"agt_{uuid.uuid4().hex[:8]}"
    now_iso = settings.now_iso()
    async with get_db() as db:
        dup_cur = await db.execute("SELECT id FROM office_agents WHERE id = ?", (aid,))
        if await dup_cur.fetchone():
            await dup_cur.close()
            raise HTTPException(status_code=409, detail=f"이미 사용 중인 에이전트 ID입니다: {aid}")
        await dup_cur.close()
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

        target_id = agent_id
        if payload.new_id is not None and payload.new_id.strip():
            cleaned_new = re.sub(r"[^a-zA-Z0-9_-]+", "-", payload.new_id.strip()).strip("-")[:48]
            if not cleaned_new:
                raise HTTPException(status_code=400, detail="유효한 에이전트 ID(영문/숫자/-/_)를 입력해 주세요.")
            if cleaned_new != agent_id:
                dup_cur = await db.execute("SELECT id FROM office_agents WHERE id = ?", (cleaned_new,))
                if await dup_cur.fetchone():
                    await dup_cur.close()
                    raise HTTPException(status_code=409, detail=f"이미 사용 중인 에이전트 ID입니다: {cleaned_new}")
                await dup_cur.close()
                await db.execute("PRAGMA foreign_keys = OFF;")
                await db.execute("UPDATE office_agents SET id = ? WHERE id = ?", (cleaned_new, agent_id))
                await db.execute("UPDATE office_edges SET source_id = ? WHERE source_id = ?", (cleaned_new, agent_id))
                await db.execute("UPDATE office_edges SET target_id = ? WHERE target_id = ?", (cleaned_new, agent_id))
                await db.execute("UPDATE office_tasks SET agent_id = ? WHERE agent_id = ?", (cleaned_new, agent_id))
                await db.execute("UPDATE office_artifacts SET agent_id = ? WHERE agent_id = ?", (cleaned_new, agent_id))
                await db.execute("UPDATE office_approvals SET agent_id = ? WHERE agent_id = ?", (cleaned_new, agent_id))
                await db.execute("PRAGMA foreign_keys = ON;")
                target_id = cleaned_new

        await db.execute(
            """
            UPDATE office_agents
            SET name = ?, role = ?, conn_type = ?, endpoint = ?, enabled = ?, pos_x = ?, pos_y = ?, status = ?
            WHERE id = ?
            """,
            (name, role, conn_type, endpoint, enabled, pos_x, pos_y, ag_status, target_id),
        )
        await db.commit()
        cur2 = await db.execute("SELECT * FROM office_agents WHERE id = ?", (target_id,))
        updated = _row_to_agent(await cur2.fetchone())
        await cur2.close()
    await broker.publish("office.updated", {"agent_updated": target_id})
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
        await dispatch_downstream_edges(
            task_id,
            task.get("agent_id"),
            task["title"],
            task.get("draft_output") or "",
            artifact=artifact_created,
        )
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


@router.post("/artifacts/{artifact_id}/attach-media", status_code=status.HTTP_201_CREATED)
async def attach_media_to_artifact(artifact_id: str, file: UploadFile = File(...)) -> dict[str, Any]:
    """Attach an image/audio/video file (.png/.jpg/.mp3/.wav/.mp4) to an existing artifact for inline preview/playback."""
    raw_name = Path(file.filename or "media.bin").name
    ext = Path(raw_name).suffix.lower()
    kind = _classify_media_url(raw_name)
    if not kind:
        raise HTTPException(
            status_code=400,
            detail=f"지원하지 않는 미디어 형식입니다({ext}). 이미지(.png/.jpg/.webp/.gif), 오디오(.mp3/.wav/.ogg/.m4a), 비디오(.mp4/.webm)를 업로드해 주세요.",
        )

    work_dir = Path(settings.workspace_work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    safe_stem = re.sub(r"[^a-zA-Z0-9가-힣._-]+", "_", Path(raw_name).stem).strip("._")[:60] or "media"
    final_name = f"{settings.now().strftime('%Y%m%d_%H%M%S')}_{safe_stem}{ext}"
    dest = work_dir / final_name

    data = await file.read()
    if len(data) > 25 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="미디어 파일은 최대 25MB까지 첨부할 수 있습니다.")
    dest.write_bytes(data)

    media_url = f"/api/files/upload/{quote(final_name, safe='')}"
    md_line = (
        f"\n\n![{raw_name}]({media_url})"
        if kind == "image"
        else f"\n\n[🎵 {raw_name}]({media_url})"
        if kind == "audio"
        else f"\n\n[🎬 {raw_name}]({media_url})"
    )

    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_artifacts WHERE id = ?", (artifact_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=404, detail="산출물을 찾을 수 없습니다.")
        updated_content = str(row["content"] or "").rstrip() + md_line
        await db.execute("UPDATE office_artifacts SET content = ? WHERE id = ?", (updated_content, artifact_id))
        await db.commit()
        cur2 = await db.execute("SELECT * FROM office_artifacts WHERE id = ?", (artifact_id,))
        row2 = await cur2.fetchone()
        await cur2.close()

    return _row_to_artifact(row2)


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


# ---------------------------------------------------------------------------
# Director Auto-Dispatch (총괄 자동 업무배분: 복합 지시 -> 하위 에이전트 DAG 분배)
# ---------------------------------------------------------------------------


class DirectorDispatchRequest(BaseModel):
    prompt: str = Field(min_length=2, max_length=12000)
    title: str = Field(default="", max_length=160)
    require_approval: bool = False
    auto_synthesize: bool = True


_INTENT_SPECS: list[dict[str, Any]] = [
    {
        "key": "research",
        "label": "리서치·조사",
        "keywords": ["조사", "리서치", "비교", "찾아", "분석", "추천", "시장", "경쟁", "검색", "리스트"],
        "role_hints": ["리서치", "데이터", "manus", "마누스", "research", "agy-2"],
        "instruction": "요청과 관련된 후보·근거·비교표를 조사해 마크다운으로 정리하세요.",
    },
    {
        "key": "reservation",
        "label": "예약·전화·일정",
        "keywords": ["예약", "전화", "식당", "병원", "ktx", "예매", "문자", "일정 잡", "문의"],
        "role_hints": ["피클", "pickle", "에이닷올", "adot", "인스팅트", "instinct", "버드", "bird", "이메일브릿지"],
        "instruction": "예약·전화·일정 확인을 진행하고 날짜·시간·인원·가능 여부·취소 규정을 정리하세요.",
    },
    {
        "key": "image",
        "label": "이미지·디자인 생성",
        "keywords": ["이미지", "그림", "포스터", "초대장", "배너", "썸네일", "로고", "사진", "일러스트", "디자인"],
        "role_hints": ["ux", "ui", "디자인", "마누스", "manus", "뮤즈", "muse", "이메일브릿지", "카피"],
        "instruction": "요청에 맞는 이미지/디자인을 생성하거나 시안을 제작하고, 결과 이미지 URL(.png/.jpg/.webp) 또는 파일 경로를 마크다운 `![설명](URL)` 형식으로 포함하세요.",
    },
    {
        "key": "music",
        "label": "노래·음악·BGM 생성",
        "keywords": ["노래", "음악", "bgm", "작곡", "오디오", "사운드", "멜로디", "보컬", "징글", "mp3"],
        "role_hints": ["마누스", "manus", "뮤즈", "muse", "이메일브릿지", "카피", "전략"],
        "instruction": "요청에 맞는 노래/BGM을 생성(또는 가사·구성 및 음원 제작)하고, 결과 오디오 URL(.mp3/.wav) 또는 파일 경로를 마크다운 `[🎵 제목](URL)` 형식으로 포함하세요.",
    },
    {
        "key": "coding",
        "label": "개발·자동화·QA",
        "keywords": ["코드", "개발", "api", "버그", "테스트", "qa", "배포", "자동화", "스크립트"],
        "role_hints": ["프론트엔드", "백엔드", "개발", "qa", "운영", "muse", "뮤즈"],
        "instruction": "요청된 구현·자동화·검증 작업을 수행하고 결과 및 확인 사항을 정리하세요.",
    },
    {
        "key": "writing",
        "label": "문서·보고서·카피",
        "keywords": ["카피", "문구", "블로그", "제안서", "보고서", "정리", "요약", "일정표", "기획"],
        "role_hints": ["전략", "카피", "총괄", "writer", "agy-3", "agy-1"],
        "instruction": "요청 내용을 바탕으로 완성도 높은 문서/카피/일정표를 작성하세요.",
    },
]


def _pick_best_agent(agents: list[dict[str, Any]], hints: list[str], used_ids: set[str] | None = None) -> dict[str, Any] | None:
    if not agents:
        return None
    scored: list[tuple[int, dict[str, Any]]] = []
    for ag in agents:
        hay = f"{ag['name']} {ag['role']} {ag['preset_key']} {ag['conn_type']} {ag['endpoint']}".lower()
        score = 0
        for idx, h in enumerate(hints):
            if h.lower() in hay:
                score += (len(hints) - idx) * 10
        if used_ids and ag["id"] in used_ids:
            score -= 5
        scored.append((score, ag))
    scored.sort(key=lambda x: x[0], reverse=True)
    return scored[0][1] if scored else agents[0]


def _plan_director_steps_local(
    prompt: str,
    title_prefix: str,
    enabled_agents: list[dict[str, Any]],
    auto_synthesize: bool,
) -> list[dict[str, Any]]:
    text_lower = prompt.lower()
    matched_specs = [
        spec for spec in _INTENT_SPECS if any(kw in text_lower for kw in spec["keywords"])
    ]
    if not matched_specs:
        # Fallback: single research/general step
        matched_specs = [_INTENT_SPECS[0]]

    steps: list[dict[str, Any]] = []
    used_ids: set[str] = set()
    key_to_idx: dict[str, int] = {}

    for spec in matched_specs[:5]:
        ag = _pick_best_agent(enabled_agents, spec["role_hints"], used_ids)
        if not ag:
            continue
        used_ids.add(ag["id"])
        deps: list[int] = []
        # Wire natural dependencies: reservation/writing depend on research if research exists
        if spec["key"] in ("reservation", "writing") and "research" in key_to_idx:
            deps.append(key_to_idx["research"])
        step_idx = len(steps)
        key_to_idx[spec["key"]] = step_idx
        steps.append(
            {
                "index": step_idx,
                "intent": spec["key"],
                "title": f"[{spec['label']}] {title_prefix}"[:120],
                "agent_id": ag["id"],
                "agent_name": ag["name"],
                "agent_role": ag["role"],
                "conn_type": ag["conn_type"],
                "prompt": (
                    f"[총괄 자동 배분 · {spec['label']}]\n"
                    f"원본 지시: {prompt}\n\n"
                    f"담당 지침: {spec['instruction']}"
                ),
                "depends_on": deps,
            }
        )

    if auto_synthesize and len(steps) >= 2:
        director = _pick_best_agent(enabled_agents, ["총괄", "director", "전략", "agy-1"])
        if director:
            all_prev = [s["index"] for s in steps]
            steps.append(
                {
                    "index": len(steps),
                    "intent": "synthesize",
                    "title": f"[총괄 취합] {title_prefix}"[:120],
                    "agent_id": director["id"],
                    "agent_name": director["name"],
                    "agent_role": director["role"],
                    "conn_type": director["conn_type"],
                    "prompt": (
                        f"[총괄 최종 취합 보고서]\n"
                        f"원본 지시: {prompt}\n\n"
                        f"앞선 하위 에이전트({len(all_prev)}개 단계)의 산출물·링크·미디어(.png/.mp3 등)를 모두 취합해 "
                        f"최종 결과 보고서를 마크다운으로 정리하세요."
                    ),
                    "depends_on": all_prev,
                }
            )

    return steps


@router.post("/director/dispatch", status_code=status.HTTP_201_CREATED)
async def director_auto_dispatch(payload: DirectorDispatchRequest) -> dict[str, Any]:
    """Director analyzes a complex prompt, splits it into agent-matched subtasks (DAG),
    dispatches immediate tasks, and queues dependent steps in queue-db."""
    if guardrails.kill_switch_on:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="긴급 정지(Kill Switch)가 활성화되어 자동 배분을 실행할 수 없습니다.",
        )

    async with get_db() as db:
        cur = await db.execute("SELECT * FROM office_agents WHERE enabled = 1 ORDER BY created_at ASC")
        ag_rows = await cur.fetchall()
        await cur.close()

    enabled_agents = [_row_to_agent(r) for r in ag_rows]
    if not enabled_agents:
        raise HTTPException(status_code=400, detail="활성화된 오피스 에이전트가 없습니다. 먼저 에이전트를 추가해 주세요.")

    prompt = payload.prompt.strip()
    title_prefix = (payload.title.strip() or prompt.splitlines()[0][:48]).strip()
    plan_id = f"plan_{uuid.uuid4().hex[:8]}"
    steps = _plan_director_steps_local(prompt, title_prefix, enabled_agents, payload.auto_synthesize)
    if not steps:
        raise HTTPException(status_code=400, detail="배분할 작업을 생성하지 못했습니다.")

    from app.routers.work_orders import WorkOrderCreateRequest, create_work_order

    created_orders: list[dict[str, Any]] = []
    created_tasks: list[dict[str, Any]] = []
    idx_to_order_id: dict[int, str] = {}
    agent_by_id = {a["id"]: a for a in enabled_agents}

    for step in steps:
        ag = agent_by_id.get(step["agent_id"])
        if not ag:
            continue
        dep_order_ids = [idx_to_order_id[d] for d in step["depends_on"] if d in idx_to_order_id]

        if not dep_order_ids:
            # Root step: create Office Task so it runs immediately (Peer / DB브릿지 / 이메일브릿지)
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
                        step["title"],
                        step["prompt"],
                        ag["id"],
                        1 if payload.require_approval else 0,
                        now_iso,
                        now_iso,
                    ),
                )
                await _add_task_event(db, tid, "submitted", f"총괄 자동 배분 ({plan_id}) → {ag['name']}")
                await db.commit()

            # Link single work_order to office_task via channel_deliveries (prevents duplicate enqueue & unlocks DAG on completion)
            is_ext, ext_slug = is_external_queue_agent(ag)
            is_email = is_email_bridge_agent(ag)
            role_tag = ext_slug if is_ext else (step["intent"] or "general")
            email_to = str(ag.get("endpoint") or "")[len("mailto:") :].strip() if str(ag.get("endpoint") or "").startswith("mailto:") else ""
            wo = await enqueue_external_work_order(
                title=step["title"],
                prompt=step["prompt"],
                role_tag=role_tag,
                source_type="office_task",
                source_id=tid,
                agent_name=ag["name"],
                cost_tier="standard" if is_ext else "oauth_free",
                require_approval=payload.require_approval,
                save_email_draft=is_email,
                email_to=email_to,
            )
            idx_to_order_id[step["index"]] = wo["id"]
            created_orders.append(wo)
            created_tasks.append({"id": tid, "title": step["title"], "agent_id": ag["id"], "agent_name": ag["name"]})

            # Only run background _run_office_task for internal agents (external agents already enqueued/emailed above)
            if not is_ext:
                bg = asyncio.create_task(_run_office_task(tid))
                guardrails.register_task(bg)
            else:
                async with get_db() as db:
                    await db.execute(
                        "UPDATE office_tasks SET state = 'working', progress = 25, updated_at = ? WHERE id = ?",
                        (settings.now_iso(), tid),
                    )
                    await db.execute("UPDATE office_agents SET status = 'working' WHERE id = ?", (ag["id"],))
                    await db.commit()
        else:
            # Dependent step: enqueue as blocked DAG work_order (auto-unlocks when upstream completes)
            is_ext, ext_slug = is_external_queue_agent(ag)
            role_tag = ext_slug if is_ext else (step["intent"] or "general")
            wo = await create_work_order(
                WorkOrderCreateRequest(
                    title=step["title"],
                    prompt=step["prompt"],
                    parent_run_id=plan_id,
                    role_tag=role_tag,
                    cost_tier="standard" if is_ext else "oauth_free",
                    priority=6,
                    depends_on=dep_order_ids,
                    require_approval=payload.require_approval,
                )
            )
            idx_to_order_id[step["index"]] = wo["id"]
            created_orders.append(wo)

        step["work_order_id"] = idx_to_order_id.get(step["index"], "")

    await broker.publish(
        "office.director_dispatched",
        {
            "plan_id": plan_id,
            "step_count": len(steps),
            "immediate_tasks": len(created_tasks),
            "queued_orders": len(created_orders),
        },
    )
    return {
        "plan_id": plan_id,
        "strategy": "multi_intent_dag",
        "steps": steps,
        "created_tasks": created_tasks,
        "created_orders": created_orders,
    }
