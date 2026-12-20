from __future__ import annotations

import asyncio
import json
import logging
from typing import Any
import urllib.parse
import urllib.request
import uuid

from app.adapters.base import AdapterResult, AgentAdapter
from app.config import settings
from app.peer_direct import _peer_request, _pick_best_peer, parse_peer_nodes

logger = logging.getLogger(__name__)


class A2AAdapter(AgentAdapter):
    """Unified adapter supporting:
    1) Direct Agy Peer Containers (`peer://agy-1`, `peer://agy-2`, `peer://agy-3`, `peer://auto`)
    2) External Google ADK / A2A HTTP endpoints (`http://...` / `https://...`)
    3) Built-in deterministic simulator fallback (when no live backend is reachable)
    """

    async def execute(
        self,
        agent: dict[str, Any],
        prompt: str,
        *,
        conversation_id: str = "",
        revision_comment: str = "",
    ) -> AdapterResult:
        endpoint = str(agent.get("endpoint") or "").strip()
        role = str(agent.get("role") or "에이전트").strip()
        name = str(agent.get("name") or role).strip()

        full_prompt = f"[역할: {role} ({name})]\n{prompt.strip()}"
        if revision_comment.strip():
            full_prompt += f"\n\n[결재자 수정 요청]\n{revision_comment.strip()}\n위 피드백을 반영해 수정본을 작성해 주세요."

        # 1) Direct Peer Container (agy-1 / agy-2 / agy-3 / auto)
        if endpoint.startswith("peer://"):
            target_peer = endpoint[len("peer://"):].strip()
            peers = parse_peer_nodes()
            if peers:
                chosen = _pick_best_peer(peers) if target_peer in ("", "auto", "any") else target_peer
                if chosen and chosen in peers:
                    res = await self._execute_peer_direct(
                        chosen, peers[chosen], full_prompt, conversation_id=conversation_id
                    )
                    if res.ok:
                        return res
                    if not settings.use_mock_agents:
                        return res
                    logger.warning("Direct peer %s failed (%s); falling back to simulator (mock mode).", chosen, res.error)

        # 2) External HTTP A2A endpoint (stdlib urllib, zero httpx dependency)
        if endpoint.startswith(("http://", "https://")):
            try:
                text = await asyncio.to_thread(self._send_a2a_http_blocking, endpoint, full_prompt)
                if text.strip():
                    return AdapterResult(
                        ok=True,
                        output=text.strip(),
                        mode="a2a_http",
                        conversation_id=conversation_id,
                    )
                if not settings.use_mock_agents:
                    return AdapterResult(ok=False, output="", mode="a2a_http", error="빈 응답이 반환되었습니다.")
            except Exception as exc:
                if not settings.use_mock_agents:
                    return AdapterResult(ok=False, output="", mode="a2a_http", error=str(exc))
                logger.warning("External A2A endpoint %s failed (%s); falling back to simulator (mock mode).", endpoint, exc)

        # 3) Built-in simulator fallback (ensures HITL & Artifacts flow always works out-of-the-box)
        await asyncio.sleep(1.0)
        revision_block = (
            f"\n\n### 수정 요청 반영 내역\n- 피드백: {revision_comment.strip()}\n- 반영 결과: 요청사항을 중심으로 구조와 근거를 보강했습니다."
            if revision_comment.strip()
            else ""
        )
        draft = (
            f"# {role} 초안 결과\n\n"
            f"- **담당 에이전트**: {name} (`{agent.get('conn_type', 'A2A')}`)\n"
            f"- **실행 모드**: 시뮬레이터 폴백 (실제 `peer://agy-1`~`3` 또는 외부 A2A 엔드포인트 연결 시 실시간 실행)\n\n"
            f"## 지시 사항\n{prompt.strip()}\n\n"
            f"## 핵심 요약\n"
            f"1. 요구사항 분석 및 핵심 실행 항목 도출 완료\n"
            f"2. `/workspace` 공유 작업 공간 기준 산출물 초안 구성 완료\n"
            f"3. 승인 시 최종 마크다운 산출물로 아카이브됩니다."
            f"{revision_block}"
        )
        return AdapterResult(ok=True, output=draft, mode="simulator", conversation_id=conversation_id)

    @staticmethod
    def _send_a2a_http_blocking(base_url: str, prompt: str) -> str:
        url = base_url.rstrip("/") + "/tasks/send"
        body = json.dumps(
            {
                "id": f"a2a_{uuid.uuid4().hex[:10]}",
                "message": {"role": "user", "parts": [{"type": "text", "text": prompt}]},
            },
            ensure_ascii=False,
        ).encode("utf-8")
        req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=45.0) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
        parts = []
        for art in data.get("artifacts") or []:
            for p in art.get("parts") or []:
                if isinstance(p, dict) and p.get("text"):
                    parts.append(str(p["text"]))
        if not parts:
            msg = data.get("status", {}).get("message") or data.get("message") or {}
            for p in msg.get("parts") or []:
                if isinstance(p, dict) and p.get("text"):
                    parts.append(str(p["text"]))
        return "\n".join(parts).strip()

    async def _execute_peer_direct(
        self,
        peer_id: str,
        base_url: str,
        prompt: str,
        *,
        conversation_id: str = "",
    ) -> AdapterResult:
        try:
            started = await _peer_request(
                base_url,
                "POST",
                "/tasks",
                {
                    "prompt": prompt,
                    "conversation_id": conversation_id,
                    "depth": 0,
                },
                timeout=20.0,
            )
            task_id = str(started.get("task_id") or "").strip()
            if not task_id:
                return AdapterResult(ok=False, output="", mode="peer_direct", peer_id=peer_id, error="missing task_id")

            # Long-poll until completion (up to ~15 min)
            for _ in range(45):
                polled = await _peer_request(
                    base_url,
                    "GET",
                    f"/tasks/{urllib.parse.quote(task_id, safe='')}?wait_sec=20",
                    timeout=35.0,
                )
                st = str(polled.get("status") or "")
                if st == "done":
                    out = str(polled.get("output_markdown") or polled.get("output") or "").strip()
                    return AdapterResult(
                        ok=True,
                        output=out or "(응답 내용 없음)",
                        mode="peer_direct",
                        conversation_id=str(polled.get("conversation_id") or conversation_id),
                        peer_id=peer_id,
                    )
                if st in ("failed", "cancelled"):
                    err = str(polled.get("error_text") or polled.get("error") or f"status={st}")
                    return AdapterResult(ok=False, output="", mode="peer_direct", peer_id=peer_id, error=err)

            return AdapterResult(ok=False, output="", mode="peer_direct", peer_id=peer_id, error="peer task timeout")
        except Exception as exc:
            return AdapterResult(ok=False, output="", mode="peer_direct", peer_id=peer_id, error=str(exc))


default_adapter = A2AAdapter()
