from __future__ import annotations

import logging
import secrets
from contextlib import asynccontextmanager
from typing import AsyncIterator

import aiosqlite

from app.config import settings
from app.security import hash_pin, validate_pin_format

logger = logging.getLogger(__name__)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_ip TEXT NOT NULL,
    success INTEGER NOT NULL CHECK (success IN (0, 1)),
    user_agent TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_attempts_created_at
    ON auth_attempts (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_auth_attempts_ip_created
    ON auth_attempts (client_ip, created_at DESC);

CREATE TABLE IF NOT EXISTS auth_lockouts (
    client_ip TEXT PRIMARY KEY,
    failed_count INTEGER NOT NULL DEFAULT 0,
    lockout_strikes INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS topics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT 'bell',
    color TEXT NOT NULL DEFAULT '#6366f1',
    priority_default TEXT NOT NULL DEFAULT 'normal',
    notify_enabled INTEGER NOT NULL DEFAULT 1 CHECK (notify_enabled IN (0, 1)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL DEFAULT 'markdown',
    priority TEXT NOT NULL DEFAULT 'normal',
    tags_json TEXT NOT NULL DEFAULT '[]',
    tags_text TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
    is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
    is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
    source TEXT NOT NULL DEFAULT 'api',
    created_at TEXT NOT NULL,
    FOREIGN KEY (topic_id) REFERENCES topics(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_topic_created
    ON messages (topic_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_read_archived
    ON messages (is_archived, is_read, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    title,
    body,
    tags_text,
    content='messages',
    content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, title, body, tags_text)
    VALUES (new.id, new.title, new.body, new.tags_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, title, body, tags_text)
    VALUES ('delete', old.id, old.title, old.body, old.tags_text);
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, title, body, tags_text)
    VALUES ('delete', old.id, old.title, old.body, old.tags_text);
    INSERT INTO messages_fts(rowid, title, body, tags_text)
    VALUES (new.id, new.title, new.body, new.tags_text);
END;

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    device_label TEXT NOT NULL DEFAULT 'Android Device',
    user_agent TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL DEFAULT 'push:write',
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    created_at TEXT NOT NULL,
    last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS agy_workers (
    worker_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    workdir TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    available_models_json TEXT NOT NULL DEFAULT '[]',
    quota_json TEXT NOT NULL DEFAULT '[]',
    last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agy_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_worker TEXT NOT NULL DEFAULT 'any',
    conversation_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    output_markdown TEXT NOT NULL DEFAULT '',
    error_text TEXT NOT NULL DEFAULT '',
    attachments_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_agy_jobs_status_created
    ON agy_jobs (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agy_jobs_target_status
    ON agy_jobs (target_worker, status, id ASC);

CREATE TABLE IF NOT EXISTS office_agents (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    role        TEXT NOT NULL,
    preset_key  TEXT NOT NULL DEFAULT '',
    conn_type   TEXT NOT NULL DEFAULT 'A2A' CHECK (conn_type IN ('A2A', 'MCP', 'DB브릿지', '브릿지', '커넥터')),
    endpoint    TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'working', 'input-required', 'paused', 'failed')),
    enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    pos_x       REAL NOT NULL DEFAULT 120,
    pos_y       REAL NOT NULL DEFAULT 120,
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS office_edges (
    id          TEXT PRIMARY KEY,
    source_id   TEXT NOT NULL REFERENCES office_agents(id) ON DELETE CASCADE,
    target_id   TEXT NOT NULL REFERENCES office_agents(id) ON DELETE CASCADE,
    label       TEXT NOT NULL DEFAULT 'handoff',
    style       TEXT NOT NULL DEFAULT 'dotted'
);

CREATE TABLE IF NOT EXISTS office_tasks (
    id               TEXT PRIMARY KEY,
    title            TEXT NOT NULL,
    prompt           TEXT NOT NULL,
    agent_id         TEXT REFERENCES office_agents(id) ON DELETE SET NULL,
    state            TEXT NOT NULL DEFAULT 'submitted'
                     CHECK (state IN ('submitted', 'working', 'input-required', 'completed', 'failed', 'paused')),
    progress         INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
    require_approval INTEGER NOT NULL DEFAULT 1 CHECK (require_approval IN (0, 1)),
    draft_output     TEXT NOT NULL DEFAULT '',
    decision         TEXT NOT NULL DEFAULT '',
    conversation_id  TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_office_tasks_state_created
    ON office_tasks (state, created_at DESC);

CREATE TABLE IF NOT EXISTS office_task_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     TEXT NOT NULL REFERENCES office_tasks(id) ON DELETE CASCADE,
    state       TEXT NOT NULL,
    message     TEXT NOT NULL,
    payload     TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_office_task_events_task
    ON office_task_events (task_id, id ASC);

CREATE TABLE IF NOT EXISTS office_artifacts (
    id          TEXT PRIMARY KEY,
    task_id     TEXT NOT NULL REFERENCES office_tasks(id) ON DELETE CASCADE,
    agent_id    TEXT REFERENCES office_agents(id) ON DELETE SET NULL,
    title       TEXT NOT NULL,
    mime_type   TEXT NOT NULL DEFAULT 'text/markdown',
    content     TEXT NOT NULL,
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS office_approvals (
    id                 TEXT PRIMARY KEY,
    run_id             TEXT NOT NULL REFERENCES office_tasks(id) ON DELETE CASCADE,
    agent_id           TEXT NOT NULL DEFAULT '',
    action_type        TEXT NOT NULL DEFAULT 'archive_draft',
    risk_level         TEXT NOT NULL DEFAULT 'medium',
    status             TEXT NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'approved', 'rejected', 'revision_requested')),
    checkpoint_payload TEXT NOT NULL DEFAULT '{}',
    reviewer_note      TEXT NOT NULL DEFAULT '',
    created_at         TEXT NOT NULL,
    resolved_at        TEXT
);

CREATE INDEX IF NOT EXISTS idx_office_approvals_status_created
    ON office_approvals (status, created_at DESC);

CREATE TABLE IF NOT EXISTS office_usage_ledger (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id      TEXT NOT NULL,
    agent_id    TEXT NOT NULL DEFAULT '',
    usage_date  TEXT NOT NULL,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    cost_usd    REAL NOT NULL DEFAULT 0.0,
    created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_office_usage_agent_date
    ON office_usage_ledger (agent_id, usage_date);

CREATE TABLE IF NOT EXISTS office_artifact_versions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    artifact_id TEXT NOT NULL REFERENCES office_artifacts(id) ON DELETE CASCADE,
    task_id     TEXT NOT NULL,
    version_no  INTEGER NOT NULL DEFAULT 1,
    title       TEXT NOT NULL,
    content     TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_office_art_ver
    ON office_artifact_versions (artifact_id, version_no DESC);

CREATE TABLE IF NOT EXISTS bridge_handoffs (
    id                  TEXT PRIMARY KEY,
    run_id              TEXT,
    agent_slug          TEXT NOT NULL,
    display_name        TEXT NOT NULL,
    adapter_type        TEXT NOT NULL CHECK (adapter_type IN ('bridge', 'connector', 'webhook', 'a2a')),
    handoff_mode        TEXT NOT NULL CHECK (handoff_mode IN ('manual_copy', 'webhook')),
    status              TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'completed', 'timeout', 'cancelled')),
    prompt_payload      TEXT NOT NULL,
    result_payload      TEXT,
    callback_token_hash TEXT,
    webhook_url         TEXT,
    expires_at          TEXT NOT NULL,
    completed_at        TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bridge_handoffs_status
    ON bridge_handoffs (status, expires_at);

CREATE TABLE IF NOT EXISTS work_orders (
    id                         TEXT PRIMARY KEY,
    idempotency_key            TEXT UNIQUE,
    title                      TEXT NOT NULL,
    prompt                     TEXT NOT NULL,
    role_tag                   TEXT NOT NULL DEFAULT 'general',
    required_capabilities_json TEXT NOT NULL DEFAULT '[]',
    cost_tier                  TEXT NOT NULL DEFAULT 'oauth_free'
                               CHECK (cost_tier IN ('oauth_free', 'standard', 'premium')),
    priority                   INTEGER NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 10),
    depends_on_json            TEXT NOT NULL DEFAULT '[]',
    input_files_json           TEXT NOT NULL DEFAULT '[]',
    expected_output            TEXT NOT NULL DEFAULT 'markdown_report',
    acceptance_criteria        TEXT NOT NULL DEFAULT '',
    require_approval           INTEGER NOT NULL DEFAULT 0 CHECK (require_approval IN (0, 1)),
    status                     TEXT NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('blocked', 'pending', 'working', 'input-required', 'completed', 'dead', 'cancelled')),
    claimed_by                 TEXT NOT NULL DEFAULT '',
    lease_until                TEXT,
    retry_count                INTEGER NOT NULL DEFAULT 0,
    max_retries                INTEGER NOT NULL DEFAULT 3,
    result_markdown            TEXT NOT NULL DEFAULT '',
    output_file_path           TEXT NOT NULL DEFAULT '',
    quality_report_json        TEXT NOT NULL DEFAULT '{}',
    last_error                 TEXT NOT NULL DEFAULT '',
    created_at                 TEXT NOT NULL,
    updated_at                 TEXT NOT NULL,
    completed_at               TEXT
);

CREATE INDEX IF NOT EXISTS idx_work_orders_status_prio
    ON work_orders (status, priority DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_work_orders_lease
    ON work_orders (status, lease_until);

CREATE TABLE IF NOT EXISTS message_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT '',
    topic_slug TEXT NOT NULL DEFAULT '',
    keyword TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('mute_push', 'auto_read', 'auto_archive')),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    hit_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_delivery_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    device_label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'skipped_dnd', 'no_devices')),
    http_status INTEGER,
    error_text TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_push_delivery_logs_id
    ON push_delivery_logs (id DESC);

CREATE TABLE IF NOT EXISTS ops_agents (
    agent_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    hostname TEXT NOT NULL DEFAULT '',
    workdir TEXT NOT NULL DEFAULT '/',
    agent_url TEXT NOT NULL DEFAULT '',
    agent_token TEXT NOT NULL DEFAULT '',
    last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ops_commands (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL DEFAULT '',
    command TEXT NOT NULL,
    workdir TEXT NOT NULL DEFAULT '',
    requested_by TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'queued',
    exit_code INTEGER,
    stdout TEXT NOT NULL DEFAULT '',
    stderr TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_ops_commands_status_id
    ON ops_commands (status, id ASC);
"""

DEFAULT_TOPICS = [
    ("agy", "Agy", "bot", "#6366f1", "normal", 1, 10),
    ("system", "시스템", "server", "#0ea5e9", "normal", 1, 20),
    ("alerts", "긴급 알람", "alert-triangle", "#ef4444", "high", 1, 30),
    ("general", "일반", "inbox", "#10b981", "normal", 1, 40),
]

PLACEHOLDER_SECRETS = {
    "",
    "change-me",
    "change-me-to-a-long-random-hex-string",
}


@asynccontextmanager
async def get_db() -> AsyncIterator[aiosqlite.Connection]:
    settings.db_path.parent.mkdir(parents=True, exist_ok=True)
    db = await aiosqlite.connect(settings.db_path)
    db.row_factory = aiosqlite.Row
    try:
        await db.execute("PRAGMA journal_mode=WAL;")
        await db.execute("PRAGMA foreign_keys=ON;")
        await db.execute("PRAGMA busy_timeout=5000;")
        yield db
    finally:
        await db.close()


async def get_setting(db: aiosqlite.Connection, key: str) -> str | None:
    cursor = await db.execute("SELECT value FROM app_settings WHERE key = ?", (key,))
    row = await cursor.fetchone()
    await cursor.close()
    return str(row["value"]) if row else None


async def set_setting(db: aiosqlite.Connection, key: str, value: str) -> None:
    now_iso = settings.now_iso()
    await db.execute(
        """
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at
        """,
        (key, value, now_iso),
    )


async def init_db() -> None:
    async with get_db() as db:
        await db.executescript(SCHEMA_SQL)

        # Safe migration for existing DBs created before target_worker column
        col_cur = await db.execute("PRAGMA table_info(agy_jobs)")
        cols = {str(r["name"]) for r in await col_cur.fetchall()}
        await col_cur.close()
        if "target_worker" not in cols:
            await db.execute(
                "ALTER TABLE agy_jobs ADD COLUMN target_worker TEXT NOT NULL DEFAULT 'any'"
            )
        if "model" not in cols:
            await db.execute(
                "ALTER TABLE agy_jobs ADD COLUMN model TEXT NOT NULL DEFAULT ''"
            )

        wcol_cur = await db.execute("PRAGMA table_info(agy_workers)")
        wcols = {str(r["name"]) for r in await wcol_cur.fetchall()}
        await wcol_cur.close()
        if "model" not in wcols:
            await db.execute(
                "ALTER TABLE agy_workers ADD COLUMN model TEXT NOT NULL DEFAULT ''"
            )
        if "available_models_json" not in wcols:
            await db.execute(
                "ALTER TABLE agy_workers ADD COLUMN available_models_json TEXT NOT NULL DEFAULT '[]'"
            )
        if "quota_json" not in wcols:
            await db.execute(
                "ALTER TABLE agy_workers ADD COLUMN quota_json TEXT NOT NULL DEFAULT '[]'"
            )

        oacol_cur = await db.execute("PRAGMA table_info(ops_agents)")
        oacols = {str(r["name"]) for r in await oacol_cur.fetchall()}
        await oacol_cur.close()
        if "display_name" not in oacols:
            await db.execute(
                "ALTER TABLE ops_agents ADD COLUMN display_name TEXT NOT NULL DEFAULT ''"
            )
        if "agent_url" not in oacols:
            await db.execute(
                "ALTER TABLE ops_agents ADD COLUMN agent_url TEXT NOT NULL DEFAULT ''"
            )
        if "agent_token" not in oacols:
            await db.execute(
                "ALTER TABLE ops_agents ADD COLUMN agent_token TEXT NOT NULL DEFAULT ''"
            )

        occol_cur = await db.execute("PRAGMA table_info(ops_commands)")
        occols = {str(r["name"]) for r in await occol_cur.fetchall()}
        await occol_cur.close()
        if "agent_id" not in occols:
            await db.execute(
                "ALTER TABLE ops_commands ADD COLUMN agent_id TEXT NOT NULL DEFAULT ''"
            )

        now_iso = settings.now_iso()
        for slug, name, icon, color, priority, notify_enabled, sort_order in DEFAULT_TOPICS:
            await db.execute(
                """
                INSERT OR IGNORE INTO topics
                    (slug, name, icon, color, priority_default, notify_enabled, sort_order, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (slug, name, icon, color, priority, notify_enabled, sort_order, now_iso),
            )

        # Ensure persistent session secret exists if env uses placeholder/empty
        if settings.session_secret.strip() in PLACEHOLDER_SECRETS:
            stored_secret = await get_setting(db, "session_secret")
            if not stored_secret:
                stored_secret = secrets.token_hex(32)
                await set_setting(db, "session_secret", stored_secret)
                logger.warning(
                    "SESSION_SECRET was unset or placeholder; generated a persistent random secret in SQLite."
                )

        # Bootstrap PIN hash from env if not already stored in DB
        existing_pin_hash = await get_setting(db, "pin_hash")
        env_pin_hash = settings.app_pin_hash.strip()
        env_pin_raw = settings.app_pin_raw.strip()

        if env_pin_hash:
            if existing_pin_hash != env_pin_hash:
                await set_setting(db, "pin_hash", env_pin_hash)
                logger.info("Synchronized PIN hash from APP_PIN_HASH environment variable.")
        elif not existing_pin_hash and env_pin_raw:
            is_valid, err = validate_pin_format(env_pin_raw)
            if is_valid:
                hashed = hash_pin(env_pin_raw)
                await set_setting(db, "pin_hash", hashed)
                await set_setting(db, "pin_length", str(len(env_pin_raw)))
                logger.warning(
                    "Bootstrapped PIN hash from APP_PIN_RAW into SQLite. Remove APP_PIN_RAW from .env now."
                )
            else:
                logger.error("APP_PIN_RAW is invalid (%s); PIN remains unconfigured.", err)

        # Idempotent migration: widen office_agents.conn_type CHECK to allow 'DB브릿지' on existing DBs
        oa_cur = await db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='office_agents'")
        oa_row = await oa_cur.fetchone()
        await oa_cur.close()
        if oa_row and "DB브릿지" not in str(oa_row["sql"] or ""):
            await db.execute("PRAGMA foreign_keys = OFF;")
            await db.executescript(
                """
                CREATE TABLE office_agents_new (
                    id          TEXT PRIMARY KEY,
                    name        TEXT NOT NULL,
                    role        TEXT NOT NULL,
                    preset_key  TEXT NOT NULL DEFAULT '',
                    conn_type   TEXT NOT NULL DEFAULT 'A2A' CHECK (conn_type IN ('A2A', 'MCP', 'DB브릿지', '브릿지', '커넥터')),
                    endpoint    TEXT NOT NULL DEFAULT '',
                    status      TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'working', 'input-required', 'paused', 'failed')),
                    enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
                    pos_x       REAL NOT NULL DEFAULT 120,
                    pos_y       REAL NOT NULL DEFAULT 120,
                    created_at  TEXT NOT NULL
                );
                INSERT INTO office_agents_new (id, name, role, preset_key, conn_type, endpoint, status, enabled, pos_x, pos_y, created_at)
                SELECT id, name, role, preset_key, conn_type, endpoint, status, enabled, pos_x, pos_y, created_at FROM office_agents;
                DROP TABLE office_agents;
                ALTER TABLE office_agents_new RENAME TO office_agents;
                """
            )
            await db.execute("PRAGMA foreign_keys = ON;")
            logger.info("Migrated office_agents.conn_type CHECK constraint to include 'DB브릿지'.")

        # Seed default AI Office Command Center starter agents once
        office_seeded = await get_setting(db, "office_seeded")
        if not office_seeded:
            cnt_cur = await db.execute("SELECT COUNT(*) AS cnt FROM office_agents")
            cnt_row = await cnt_cur.fetchone()
            await cnt_cur.close()
            if int(cnt_row["cnt"] or 0) == 0:
                starter_agents = [
                    ("agt_director", "총괄 디렉터 (agy-1)", "총괄 디렉터", "gemini", "MCP", "peer://agy-1", 48.0, 72.0),
                    ("agt_research", "리서치 (agy-2)", "리서치", "gemini", "MCP", "peer://agy-2", 360.0, 72.0),
                    ("agt_strategy", "전략 기획 (agy-3)", "전략 기획", "gemini", "A2A", "peer://agy-3", 672.0, 72.0),
                ]
                for aid, name, role, pkey, ctype, ep, px, py in starter_agents:
                    await db.execute(
                        """
                        INSERT OR IGNORE INTO office_agents
                            (id, name, role, preset_key, conn_type, endpoint, status, enabled, pos_x, pos_y, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, 'idle', 1, ?, ?, ?)
                        """,
                        (aid, name, role, pkey, ctype, ep, px, py, now_iso),
                    )
                await db.execute(
                    "INSERT OR IGNORE INTO office_edges (id, source_id, target_id, label, style) VALUES (?, ?, ?, ?, 'dotted')",
                    ("edg_dir_res", "agt_director", "agt_research", "리서치 위임"),
                )
                await db.execute(
                    "INSERT OR IGNORE INTO office_edges (id, source_id, target_id, label, style) VALUES (?, ?, ?, ?, 'dotted')",
                    ("edg_res_str", "agt_research", "agt_strategy", "초안 전달"),
                )
            await set_setting(db, "office_seeded", "1")

        # Layout migration: widen cramped starter-node spacing (only if untouched at old defaults)
        for aid, old_x, new_x in (
            ("agt_director", 60.0, 48.0),
            ("agt_research", 310.0, 360.0),
            ("agt_strategy", 560.0, 672.0),
        ):
            await db.execute(
                "UPDATE office_agents SET pos_x = ? WHERE id = ? AND pos_x = ? AND pos_y = 72.0",
                (new_x, aid, old_x),
            )

        await db.commit()
