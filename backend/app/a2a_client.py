from __future__ import annotations

import uuid
import httpx


class A2AClientError(RuntimeError):
    """A2A 에이전트 조회 또는 실행 실패."""


class AsyncA2AClient:
    def __init__(self, base_url: str, timeout: float = 45.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    async def discover(self) -> dict:
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                for path in ("/.well-known/agent.json", "/.well-known/agent-card.json"):
                    res = await client.get(f"{self.base_url}{path}")
                    if res.status_code == 200:
                        return res.json()
        except httpx.HTTPError as exc:
            raise A2AClientError(f"Agent Card 조회 실패 ({self.base_url}): {exc}") from exc
        raise A2AClientError(f"Agent Card를 찾을 수 없습니다: {self.base_url}")

    async def send_task(self, text: str, task_id: str | None = None) -> str:
        payload = {
            "id": task_id or f"task-{uuid.uuid4().hex[:8]}",
            "message": {"role": "user", "parts": [{"type": "text", "text": text}]},
        }
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                res = await client.post(f"{self.base_url}/tasks/send", json=payload)
                res.raise_for_status()
                data = res.json()
        except httpx.TimeoutException as exc:
            raise A2AClientError(f"응답 시간 초과 ({self.timeout}s): {self.base_url}") from exc
        except httpx.HTTPError as exc:
            raise A2AClientError(f"HTTP 오류 ({self.base_url}): {exc}") from exc

        state = data.get("status", {}).get("state")
        if state != "completed":
            raise A2AClientError(f"작업 실패 상태({state}): {self.base_url}")

        artifacts = data.get("artifacts", [])
        if artifacts and artifacts[0].get("parts"):
            return str(artifacts[0]["parts"][0].get("text", ""))
        raise A2AClientError(f"빈 응답 Artifact: {self.base_url}")
