from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
import hashlib
import hmac
import json
import logging
import os
import secrets
from typing import Any, Protocol
import uuid

import httpx

from app.config import settings
from app.db import get_db
from app.events import broker

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ExternalAgentMeta:
    slug: str
    display_name: str
    adapter_type: str  # "bridge" | "connector" | "webhook" | "a2a"
    handoff_mode: str  # "manual_copy" | "webhook"
    default_scope: str


EXTERNAL_BRIDGE_REGISTRY: dict[str, ExternalAgentMeta] = {
    "pickle": ExternalAgentMeta("pickle", "피클 (Pickle)", "bridge", "manual_copy", "전화 · 예약 · 일정 조율"),
    "adot_all": ExternalAgentMeta("adot_all", "에이닷올 (SKT)", "bridge", "manual_copy", "전화 대신 걸기 · 공공 증명서 · KTX"),
    "adotall": ExternalAgentMeta("adot_all", "에이닷올 (SKT)", "bridge", "manual_copy", "전화 대신 걸기 · 공공 증명서 · KTX"),
    "eum_cube": ExternalAgentMeta("eum_cube", "이음큐브 (KT)", "bridge", "manual_copy", "혜택알리미 · 생활정보 조회"),
    "eumcube": ExternalAgentMeta("eum_cube", "이음큐브 (KT)", "bridge", "manual_copy", "혜택알리미 · 생활정보 조회"),
    "instinct": ExternalAgentMeta("instinct", "인스팅트 (Instinct)", "bridge", "manual_copy", "문자 · 전화 선제 대행"),
    "bird": ExternalAgentMeta("bird", "버드 (네이버)", "connector", "manual_copy", "네이버 쇼핑 · 예약 · 지도 · 캘린더 · 메일"),
    "muse": ExternalAgentMeta("muse", "뮤즈 (Meta)", "webhook", "webhook", "Zapier · 외부 앱 커넥터 · 백그라운드 VM"),
    "manus": ExternalAgentMeta("manus", "마누스 (Manus)", "webhook", "webhook", "클라우드 자율 실행 · 예약/트리거"),
}


def sha256_hex(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def get_bridge_hmac_secret() -> str:
    return (
        os.getenv("BRIDGE_WEBHOOK_SECRET", "").strip()
        or settings.session_secret.strip()
        or "agy-hub-bridge-default-secret"
    )


def compute_hmac_signature(raw_body: bytes, secret: str | None = None) -> str:
    key = (secret or get_bridge_hmac_secret()).encode("utf-8")
    return hmac.new(key, raw_body, hashlib.sha256).hexdigest()


def verify_hmac_signature(raw_body: bytes, provided_sig: str, secret: str | None = None) -> bool:
    clean = (provided_sig or "").strip()
    if clean.startswith("sha256="):
        clean = clean[7:].strip()
    if not clean:
        return False
    expected = compute_hmac_signature(raw_body, secret)
    return hmac.compare_digest(expected.lower(), clean.lower())


def format_handoff_instruction(display_name: str, prompt: str, handoff_id: str) -> str:
    return (
        f"[AI Office 외부 핸드오프 지시서 · {handoff_id}]\n"
        f"- 대상 에이전트: {display_name}\n"
        f"- 주의: 전화 발신·결제·예약 확정·공공문서 발급 등 되돌릴 수 없는 작업은 반드시 내용을 최종 확인한 뒤 실행하세요.\n"
        f"- 보안: 외부 앱 비밀번호·세션 쿠키는 절대 입력하거나 공유하지 마세요.\n\n"
        f"[요청 내용]\n{prompt.strip()}\n\n"
        f"[완료 후]\n실행 결과를 복사해 AI Office 결재/핸드오프 함({handoff_id})에 붙여넣어 완료 처리하세요."
    )


class BridgeAgentAdapter(Protocol):
    async def dispatch(
        self,
        *,
        agent_slug: str,
        prompt: str,
        run_id: str | None = None,
        webhook_url: str | None = None,
        ttl_minutes: int = 30,
    ) -> dict[str, Any]: ...

    async def complete(self, handoff_id: str, result_payload: str) -> dict[str, Any]: ...

    async def get_status(self, handoff_id: str) -> str: ...

    async def cancel(self, handoff_id: str) -> dict[str, Any]: ...


def _row_to_handoff(r: Any) -> dict[str, Any]:
    return {
        "id": str(r["id"]),
        "run_id": str(r["run_id"]) if r["run_id"] else None,
        "agent_slug": str(r["agent_slug"]),
        "display_name": str(r["display_name"]),
        "adapter_type": str(r["adapter_type"]),
        "handoff_mode": str(r["handoff_mode"]),
        "status": str(r["status"]),
        "prompt_payload": str(r["prompt_payload"]),
        "result_payload": str(r["result_payload"]) if r["result_payload"] is not None else None,
        "webhook_url": str(r["webhook_url"]) if r["webhook_url"] else None,
        "expires_at": str(r["expires_at"]),
        "completed_at": str(r["completed_at"]) if r["completed_at"] else None,
        "created_at": str(r["created_at"]),
        "updated_at": str(r["updated_at"]),
    }


async def expire_overdue_handoffs() -> list[dict[str, Any]]:
    now_iso = settings.now_iso()
    expired_items: list[dict[str, Any]] = []
    async with get_db() as db:
        cur = await db.execute(
            """
            SELECT * FROM bridge_handoffs
            WHERE status IN ('pending', 'sent') AND expires_at <= ?
            """,
            (now_iso,),
        )
        rows = await cur.fetchall()
        await cur.close()
        for r in rows:
            hid = str(r["id"])
            await db.execute(
                "UPDATE bridge_handoffs SET status = 'timeout', updated_at = ? WHERE id = ?",
                (now_iso, hid),
            )
            expired_items.append(
                {
                    "id": hid,
                    "agent_slug": str(r["agent_slug"]),
                    "mode": str(r["handoff_mode"]),
                    "status": "timeout",
                    "reason": "callback_expired",
                }
            )
        if expired_items:
            await db.commit()

    from app.queue_sync import cancel_linked_work_order

    for item in expired_items:
        await cancel_linked_work_order("bridge_handoff", item["id"], reason="핸드오프 만료(timeout)")
        await broker.publish("handoff-timeout", item)
    return expired_items


class ManualCopyBridgeAdapter:
    """Manual copy-and-paste bridge adapter for consumer apps without public A2A APIs."""

    async def dispatch(
        self,
        *,
        agent_slug: str,
        prompt: str,
        run_id: str | None = None,
        webhook_url: str | None = None,
        ttl_minutes: int = 30,
        display_name_override: str | None = None,
        adapter_type_override: str | None = None,
    ) -> dict[str, Any]:
        meta = EXTERNAL_BRIDGE_REGISTRY.get(
            agent_slug.lower(),
            ExternalAgentMeta(agent_slug, display_name_override or agent_slug, "bridge", "manual_copy", "외부 브릿지"),
        )
        hid = f"ho_{uuid.uuid4().hex[:8]}"
        now = settings.now()
        now_iso = now.isoformat(timespec="seconds")
        expires_iso = (now + timedelta(minutes=max(1, ttl_minutes))).isoformat(timespec="seconds")
        display_name = display_name_override or meta.display_name
        adapter_type = adapter_type_override or meta.adapter_type
        formatted_prompt = format_handoff_instruction(display_name, prompt, hid)

        async with get_db() as db:
            await db.execute(
                """
                INSERT INTO bridge_handoffs
                    (id, run_id, agent_slug, display_name, adapter_type, handoff_mode, status,
                     prompt_payload, result_payload, callback_token_hash, webhook_url,
                     expires_at, completed_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'manual_copy', 'pending', ?, NULL, NULL, NULL, ?, NULL, ?, ?)
                """,
                (hid, run_id, meta.slug, display_name, adapter_type, formatted_prompt, expires_iso, now_iso, now_iso),
            )
            await db.commit()
            cur = await db.execute("SELECT * FROM bridge_handoffs WHERE id = ?", (hid,))
            handoff = _row_to_handoff(await cur.fetchone())
            await cur.close()

        await broker.publish(
            "handoff-ready",
            {
                "id": hid,
                "agent_slug": meta.slug,
                "display_name": display_name,
                "mode": "manual_copy",
                "status": "pending",
                "expires_at": expires_iso,
            },
        )
        return handoff


class WebhookConnectorAdapter:
    """Outbound webhook + signed inbound callback adapter for Muse / Manus / Zapier connectors."""

    async def dispatch(
        self,
        *,
        agent_slug: str,
        prompt: str,
        run_id: str | None = None,
        webhook_url: str | None = None,
        ttl_minutes: int = 30,
        display_name_override: str | None = None,
        adapter_type_override: str | None = None,
    ) -> tuple[dict[str, Any], str]:
        meta = EXTERNAL_BRIDGE_REGISTRY.get(
            agent_slug.lower(),
            ExternalAgentMeta(agent_slug, display_name_override or agent_slug, "webhook", "webhook", "외부 웹훅"),
        )
        hid = f"ho_{uuid.uuid4().hex[:8]}"
        raw_token = secrets.token_urlsafe(24)
        token_hash = sha256_hex(raw_token)
        now = settings.now()
        now_iso = now.isoformat(timespec="seconds")
        expires_iso = (now + timedelta(minutes=max(1, ttl_minutes))).isoformat(timespec="seconds")
        display_name = display_name_override or meta.display_name
        adapter_type = adapter_type_override or "webhook"
        clean_webhook = (webhook_url or "").strip() or None
        initial_status = "pending"

        # Best-effort outbound webhook push if webhook_url is provided
        if clean_webhook and clean_webhook.startswith(("http://", "https://")):
            body_bytes = json.dumps(
                {
                    "handoff_id": hid,
                    "run_id": run_id,
                    "agent_slug": meta.slug,
                    "prompt": prompt.strip(),
                    "callback_path": f"/api/bridges/callback/{raw_token}",
                    "expires_at": expires_iso,
                },
                ensure_ascii=False,
            ).encode("utf-8")
            sig = compute_hmac_signature(body_bytes)
            try:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    resp = await client.post(
                        clean_webhook,
                        content=body_bytes,
                        headers={
                            "Content-Type": "application/json",
                            "X-Bridge-Signature": f"sha256={sig}",
                        },
                    )
                    if resp.status_code < 400:
                        initial_status = "sent"
            except Exception as exc:
                logger.warning("Outbound webhook to %s failed (%s); handoff %s stays pending.", clean_webhook, exc, hid)

        async with get_db() as db:
            await db.execute(
                """
                INSERT INTO bridge_handoffs
                    (id, run_id, agent_slug, display_name, adapter_type, handoff_mode, status,
                     prompt_payload, result_payload, callback_token_hash, webhook_url,
                     expires_at, completed_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, 'webhook', ?, ?, NULL, ?, ?, ?, NULL, ?, ?)
                """,
                (
                    hid,
                    run_id,
                    meta.slug,
                    display_name,
                    adapter_type,
                    initial_status,
                    prompt.strip(),
                    token_hash,
                    clean_webhook,
                    expires_iso,
                    now_iso,
                    now_iso,
                ),
            )
            await db.commit()
            cur = await db.execute("SELECT * FROM bridge_handoffs WHERE id = ?", (hid,))
            handoff = _row_to_handoff(await cur.fetchone())
            await cur.close()

        await broker.publish(
            "handoff-ready",
            {
                "id": hid,
                "agent_slug": meta.slug,
                "display_name": display_name,
                "mode": "webhook",
                "status": initial_status,
                "expires_at": expires_iso,
            },
        )
        return handoff, raw_token


manual_bridge_adapter = ManualCopyBridgeAdapter()
webhook_connector_adapter = WebhookConnectorAdapter()
