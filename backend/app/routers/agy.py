from __future__ import annotations

from datetime import datetime, timedelta
import json
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field

from app.config import settings
from app.db import get_db
from app.events import broker
from app.peer_direct import cancel_direct_job, schedule_direct_dispatch
from app.routers.messages import ingest_message
from app.security import require_auth, require_worker_auth

router = APIRouter(prefix="/api/agy", tags=["agy"])


class AgyJobCreateRequest(BaseModel):
    prompt: str = Field(..., min_length=1, max_length=20000)
    target_worker: str = Field(default="any", max_length=64)
    conversation_id: str = Field(default="", max_length=120)
    model: str = Field(default="", max_length=100)
    attachments: list[dict[str, str]] = Field(default_factory=list, max_length=10)


class AgyJobBulkDeleteRequest(BaseModel):
    ids: list[int] = Field(default_factory=list, max_length=500)
    statuses: list[str] = Field(default_factory=list, max_length=10)
    worker: str | None = Field(default=None, max_length=64)


class WorkerClaimRequest(BaseModel):
    worker_id: str = Field(default="agy-1", min_length=1, max_length=64)
    display_name: str = Field(default="", max_length=80)
    workdir: str = Field(default="", max_length=255)
    description: str = Field(default="", max_length=200)
    model: str = Field(default="", max_length=100)
    available_models: list[str] = Field(default_factory=list, max_length=50)
    quota: list[dict[str, Any]] = Field(default_factory=list, max_length=20)


class WorkerUpdateRequest(BaseModel):
    model: str | None = Field(default=None, max_length=100)
    display_name: str | None = Field(default=None, max_length=80)
    description: str | None = Field(default=None, max_length=200)


class WorkerProgressRequest(BaseModel):
    output_markdown: str = Field(default="", max_length=500000)
    conversation_id: str | None = Field(default=None, max_length=120)


class WorkerCompleteRequest(BaseModel):
    status: str = Field(..., pattern="^(done|failed|cancelled)$")
    output_markdown: str = Field(default="", max_length=500000)
    error_text: str = Field(default="", max_length=20000)
    conversation_id: str = Field(default="", max_length=120)
    attachments: list[dict[str, str]] = Field(default_factory=list, max_length=20)


def _row_to_job(row: Any) -> dict:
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


@router.get("/jobs", dependencies=[Depends(require_auth)])
async def list_agy_jobs(
    worker: str | None = Query(default=None),
    limit: int = Query(default=40, ge=1, le=200),
) -> dict:
    async with get_db() as db:
        if worker and worker != "all":
            cur = await db.execute(
                """
                SELECT * FROM agy_jobs
                WHERE target_worker = ?
                ORDER BY id DESC
                LIMIT ?
                """,
                (worker.strip(), limit),
            )
        else:
            cur = await db.execute(
                """
                SELECT * FROM agy_jobs
                ORDER BY id DESC
                LIMIT ?
                """,
                (limit,),
            )
        rows = await cur.fetchall()
        await cur.close()

        w_cur = await db.execute(
            """
            SELECT
                w.worker_id,
                w.display_name,
                w.workdir,
                w.description,
                w.model,
                w.available_models_json,
                w.last_seen_at,
                (
                    SELECT COUNT(*) FROM agy_jobs j
                    WHERE j.target_worker = w.worker_id AND j.status IN ('queued', 'running')
                ) AS active_jobs
            FROM agy_workers w
            ORDER BY w.worker_id ASC
            """
        )
        worker_rows = await w_cur.fetchall()
        await w_cur.close()

    def _parse_models(raw: Any) -> list[str]:
        try:
            parsed = json.loads(str(raw or "[]"))
            if isinstance(parsed, list):
                return [str(m).strip() for m in parsed if str(m).strip()]
        except json.JSONDecodeError:
            pass
        return []

    workers = [
        {
            "worker_id": str(w["worker_id"]),
            "display_name": str(w["display_name"]),
            "workdir": str(w["workdir"]),
            "description": str(w["description"]),
            "model": str(w["model"] or ""),
            "available_models": _parse_models(w["available_models_json"]) if "available_models_json" in w.keys() else [],
            "last_seen_at": str(w["last_seen_at"]),
            "active_jobs": int(w["active_jobs"] or 0),
        }
        for w in worker_rows
    ]

    latest_seen = max((w["last_seen_at"] for w in workers), default=None)

    return {
        "worker_last_seen": latest_seen,
        "workers": workers,
        "items": [_row_to_job(r) for r in rows],
    }


@router.post("/jobs", status_code=status.HTTP_201_CREATED, dependencies=[Depends(require_auth)])
async def create_agy_job(payload: AgyJobCreateRequest) -> dict:
    now_iso = settings.now_iso()
    target = payload.target_worker.strip() or "any"
    attachments_json = json.dumps(payload.attachments, ensure_ascii=False)
    async with get_db() as db:
        cur = await db.execute(
            """
            INSERT INTO agy_jobs (target_worker, conversation_id, model, prompt, status, attachments_json, created_at)
            VALUES (?, ?, ?, ?, 'queued', ?, ?)
            """,
            (
                target,
                payload.conversation_id.strip(),
                payload.model.strip(),
                payload.prompt.strip(),
                attachments_json,
                now_iso,
            ),
        )
        job_id = int(cur.lastrowid)
        await db.commit()

        row_cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        job = _row_to_job(await row_cur.fetchone())
        await row_cur.close()

    await broker.publish("agy.job.created", job)
    schedule_direct_dispatch(job_id)
    return job


@router.post("/jobs/{job_id}/cancel", dependencies=[Depends(require_auth)])
async def cancel_agy_job(job_id: int) -> dict:
    async with get_db() as db:
        cur = await db.execute("SELECT status FROM agy_jobs WHERE id = ?", (job_id,))
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="작업을 찾을 수 없습니다.")

        current = str(row["status"])
        if current == "queued":
            await db.execute(
                "UPDATE agy_jobs SET status = 'cancelled', finished_at = ? WHERE id = ?",
                (settings.now_iso(), job_id),
            )
        elif current == "running":
            await db.execute("UPDATE agy_jobs SET status = 'cancelling' WHERE id = ?", (job_id,))
        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="이미 완료되었거나 취소된 작업입니다.",
            )
        await db.commit()

        row_cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        job = _row_to_job(await row_cur.fetchone())
        await row_cur.close()

    await broker.publish("agy.job.updated", job)
    if current == "running":
        await cancel_direct_job(job_id)
    return job


ALLOWED_JOB_STATUSES = {"queued", "running", "cancelling", "done", "failed", "cancelled"}


@router.post("/jobs/bulk-delete", dependencies=[Depends(require_auth)])
async def bulk_delete_agy_jobs(payload: AgyJobBulkDeleteRequest) -> dict:
    unique_ids = list(dict.fromkeys(i for i in payload.ids if i > 0))
    valid_statuses = [s for s in dict.fromkeys(payload.statuses) if s in ALLOWED_JOB_STATUSES]

    if not unique_ids and not valid_statuses:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="삭제할 작업 ID 또는 상태를 지정해 주세요.",
        )

    where_parts: list[str] = []
    params: list[Any] = []
    if unique_ids:
        placeholders = ",".join("?" for _ in unique_ids)
        where_parts.append(f"id IN ({placeholders})")
        params.extend(unique_ids)
    if valid_statuses:
        placeholders = ",".join("?" for _ in valid_statuses)
        where_parts.append(f"status IN ({placeholders})")
        params.extend(valid_statuses)
    if payload.worker and payload.worker != "all":
        where_parts.append("target_worker = ?")
        params.append(payload.worker.strip())

    where_sql = " AND ".join(where_parts)
    async with get_db() as db:
        cur = await db.execute(f"DELETE FROM agy_jobs WHERE {where_sql}", params)
        deleted_count = cur.rowcount
        await db.commit()

    await broker.publish("agy.job.deleted", {"count": deleted_count})
    return {"deleted": deleted_count}


@router.delete("/jobs/{job_id}", dependencies=[Depends(require_auth)])
async def delete_agy_job(job_id: int) -> dict:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM agy_jobs WHERE id = ?", (job_id,))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="작업을 찾을 수 없습니다.")
    await broker.publish("agy.job.deleted", {"id": job_id})
    return {"deleted": True, "id": job_id}


@router.patch("/workers/{worker_id}", dependencies=[Depends(require_auth)])
async def update_agy_worker(worker_id: str, payload: WorkerUpdateRequest) -> dict:
    clean_id = worker_id.strip()
    async with get_db() as db:
        cur = await db.execute(
            "SELECT worker_id, display_name, workdir, description, model, last_seen_at FROM agy_workers WHERE worker_id = ?",
            (clean_id,),
        )
        row = await cur.fetchone()
        await cur.close()
        if not row:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="워커를 찾을 수 없습니다.")

        new_model = payload.model.strip() if payload.model is not None else str(row["model"] or "")
        new_name = (
            payload.display_name.strip() or str(row["display_name"])
            if payload.display_name is not None
            else str(row["display_name"])
        )
        new_desc = (
            payload.description.strip()
            if payload.description is not None
            else str(row["description"])
        )
        await db.execute(
            """
            UPDATE agy_workers
            SET model = ?, display_name = ?, description = ?
            WHERE worker_id = ?
            """,
            (new_model, new_name, new_desc, clean_id),
        )
        await db.commit()

    await broker.publish("agy.job.updated", {"worker_updated": clean_id, "model": new_model})
    return {
        "worker_id": clean_id,
        "display_name": new_name,
        "workdir": str(row["workdir"]),
        "description": new_desc,
        "model": new_model,
        "last_seen_at": str(row["last_seen_at"]),
    }


@router.delete("/workers/{worker_id}", dependencies=[Depends(require_auth)])
async def delete_agy_worker(worker_id: str) -> dict:
    async with get_db() as db:
        cur = await db.execute("DELETE FROM agy_workers WHERE worker_id = ?", (worker_id.strip(),))
        await db.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="워커를 찾을 수 없습니다.")
    await broker.publish("agy.job.updated", {"worker_deleted": worker_id})
    return {"deleted": True, "worker_id": worker_id}


def _classify_model_group(model_id: str) -> str:
    low = (model_id or "").strip().lower()
    if any(tok in low for tok in ("claude", "gpt", "sonnet", "opus", "haiku", "o1", "o3", "o4")):
        return "Claude·GPT"
    return "Gemini"


def _parse_iso_dt(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        return datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None


def _parse_cli_quota_json(raw_json: Any) -> list[dict[str, Any]]:
    cli_buckets: list[dict[str, Any]] = []
    try:
        parsed = json.loads(str(raw_json or "[]"))
        if isinstance(parsed, list):
            for item in parsed:
                if isinstance(item, dict) and item.get("group") and item.get("window"):
                    cli_buckets.append(
                        {
                            "group": str(item["group"])[:40],
                            "window": str(item["window"])[:20],
                            "remaining_pct": max(0.0, min(100.0, float(item.get("remaining_pct", 100.0)))),
                            "used_count": int(item.get("used_count", 0) or 0),
                            "reset_at": str(item["reset_at"]) if item.get("reset_at") else None,
                        }
                    )
    except (json.JSONDecodeError, ValueError, TypeError):
        return []
    return cli_buckets


def _compute_job_buckets(
    job_rows: list[Any],
    default_worker_model: str,
    now: datetime,
) -> list[dict[str, Any]]:
    cutoff_7d = now - timedelta(days=7)
    cutoff_5h = now - timedelta(hours=5)
    specs = [
        ("Gemini", "5시간", cutoff_5h, timedelta(hours=5), 30),
        ("Gemini", "주간", cutoff_7d, timedelta(days=7), 200),
        ("Claude·GPT", "5시간", cutoff_5h, timedelta(hours=5), 20),
        ("Claude·GPT", "주간", cutoff_7d, timedelta(days=7), 100),
    ]

    parsed_jobs: list[tuple[str, datetime]] = []
    for r in job_rows:
        dt = _parse_iso_dt(str(r["created_at"] or ""))
        if not dt:
            continue
        if dt.tzinfo is None and now.tzinfo is not None:
            dt = dt.replace(tzinfo=now.tzinfo)
        if dt < cutoff_7d:
            continue
        m = str(r["model"] or "") or default_worker_model
        parsed_jobs.append((_classify_model_group(m), dt))

    buckets: list[dict[str, Any]] = []
    for group_name, window_label, cutoff, delta, soft_cap in specs:
        matching = [dt for grp, dt in parsed_jobs if grp == group_name and dt >= cutoff]
        used_count = len(matching)
        if used_count == 0:
            remaining_pct = 100.0
            reset_at = None
        else:
            oldest = min(matching)
            reset_at = (oldest + delta).isoformat(timespec="seconds")
            remaining_pct = round(max(0.0, min(100.0, (1.0 - used_count / soft_cap) * 100.0)), 2)
        buckets.append(
            {
                "group": group_name,
                "window": window_label,
                "remaining_pct": remaining_pct,
                "used_count": used_count,
                "reset_at": reset_at,
            }
        )
    return buckets


@router.get("/workers/usage", dependencies=[Depends(require_auth)])
async def list_workers_usage() -> dict:
    now = settings.now()
    async with get_db() as db:
        w_cur = await db.execute(
            """
            SELECT worker_id, display_name, workdir, description, model, quota_json, last_seen_at
            FROM agy_workers
            ORDER BY worker_id ASC
            """
        )
        worker_rows = await w_cur.fetchall()
        await w_cur.close()

        j_cur = await db.execute(
            """
            SELECT target_worker, model, created_at FROM agy_jobs
            WHERE status != 'cancelled'
            ORDER BY id DESC
            LIMIT 1500
            """
        )
        all_job_rows = await j_cur.fetchall()
        await j_cur.close()

    jobs_by_worker: dict[str, list[Any]] = {}
    for r in all_job_rows:
        tw = str(r["target_worker"] or "")
        jobs_by_worker.setdefault(tw, []).append(r)

    items: list[dict[str, Any]] = []
    for w in worker_rows:
        wid = str(w["worker_id"])
        last_seen = str(w["last_seen_at"] or "")
        last_seen_dt = _parse_iso_dt(last_seen)
        if last_seen_dt and last_seen_dt.tzinfo is None and now.tzinfo is not None:
            last_seen_dt = last_seen_dt.replace(tzinfo=now.tzinfo)
        online = bool(last_seen_dt and (now - last_seen_dt).total_seconds() < 25)

        cli_buckets = _parse_cli_quota_json(w["quota_json"]) if "quota_json" in w.keys() else []
        if cli_buckets:
            source = "cli"
            buckets = cli_buckets
            updated_at = last_seen or settings.now_iso()
        else:
            source = "jobs"
            buckets = _compute_job_buckets(
                jobs_by_worker.get(wid, []),
                str(w["model"] or ""),
                now,
            )
            updated_at = settings.now_iso()

        items.append(
            {
                "worker_id": wid,
                "display_name": str(w["display_name"] or wid),
                "model": str(w["model"] or ""),
                "online": online,
                "last_seen_at": last_seen,
                "source": source,
                "updated_at": updated_at,
                "buckets": buckets,
            }
        )

    return {"items": items}


@router.get("/workers/{worker_id}/usage", dependencies=[Depends(require_auth)])
async def get_worker_usage(worker_id: str) -> dict:
    clean_id = worker_id.strip()
    now = settings.now()

    async with get_db() as db:
        w_cur = await db.execute(
            "SELECT worker_id, display_name, model, quota_json, last_seen_at FROM agy_workers WHERE worker_id = ?",
            (clean_id,),
        )
        w_row = await w_cur.fetchone()
        await w_cur.close()

        cli_buckets = (
            _parse_cli_quota_json(w_row["quota_json"])
            if w_row and "quota_json" in w_row.keys()
            else []
        )

        if cli_buckets:
            return {
                "worker_id": clean_id,
                "source": "cli",
                "updated_at": str(w_row["last_seen_at"]) if w_row else settings.now_iso(),
                "buckets": cli_buckets,
            }

        if clean_id in ("", "any", "all"):
            j_cur = await db.execute(
                """
                SELECT model, created_at FROM agy_jobs
                WHERE status != 'cancelled'
                ORDER BY id DESC
                LIMIT 1000
                """
            )
        else:
            j_cur = await db.execute(
                """
                SELECT model, created_at FROM agy_jobs
                WHERE target_worker = ? AND status != 'cancelled'
                ORDER BY id DESC
                LIMIT 1000
                """,
                (clean_id,),
            )
        job_rows = await j_cur.fetchall()
        await j_cur.close()

    default_worker_model = str(w_row["model"] or "") if w_row else ""
    buckets = _compute_job_buckets(job_rows, default_worker_model, now)

    return {
        "worker_id": clean_id,
        "source": "jobs",
        "updated_at": settings.now_iso(),
        "buckets": buckets,
    }


# ---- Local Agy Bridge Worker Endpoints ----

@router.post("/worker/claim")
async def worker_claim_job(
    payload: WorkerClaimRequest | None = Body(default=None),
    _worker: dict = Depends(require_worker_auth),
) -> dict:
    now_iso = settings.now_iso()
    req = payload or WorkerClaimRequest()
    worker_id = req.worker_id.strip() or "agy-1"
    display_name = req.display_name.strip() or worker_id

    clean_available_models = list(
        dict.fromkeys(m.strip()[:100] for m in req.available_models if m and m.strip())
    )[:50]
    available_models_json = json.dumps(clean_available_models, ensure_ascii=False)

    clean_quota: list[dict[str, Any]] = []
    for item in req.quota[:20]:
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
                description = excluded.description,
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
            (
                worker_id,
                display_name,
                req.workdir.strip(),
                req.description.strip(),
                req.model.strip(),
                available_models_json,
                quota_json,
                now_iso,
            ),
        )

        w_cur = await db.execute("SELECT model FROM agy_workers WHERE worker_id = ?", (worker_id,))
        w_row = await w_cur.fetchone()
        await w_cur.close()
        worker_model = str(w_row["model"] or "") if w_row else req.model.strip()

        # Prefer jobs explicitly targeted at this worker first, then 'any'/'default'
        cur = await db.execute(
            """
            SELECT * FROM agy_jobs
            WHERE status = 'queued'
              AND (target_worker = ? OR target_worker IN ('any', 'default', ''))
            ORDER BY CASE WHEN target_worker = ? THEN 0 ELSE 1 END, id ASC
            LIMIT 1
            """,
            (worker_id, worker_id),
        )
        row = await cur.fetchone()
        await cur.close()
        if not row:
            await db.commit()
            return {"job": None}

        job_id = int(row["id"])
        effective_model = (str(row["model"] or "") if "model" in row.keys() else "") or worker_model
        upd_cur = await db.execute(
            """
            UPDATE agy_jobs
            SET status = 'running', target_worker = ?, model = ?, started_at = ?
            WHERE id = ? AND status = 'queued'
            """,
            (worker_id, effective_model, now_iso, job_id),
        )
        await db.commit()
        if upd_cur.rowcount == 0:
            return {"job": None}

        updated_cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        job = _row_to_job(await updated_cur.fetchone())
        await updated_cur.close()

    await broker.publish("agy.job.updated", job)
    return {"job": job}


@router.get("/worker/jobs/{job_id}/status")
async def worker_job_status(job_id: int, _worker: dict = Depends(require_worker_auth)) -> dict:
    async with get_db() as db:
        cur = await db.execute("SELECT status FROM agy_jobs WHERE id = ?", (job_id,))
        row = await cur.fetchone()
        await cur.close()
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")
    return {"id": job_id, "status": str(row["status"])}


@router.post("/worker/jobs/{job_id}/progress")
async def worker_job_progress(
    job_id: int,
    payload: WorkerProgressRequest,
    _worker: dict = Depends(require_worker_auth),
) -> dict:
    async with get_db() as db:
        if payload.conversation_id:
            await db.execute(
                "UPDATE agy_jobs SET output_markdown = ?, conversation_id = ? WHERE id = ?",
                (payload.output_markdown, payload.conversation_id.strip(), job_id),
            )
        else:
            await db.execute(
                "UPDATE agy_jobs SET output_markdown = ? WHERE id = ?",
                (payload.output_markdown, job_id),
            )
        await db.commit()
        row_cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        row = await row_cur.fetchone()
        await row_cur.close()

    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")

    job = _row_to_job(row)
    await broker.publish("agy.job.updated", job)
    return {"ok": True}


@router.post("/worker/jobs/{job_id}/complete")
async def worker_job_complete(
    job_id: int,
    payload: WorkerCompleteRequest,
    _worker: dict = Depends(require_worker_auth),
) -> dict:
    now_iso = settings.now_iso()
    async with get_db() as db:
        cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        existing = await cur.fetchone()
        await cur.close()
        if not existing:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")

        conv_id = payload.conversation_id.strip() or str(existing["conversation_id"] or "")
        try:
            existing_att = json.loads(str(existing["attachments_json"] or "[]"))
        except json.JSONDecodeError:
            existing_att = []
        merged_att = existing_att + list(payload.attachments)
        merged_att_json = json.dumps(merged_att, ensure_ascii=False)

        await db.execute(
            """
            UPDATE agy_jobs
            SET status = ?, output_markdown = ?, error_text = ?, conversation_id = ?,
                attachments_json = ?, finished_at = ?
            WHERE id = ?
            """,
            (
                payload.status,
                payload.output_markdown,
                payload.error_text,
                conv_id,
                merged_att_json,
                now_iso,
                job_id,
            ),
        )
        await db.commit()

        row_cur = await db.execute("SELECT * FROM agy_jobs WHERE id = ?", (job_id,))
        job = _row_to_job(await row_cur.fetchone())
        await row_cur.close()

    await broker.publish("agy.job.updated", job)

    worker_tag = job["target_worker"] or "agy"
    prompt_preview = job["prompt"].splitlines()[0][:65]
    if payload.status == "done":
        title = f"[{worker_tag}] 완료: {prompt_preview}"
        body = payload.output_markdown or "(응답 내용 없음)"
        priority = "normal"
    elif payload.status == "failed":
        title = f"[{worker_tag}] 실패: {prompt_preview}"
        body = f"**오류:**\n```\n{payload.error_text or '알 수 없는 오류'}\n```\n\n{payload.output_markdown}"
        priority = "high"
    else:
        title = f"[{worker_tag}] 취소됨: {prompt_preview}"
        body = payload.output_markdown or "사용자에 의해 작업이 취소되었습니다."
        priority = "low"

    tags = ["agy", worker_tag, payload.status]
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
        attachments=payload.attachments,
        source=f"agy:{worker_tag}",
        notify=(payload.status != "cancelled"),
    )

    return {"ok": True, "job": job}
