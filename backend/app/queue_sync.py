from __future__ import annotations

import asyncio
from dataclasses import dataclass
import json
import logging
import re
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


# ---------------------------------------------------------------------------
# Peer Directory Injection & [DELEGATE:<agent>] Chained Handoff Parser
# ---------------------------------------------------------------------------

DELEGATE_MARKER_HEADER = "[동료 에이전트 목록 및 연쇄 위임 규칙]"
DELEGATE_TAG_RE = re.compile(
    r"^\s*\[DELEGATE\s*[:：]\s*@?([^\]]+)\]\s*(.*)$",
    re.IGNORECASE,
)
MAX_DELEGATION_DEPTH = 4

_KOREAN_AGENT_ALIASES: dict[str, str] = {
    "피클": "pickle",
    "pickle": "pickle",
    "뮤즈": "muse",
    "muse": "muse",
    "마누스": "manus",
    "manus": "manus",
    "버드": "bird",
    "bird": "bird",
    "에이닷올": "adot_all",
    "에이닷": "adot_all",
    "adot_all": "adot_all",
    "adotall": "adot_all",
    "이음큐브": "eum_cube",
    "eum_cube": "eum_cube",
    "eumcube": "eum_cube",
    "인스팅트": "instinct",
    "instinct": "instinct",
}


async def _load_enabled_office_agents() -> list[dict[str, Any]]:
    try:
        async with get_db() as db:
            cur = await db.execute(
                """
                SELECT id, name, role, preset_key, conn_type, endpoint, enabled
                FROM office_agents
                WHERE enabled = 1
                ORDER BY id ASC
                """
            )
            rows = await cur.fetchall()
            await cur.close()
        return [dict(r) for r in rows]
    except Exception as exc:
        logger.debug("Failed to load office_agents for peer directory: %s", exc)
        return []


async def build_peer_directory_prompt(exclude_role_tag: str = "") -> str:
    """Build a concise directory of active Office agents + [DELEGATE:id] syntax rules."""
    agents = await _load_enabled_office_agents()
    if not agents:
        return ""
    ex = (exclude_role_tag or "").strip().lower()
    entries: list[str] = []
    for ag in agents:
        aid = str(ag.get("id") or "").strip()
        preset = str(ag.get("preset_key") or "").strip().lower()
        name = str(ag.get("name") or aid).strip()
        role = str(ag.get("role") or "").strip()
        conn = str(ag.get("conn_type") or "").strip()
        slug = preset if preset in EXTERNAL_BRIDGE_REGISTRY else aid.lower()
        if ex and (ex == slug or ex == aid.lower() or ex == preset):
            continue
        desc = f"{name} · {role}" if role else name
        if conn:
            desc += f" ({conn})"
        entries.append(f"- {slug}: {desc}")

    if not entries:
        return ""

    return "\n".join(
        [
            DELEGATE_MARKER_HEADER,
            "현재 AI 오피스에 등록된 동료 에이전트:",
            *entries,
            "",
            "본인의 작업을 마친 뒤 다른 동료 에이전트에게 후속 작업을 넘겨야 한다면,",
            "답변 본문에 본인의 결과값을 정리한 뒤 맨 아래에 아래 형식으로 작성하세요 (여러 명 가능):",
            "[DELEGATE:에이전트ID] 넘길 작업 지시 내용",
            "(예: [DELEGATE:muse] EV9 최신 제원과 가격표를 정리해줘)",
            "※ AI Hub가 이 태그를 자동으로 읽어 본인의 답변 결과와 함께 해당 에이전트 큐에 연쇄 작업을 등록합니다.",
        ]
    )


def parse_delegation_commands(text: str) -> tuple[str, list[dict[str, str]]]:
    """Extract `[DELEGATE:<target>] <instruction>` commands from an agent's answer.
    Returns (clean_answer_without_delegate_tags, list of {target, instruction}).
    """
    lines = (text or "").replace("\r\n", "\n").splitlines()
    clean_lines: list[str] = []
    commands: list[dict[str, str]] = []
    current_cmd: dict[str, str] | None = None

    for line in lines:
        m = DELEGATE_TAG_RE.match(line)
        if m:
            if current_cmd and current_cmd["instruction"].strip():
                commands.append(
                    {
                        "target": current_cmd["target"].strip(),
                        "instruction": current_cmd["instruction"].strip(),
                    }
                )
            current_cmd = {
                "target": m.group(1).strip(),
                "instruction": m.group(2).strip(),
            }
            continue

        if current_cmd is not None:
            # Stop absorbing continuation lines on blank separator or markdown heading
            if not line.strip() or line.lstrip().startswith("#") or line.strip().startswith("---"):
                if current_cmd["instruction"].strip():
                    commands.append(
                        {
                            "target": current_cmd["target"].strip(),
                            "instruction": current_cmd["instruction"].strip(),
                        }
                    )
                current_cmd = None
                clean_lines.append(line)
            else:
                current_cmd["instruction"] = (
                    f"{current_cmd['instruction']}\n{line.strip()}"
                    if current_cmd["instruction"]
                    else line.strip()
                )
        else:
            clean_lines.append(line)

    if current_cmd and current_cmd["instruction"].strip():
        commands.append(
            {
                "target": current_cmd["target"].strip(),
                "instruction": current_cmd["instruction"].strip(),
            }
        )

    return "\n".join(clean_lines).strip(), commands


def _resolve_target_agent(
    raw_target: str,
    agents: list[dict[str, Any]],
) -> tuple[dict[str, Any] | None, str]:
    """Match a target token (ID, preset_key, or Korean/English name) to an enabled Office agent."""
    tok = (raw_target or "").strip().lstrip("@").lower()
    if not tok:
        return None, ""
    alias_slug = _KOREAN_AGENT_ALIASES.get(tok, tok)

    # 1) Exact match on id or preset_key
    for ag in agents:
        aid = str(ag.get("id") or "").strip().lower()
        preset = str(ag.get("preset_key") or "").strip().lower()
        if tok in (aid, preset) or alias_slug in (aid, preset):
            slug = preset if preset in EXTERNAL_BRIDGE_REGISTRY else aid
            return ag, slug

    # 2) Name substring match (e.g. "뮤즈" -> "뮤즈 (Meta)")
    for ag in agents:
        name = str(ag.get("name") or "").strip().lower()
        if tok in name or alias_slug in name:
            aid = str(ag.get("id") or "").strip().lower()
            preset = str(ag.get("preset_key") or "").strip().lower()
            slug = preset if preset in EXTERNAL_BRIDGE_REGISTRY else aid
            return ag, slug

    # 3) Fallback to known external slug even if not yet registered as an Office card
    if alias_slug in EXTERNAL_BRIDGE_REGISTRY:
        return None, alias_slug
    return None, tok


def _extract_delegation_depth(parent_run_id: str | None) -> int:
    m = re.search(r"\|d(\d+)$", str(parent_run_id or ""))
    return int(m.group(1)) if m else 0


async def process_answer_delegations(
    parent_order: dict[str, Any],
    result_markdown: str,
    *,
    actor: str = "",
) -> list[dict[str, Any]]:
    """Parse `[DELEGATE:<target>]` directives from a completed work order's answer,
    enqueue chained child work orders into queue-db with the parent's answer attached,
    and automatically dispatch them (Email Bridge / DB Bridge / Internal Peer).
    """
    clean_answer, commands = parse_delegation_commands(result_markdown)
    if not commands:
        return []

    parent_id = str(parent_order.get("id") or "").strip()
    parent_role = str(parent_order.get("role_tag") or "general").strip().lower()
    depth = _extract_delegation_depth(parent_order.get("parent_run_id"))
    if depth >= MAX_DELEGATION_DEPTH:
        logger.warning("Delegation depth limit (%s) reached at %s; skipping further handoffs", MAX_DELEGATION_DEPTH, parent_id)
        return []

    agents = await _load_enabled_office_agents()
    base_run = re.sub(r"\|d\d+$", "", str(parent_order.get("parent_run_id") or parent_id))
    next_run_id = f"{base_run}|d{depth + 1}"
    parent_title = str(parent_order.get("title") or "이전 작업").strip()

    from app.routers.work_orders import _log_event

    spawned: list[dict[str, Any]] = []
    for idx, cmd in enumerate(commands[:5], start=1):
        ag, target_slug = _resolve_target_agent(cmd["target"], agents)
        if not target_slug:
            continue
        # Prevent self-delegation loop
        if target_slug == parent_role or (ag and str(ag.get("id") or "").lower() == (actor or "").lower()):
            logger.info("Skipping self-delegation from %s to %s", parent_role, target_slug)
            continue

        instruction = cmd["instruction"].strip()
        if not instruction:
            continue

        # Compose chained prompt with parent result context
        parts = [
            f"[연쇄 위임 작업 — 발신: @{parent_role} / 원본 작업: {parent_id}]",
            instruction,
        ]
        if clean_answer:
            parts.extend(
                [
                    "",
                    f"[이전 에이전트(@{parent_role}) 수행 결과]",
                    clean_answer[:4000],
                ]
            )
        chained_prompt = "\n".join(parts)

        is_ext = False
        use_email = False
        email_to = ""
        agent_name = target_slug
        if ag:
            is_ext, ext_slug = is_external_queue_agent(ag)
            if is_ext and ext_slug:
                target_slug = ext_slug
            use_email = is_email_bridge_agent(ag)
            ep = str(ag.get("endpoint") or "").strip()
            if ep.startswith("mailto:"):
                email_to = ep[len("mailto:") :].strip()
            agent_name = str(ag.get("name") or target_slug)

        child_title = f"[위임 ← @{parent_role}] {instruction.splitlines()[0][:80]}"
        child_order = await enqueue_external_work_order(
            title=child_title,
            prompt=chained_prompt,
            role_tag=target_slug,
            source_type="delegation_chain",
            source_id=next_run_id,
            agent_name=agent_name,
            cost_tier=str(parent_order.get("cost_tier") or "oauth_free"),
            input_files=list(parent_order.get("input_files") or []),
            revision_key=f"{parent_id}:{idx}:{target_slug}",
            save_email_draft=use_email,
            email_to=email_to,
        )

        dispatched_task_id: str | None = None
        if ag and not is_ext:
            try:
                dispatched_task_id = await dispatch_work_order_to_office(
                    child_order,
                    upstream_output=clean_answer[:4000],
                )
            except Exception as exc:
                logger.warning("Failed to dispatch delegated order %s to internal agent %s: %s", child_order["id"], target_slug, exc)

        spawned.append(
            {
                "order_id": child_order["id"],
                "target_agent": target_slug,
                "agent_name": agent_name,
                "via": "email_bridge" if use_email else ("db_bridge" if is_ext else "office_peer"),
                "dispatched_task_id": dispatched_task_id,
                "instruction": instruction[:200],
            }
        )

    if spawned:
        await _log_event(
            parent_id,
            "delegated",
            actor or parent_role,
            {"depth": depth + 1, "spawned": spawned},
        )
        await broker.publish(
            "queue.delegated",
            {"parent_order_id": parent_id, "from": parent_role, "spawned": spawned},
        )
        await broker.publish("office.updated", {"delegated_from": parent_id, "count": len(spawned)})

    return spawned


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
    normalized_role = role_tag.strip().lower() or "external"

    # Build peer directory block so external agents know how to chain work via [DELEGATE:id]
    peer_block = ""
    if DELEGATE_MARKER_HEADER not in prompt:
        peer_block = await build_peer_directory_prompt(exclude_role_tag=normalized_role)

    stored_prompt = prompt.strip()
    if peer_block and not save_email_draft:
        stored_prompt = f"{stored_prompt}\n\n{peer_block}"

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
            stored_prompt,
            normalized_role,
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
            peer_directory_block=peer_block,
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
        try:
            await process_answer_delegations(updated_order, result_markdown.strip(), actor=actor)
        except Exception as exc:
            logger.warning("Delegation chain processing failed for %s: %s", order_id, exc)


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
