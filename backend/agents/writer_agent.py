from __future__ import annotations

import os
import uuid
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

load_dotenv()
if os.getenv("GEMINI_API_KEY") and not os.getenv("GOOGLE_API_KEY"):
    os.environ["GOOGLE_API_KEY"] = os.environ["GEMINI_API_KEY"]

APP_NAME = "writer_app"
MODEL = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")

AGENT_CARD = {
    "name": "writer_agent",
    "description": "수집 결과를 바탕으로 한국어 Markdown 리포트 Artifact를 작성합니다.",
    "url": os.getenv("WRITER_AGENT_URL", "http://127.0.0.1:8002"),
    "version": "1.0.0",
    "capabilities": {"streaming": False},
    "defaultInputModes": ["text/plain"],
    "defaultOutputModes": ["text/markdown"],
    "skills": [
        {
            "id": "write_report",
            "name": "리포트 요약·작성",
            "description": "Collector 출력물을 제목·요약·본문·체크리스트 Markdown으로 변환합니다.",
            "tags": ["writer", "markdown"],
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

    writer = Agent(
        name="writer_agent",
        model=MODEL,
        description="수집 결과를 한국어 Markdown 리포트로 작성합니다.",
        instruction=(
            "당신은 한국어 리포트 작성 전문 에이전트입니다. "
            "전달받은 Collector 수집 노트를 바탕으로 "
            "# 제목, ## 핵심 요약, ## 세부 분석, ## 실행 체크리스트 형식의 "
            "명확한 Markdown 문서를 작성하세요."
        ),
    )
    _session_service = InMemorySessionService()
    _runner = Runner(agent=writer, app_name=APP_NAME, session_service=_session_service)
    return _runner, _session_service


app = FastAPI(title="Writer A2A Agent")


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
    return {"ok": True, "agent": "writer_agent", "has_api_key": bool(os.getenv("GOOGLE_API_KEY"))}


@app.get("/.well-known/agent.json")
@app.get("/.well-known/agent-card.json")
async def get_agent_card() -> dict:
    return AGENT_CARD


@app.post("/tasks/send")
async def send_task(req: TaskSendRequest) -> dict:
    task_id = req.id or f"write-{uuid.uuid4().hex[:8]}"
    collected_text = next((p.text for p in req.message.parts if p.text), "").strip()
    if not collected_text:
        raise HTTPException(status_code=400, detail="Empty text part")

    use_mock = os.getenv("USE_MOCK_AGENTS", "false").strip().lower() == "true"
    has_key = bool(os.getenv("GOOGLE_API_KEY", "").strip())

    if use_mock or not has_key:
        mode_note = "MOCK 모드" if use_mock else "GOOGLE_API_KEY 미설정 폴백"
        markdown_report = (
            f"# A2A 리포트 ({mode_note})\n\n"
            f"## 핵심 요약\n"
            f"Collector A2A 에이전트(:8001)의 수집 결과를 바탕으로 Writer A2A 에이전트(:8002)가 자동 작성한 Markdown 리포트입니다.\n\n"
            f"## 세부 분석 (Collector 전달 내용)\n"
            f"{collected_text}\n\n"
            f"## 실행 체크리스트\n"
            f"- [x] Collector Agent Card 탐색 및 수집 완료\n"
            f"- [x] Writer Agent Card 탐색 및 Markdown 리포트 생성 완료\n"
            f"- [ ] `GEMINI_API_KEY` 설정 후 실제 Google ADK 추론 전환"
        )
        return {
            "id": task_id,
            "status": {"state": "completed"},
            "artifacts": [{"name": "markdown_report", "parts": [{"type": "text", "text": markdown_report}]}],
        }

    from google.genai import types

    runner, session_service = _get_adk_runner()
    session_id = f"sess-{task_id}"
    await session_service.create_session(app_name=APP_NAME, user_id="gateway", session_id=session_id)
    content = types.Content(role="user", parts=[types.Part(text=collected_text)])

    chunks: list[str] = []
    async for event in runner.run_async(user_id="gateway", session_id=session_id, new_message=content):
        if event.is_final_response() and event.content and event.content.parts:
            chunks.extend(p.text for p in event.content.parts if getattr(p, "text", None))

    markdown_report = "\n".join(chunks).strip() or "# 리포트\n\n생성된 내용이 없습니다."
    return {
        "id": task_id,
        "status": {"state": "completed"},
        "artifacts": [{"name": "markdown_report", "parts": [{"type": "text", "text": markdown_report}]}],
    }
