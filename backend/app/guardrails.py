from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
import re
from typing import Any, TypeVar

from app.config import settings
from app.db import get_db
from app.events import broker

T = TypeVar("T")


class BudgetExceededError(RuntimeError):
    """Raised when per-run or daily token/cost quota is exceeded."""


class KillSwitchActiveError(RuntimeError):
    """Raised when global emergency Kill Switch is active."""


@dataclass
class AgentQuota:
    max_concurrency: int = 2
    daily_token_limit: int = 200_000
    run_token_limit: int = 40_000
    daily_cost_limit_usd: float = 5.0


_HIGH_RISK_PATTERNS: list[tuple[re.Pattern[str], str, str]] = [
    (re.compile(r"(?:삭제|지워|rm\s+-rf|drop\s+table|권한\s*변경|chmod|sudo)", re.IGNORECASE), "high_risk_mcp", "high"),
    (re.compile(r"(?:이메일|메일\s*발송|웹훅|외부\s*API|POST\s+http|덮어쓰|배포|push)", re.IGNORECASE), "external_write", "high"),
]


def detect_action_risk(prompt: str) -> tuple[str, str]:
    """Return (action_type, risk_level) for HITL trigger classification."""
    for pat, action_type, risk in _HIGH_RISK_PATTERNS:
        if pat.search(prompt or ""):
            return action_type, risk
    return "archive_draft", "medium"


def estimate_tokens(text: str) -> int:
    # Simple cross-language token estimator (~1 token per 2.5 chars for mixed KO/EN)
    return max(10, int(len(text or "") / 2.5))


@dataclass
class GuardrailManager:
    quotas: dict[str, AgentQuota] = field(default_factory=dict)
    kill_switch_on: bool = False
    kill_reason: str = ""
    _semaphores: dict[str, asyncio.Semaphore] = field(default_factory=dict)
    _tasks: set[asyncio.Task[Any]] = field(default_factory=set)

    def get_quota(self, agent_id: str) -> AgentQuota:
        return self.quotas.get(agent_id, AgentQuota())

    def set_quota(self, agent_id: str, quota: AgentQuota) -> None:
        self.quotas[agent_id] = quota
        # Reset semaphore if concurrency changed
        self._semaphores[agent_id] = asyncio.Semaphore(max(1, quota.max_concurrency))

    def _sem(self, agent_id: str) -> asyncio.Semaphore:
        key = agent_id or "_default"
        if key not in self._semaphores:
            cap = max(1, self.get_quota(key).max_concurrency)
            self._semaphores[key] = asyncio.Semaphore(cap)
        return self._semaphores[key]

    def register_task(self, task: asyncio.Task[Any]) -> None:
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    @property
    def active_task_count(self) -> int:
        return sum(1 for t in self._tasks if not t.done())

    async def get_daily_usage(self, agent_id: str, usage_date: str | None = None) -> tuple[int, float]:
        day = usage_date or settings.now().strftime("%Y-%m-%d")
        async with get_db() as db:
            cur = await db.execute(
                """
                SELECT COALESCE(SUM(tokens_used), 0) AS toks, COALESCE(SUM(cost_usd), 0.0) AS cost
                FROM office_usage_ledger
                WHERE agent_id = ? AND usage_date = ?
                """,
                (agent_id, day),
            )
            row = await cur.fetchone()
            await cur.close()
        return int(row["toks"] or 0), float(row["cost"] or 0.0)

    async def record_usage(self, run_id: str, agent_id: str, tokens_used: int, cost_usd: float = 0.0) -> None:
        day = settings.now().strftime("%Y-%m-%d")
        now_iso = settings.now_iso()
        async with get_db() as db:
            await db.execute(
                """
                INSERT INTO office_usage_ledger (run_id, agent_id, usage_date, tokens_used, cost_usd, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (run_id, agent_id, day, max(0, int(tokens_used)), round(max(0.0, float(cost_usd)), 6), now_iso),
            )
            await db.commit()

    async def check_quota(self, agent_id: str, run_tokens: int) -> None:
        q = self.get_quota(agent_id)
        used_tok, used_cost = await self.get_daily_usage(agent_id)
        if (
            run_tokens > q.run_token_limit
            or (used_tok + run_tokens) > q.daily_token_limit
            or used_cost >= q.daily_cost_limit_usd
        ):
            payload = {
                "agent_id": agent_id,
                "run_tokens": run_tokens,
                "daily_tokens": used_tok,
                "daily_token_limit": q.daily_token_limit,
                "daily_cost_usd": round(used_cost, 4),
                "daily_cost_limit_usd": q.daily_cost_limit_usd,
            }
            await broker.publish("office.budget_exceeded", payload)
            raise BudgetExceededError(
                f"에이전트 '{agent_id}' 일일/실행 한도를 초과했습니다 "
                f"(오늘 {used_tok:,}/{q.daily_token_limit:,} tokens, ${used_cost:.3f}/${q.daily_cost_limit_usd:.2f})."
            )

    async def run_guarded(
        self,
        agent_id: str,
        fn: Callable[[], Awaitable[T]],
        fallback: Callable[[], Awaitable[T]] | None = None,
        timeout_s: float = 120.0,
        retries: int = 2,
    ) -> T:
        if self.kill_switch_on:
            raise KillSwitchActiveError("전역 긴급 정지(Kill Switch)가 활성화되어 있습니다.")
        async with self._sem(agent_id):
            for attempt in range(retries + 1):
                if self.kill_switch_on:
                    raise KillSwitchActiveError("전역 긴급 정지(Kill Switch)가 활성화되어 있습니다.")
                try:
                    return await asyncio.wait_for(fn(), timeout=timeout_s)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    if self.kill_switch_on:
                        raise KillSwitchActiveError("재시도 중 Kill Switch로 중단되었습니다.")
                    if attempt == retries:
                        if fallback is not None:
                            return await fallback()
                        raise
                    await asyncio.sleep(2 ** attempt)
            raise RuntimeError("Unreachable")

    async def trigger_kill_switch(self, reason: str = "operator") -> int:
        self.kill_switch_on = True
        self.kill_reason = reason
        running = [t for t in list(self._tasks) if not t.done()]
        for task in running:
            task.cancel()
        if running:
            await asyncio.gather(*running, return_exceptions=True)
        await broker.publish(
            "office.killed",
            {"reason": reason, "cancelled_tasks": len(running), "kill_switch_on": True},
        )
        return len(running)

    async def reset_kill_switch(self) -> None:
        self.kill_switch_on = False
        self.kill_reason = ""
        await broker.publish("office.updated", {"kill_switch_on": False})


guardrails = GuardrailManager()
