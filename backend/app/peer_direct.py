from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
import shutil
import threading
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

from app.config import settings
from app.db import get_db
from app.events import broker
from app.routers.messages import ingest_message

logger = logging.getLogger(__name__)

_sync_task: asyncio.Task[None] | None = None
_dispatch_tasks: dict[int, asyncio.Task[None]] = {}
_active_peer_tasks: dict[int, tuple[str, str]] = {}  # job_id -> (peer_url, peer_task_id)
_peer_cache: dict[str, dict[str, Any]] = {}  # peer_id -> latest /info payload
_last_fresh_sync: float = 0.0


def parse_peer_nodes() -> dict[str, str]:
    raw = (settings.peer_nodes or "").strip()
    if not raw or not (settings.peer_token or "").strip():
        return {}
    result: dict[str, str] = {}
    for part in raw.split(","):
        item = part.strip()
        if not item:
            continue
        if "=" in item:
            pid, url = item.split("=", 1)
            pid = pid.strip()
            url = url.strip()
        else:
            pid = item
            url = f"http://{pid}:{settings.peer_port}"
        if pid and url:
            result[pid] = url.rstrip("/")
    return result


def is_direct_peer_enabled() -> bool:
    return bool(parse_peer_nodes())


def _peer_request_sync(
    base_url: str,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    url = f"{base_url}{path}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {
        "Authorization": f"Bearer {settings.peer_token.strip()}",
        "Accept": "application/json",
        "User-Agent": "agy-hub-direct/1.0",
    }
    if data is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else {}


async def _peer_request(
    base_url: str,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    return await asyncio.to_thread(_peer_request_sync, base_url, method, path, body, timeout)


def _row_to_job(row: Any) -> dict[str, Any]:
    try:
        attachments = json.loads(str(row["attachments_json"] or "[]"))
    except json.JSONDecodeError:
        attachments = []
    return {
        "id": int(row["id"]),
        "target_worker": str(row["target_worker"] or "any"),
        "conversation_id": str(row["conversation_id"] or ""),
        "model": str(row["model"] or "") if "model" in row.keys() else "",
        "prompt": str(row["prompt"]),
        "status": str(row["status"]),
        "output_markdown": str(row["output_markdown"] or ""),
        "error_text": str(row["error_text"] or ""),
        "attachments": attachments,
        "created_at": str(row["created_at"]),
        "started_at": str(row["started_at"]) if row["started_at"] else None,
        "finished_at": str(row["finished_at"]) if row["finished_at"] else None,
    }


def _score_peer(info: dict[str, Any], target_group: str = "Gemini") -> float:
    quota = info.get("quota") or []
    five_h = next((q for q in quota if q.get("group") == target_group and q.get("window") == "5시간"), None)
    weekly = next((q for q in quota if q.get("group") == target_group and q.get("window") == "주간"), None)
    any_5h = next((q for q in quota if q.get("window") == "5시간"), None)
    pct_5h = float(five_h["remaining_pct"]) if five_h else (float(any_5h["remaining_pct"]) if any_5h else 50.0)
    pct_wk = float(weekly["remaining_pct"]) if weekly else pct_5h
    busy_penalty = 1000.0 if info.get("busy") else 0.0
    running = int(info.get("running_tasks") or 0)
    max_conc = int(info.get("max_concurrent") or 2)
    cap_penalty = 10000.0 if running >= max_conc else 0.0
    return (pct_5h * 2.0 + pct_wk) - busy_penalty - (running * 100.0) - cap_penalty


def _pick_best_peer(peers: dict[str, str], target_group: str = "Gemini") -> str | None:
    candidates: list[tuple[float, str]] = []
    for pid in peers:
        info = _peer_cache.get(pid)
        if not info or not info.get("_online"):
            continue
        candidates.append((_score_peer(info, target_group), pid))
    if not candidates:
        return next(iter(peers), None)
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


async def _upsert_worker_from_info(pid: str, info: dict[str, Any]) -> None:
    now_iso = settings.now_iso()
    display_name = str(info.get("display_name") or pid).strip()[:80] or pid
    workdir = str(info.get("workdir") or "/workspace").strip()[:255]
    description = str(info.get("description") or "Direct Peer MCP").strip()[:200]
    model = str(info.get("model") or "").strip()[:100]

    raw_models = info.get("available_models") or []
    clean_models = list(dict.fromkeys(str(m).strip()[:100] for m in raw_models if str(m).strip()))[:50]
    available_models_json = json.dumps(clean_models, ensure_ascii=False)

    raw_quota = info.get("quota") or []
    clean_quota: list[dict[str, Any]] = []
    for item in raw_quota[:20]:
        if not isinstance(item, dict):
            continue
        grp = str(item.get("group") or "").strip()[:40]
        win = str(item.get("window") or "").strip()[:20]
        if not grp or not win:
            continue
        try:
            pct = max(0.0, min(100.0, float(item.get("remaining_pct", 100.0))))
        except (ValueError, TypeError):
            pct = 100.0
        clean_quota.append(
            {
                "group": grp,
                "window": win,
                "remaining_pct": round(pct, 2),
                "used_count": int(item.get("used_count", 0) or 0),
                "reset_at": str(item["reset_at"])[:40] if item.get("reset_at") else None,
            }
        )
    quota_json = json.dumps(clean_quota, ensure_ascii=False)

    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO agy_workers (worker_id, display_name, workdir, description, model, available_models_json, quota_json, last_seen_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(worker_id) DO UPDATE SET
                display_name = CASE WHEN agy_workers.display_name = '' THEN excluded.display_name ELSE agy_workers.display_name END,
                workdir = excluded.workdir,
                description = CASE WHEN agy_workers.description = '' THEN excluded.description ELSE agy_workers.description END,
                model = CASE WHEN agy_workers.model = '' THEN excluded.model ELSE agy_workers.model END,
                available_models_json = CASE
                    WHEN excluded.available_models_json != '[]' THEN excluded.available_models_json
                    ELSE agy_workers.available_models_json
                END,
                quota_json = CASE
                    WHEN excluded.quota_json != '[]' THEN excluded.quota_json
                    ELSE agy_workers.quota_json
                END,
                last_seen_at = excluded.last_seen_at
            """,
            (pid, display_name, workdir, description, model, available_models_json, quota_json, now_iso),
        )
        await db.commit()


_initialized_peers: set[str] = set()
_last_usage_sync: float = 0.0
USAGE_SYNC_INTERVAL_SEC: float = 300.0


async def _touch_worker_heartbeat(pid: str, health: dict[str, Any]) -> None:
    """Update only last_seen_at / display_name / workdir from lightweight GET /health (0 CLI spawns)."""
    now_iso = settings.now_iso()
    display_name = str(health.get("peer_name") or pid).strip()
    workdir = str(health.get("workdir") or "").strip()
    async with get_db() as db:
        await db.execute(
            """
            INSERT INTO agy_workers (
                worker_id, display_name, workdir, description, model,
                available_models_json, quota_json, last_seen_at
            ) VALUES (?, ?, ?, '', '', '[]', '[]', ?)
            ON CONFLICT(worker_id) DO UPDATE SET
                display_name = CASE WHEN agy_workers.display_name = '' THEN excluded.display_name ELSE agy_workers.display_name END,
                workdir = CASE WHEN excluded.workdir != '' THEN excluded.workdir ELSE agy_workers.workdir END,
                last_seen_at = excluded.last_seen_at
            """,
            (pid, display_name, workdir, now_iso),
        )
        await db.commit()


async def heartbeat_single_peer(pid: str, base_url: str) -> None:
    """Lightweight 15s liveness check via GET /health (spawns zero agy/MCP processes)."""
    try:
        health = await _peer_request(base_url, "GET", "/health", timeout=6.0)
        prev = dict(_peer_cache.get(pid) or {})
        prev.update(
            {
                "peer_id": pid,
                "display_name": health.get("peer_name") or prev.get("display_name") or pid,
                "busy": bool(health.get("busy")),
                "hub_busy": bool(health.get("hub_busy")),
                "running_tasks": int(health.get("running_tasks") or 0),
                "max_concurrent": int(health.get("max_concurrent") or 1),
                "workdir": health.get("workdir") or prev.get("workdir") or "",
                "_online": True,
                "_synced_at": time.monotonic(),
            }
        )
        _peer_cache[pid] = prev
        await _touch_worker_heartbeat(pid, health)
    except Exception as exc:
        prev = _peer_cache.get(pid) or {}
        prev["_online"] = False
        _peer_cache[pid] = prev
        logger.debug("Direct peer heartbeat failed for %s (%s): %s", pid, base_url, exc)


async def sync_peer_usage(pid: str, base_url: str, fresh: bool = False) -> None:
    """Refresh only quota/usage via GET /usage (never invokes agy models)."""
    try:
        path = "/usage?fresh=1" if fresh else "/usage"
        res = await _peer_request(base_url, "GET", path, timeout=20.0)
        quota = res.get("quota") or []
        prev = dict(_peer_cache.get(pid) or {})
        prev["quota"] = quota if quota else prev.get("quota") or []
        prev["usage_raw"] = res.get("usage") or prev.get("usage_raw") or ""
        prev["_online"] = True
        prev["_synced_at"] = time.monotonic()
        _peer_cache[pid] = prev
        if quota:
            now_iso = settings.now_iso()
            async with get_db() as db:
                await db.execute(
                    "UPDATE agy_workers SET quota_json = ?, last_seen_at = ? WHERE worker_id = ?",
                    (json.dumps(quota, ensure_ascii=False), now_iso, pid),
                )
                await db.commit()
    except Exception as exc:
        logger.debug("Direct peer usage sync failed for %s (%s): %s", pid, base_url, exc)


async def sync_single_peer(pid: str, base_url: str, fresh: bool = False) -> None:
    try:
        path = "/info?fresh=1" if fresh else "/info"
        info = await _peer_request(base_url, "GET", path, timeout=20.0)
        info["_online"] = True
        info["_synced_at"] = time.monotonic()
        _peer_cache[pid] = info
        _initialized_peers.add(pid)
        await _upsert_worker_from_info(pid, info)
    except Exception as exc:
        prev = _peer_cache.get(pid) or {}
        prev["_online"] = False
        _peer_cache[pid] = prev
        logger.debug("Direct peer sync failed for %s (%s): %s", pid, base_url, exc)


async def sync_all_peers(fresh: bool = False) -> None:
    peers = parse_peer_nodes()
    if not peers:
        return
    await asyncio.gather(*(sync_single_peer(pid, url, fresh=fresh) for pid, url in peers.items()))


def _convert_peer_attachments(worker_id: str, raw_attachments: list[dict[str, Any]]) -> list[dict[str, str]]:
    """Map shared /workspace artifact paths into Agy Hub /api/files/artifact/... URLs."""
    work_base = Path(settings.workspace_work_dir).resolve()
    ws_root = Path(settings.workspace_root_dir).resolve()
    work_base.mkdir(parents=True, exist_ok=True)
    results: list[dict[str, str]] = []

    for att in raw_attachments[:10]:
        if not isinstance(att, dict):
            continue
        raw_path = str(att.get("path") or "").strip()
        name = str(att.get("name") or (Path(raw_path).name if raw_path else "artifact")).strip()
        mime_type = str(att.get("mime_type") or "application/octet-stream").strip()
        if not raw_path:
            continue
        p = Path(raw_path)
        if not p.is_file():
            continue
        try:
            rp = p.resolve()
            if not (rp.is_relative_to(work_base) or rp.is_relative_to(ws_root)):
                logger.warning("Blocked peer attachment outside workspace: %s", raw_path)
                continue
            if rp.is_relative_to(work_base):
                rel = rp.relative_to(work_base).as_posix()
            else:
                mirror_dir = work_base / worker_id
                mirror_dir.mkdir(parents=True, exist_ok=True)
                dest = mirror_dir / rp.name
                if not dest.exists() or dest.stat().st_mtime < rp.stat().st_mtime:
                    shutil.copy2(rp, dest)
                rel = dest.relative_to(work_base).as_posix()
            quoted_rel = urllib.parse.quote(rel, safe="/")
            results.append(
                {
                    "name": name,
                    "url": f"/api/files/artifact/{quoted_rel}",
                    "mime_type": mime_type,
                }
            )
        except OSError as exc:
            logger.warning("Failed to mirror peer artifact %s: %s", raw_path, exc)
    return results


async def _update_job_progress(job_id: int, output_markdown: str, conversation_id: str | None) -> None:
    async with get_db() as db:
        if conversation_id:
            cur = await db.execute(
                "UPDATE agy_jobs SET output_markdown = ?, conversation_id = ? WHERE id = ? AND status = 'running'",
                (output_markdown, conversation_id.strip(), job_id),
            )
        else:
            cur = await db.execute(
                "UPDATE agy_jobs SET output_markdown = ? WHERE id = ? AND status = 'running'",
                (output_markdown, job_id),
            )
        await db.commit()
        if cur.rowcount == 0:
            return
        cur2 = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        row = await cur2.fetchone()
        await cur2.close()
    if row:
        await broker.publish("agy.job.updated", _row_to_job(row))


async def _finalize_job(
    job_id: int,
    final_status: str,
    output_markdown: str,
    error_text: str,
    conversation_id: str,
    new_attachments: list[dict[str, str]],
) -> None:
    now_iso = settings.now_iso()
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        existing = await cur.fetchone()
        await cur.close()
        if not existing:
            return

        conv_id = conversation_id.strip() or str(existing["conversation_id"] or "")
        try:
            existing_att = json.loads(str(existing["attachments_json"] or "[]"))
        except json.JSONDecodeError:
            existing_att = []
        merged_att = existing_att + list(new_attachments)
        merged_att_json = json.dumps(merged_att, ensure_ascii=False)

        await db.execute(
            """
            UPDATE agy_jobs
            SET status = ?, output_markdown = ?, error_text = ?, conversation_id = ?,
                attachments_json = ?, finished_at = ?
            WHERE id = ?
            """,
            (final_status, output_markdown, error_text, conv_id, merged_att_json, now_iso, job_id),
        )
        await db.commit()

        row_cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        job = _row_to_job(await row_cur.fetchone())
        await row_cur.close()

    await broker.publish("agy.job.updated", job)

    worker_tag = job["target_worker"] or "agy"
    prompt_preview = job["prompt"].splitlines()[0][:65]
    if final_status == "done":
        title = f"[{worker_tag}] 완료: {prompt_preview}"
        body = output_markdown or "(응답 내용 없음)"
        priority = "normal"
    elif final_status == "failed":
        title = f"[{worker_tag}] 실패: {prompt_preview}"
        body = f"**오류:**\n```\n{error_text or '알 수 없는 오류'}\n```\n\n{output_markdown}"
        priority = "high"
    else:
        title = f"[{worker_tag}] 취소됨: {prompt_preview}"
        body = output_markdown or "사용자에 의해 작업이 취소되었습니다."
        priority = "low"

    tags = ["agy", worker_tag, final_status]
    if conv_id:
        tags.append(f"conv:{conv_id[:8]}")

    deep_url = f"/?tab=agy&worker={worker_tag}"
    if conv_id:
        deep_url += f"&conv={conv_id}"

    await ingest_message(
        topic_slug="agy",
        title=title,
        body=body,
        fmt="markdown",
        priority=priority,
        tags=tags,
        url=deep_url,
        attachments=new_attachments,
        source=f"agy:{worker_tag}",
        notify=(final_status != "cancelled"),
    )


def _stream_peer_task_blocking(
    base_url: str,
    task_id: str,
    loop: asyncio.AbstractEventLoop,
    job_id: int,
) -> dict[str, Any] | None:
    """Consume SSE stream from peer-daemon.js on a worker thread and push progress to event loop."""
    url = f"{base_url}/tasks/{urllib.parse.quote(task_id, safe='')}/stream"
    req = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": f"Bearer {settings.peer_token.strip()}",
            "Accept": "text/event-stream",
            "User-Agent": "agy-hub-direct/1.0",
        },
    )
    event_name = "message"
    data_lines: list[str] = []
    last_push = 0.0
    final_payload: dict[str, Any] | None = None

    with urllib.request.urlopen(req, timeout=1860) as resp:
        for raw_line in resp:
            line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
            if line.startswith(":"):
                continue
            if line.startswith("event:"):
                event_name = line[6:].strip()
                continue
            if line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
                continue
            if line == "":
                if data_lines:
                    raw_data = "\n".join(data_lines)
                    data_lines.clear()
                    try:
                        payload = json.loads(raw_data)
                    except json.JSONDecodeError:
                        payload = {}
                    if event_name == "progress":
                        now_m = time.monotonic()
                        if now_m - last_push >= 0.8:
                            last_push = now_m
                            out_md = str(payload.get("output_markdown") or "")
                            conv = payload.get("conversation_id")
                            asyncio.run_coroutine_threadsafe(
                                _update_job_progress(job_id, out_md, str(conv) if conv else None),
                                loop,
                            )
                    elif event_name == "done":
                        final_payload = payload
                        break
                event_name = "message"

    return final_payload


async def _run_direct_job(job_id: int) -> None:
    peers = parse_peer_nodes()
    if not peers:
        return

    async with get_db() as db:
        cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row or str(row["status"]) != "queued":
            return

        requested_target = str(row["target_worker"] or "any").strip()
        if requested_target in ("", "any", "auto", "default"):
            chosen_peer = _pick_best_peer(peers)
        elif requested_target in peers:
            chosen_peer = requested_target
        else:
            # Target is an external/remote bridge worker, not a direct peer
            return

        if not chosen_peer:
            return

        w_cur = await db.execute("SELECT model FROM agy_workers WHERE worker_id = ?", (chosen_peer,))
        w_row = await w_cur.fetchone()
        await w_cur.close()
        worker_model = str(w_row["model"] or "") if w_row else ""
        effective_model = (str(row["model"] or "") if "model" in row.keys() else "") or worker_model

        now_iso = settings.now_iso()
        upd = await db.execute(
            """
            UPDATE agy_jobs
            SET status = 'running', target_worker = ?, model = ?, started_at = ?
            WHERE id = ? AND status = 'queued'
            """,
            (chosen_peer, effective_model, now_iso, job_id),
        )
        await db.commit()
        if upd.rowcount == 0:
            return

        ref_cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        job = _row_to_job(await ref_cur.fetchone())
        await ref_cur.close()

    await broker.publish("agy.job.updated", job)
    base_url = peers[chosen_peer]

    try:
        started = await _peer_request(
            base_url,
            "POST",
            "/tasks",
            {
                "prompt": job["prompt"],
                "conversation_id": job["conversation_id"],
                "model": job["model"],
                "attachments": job["attachments"],
                "depth": 0,
            },
            timeout=20.0,
        )
        peer_task_id = str(started.get("task_id") or "").strip()
        if not peer_task_id:
            raise RuntimeError("Peer daemon did not return task_id")

        _active_peer_tasks[job_id] = (base_url, peer_task_id)
        loop = asyncio.get_running_loop()

        final_data: dict[str, Any] | None = None
        try:
            final_data = await asyncio.to_thread(
                _stream_peer_task_blocking, base_url, peer_task_id, loop, job_id
            )
        except Exception as stream_exc:
            logger.warning("SSE stream interrupted for job #%s (%s), falling back to poll: %s", job_id, chosen_peer, stream_exc)

        if not final_data or final_data.get("status") == "running":
            # Bounded fallback poll (max 90 x 20s = 30 min) with transient error tolerance
            consecutive_errors = 0
            for _ in range(90):
                try:
                    polled = await _peer_request(
                        base_url,
                        "GET",
                        f"/tasks/{urllib.parse.quote(peer_task_id, safe='')}?wait_sec=20",
                        timeout=35.0,
                    )
                    consecutive_errors = 0
                except Exception as poll_exc:
                    consecutive_errors += 1
                    if consecutive_errors >= 3:
                        raise poll_exc
                    await asyncio.sleep(2.0 * consecutive_errors)
                    continue

                st = str(polled.get("status") or "")
                if st != "running":
                    final_data = polled
                    break
                await _update_job_progress(
                    job_id,
                    str(polled.get("output_markdown") or polled.get("partial_output") or ""),
                    str(polled.get("conversation_id") or "") or None,
                )
            else:
                final_data = {"status": "failed", "error": "피어 응답 폴링 최대 시간(30분)을 초과했습니다."}

        final_status = str(final_data.get("status") or "failed")
        if final_status not in ("done", "failed", "cancelled"):
            final_status = "failed"
        out_md = str(final_data.get("output_markdown") or final_data.get("output") or "")
        err_txt = str(final_data.get("error_text") or final_data.get("error") or "")
        conv_id = str(final_data.get("conversation_id") or "")
        converted_att = _convert_peer_attachments(chosen_peer, final_data.get("attachments") or [])

        await _finalize_job(job_id, final_status, out_md, err_txt, conv_id, converted_att)
    except Exception as exc:
        logger.error("Direct peer execution failed for job #%s on %s: %s", job_id, chosen_peer, exc)
        await _finalize_job(job_id, "failed", "", f"Direct peer error ({chosen_peer}): {exc}", job["conversation_id"], [])
    finally:
        _active_peer_tasks.pop(job_id, None)
        _dispatch_tasks.pop(job_id, None)
        # Refresh usage only (shares daemon's in-flight lock; never re-runs `agy models`)
        await sync_peer_usage(chosen_peer, base_url, fresh=True)


def schedule_direct_dispatch(job_id: int) -> None:
    if not is_direct_peer_enabled():
        return
    if job_id in _dispatch_tasks:
        return
    task = asyncio.create_task(_run_direct_job(job_id))
    _dispatch_tasks[job_id] = task


async def cancel_direct_job(job_id: int) -> bool:
    entry = _active_peer_tasks.get(job_id)
    if not entry:
        return False
    base_url, peer_task_id = entry
    try:
        await _peer_request(
            base_url,
            "POST",
            f"/tasks/{urllib.parse.quote(peer_task_id, safe='')}/cancel",
            {},
            timeout=10.0,
        )
        return True
    except Exception as exc:
        logger.warning("Failed to cancel direct peer task for job #%s: %s", job_id, exc)
        return False


async def _dispatch_pending_queued_jobs() -> None:
    peers = parse_peer_nodes()
    if not peers:
        return
    async with get_db() as db:
        cur = await db.execute(
            "SELECT id, target_worker FROM agy_jobs WHERE status = 'queued' ORDER BY id ASC LIMIT 20"
        )
        rows = await cur.fetchall()
        await cur.close()
    for r in rows:
        jid = int(r["id"])
        tw = str(r["target_worker"] or "any").strip()
        if tw in ("", "any", "auto", "default") or tw in peers:
            schedule_direct_dispatch(jid)


async def _peer_sync_loop() -> None:
    global _last_usage_sync
    interval = max(5.0, float(settings.peer_sync_interval or 15.0))
    logger.info(
        "Direct peer integration active: peers=%s (health=%.1fs, usage=%.0fs, models=startup-once)",
        list(parse_peer_nodes().keys()),
        interval,
        USAGE_SYNC_INTERVAL_SEC,
    )
    while True:
        try:
            peers = parse_peer_nodes()
            now_m = time.monotonic()
            need_usage = (now_m - _last_usage_sync) >= USAGE_SYNC_INTERVAL_SEC

            async def _tick_peer(pid: str, url: str) -> None:
                if pid not in _initialized_peers:
                    # Initial startup sync once (loads models + initial usage)
                    await sync_single_peer(pid, url, fresh=False)
                else:
                    # Lightweight 15s heartbeat via GET /health (0 subprocesses!)
                    await heartbeat_single_peer(pid, url)
                    if need_usage:
                        await sync_peer_usage(pid, url, fresh=False)

            if peers:
                await asyncio.gather(*(_tick_peer(pid, url) for pid, url in peers.items()))
                if need_usage:
                    _last_usage_sync = now_m
            await _dispatch_pending_queued_jobs()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Direct peer sync loop error: %s", exc)
        await asyncio.sleep(interval)


def start_peer_sync() -> None:
    global _sync_task
    if not is_direct_peer_enabled():
        logger.info("Direct peer integration disabled (PEER_NODES or PEER_TOKEN not set).")
        return
    if _sync_task is None or _sync_task.done():
        _sync_task = asyncio.create_task(_peer_sync_loop())


async def cancel_all_active_peer_tasks() -> int:
    """Cancel every active peer task on agy-1/2/3 when global Kill Switch is triggered."""
    cancelled = 0
    for job_id, (base_url, peer_task_id) in list(_active_peer_tasks.items()):
        try:
            await _peer_request(
                base_url,
                "POST",
                f"/tasks/{urllib.parse.quote(peer_task_id, safe='')}/cancel",
                {},
                timeout=10.0,
            )
            cancelled += 1
        except Exception as exc:
            logger.debug("Peer cancel failed for job #%s (%s): %s", job_id, peer_task_id, exc)
    for t in list(_dispatch_tasks.values()):
        if not t.done():
            t.cancel()
    return cancelled


async def stop_peer_sync() -> None:
    global _sync_task
    if _sync_task and not _sync_task.done():
        _sync_task.cancel()
        try:
            await _sync_task
        except asyncio.CancelledError:
            pass
    _sync_task = None
    for t in list(_dispatch_tasks.values()):
        t.cancel()
    _dispatch_tasks.clear()
