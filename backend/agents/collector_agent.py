from __future__ import annotations

import os
import uuid
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

load_dotenv()
if os.getenv("GEMINI_API_KEY") and not os.getenv("GOOGLE_API_KEY"):
    os.environ["GOOGLE_API_KEY"] = os.environ["GEMINI_API_KEY"]

APP_NAME = "collector_app"
MODEL = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")

AGENT_CARD = {
    "name": "collector_agent",
    "description": "주제 핵심 팩트·키워드·검증 항목을 구조화해 수집합니다.",
    "url": os.getenv("COLLECTOR_AGENT_URL", "http://127.0.0.1:8001"),
    "version": "1.0.0",
    "capabilities": {"streaming": False},
    "defaultInputModes": ["text/plain"],
    "defaultOutputModes": ["text/plain"],
    "skills": [
        {
            "id": "collect_brief",
            "name": "자료 수집 및 구조화",
            "description": "주제에 대한 핵심 요약·주요 쟁점·실행 포인트를 추출합니다.",
            "tags": ["research", "collector"],
        }
    ],
}

_runner = None
_session_service = None


def _get_adk_runner():
    global _runner, _session_service
    if _runner is not None:
        return _runner, _session_service
    from google.adk.agents import Agent
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService

    collector = Agent(
        name="collector_agent",
        model=MODEL,
        description="주제에 대한 핵심 팩트, 쟁점, 키워드를 수집합니다.",
        instruction=(
            "당신은 자료 수집 전문 에이전트입니다. "
            "사용자 주제를 분석해 핵심 배경, 주요 팩트 3~5개, 주의사항, "
            "추천 목차를 한국어 구조화 텍스트로 간결하게 반환하세요."
        ),
    )
    _session_service = InMemorySessionService()
    _runner = Runner(agent=collector, app_name=APP_NAME, session_service=_session_service)
    return _runner, _session_service


app = FastAPI(title="Collector A2A Agent")


class TextPart(BaseModel):
    type: str = "text"
    text: str


class A2AMessage(BaseModel):
    role: str = "user"
    parts: list[TextPart]


class TaskSendRequest(BaseModel):
    id: str | None = None
    message: A2AMessage


@app.get("/health")
async def health() -> dict:
    return {"ok": True, "agent": "collector_agent", "has_api_key": bool(os.getenv("GOOGLE_API_KEY"))}


@app.get("/.well-known/agent.json")
@app.get("/.well-known/agent-card.json")
async def get_agent_card() -> dict:
    return AGENT_CARD


@app.post("/tasks/send")
async def send_task(req: TaskSendRequest) -> dict:
    task_id = req.id or f"collect-{uuid.uuid4().hex[:8]}"
    user_text = next((p.text for p in req.message.parts if p.text), "").strip()
    if not user_text:
        raise HTTPException(status_code=400, detail="Empty text part")

    use_mock = os.getenv("USE_MOCK_AGENTS", "false").strip().lower() == "true"
    has_key = bool(os.getenv("GOOGLE_API_KEY", "").strip())

    if use_mock or not has_key:
        mode_note = "MOCK 모드" if use_mock else "GOOGLE_API_KEY 미설정 폴백"
        output = (
            f"[Collector A2A 수집 노트 · {mode_note}]\n"
            f"- 주제: {user_text}\n"
            f"- 핵심 팩트 1: 멀티 에이전트 A2A 프로토콜은 Agent Card(`/.well-known/agent.json`)로 역할을 동적 탐색합니다.\n"
            f"- 핵심 팩트 2: 수집(Collector)과 작성(Writer)을 분리하면 역할별 모델·권한·비용을 최적화할 수 있습니다.\n"
            f"- 핵심 팩트 3: HITL 결재 게이트와 SQLite 산출물 아카이브로 운영 안전성을 확보합니다.\n"
            f"- 추천 목차: 1) 핵심 요약 2) 세부 분석 3) 실행 체크리스트"
        )
        return {
            "id": task_id,
            "status": {"state": "completed"},
            "artifacts": [{"name": "collected_notes", "parts": [{"type": "text", "text": output}]}],
        }

    from google.genai import types

    runner, session_service = _get_adk_runner()
    session_id = f"sess-{task_id}"
    await session_service.create_session(app_name=APP_NAME, user_id="gateway", session_id=session_id)
    content = types.Content(role="user", parts=[types.Part(text=user_text)])

    chunks: list[str] = []
    async for event in runner.run_async(user_id="gateway", session_id=session_id, new_message=content):
        if event.is_final_response() and event.content and event.content.parts:
            chunks.extend(p.text for p in event.content.parts if getattr(p, "text", None))

    output = "\n".join(chunks).strip() or "수집된 결과가 없습니다."
    return {
        "id": task_id,
        "status": {"state": "completed"},
        "artifacts": [{"name": "collected_notes", "parts": [{"type": "text", "text": output}]}],
    }
