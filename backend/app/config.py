from __future__ import annotations

from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "Agy Hub"
    tz: str = "Asia/Seoul"
    app_domain: str = "localhost"

    database_path: str = "/data/app.db"
    queue_database_url: str = ""
    queue_sqlite_path: str = ""
    app_static_dir: str = "/app/static"

    app_pin_hash: str = ""
    app_pin_raw: str = ""

    session_secret: str = ""
    session_expire_days: int = 14
    cookie_secure: bool = True

    pin_max_attempts: int = 5
    pin_lockout_minutes: int = 15

    workspace_work_dir: str = "/workspace/_work"
    workspace_root_dir: str = "/workspace"

    # Dev-only cross-origin allowlist (production serves UI + API from the same origin)
    cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173"

    # Direct Peer Daemon integration (no polling agy_bridge.py required)
    peer_nodes: str = ""
    peer_token: str = ""
    peer_port: int = 8790
    peer_sync_interval: float = 15.0

    # Phase 2: Google ADK + A2A Agent Pipeline
    use_mock_agents: bool = True
    collector_agent_url: str = "http://127.0.0.1:8001"
    writer_agent_url: str = "http://127.0.0.1:8002"
    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash"

    @property
    def timezone(self) -> ZoneInfo:
        try:
            return ZoneInfo(self.tz)
        except Exception:
            return ZoneInfo("Asia/Seoul")

    @property
    def db_path(self) -> Path:
        return Path(self.database_path)

    @property
    def resolved_queue_sqlite_path(self) -> Path:
        if self.queue_sqlite_path.strip():
            return Path(self.queue_sqlite_path.strip())
        return self.db_path.with_name("queue.db")

    @property
    def static_dir(self) -> Path:
        return Path(self.app_static_dir)

    def now(self) -> datetime:
        return datetime.now(self.timezone)

    def now_iso(self) -> str:
        return self.now().isoformat(timespec="seconds")


settings = Settings()
