from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from typing import Any

import aiosqlite

from app.config import settings
from app.events import broker

try:
    import asyncpg  # type: ignore
except ImportError:  # pragma: no cover
    asyncpg = None

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 7-Table Full-Spec Queue Schema (SQLite & PostgreSQL)
# ---------------------------------------------------------------------------

SQLITE_QUEUE_SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS agents (
    id                TEXT PRIMARY KEY,
    display_name      TEXT NOT NULL,
    channel_type      TEXT NOT NULL DEFAULT 'api',
    role_tags         TEXT NOT NULL DEFAULT '[]',
    capabilities      TEXT NOT NULL DEFAULT '[]',
    cost_tier         TEXT NOT NULL DEFAULT 'oauth_free',
    max_concurrency   INTEGER NOT NULL DEFAULT 1,
    active_count      INTEGER NOT NULL DEFAULT 0,
    enabled           INTEGER NOT NULL DEFAULT 1,
    last_heartbeat_at TEXT,
    meta_json         TEXT NOT NULL DEFAULT '{}',
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_orders (
    id                          TEXT PRIMARY KEY,
    idempotency_key             TEXT UNIQUE,
    parent_run_id               TEXT,
    title                       TEXT NOT NULL,
    prompt                      TEXT NOT NULL,
    role_tag                    TEXT NOT NULL DEFAULT 'general',
    required_capabilities_json  TEXT NOT NULL DEFAULT '[]',
    cost_tier                   TEXT NOT NULL DEFAULT 'oauth_free',
    priority                    INTEGER NOT NULL DEFAULT 5,
    depends_on_json             TEXT NOT NULL DEFAULT '[]',
    input_files_json            TEXT NOT NULL DEFAULT '[]',
    expected_output             TEXT NOT NULL DEFAULT 'markdown_report',
    acceptance_criteria         TEXT NOT NULL DEFAULT '',
    require_approval            INTEGER NOT NULL DEFAULT 0,
    status                      TEXT NOT NULL DEFAULT 'pending',
    claimed_by                  TEXT NOT NULL DEFAULT '',
    lease_token                 TEXT NOT NULL DEFAULT '',
    lease_until                 TEXT,
    retry_count                 INTEGER NOT NULL DEFAULT 0,
    max_retries                 INTEGER NOT NULL DEFAULT 3,
    result_markdown             TEXT NOT NULL DEFAULT '',
    output_file_path            TEXT NOT NULL DEFAULT '',
    quality_report_json         TEXT NOT NULL DEFAULT '{}',
    last_error                  TEXT NOT NULL DEFAULT '',
    created_at                  TEXT NOT NULL,
    updated_at                  TEXT NOT NULL,
    completed_at                TEXT
);

CREATE INDEX IF NOT EXISTS idx_wo_claim  ON work_orders(status, cost_tier, role_tag, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_wo_lease  ON work_orders(status, lease_until);
CREATE INDEX IF NOT EXISTS idx_wo_parent ON work_orders(parent_run_id);

CREATE TABLE IF NOT EXISTS work_order_deps (
    order_id      TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    depends_on_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    pass_output   INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (order_id, depends_on_id),
    CHECK (order_id <> depends_on_id)
);

CREATE INDEX IF NOT EXISTS idx_deps_upstream ON work_order_deps(depends_on_id);

CREATE TABLE IF NOT EXISTS work_order_attempts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id        TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    attempt_no      INTEGER NOT NULL,
    agent_id        TEXT NOT NULL,
    cost_tier       TEXT NOT NULL,
    lease_token     TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'running',
    output_markdown TEXT NOT NULL DEFAULT '',
    quality_passed  INTEGER,
    quality_reasons TEXT NOT NULL DEFAULT '[]',
    error_message   TEXT NOT NULL DEFAULT '',
    tokens_used     INTEGER NOT NULL DEFAULT 0,
    cost_usd        REAL NOT NULL DEFAULT 0.0,
    started_at      TEXT NOT NULL,
    finished_at     TEXT,
    UNIQUE (order_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS work_order_artifacts (
    id             TEXT PRIMARY KEY,
    order_id       TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    direction      TEXT NOT NULL DEFAULT 'output',
    file_path      TEXT NOT NULL,
    mime_type      TEXT NOT NULL DEFAULT 'text/markdown',
    extracted_text TEXT NOT NULL DEFAULT '',
    source_channel TEXT NOT NULL DEFAULT 'api',
    created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_art_order ON work_order_artifacts(order_id, direction);

CREATE TABLE IF NOT EXISTS channel_deliveries (
    id                  TEXT PRIMARY KEY,
    order_id            TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    channel_type        TEXT NOT NULL,
    external_ref        TEXT,
    callback_token_hash TEXT,
    direction           TEXT NOT NULL DEFAULT 'outbound',
    delivery_status     TEXT NOT NULL DEFAULT 'sent',
    raw_payload         TEXT NOT NULL DEFAULT '',
    expires_at          TEXT,
    created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deliv_ext   ON channel_deliveries(channel_type, external_ref);
CREATE INDEX IF NOT EXISTS idx_deliv_token ON channel_deliveries(callback_token_hash);

CREATE TABLE IF NOT EXISTS work_order_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id     TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    event_type   TEXT NOT NULL,
    actor        TEXT NOT NULL DEFAULT 'system',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_order ON work_order_events(order_id, id DESC);
"""

POSTGRES_QUEUE_SCHEMA = """
CREATE TABLE IF NOT EXISTS agents (
    id                TEXT PRIMARY KEY,
    display_name      TEXT NOT NULL,
    channel_type      TEXT NOT NULL DEFAULT 'api',
    role_tags         TEXT NOT NULL DEFAULT '[]',
    capabilities      TEXT NOT NULL DEFAULT '[]',
    cost_tier         TEXT NOT NULL DEFAULT 'oauth_free',
    max_concurrency   INTEGER NOT NULL DEFAULT 1,
    active_count      INTEGER NOT NULL DEFAULT 0,
    enabled           INTEGER NOT NULL DEFAULT 1,
    last_heartbeat_at TEXT,
    meta_json         TEXT NOT NULL DEFAULT '{}',
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_orders (
    id                          TEXT PRIMARY KEY,
    idempotency_key             TEXT UNIQUE,
    parent_run_id               TEXT,
    title                       TEXT NOT NULL,
    prompt                      TEXT NOT NULL,
    role_tag                    TEXT NOT NULL DEFAULT 'general',
    required_capabilities_json  TEXT NOT NULL DEFAULT '[]',
    cost_tier                   TEXT NOT NULL DEFAULT 'oauth_free',
    priority                    INTEGER NOT NULL DEFAULT 5,
    depends_on_json             TEXT NOT NULL DEFAULT '[]',
    input_files_json            TEXT NOT NULL DEFAULT '[]',
    expected_output             TEXT NOT NULL DEFAULT 'markdown_report',
    acceptance_criteria         TEXT NOT NULL DEFAULT '',
    require_approval            INTEGER NOT NULL DEFAULT 0,
    status                      TEXT NOT NULL DEFAULT 'pending',
    claimed_by                  TEXT NOT NULL DEFAULT '',
    lease_token                 TEXT NOT NULL DEFAULT '',
    lease_until                 TEXT,
    retry_count                 INTEGER NOT NULL DEFAULT 0,
    max_retries                 INTEGER NOT NULL DEFAULT 3,
    result_markdown             TEXT NOT NULL DEFAULT '',
    output_file_path            TEXT NOT NULL DEFAULT '',
    quality_report_json         TEXT NOT NULL DEFAULT '{}',
    last_error                  TEXT NOT NULL DEFAULT '',
    created_at                  TEXT NOT NULL,
    updated_at                  TEXT NOT NULL,
    completed_at                TEXT
);

CREATE INDEX IF NOT EXISTS idx_wo_claim  ON work_orders(status, cost_tier, role_tag, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_wo_lease  ON work_orders(status, lease_until);
CREATE INDEX IF NOT EXISTS idx_wo_parent ON work_orders(parent_run_id);

CREATE TABLE IF NOT EXISTS work_order_deps (
    order_id      TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    depends_on_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    pass_output   INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (order_id, depends_on_id),
    CHECK (order_id <> depends_on_id)
);

CREATE INDEX IF NOT EXISTS idx_deps_upstream ON work_order_deps(depends_on_id);

CREATE TABLE IF NOT EXISTS work_order_attempts (
    id              BIGSERIAL PRIMARY KEY,
    order_id        TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    attempt_no      INTEGER NOT NULL,
    agent_id        TEXT NOT NULL,
    cost_tier       TEXT NOT NULL,
    lease_token     TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'running',
    output_markdown TEXT NOT NULL DEFAULT '',
    quality_passed  INTEGER,
    quality_reasons TEXT NOT NULL DEFAULT '[]',
    error_message   TEXT NOT NULL DEFAULT '',
    tokens_used     INTEGER NOT NULL DEFAULT 0,
    cost_usd        DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    started_at      TEXT NOT NULL,
    finished_at     TEXT,
    UNIQUE (order_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS work_order_artifacts (
    id             TEXT PRIMARY KEY,
    order_id       TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    direction      TEXT NOT NULL DEFAULT 'output',
    file_path      TEXT NOT NULL,
    mime_type      TEXT NOT NULL DEFAULT 'text/markdown',
    extracted_text TEXT NOT NULL DEFAULT '',
    source_channel TEXT NOT NULL DEFAULT 'api',
    created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_art_order ON work_order_artifacts(order_id, direction);

CREATE TABLE IF NOT EXISTS channel_deliveries (
    id                  TEXT PRIMARY KEY,
    order_id            TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    channel_type        TEXT NOT NULL,
    external_ref        TEXT,
    callback_token_hash TEXT,
    direction           TEXT NOT NULL DEFAULT 'outbound',
    delivery_status     TEXT NOT NULL DEFAULT 'sent',
    raw_payload         TEXT NOT NULL DEFAULT '',
    expires_at          TEXT,
    created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deliv_ext   ON channel_deliveries(channel_type, external_ref);
CREATE INDEX IF NOT EXISTS idx_deliv_token ON channel_deliveries(callback_token_hash);

CREATE TABLE IF NOT EXISTS work_order_events (
    id           BIGSERIAL PRIMARY KEY,
    order_id     TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
    event_type   TEXT NOT NULL,
    actor        TEXT NOT NULL DEFAULT 'system',
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_order ON work_order_events(order_id, id DESC);

-- Auto-timestamp + completed_at when external agents directly UPDATE work_orders
CREATE OR REPLACE FUNCTION fn_work_orders_before_update() RETURNS TRIGGER AS $$
DECLARE
    now_txt TEXT := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
BEGIN
    IF NEW.updated_at IS NULL OR NEW.updated_at = OLD.updated_at THEN
        NEW.updated_at := now_txt;
    END IF;
    IF NEW.status = 'completed' AND (OLD.status IS DISTINCT FROM 'completed') THEN
        IF NEW.completed_at IS NULL OR NEW.completed_at = '' THEN
            NEW.completed_at := now_txt;
        END IF;
        NEW.lease_until := NULL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_work_orders_before_update ON work_orders;
CREATE TRIGGER trg_work_orders_before_update
    BEFORE UPDATE ON work_orders
    FOR EACH ROW EXECUTE FUNCTION fn_work_orders_before_update();

-- Auto-unlock DAG dependents + NOTIFY queue_events for real-time SSE push
CREATE OR REPLACE FUNCTION fn_work_orders_after_write() RETURNS TRIGGER AS $$
DECLARE
    dep_rec RECORD;
    pending_cnt INTEGER;
    now_txt TEXT := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.status = 'completed' AND (OLD.status IS DISTINCT FROM 'completed') THEN
        FOR dep_rec IN
            SELECT d.order_id, d.pass_output
            FROM work_order_deps d
            JOIN work_orders child ON child.id = d.order_id
            WHERE d.depends_on_id = NEW.id AND child.status = 'blocked'
        LOOP
            SELECT COUNT(*) INTO pending_cnt
            FROM work_order_deps d2
            JOIN work_orders parent ON parent.id = d2.depends_on_id
            WHERE d2.order_id = dep_rec.order_id AND parent.status <> 'completed';

            IF pending_cnt = 0 THEN
                UPDATE work_orders
                SET status = 'pending',
                    input_files_json = CASE
                        WHEN dep_rec.pass_output = 1
                             AND NEW.output_file_path IS NOT NULL
                             AND NEW.output_file_path <> ''
                             AND NOT (COALESCE(NULLIF(input_files_json, ''), '[]')::jsonb ? NEW.output_file_path)
                        THEN (COALESCE(NULLIF(input_files_json, ''), '[]')::jsonb || to_jsonb(NEW.output_file_path))::text
                        ELSE input_files_json
                    END,
                    updated_at = now_txt
                WHERE id = dep_rec.order_id AND status = 'blocked';
            END IF;
        END LOOP;
    END IF;

    PERFORM pg_notify(
        'queue_events',
        json_build_object(
            'op', TG_OP,
            'id', NEW.id,
            'status', NEW.status,
            'claimed_by', NEW.claimed_by
        )::text
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_work_orders_after_write ON work_orders;
CREATE TRIGGER trg_work_orders_after_write
    AFTER INSERT OR UPDATE ON work_orders
    FOR EACH ROW EXECUTE FUNCTION fn_work_orders_after_write();

-- Convenience SQL functions for external agents connecting directly to PostgreSQL
CREATE OR REPLACE FUNCTION claim_next_work_order(
    p_agent_id TEXT,
    p_role_tag TEXT DEFAULT NULL,
    p_max_tier TEXT DEFAULT 'premium',
    p_lease_seconds INTEGER DEFAULT 600
) RETURNS SETOF work_orders AS $$
DECLARE
    v_max_rank INTEGER := CASE p_max_tier WHEN 'oauth_free' THEN 0 WHEN 'standard' THEN 1 ELSE 2 END;
    v_now_txt TEXT := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
    v_lease_txt TEXT := to_char((CURRENT_TIMESTAMP + make_interval(secs => p_lease_seconds)) AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
    v_token TEXT := 'lt_' || substr(md5(random()::text || clock_timestamp()::text), 1, 16);
    v_id TEXT;
BEGIN
    SELECT id INTO v_id
    FROM work_orders
    WHERE status = 'pending'
      AND (CASE cost_tier WHEN 'oauth_free' THEN 0 WHEN 'standard' THEN 1 ELSE 2 END) <= v_max_rank
      AND (p_role_tag IS NULL OR p_role_tag = '' OR role_tag = p_role_tag OR role_tag = 'general')
    ORDER BY priority DESC, created_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1;

    IF v_id IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    UPDATE work_orders
    SET status = 'working',
        claimed_by = p_agent_id,
        lease_token = v_token,
        lease_until = v_lease_txt,
        updated_at = v_now_txt
    WHERE id = v_id
    RETURNING *;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION submit_work_order_answer(
    p_order_id TEXT,
    p_agent_id TEXT,
    p_answer TEXT,
    p_output_file TEXT DEFAULT ''
) RETURNS SETOF work_orders AS $$
DECLARE
    v_now_txt TEXT := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD"T"HH24:MI:SS"+09:00"');
BEGIN
    RETURN QUERY
    UPDATE work_orders
    SET status = 'completed',
        claimed_by = COALESCE(NULLIF(p_agent_id, ''), claimed_by),
        result_markdown = p_answer,
        output_file_path = COALESCE(p_output_file, ''),
        lease_until = NULL,
        updated_at = v_now_txt,
        completed_at = v_now_txt
    WHERE id = p_order_id
    RETURNING *;
END;
$$ LANGUAGE plpgsql;
"""


def _q_to_pg(sql: str) -> str:
    """Convert SQLite '?' placeholders to PostgreSQL '$1, $2, ...'."""
    out: list[str] = []
    idx = 1
    for ch in sql:
        if ch == "?":
            out.append(f"${idx}")
            idx += 1
        else:
            out.append(ch)
    return "".join(out)


class QueueDB:
    """Dedicated Work-Order Queue DB (PostgreSQL primary, separate SQLite queue.db fallback)."""

    def __init__(self) -> None:
        self._pg_pool: Any = None
        self._sqlite_path: Path = settings.resolved_queue_sqlite_path
        self._listener_task: asyncio.Task[Any] | None = None
        self._listener_conn: Any = None
        self._backend: str = "sqlite"
        self._on_pg_notify: Any = None

    def set_on_pg_notify(self, callback: Any) -> None:
        self._on_pg_notify = callback

    @property
    def is_postgres(self) -> bool:
        return self._backend == "postgresql" and self._pg_pool is not None

    @property
    def backend_name(self) -> str:
        return self._backend

    async def init(self) -> None:
        dsn = (settings.queue_database_url or "").strip()
        if dsn:
            if asyncpg is None:
                logger.warning("QUEUE_DATABASE_URL is set but asyncpg is not installed; falling back to SQLite queue.db")
            else:
                try:
                    self._pg_pool = await asyncpg.create_pool(dsn=dsn, min_size=1, max_size=8, timeout=10.0)
                    async with self._pg_pool.acquire() as conn:
                        await conn.execute(POSTGRES_QUEUE_SCHEMA)
                    self._backend = "postgresql"
                    logger.info("Dedicated Queue DB connected: PostgreSQL")
                    self._start_pg_listener(dsn)
                    return
                except Exception as exc:
                    logger.warning("Failed to connect to PostgreSQL Queue DB (%s); falling back to SQLite queue.db", exc)
                    self._pg_pool = None

        self._sqlite_path = settings.resolved_queue_sqlite_path
        self._sqlite_path.parent.mkdir(parents=True, exist_ok=True)
        async with aiosqlite.connect(self._sqlite_path) as db:
            await db.executescript(SQLITE_QUEUE_SCHEMA)
            await db.commit()
        self._backend = "sqlite"
        logger.info("Dedicated Queue DB initialized: SQLite (%s)", self._sqlite_path)

    def _start_pg_listener(self, dsn: str) -> None:
        if self._listener_task and not self._listener_task.done():
            return
        self._listener_task = asyncio.create_task(self._pg_listen_loop(dsn), name="queue-pg-listener")

    async def _pg_listen_loop(self, dsn: str) -> None:
        while True:
            conn = None
            try:
                conn = await asyncpg.connect(dsn=dsn)
                self._listener_conn = conn

                def _on_notify(_conn: Any, _pid: int, _channel: str, payload: str) -> None:
                    try:
                        data = json.loads(payload)
                    except Exception:
                        data = {"raw": payload}
                    asyncio.create_task(broker.publish("queue.updated", data))
                    if self._on_pg_notify is not None:
                        asyncio.create_task(self._on_pg_notify(data))

                await conn.add_listener("queue_events", _on_notify)
                logger.info("PostgreSQL LISTEN queue_events active (direct agent SQL writes stream to SSE)")
                # Keep alive until cancelled or disconnected
                while not conn.is_closed():
                    await asyncio.sleep(20.0)
                    await conn.execute("SELECT 1")
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("PostgreSQL queue listener reconnecting after error: %s", exc)
                await asyncio.sleep(5.0)
            finally:
                if conn and not conn.is_closed():
                    try:
                        await conn.close()
                    except Exception:
                        pass
                self._listener_conn = None

    async def close(self) -> None:
        if self._listener_task and not self._listener_task.done():
            self._listener_task.cancel()
            try:
                await self._listener_task
            except asyncio.CancelledError:
                pass
        if self._listener_conn and not self._listener_conn.is_closed():
            try:
                await self._listener_conn.close()
            except Exception:
                pass
        if self._pg_pool is not None:
            await self._pg_pool.close()
            self._pg_pool = None

    async def fetch_all(self, sql: str, params: tuple[Any, ...] | list[Any] = ()) -> list[dict[str, Any]]:
        if self.is_postgres:
            async with self._pg_pool.acquire() as conn:
                rows = await conn.fetch(_q_to_pg(sql), *params)
                return [dict(r) for r in rows]
        async with aiosqlite.connect(self._sqlite_path) as db:
            db.row_factory = aiosqlite.Row
            await db.execute("PRAGMA busy_timeout = 5000;")
            await db.execute("PRAGMA foreign_keys = ON;")
            cur = await db.execute(sql, tuple(params))
            rows = await cur.fetchall()
            await cur.close()
            return [dict(r) for r in rows]

    async def fetch_one(self, sql: str, params: tuple[Any, ...] | list[Any] = ()) -> dict[str, Any] | None:
        if self.is_postgres:
            async with self._pg_pool.acquire() as conn:
                row = await conn.fetchrow(_q_to_pg(sql), *params)
                return dict(row) if row is not None else None
        async with aiosqlite.connect(self._sqlite_path) as db:
            db.row_factory = aiosqlite.Row
            await db.execute("PRAGMA busy_timeout = 5000;")
            await db.execute("PRAGMA foreign_keys = ON;")
            cur = await db.execute(sql, tuple(params))
            row = await cur.fetchone()
            await cur.close()
            return dict(row) if row is not None else None

    async def execute(self, sql: str, params: tuple[Any, ...] | list[Any] = ()) -> int:
        if self.is_postgres:
            async with self._pg_pool.acquire() as conn:
                tag = await conn.execute(_q_to_pg(sql), *params)
                # asyncpg returns e.g. 'UPDATE 1' or 'DELETE 1'
                parts = str(tag).split()
                return int(parts[-1]) if parts and parts[-1].isdigit() else 0
        async with aiosqlite.connect(self._sqlite_path) as db:
            await db.execute("PRAGMA busy_timeout = 5000;")
            await db.execute("PRAGMA foreign_keys = ON;")
            cur = await db.execute(sql, tuple(params))
            await db.commit()
            return int(cur.rowcount if cur.rowcount is not None else 0)

    async def claim_next_pg(
        self,
        agent_id: str,
        role_tags: list[str],
        capabilities: list[str],
        max_tier_rank: int,
        lease_token: str,
        lease_iso: str,
        now_iso: str,
    ) -> dict[str, Any] | None:
        """Atomic PostgreSQL claim using FOR UPDATE SKIP LOCKED."""
        if not self.is_postgres:
            return None
        agent_caps = {c.strip().lower() for c in capabilities if c.strip()}
        agent_roles = {r.strip().lower() for r in role_tags if r.strip()}
        allowed_tiers = [t for t, r in (("oauth_free", 0), ("standard", 1), ("premium", 2)) if r <= max_tier_rank]
        async with self._pg_pool.acquire() as conn:
            async with conn.transaction():
                if agent_roles:
                    role_list = sorted(agent_roles | {"general"})
                    rows = await conn.fetch(
                        """
                        SELECT * FROM work_orders
                        WHERE status = 'pending'
                          AND cost_tier = ANY($1::text[])
                          AND lower(role_tag) = ANY($2::text[])
                        ORDER BY priority DESC, created_at ASC
                        FOR UPDATE SKIP LOCKED
                        LIMIT 10
                        """,
                        allowed_tiers,
                        role_list,
                    )
                else:
                    rows = await conn.fetch(
                        """
                        SELECT * FROM work_orders
                        WHERE status = 'pending'
                          AND cost_tier = ANY($1::text[])
                        ORDER BY priority DESC, created_at ASC
                        FOR UPDATE SKIP LOCKED
                        LIMIT 10
                        """,
                        allowed_tiers,
                    )
                chosen: dict[str, Any] | None = None
                for r in rows:
                    row = dict(r)
                    try:
                        req_caps = {str(c).lower() for c in json.loads(row.get("required_capabilities_json") or "[]")}
                    except Exception:
                        req_caps = set()
                    if req_caps and not req_caps.issubset(agent_caps):
                        continue
                    chosen = row
                    break

                if not chosen:
                    return None

                updated = await conn.fetchrow(
                    """
                    UPDATE work_orders
                    SET status = 'working',
                        claimed_by = $1,
                        lease_token = $2,
                        lease_until = $3,
                        updated_at = $4
                    WHERE id = $5 AND status = 'pending'
                    RETURNING *
                    """,
                    agent_id,
                    lease_token,
                    lease_iso,
                    now_iso,
                    chosen["id"],
                )
                return dict(updated) if updated is not None else None


queue_db = QueueDB()
