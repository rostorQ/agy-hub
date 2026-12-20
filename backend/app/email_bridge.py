from __future__ import annotations

import asyncio
from email import message_from_bytes
from email.header import decode_header, make_header
from email.message import EmailMessage
import imaplib
import json
import logging
import re
import smtplib
import time
from typing import Any
import uuid

from app.config import settings
from app.queue_db import queue_db

logger = logging.getLogger(__name__)

ANSWER_MARKER = "--- 답변 작성 (이 아래에 답변을 채워 저장하세요) ---"
ANSWER_MARKER_SHORT = "--- 답변 작성"
ORDER_ID_RE = re.compile(r"\[AI-OFFICE:(wo_[a-f0-9]+)\]", re.IGNORECASE)
INBOX_TASK_RE = re.compile(r"작업명\s*[:：]\s*(.+)")
INBOX_TARGET_RE = re.compile(r"워크\s*대상\s*[:：]\s*@?([a-zA-Z0-9가-힣_-]+)")


EMAIL_CFG_SETTING_KEY = "email_bridge_config_json"


def _apply_email_cfg_to_settings(cfg: dict[str, Any]) -> None:
    if "enabled" in cfg:
        settings.email_bridge_enabled = bool(cfg["enabled"])
    if "imap_host" in cfg:
        settings.email_bridge_imap_host = str(cfg["imap_host"] or "").strip()
    if "imap_port" in cfg:
        try:
            settings.email_bridge_imap_port = int(cfg["imap_port"] or 993)
        except Exception:
            settings.email_bridge_imap_port = 993
    if "smtp_host" in cfg:
        settings.email_bridge_smtp_host = str(cfg["smtp_host"] or "").strip()
    if "smtp_port" in cfg:
        try:
            settings.email_bridge_smtp_port = int(cfg["smtp_port"] or 465)
        except Exception:
            settings.email_bridge_smtp_port = 465
    if "send_on_dispatch" in cfg:
        settings.email_bridge_send_on_dispatch = bool(cfg["send_on_dispatch"])
    if "user" in cfg:
        settings.email_bridge_user = str(cfg["user"] or "").strip()
    if cfg.get("password"):
        settings.email_bridge_password = str(cfg["password"]).strip()
    if "drafts_folder" in cfg:
        settings.email_bridge_drafts_folder = str(cfg["drafts_folder"] or "").strip()
    if "inbox_folder" in cfg:
        settings.email_bridge_inbox_folder = str(cfg["inbox_folder"] or "INBOX").strip() or "INBOX"


async def load_email_bridge_config() -> dict[str, Any]:
    """Load persisted Email Bridge settings from app_settings and apply onto runtime settings."""
    from app.db import get_db, get_setting

    try:
        async with get_db() as db:
            raw = await get_setting(db, EMAIL_CFG_SETTING_KEY)
        if raw:
            data = json.loads(raw)
            if isinstance(data, dict):
                _apply_email_cfg_to_settings(data)
    except Exception as exc:
        logger.debug("Failed to load email_bridge config from DB: %s", exc)
    return get_public_email_bridge_config()


def get_public_email_bridge_config() -> dict[str, Any]:
    """Return Email Bridge config without exposing plaintext password."""
    return {
        "enabled": bool(settings.email_bridge_enabled),
        "configured": is_email_bridge_configured(),
        "imap_host": settings.email_bridge_imap_host or "",
        "imap_port": int(settings.email_bridge_imap_port or 993),
        "smtp_host": settings.email_bridge_smtp_host or "",
        "resolved_smtp_host": resolve_smtp_host(),
        "smtp_port": int(settings.email_bridge_smtp_port or 465),
        "send_on_dispatch": bool(settings.email_bridge_send_on_dispatch),
        "imap_user": settings.email_bridge_user or "",
        "has_password": bool((settings.email_bridge_password or "").strip()),
        "drafts_folder": settings.email_bridge_drafts_folder or "",
        "inbox_folder": settings.email_bridge_inbox_folder or "INBOX",
    }


async def save_email_bridge_config(patch: dict[str, Any]) -> dict[str, Any]:
    """Persist Email Bridge settings in app_settings and apply immediately (no restart needed)."""
    from app.db import get_db, get_setting, set_setting

    existing: dict[str, Any] = {}
    async with get_db() as db:
        raw = await get_setting(db, EMAIL_CFG_SETTING_KEY)
        if raw:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    existing = parsed
            except Exception:
                existing = {}

        merged = {**existing}
        for key in (
            "enabled",
            "imap_host",
            "imap_port",
            "smtp_host",
            "smtp_port",
            "send_on_dispatch",
            "user",
            "drafts_folder",
            "inbox_folder",
        ):
            if key in patch and patch[key] is not None:
                merged[key] = patch[key]

        # Only update password if non-empty (or explicitly cleared via clear_password=True)
        if patch.get("clear_password"):
            merged["password"] = ""
            settings.email_bridge_password = ""
        elif str(patch.get("password") or "").strip():
            merged["password"] = str(patch["password"]).strip()

        await set_setting(db, EMAIL_CFG_SETTING_KEY, json.dumps(merged, ensure_ascii=False))
        await db.commit()

    _apply_email_cfg_to_settings(merged)
    return get_public_email_bridge_config()


def _test_imap_blocking() -> dict[str, Any]:
    imap = _imap_connect()
    try:
        drafts_folder = _resolve_drafts_folder(imap)
        drafts_count, drafts_uidnext = _get_drafts_status(imap, drafts_folder)
        return {
            "ok": True,
            "drafts_folder": drafts_folder,
            "drafts_count": drafts_count,
            "drafts_uidnext": drafts_uidnext,
            "smtp_host": resolve_smtp_host(),
        }
    finally:
        try:
            imap.logout()
        except Exception:
            pass


async def test_email_bridge_connection() -> dict[str, Any]:
    """Test IMAP login and Drafts folder auto-detection using current runtime settings."""
    if not (
        settings.email_bridge_imap_host.strip()
        and settings.email_bridge_user.strip()
        and settings.email_bridge_password.strip()
    ):
        return {"ok": False, "error": "IMAP 호스트, 이메일 계정, 앱 비밀번호를 먼저 입력해 주세요."}
    try:
        res = await asyncio.to_thread(_test_imap_blocking)
        return res
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def is_email_bridge_configured() -> bool:
    return bool(
        settings.email_bridge_enabled
        and settings.email_bridge_imap_host.strip()
        and settings.email_bridge_user.strip()
        and settings.email_bridge_password.strip()
    )


def build_draft_subject(order_id: str, title: str, role_tag: str) -> str:
    clean_title = (title or "작업").strip()[:80]
    clean_role = (role_tag or "general").strip()
    return f"[AI-OFFICE:{order_id}] {clean_title} (@{clean_role})"


ROLE_EMAIL_GUIDES: dict[str, str] = {
    "pickle": "- 매장/병원명, 일시, 인원, 예약 가능 여부, 취소·변경 규정을 명확히 기재하세요.\n- 최종 예약 확정이나 결제 전 확인이 필요하면 [확정 대기]로 표시하세요.",
    "adot_all": "- 통화·조회 요약, 확인 번호, 예매/발급 가능 상태를 항목별로 정리하세요.\n- 본인인증 코드나 비밀번호 등 민감정보 원문은 본문에 남기지 마세요.",
    "eum_cube": "- 적용 가능한 혜택·지원금명, 예상 금액, 신청 기한 및 조건을 bullet 목록으로 요약하세요.",
    "instinct": "- 발신/연락 대상, 전달 내용 요약, 상대 회신 여부를 간결하게 기록하세요.",
    "bird": "- 상품/장소명, 최저가·배송비(또는 예약 가능 시간), 참고 링크를 표 또는 목록으로 정리하세요.",
    "muse": "- 자동화 실행 대상, 처리 건수, 성공/오류 여부, 실행 시각을 요약하세요.",
    "manus": "- 핵심 요약, 비교표(마크다운), 출처 URL을 포함한 보고서 형식으로 작성하세요.",
    "research": "- 핵심 결론 3줄 요약, 비교 항목, 근거·출처를 마크다운으로 정리하세요.",
    "strategy": "- 목표, 핵심 선택지 비교, 추천안 및 실행 일정을 구조화해 작성하세요.",
    "copywriter": "- 타깃 독자, 핵심 메시지, 최종 카피 시안(2~3안)을 구분해 작성하세요.",
    "qa": "- 점검 항목, 통과/실패 결과, 재현 절차 및 수정 제안을 우선순위 순으로 정리하세요.",
}


def resolve_role_guide(role_tag: str) -> str:
    tag = (role_tag or "general").strip().lower()
    if tag in ROLE_EMAIL_GUIDES:
        return ROLE_EMAIL_GUIDES[tag]
    return (
        "- 요청된 지시 내용을 수행한 뒤 핵심 결과를 마크다운으로 간결하게 정리하세요.\n"
        "- 답변은 회신 발송 대신 메일 계정의 임시보관함(Drafts)에 저장해 주세요."
    )


def build_draft_body(
    *,
    order_id: str,
    title: str,
    role_tag: str,
    prompt: str,
    input_files: list[str] | None = None,
    answer_markdown: str = "",
) -> str:
    lines = [
        f"작업번호: {order_id}",
        f"작업명: {title}",
        f"워크대상: @{role_tag}",
    ]
    if input_files:
        lines.append(f"참고파일: {', '.join(input_files)}")
    if not answer_markdown.strip():
        lines.extend(
            [
                "",
                "[역할별 수행·출력 지침]",
                resolve_role_guide(role_tag),
            ]
        )
    lines.extend(
        [
            "",
            "[수신 지시 내용]",
            prompt.strip(),
            "",
            ANSWER_MARKER,
            answer_markdown.strip() if answer_markdown.strip() else "",
        ]
    )
    return "\n".join(lines)


def _strip_email_quotes(text: str) -> str:
    """Remove quoted reply sections (> lines, Original Message, On ... wrote:) from a new draft."""
    lines: list[str] = []
    for line in (text or "").replace("\r\n", "\n").splitlines():
        s = line.strip()
        if s.startswith(">"):
            continue
        if re.match(r"^-{3,}\s*(Original Message|원본 메시지)", s, re.IGNORECASE):
            break
        if re.match(r"^On .+ wrote:\s*$", s, re.IGNORECASE):
            break
        lines.append(line)
    return "\n".join(lines).strip()


def extract_answer_from_draft(body: str, *, allow_full_body: bool = False) -> str:
    """Extract the filled-in answer below ANSWER_MARKER (or full unquoted body for new reply drafts)."""
    text = (body or "").replace("\r\n", "\n")
    idx = text.find(ANSWER_MARKER)
    if idx != -1:
        return text[idx + len(ANSWER_MARKER) :].strip()
    idx2 = text.find(ANSWER_MARKER_SHORT)
    if idx2 != -1:
        after = text[idx2:]
        nl = after.find("\n")
        return after[nl + 1 :].strip() if nl != -1 else ""
    if allow_full_body:
        return _strip_email_quotes(text)
    return ""


def parse_inbox_work_email(subject: str, body: str) -> dict[str, str] | None:
    """Parse an incoming email specifying 작업명 / 워크대상 into a work order spec."""
    subj = (subject or "").strip()
    text = (body or "").replace("\r\n", "\n").strip()

    m_title = INBOX_TASK_RE.search(text)
    m_target = INBOX_TARGET_RE.search(text)

    if not m_title and not m_target:
        # Also allow subject prefix like "[작업] 제목 (@pickle)"
        if not (subj.startswith("[작업]") or subj.startswith("[AI-OFFICE]")):
            return None

    title = (m_title.group(1).strip() if m_title else re.sub(r"^\[(작업|AI-OFFICE)\]\s*", "", subj)).strip()
    target = (m_target.group(1).strip() if m_target else "").strip()

    if not target:
        m_at = re.search(r"@([a-zA-Z0-9_-]+)", subj)
        target = m_at.group(1) if m_at else "general"

    if not title:
        title = "이메일 수신 작업"

    return {
        "title": title[:120],
        "role_tag": target.lower(),
        "prompt": text or title,
    }


def _decode_mime_header(raw: str | None) -> str:
    if not raw:
        return ""
    try:
        return str(make_header(decode_header(raw)))
    except Exception:
        return str(raw)


def _extract_plain_text(msg: Any) -> str:
    if msg.is_multipart():
        for part in msg.walk():
            ctype = part.get_content_type()
            disp = str(part.get("Content-Disposition") or "")
            if ctype == "text/plain" and "attachment" not in disp.lower():
                payload = part.get_payload(decode=True)
                if payload is not None:
                    charset = part.get_content_charset() or "utf-8"
                    return payload.decode(charset, errors="replace")
        return ""
    payload = msg.get_payload(decode=True)
    if payload is None:
        return ""
    charset = msg.get_content_charset() or "utf-8"
    return payload.decode(charset, errors="replace")


def _resolve_drafts_folder(imap: imaplib.IMAP4_SSL) -> str:
    explicit = settings.email_bridge_drafts_folder.strip()
    if explicit:
        return explicit
    # Auto-detect common Drafts mailbox names (Gmail / Naver / Outlook / Standard)
    candidates = ['"[Gmail]/Drafts"', '"[Gmail]/임시보관함"', "Drafts", "INBOX.Drafts"]
    try:
        typ, boxes = imap.list()
        if typ == "OK" and boxes:
            decoded = [b.decode("utf-8", errors="ignore") for b in boxes if isinstance(b, bytes)]
            for line in decoded:
                if "\\Drafts" in line:
                    m = re.search(r'"([^"]+)"\s*$', line)
                    if m:
                        return f'"{m.group(1)}"'
                    parts = line.rsplit(" ", 1)
                    if len(parts) == 2:
                        return parts[1].strip()
    except Exception:
        pass
    for cand in candidates:
        try:
            typ, _ = imap.select(cand, readonly=True)
            if typ == "OK":
                return cand
        except Exception:
            continue
    return "Drafts"


def _imap_connect() -> imaplib.IMAP4_SSL:
    imap = imaplib.IMAP4_SSL(settings.email_bridge_imap_host.strip(), int(settings.email_bridge_imap_port or 993))
    imap.login(settings.email_bridge_user.strip(), settings.email_bridge_password.strip())
    return imap


def resolve_smtp_host() -> str:
    explicit = settings.email_bridge_smtp_host.strip()
    if explicit:
        return explicit
    imap_host = settings.email_bridge_imap_host.strip()
    if imap_host.lower().startswith("imap."):
        return "smtp." + imap_host[5:]
    return imap_host


def _send_email_blocking(
    *,
    order_id: str,
    title: str,
    role_tag: str,
    prompt: str,
    input_files: list[str] | None = None,
    to_addr: str = "",
) -> dict[str, Any]:
    smtp_host = resolve_smtp_host()
    smtp_port = int(settings.email_bridge_smtp_port or 465)
    user = settings.email_bridge_user.strip()
    password = settings.email_bridge_password.strip()
    recipient = to_addr.strip() or user

    msg = EmailMessage()
    msg["From"] = user
    msg["To"] = recipient
    msg["Subject"] = build_draft_subject(order_id, title, role_tag)
    msg["X-AI-Office-Order-ID"] = order_id
    msg.set_content(
        build_draft_body(
            order_id=order_id,
            title=title,
            role_tag=role_tag,
            prompt=prompt,
            input_files=input_files,
        ),
        charset="utf-8",
    )

    if smtp_port == 465:
        with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=20) as smtp:
            smtp.login(user, password)
            smtp.send_message(msg)
    else:
        with smtplib.SMTP(smtp_host, smtp_port, timeout=20) as smtp:
            smtp.ehlo()
            smtp.starttls()
            smtp.ehlo()
            smtp.login(user, password)
            smtp.send_message(msg)

    return {"ok": True, "smtp_host": smtp_host, "to": recipient, "subject": msg["Subject"]}


async def send_work_order_email(
    *,
    order_id: str,
    title: str,
    role_tag: str,
    prompt: str,
    input_files: list[str] | None = None,
    to_addr: str = "",
) -> dict[str, Any]:
    """Send a work-order instruction email via SMTP when dispatching a task to an 이메일브릿지 agent."""
    now_iso = settings.now_iso()
    subject = build_draft_subject(order_id, title, role_tag)
    body = build_draft_body(
        order_id=order_id,
        title=title,
        role_tag=role_tag,
        prompt=prompt,
        input_files=input_files,
    )
    recipient = to_addr.strip() or settings.email_bridge_user.strip()

    result: dict[str, Any] = {
        "ok": False,
        "sent_via_smtp": False,
        "to": recipient,
        "subject": subject,
        "body": body,
    }
    if is_email_bridge_configured() and settings.email_bridge_send_on_dispatch:
        try:
            smtp_res = await asyncio.to_thread(
                _send_email_blocking,
                order_id=order_id,
                title=title,
                role_tag=role_tag,
                prompt=prompt,
                input_files=input_files,
                to_addr=recipient,
            )
            result["ok"] = bool(smtp_res.get("ok"))
            result["sent_via_smtp"] = bool(smtp_res.get("ok"))
            result["smtp_host"] = smtp_res.get("smtp_host", "")
        except Exception as exc:
            logger.warning("Email Bridge SMTP send failed for %s: %s", order_id, exc)
            result["error"] = str(exc)
    else:
        result["error"] = "SMTP 미설정 (로컬 발송 기록만 저장됨)"

    try:
        await queue_db.execute(
            """
            INSERT INTO channel_deliveries(
                id, order_id, channel_type, external_ref, callback_token_hash,
                direction, delivery_status, raw_payload, expires_at, created_at
            ) VALUES (?, ?, 'email', ?, NULL, 'outbound', ?, ?, NULL, ?)
            """,
            (
                f"del_{uuid.uuid4().hex[:10]}",
                order_id,
                subject[:200],
                "email_sent" if result["sent_via_smtp"] else "email_queued_local",
                json.dumps(
                    {
                        "to_addr": recipient,
                        "subject": subject,
                        "sent_via_smtp": result["sent_via_smtp"],
                        "body_preview": body[:600],
                    },
                    ensure_ascii=False,
                ),
                now_iso,
            ),
        )
    except Exception as exc:
        logger.debug("Failed to log outbound email send for %s: %s", order_id, exc)

    return result


def _append_draft_blocking(
    *,
    order_id: str,
    title: str,
    role_tag: str,
    prompt: str,
    input_files: list[str] | None = None,
    to_addr: str = "",
    answer_markdown: str = "",
    in_reply_to: str = "",
    replace_existing: bool = False,
) -> dict[str, Any]:
    msg = EmailMessage()
    msg["From"] = settings.email_bridge_user.strip()
    msg["To"] = to_addr.strip() or settings.email_bridge_user.strip()
    prefix = "Re: " if answer_markdown.strip() else ""
    msg["Subject"] = f"{prefix}{build_draft_subject(order_id, title, role_tag)}"
    msg["X-AI-Office-Order-ID"] = order_id
    if answer_markdown.strip():
        msg["X-AI-Office-Answered"] = "true"
    if in_reply_to.strip():
        msg["In-Reply-To"] = in_reply_to.strip()
        msg["References"] = in_reply_to.strip()
    msg.set_content(
        build_draft_body(
            order_id=order_id,
            title=title,
            role_tag=role_tag,
            prompt=prompt,
            input_files=input_files,
            answer_markdown=answer_markdown,
        ),
        charset="utf-8",
    )

    imap = _imap_connect()
    try:
        folder = _resolve_drafts_folder(imap)
        if replace_existing:
            try:
                dtyp, _ = imap.select(folder)
                if dtyp == "OK":
                    styp, data = imap.search(None, "HEADER", "X-AI-Office-Order-ID", order_id)
                    if styp == "OK" and data and data[0]:
                        for uid in data[0].split():
                            imap.store(uid, "+FLAGS", "\\Deleted")
                        imap.expunge()
            except Exception:
                pass
        typ, data = imap.append(
            folder,
            "(\\Draft)",
            imaplib.Time2Internaldate(time.time()),
            msg.as_bytes(),
        )
        ok = typ == "OK"
        return {"ok": ok, "folder": folder, "subject": msg["Subject"], "detail": str(data)}
    finally:
        try:
            imap.logout()
        except Exception:
            pass


async def save_work_order_to_email_draft(
    *,
    order_id: str,
    title: str,
    role_tag: str,
    prompt: str,
    input_files: list[str] | None = None,
    to_addr: str = "",
    answer_markdown: str = "",
    in_reply_to: str = "",
    replace_existing: bool = False,
) -> dict[str, Any]:
    """Save a work order (or completed answer) as a Draft in the configured IMAP 임시보관함."""
    now_iso = settings.now_iso()
    prefix = "Re: " if answer_markdown.strip() else ""
    subject = f"{prefix}{build_draft_subject(order_id, title, role_tag)}"
    body = build_draft_body(
        order_id=order_id,
        title=title,
        role_tag=role_tag,
        prompt=prompt,
        input_files=input_files,
        answer_markdown=answer_markdown,
    )

    result: dict[str, Any] = {
        "ok": False,
        "saved_to_imap": False,
        "has_answer": bool(answer_markdown.strip()),
        "subject": subject,
        "body": body,
        "folder": "Drafts",
    }
    if is_email_bridge_configured():
        try:
            imap_res = await asyncio.to_thread(
                _append_draft_blocking,
                order_id=order_id,
                title=title,
                role_tag=role_tag,
                prompt=prompt,
                input_files=input_files,
                to_addr=to_addr,
                answer_markdown=answer_markdown,
                in_reply_to=in_reply_to,
                replace_existing=replace_existing,
            )
            result["ok"] = bool(imap_res.get("ok"))
            result["saved_to_imap"] = bool(imap_res.get("ok"))
            result["folder"] = str(imap_res.get("folder") or "Drafts")
        except Exception as exc:
            logger.warning("Email Bridge IMAP draft append failed for %s: %s", order_id, exc)
            result["error"] = str(exc)
    else:
        result["error"] = "IMAP 미설정 (로컬 초안만 기록됨)"

    # Record email draft in queue-db channel_deliveries
    delivery_status = (
        ("draft_answered" if result["saved_to_imap"] else "draft_answered_local")
        if answer_markdown.strip()
        else ("draft_created" if result["saved_to_imap"] else "draft_local")
    )
    try:
        await queue_db.execute(
            """
            INSERT INTO channel_deliveries(
                id, order_id, channel_type, external_ref, callback_token_hash,
                direction, delivery_status, raw_payload, expires_at, created_at
            ) VALUES (?, ?, 'email', ?, NULL, 'outbound', ?, ?, NULL, ?)
            """,
            (
                f"del_{uuid.uuid4().hex[:10]}",
                order_id,
                subject[:200],
                delivery_status,
                json.dumps(
                    {
                        "folder": result["folder"],
                        "subject": subject,
                        "to_addr": to_addr,
                        "in_reply_to": in_reply_to,
                        "has_answer": bool(answer_markdown.strip()),
                        "body_preview": body[:600],
                    },
                    ensure_ascii=False,
                ),
                now_iso,
            ),
        )
    except Exception as exc:
        logger.debug("Failed to log email delivery for %s: %s", order_id, exc)

    return result


async def maybe_save_completed_answer_to_email_draft(
    order: dict[str, Any],
    *,
    completed_by: str = "",
) -> dict[str, Any] | None:
    """When a work order originated from (or linked to) email completes, write its answer into 임시보관함(Drafts).
    Skips if the answer itself was just collected from Drafts (completed_by == 'email-bridge'),
    because those instruction + draft emails are cleaned up immediately instead.
    """
    if (completed_by or "").strip().lower() == "email-bridge":
        return None
    order_id = str(order.get("id") or "").strip()
    answer = str(order.get("result_markdown") or "").strip()
    if not order_id or not answer:
        return None

    rows = await queue_db.fetch_all(
        """
        SELECT direction, delivery_status, raw_payload
        FROM channel_deliveries
        WHERE order_id = ? AND channel_type = 'email'
        ORDER BY created_at DESC
        LIMIT 5
        """,
        (order_id,),
    )
    if not rows:
        return None
    # Avoid duplicate draft_answered saves
    if any(str(r.get("delivery_status") or "").startswith("draft_answered") for r in rows):
        return None

    to_addr = ""
    in_reply_to = ""
    for r in rows:
        try:
            meta = json.loads(str(r.get("raw_payload") or "{}"))
            if isinstance(meta, dict):
                to_addr = to_addr or str(meta.get("from_addr") or meta.get("to_addr") or "")
                in_reply_to = in_reply_to or str(meta.get("message_id") or meta.get("in_reply_to") or "")
        except Exception:
            continue

    return await save_work_order_to_email_draft(
        order_id=order_id,
        title=str(order.get("title") or "작업"),
        role_tag=str(order.get("role_tag") or "general"),
        prompt=str(order.get("prompt") or ""),
        input_files=list(order.get("input_files") or []),
        to_addr=to_addr,
        answer_markdown=answer,
        in_reply_to=in_reply_to,
        replace_existing=True,
    )


def _get_drafts_status(imap: imaplib.IMAP4_SSL, drafts_folder: str) -> tuple[int, int]:
    """Lightweight IMAP STATUS query returning (messages_count, uidnext)."""
    try:
        typ, data = imap.status(drafts_folder, "(MESSAGES UIDNEXT)")
        if typ == "OK" and data and data[0]:
            raw = data[0].decode("utf-8", errors="ignore") if isinstance(data[0], bytes) else str(data[0])
            m_cnt = re.search(r"MESSAGES\s+(\d+)", raw, re.IGNORECASE)
            m_uid = re.search(r"UIDNEXT\s+(\d+)", raw, re.IGNORECASE)
            return (
                int(m_cnt.group(1)) if m_cnt else 0,
                int(m_uid.group(1)) if m_uid else 0,
            )
    except Exception as exc:
        logger.debug("IMAP STATUS failed on %s: %s", drafts_folder, exc)
    return (0, 0)


async def get_drafts_cursor() -> tuple[int, int]:
    """Load persisted (last_drafts_count, last_drafts_uidnext) from app_settings."""
    from app.db import get_db, get_setting

    try:
        async with get_db() as db:
            c_raw = await get_setting(db, "email_bridge_drafts_count")
            u_raw = await get_setting(db, "email_bridge_drafts_uidnext")
            return (int(c_raw) if c_raw is not None else -1, int(u_raw) if u_raw is not None else 0)
    except Exception:
        return (-1, 0)


async def save_drafts_cursor(count: int, uidnext: int) -> None:
    from app.db import get_db, set_setting

    try:
        async with get_db() as db:
            await set_setting(db, "email_bridge_drafts_count", str(max(0, int(count))))
            await set_setting(db, "email_bridge_drafts_uidnext", str(max(0, int(uidnext))))
            await db.commit()
    except Exception as exc:
        logger.debug("Failed to save email_bridge drafts cursor: %s", exc)


def _poll_imap_blocking(last_drafts_count: int = -1, last_drafts_uidnext: int = 0) -> dict[str, Any]:
    """Read INBOX for new task emails, and check Drafts count/UIDNEXT increase to fetch new answer drafts."""
    imap = _imap_connect()
    inbox_items: list[dict[str, str]] = []
    draft_answers: list[dict[str, str]] = []
    drafts_count = 0
    drafts_uidnext = 0
    drafts_increased = False
    try:
        # 1) Poll INBOX for UNSEEN emails with 작업명 / 워크대상
        inbox_folder = settings.email_bridge_inbox_folder.strip() or "INBOX"
        typ, _ = imap.select(inbox_folder)
        if typ == "OK":
            styp, data = imap.search(None, "UNSEEN")
            if styp == "OK" and data and data[0]:
                uids = data[0].split()[-20:]
                for uid in uids:
                    ftyp, msg_data = imap.fetch(uid, "(RFC822)")
                    if ftyp != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
                        continue
                    msg = message_from_bytes(msg_data[0][1])
                    subj = _decode_mime_header(msg.get("Subject"))
                    if str(msg.get("X-AI-Office-Answered") or "").strip().lower() == "true":
                        continue
                    body = _extract_plain_text(msg)
                    parsed = parse_inbox_work_email(subj, body)
                    if parsed:
                        parsed["from"] = _decode_mime_header(msg.get("From"))
                        parsed["message_id"] = str(msg.get("Message-ID") or "")
                        inbox_items.append(parsed)
                        imap.store(uid, "+FLAGS", "\\Seen")

        # 2) Lightweight check on Drafts (임시보관함): fetch ONLY when MESSAGES or UIDNEXT increased
        drafts_folder = _resolve_drafts_folder(imap)
        drafts_count, drafts_uidnext = _get_drafts_status(imap, drafts_folder)
        is_initialized = last_drafts_count >= 0
        drafts_increased = is_initialized and (
            drafts_count > last_drafts_count or (last_drafts_uidnext > 0 and drafts_uidnext > last_drafts_uidnext)
        )

        if drafts_increased:
            dtyp, _ = imap.select(drafts_folder, readonly=True)
            if dtyp == "OK":
                new_uids: list[bytes] = []
                if last_drafts_uidnext > 0:
                    styp, data = imap.uid("search", None, f"UID {last_drafts_uidnext}:*")
                    if styp == "OK" and data and data[0]:
                        new_uids = [u for u in data[0].split() if int(u) >= last_drafts_uidnext]
                if not new_uids:
                    delta = max(1, drafts_count - max(0, last_drafts_count))
                    styp, data = imap.uid("search", None, "ALL")
                    if styp == "OK" and data and data[0]:
                        new_uids = data[0].split()[-min(max(delta, 3), 15) :]

                for uid in new_uids:
                    ftyp, msg_data = imap.uid("fetch", uid, "(RFC822)")
                    if ftyp != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
                        continue
                    msg = message_from_bytes(msg_data[0][1])
                    if str(msg.get("X-AI-Office-Answered") or "").strip().lower() == "true":
                        continue
                    subj = _decode_mime_header(msg.get("Subject"))
                    body = _extract_plain_text(msg)
                    m_id = ORDER_ID_RE.search(subj) or ORDER_ID_RE.search(body)
                    header_oid = str(msg.get("X-AI-Office-Order-ID") or "").strip()
                    order_id = m_id.group(1) if m_id else header_oid
                    answer = extract_answer_from_draft(body, allow_full_body=True)
                    if len(answer) >= 5:
                        draft_answers.append(
                            {
                                "order_id": order_id,
                                "answer": answer,
                                "subject": subj,
                                "draft_uid": uid.decode("ascii", errors="ignore") if isinstance(uid, bytes) else str(uid),
                                "in_reply_to": str(msg.get("In-Reply-To") or "").strip(),
                            }
                        )

        return {
            "ok": True,
            "inbox_items": inbox_items,
            "draft_answers": draft_answers,
            "drafts_folder": drafts_folder,
            "drafts_count": drafts_count,
            "drafts_uidnext": drafts_uidnext,
            "drafts_increased": drafts_increased,
        }
    finally:
        try:
            imap.logout()
        except Exception:
            pass


async def _resolve_order_id_for_draft(ans: dict[str, str]) -> str:
    """Resolve work_order id from explicit tag or fallback title match against open orders."""
    oid = (ans.get("order_id") or "").strip()
    if oid:
        return oid

    clean_subj = re.sub(r"^(Re|Fwd|Fw|답장|전달)\s*[:：]\s*", "", (ans.get("subject") or "").strip(), flags=re.IGNORECASE)
    clean_subj = re.sub(r"\(@[^)]+\)\s*$", "", clean_subj).strip().lower()
    if len(clean_subj) < 2:
        return ""

    open_orders = await queue_db.fetch_all(
        """
        SELECT id, title FROM work_orders
        WHERE status IN ('pending', 'working')
        ORDER BY updated_at DESC
        LIMIT 25
        """
    )
    for r in open_orders:
        t = str(r.get("title") or "").strip().lower()
        if t and (t in clean_subj or clean_subj in t):
            return str(r["id"])
    return ""


def _resolve_sent_folder(imap: imaplib.IMAP4_SSL) -> str | None:
    """Best-effort detection of Sent mailbox (Gmail / Naver / Outlook / Standard)."""
    try:
        typ, boxes = imap.list()
        if typ == "OK" and boxes:
            for b in boxes:
                line = b.decode("utf-8", errors="ignore") if isinstance(b, bytes) else str(b)
                if "\\Sent" in line:
                    m = re.search(r'"([^"]+)"\s*$', line)
                    if m:
                        return f'"{m.group(1)}"'
                    parts = line.rsplit(" ", 1)
                    if len(parts) == 2:
                        return parts[1].strip()
    except Exception:
        pass
    for cand in ('"[Gmail]/Sent Mail"', '"Sent Messages"', "Sent", "INBOX.Sent"):
        try:
            typ, _ = imap.select(cand, readonly=True)
            if typ == "OK":
                return cand
        except Exception:
            continue
    return None


def _delete_uids_in_folder(
    imap: imaplib.IMAP4_SSL,
    folder: str,
    *,
    order_id: str,
    message_ids: list[str],
    explicit_uid: str = "",
) -> int:
    """Delete matching messages (by explicit UID, X-AI-Office-Order-ID, Subject tag, or Message-ID) and EXPUNGE."""
    deleted = 0
    try:
        typ, _ = imap.select(folder)
        if typ != "OK":
            return 0

        target_uids: set[bytes] = set()
        if explicit_uid.strip():
            target_uids.add(explicit_uid.strip().encode("ascii", errors="ignore"))

        queries: list[tuple[str, ...]] = []
        if order_id.strip():
            queries.append(("HEADER", "X-AI-Office-Order-ID", order_id.strip()))
            queries.append(("SUBJECT", f"[AI-OFFICE:{order_id.strip()}]"))
        for mid in message_ids:
            clean_mid = (mid or "").strip()
            if clean_mid:
                queries.append(("HEADER", "Message-ID", clean_mid))

        for q in queries:
            try:
                styp, data = imap.uid("search", None, *q)
                if styp == "OK" and data and data[0]:
                    for u in data[0].split():
                        target_uids.add(u)
            except Exception:
                continue

        for u in target_uids:
            try:
                styp, _ = imap.uid("store", u, "+FLAGS", "(\\Deleted)")
                if styp == "OK":
                    deleted += 1
            except Exception:
                continue

        if deleted > 0:
            imap.expunge()
    except Exception as exc:
        logger.debug("IMAP cleanup failed in %s for %s: %s", folder, order_id, exc)
    return deleted


def _cleanup_order_emails_blocking(
    *,
    order_id: str,
    draft_uid: str = "",
    message_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Delete both the processed draft email (임시메일) and the instruction email (지시메일) after completion."""
    imap = _imap_connect()
    mids = [m for m in (message_ids or []) if (m or "").strip()]
    try:
        drafts_folder = _resolve_drafts_folder(imap)
        inbox_folder = settings.email_bridge_inbox_folder.strip() or "INBOX"
        sent_folder = _resolve_sent_folder(imap)

        deleted_drafts = _delete_uids_in_folder(
            imap,
            drafts_folder,
            order_id=order_id,
            message_ids=[],
            explicit_uid=draft_uid,
        )
        deleted_inbox = _delete_uids_in_folder(
            imap,
            inbox_folder,
            order_id=order_id,
            message_ids=mids,
        )
        deleted_sent = 0
        if sent_folder and sent_folder not in (inbox_folder, drafts_folder):
            deleted_sent = _delete_uids_in_folder(
                imap,
                sent_folder,
                order_id=order_id,
                message_ids=mids,
            )

        # Re-read Drafts status AFTER deletion so cursor reflects clean count
        drafts_count, drafts_uidnext = _get_drafts_status(imap, drafts_folder)
        return {
            "ok": True,
            "deleted_drafts": deleted_drafts,
            "deleted_inbox": deleted_inbox,
            "deleted_sent": deleted_sent,
            "drafts_count": drafts_count,
            "drafts_uidnext": drafts_uidnext,
        }
    finally:
        try:
            imap.logout()
        except Exception:
            pass


async def cleanup_completed_order_emails(
    order_id: str,
    *,
    draft_uid: str = "",
    extra_message_ids: list[str] | None = None,
) -> dict[str, Any]:
    """Delete instruction + draft emails for a completed work order and record cleanup."""
    if not is_email_bridge_configured():
        return {"ok": False, "deleted_drafts": 0, "deleted_inbox": 0, "deleted_sent": 0}

    mids: list[str] = [m for m in (extra_message_ids or []) if (m or "").strip()]
    try:
        rows = await queue_db.fetch_all(
            "SELECT raw_payload FROM channel_deliveries WHERE order_id = ? AND channel_type = 'email'",
            (order_id,),
        )
        for r in rows:
            try:
                meta = json.loads(str(r.get("raw_payload") or "{}"))
                if isinstance(meta, dict):
                    for k in ("message_id", "in_reply_to"):
                        val = str(meta.get(k) or "").strip()
                        if val and val not in mids:
                            mids.append(val)
            except Exception:
                continue
    except Exception:
        pass

    res = await asyncio.to_thread(
        _cleanup_order_emails_blocking,
        order_id=order_id,
        draft_uid=draft_uid,
        message_ids=mids,
    )
    try:
        await queue_db.execute(
            """
            INSERT INTO channel_deliveries(
                id, order_id, channel_type, external_ref, callback_token_hash,
                direction, delivery_status, raw_payload, expires_at, created_at
            ) VALUES (?, ?, 'email', ?, NULL, 'inbound', 'cleaned_up', ?, NULL, ?)
            """,
            (
                f"del_{uuid.uuid4().hex[:10]}",
                order_id,
                f"삭제완료 (임시 {res['deleted_drafts']} / 수신 {res['deleted_inbox']} / 발신 {res['deleted_sent']})",
                json.dumps(res, ensure_ascii=False),
                settings.now_iso(),
            ),
        )
    except Exception:
        pass
    return res


async def sync_email_bridge() -> dict[str, Any]:
    """Run one sync cycle:
    1) INBOX emails with 작업명/워크대상 -> enqueue work_order.
    2) Drafts count/UIDNEXT increased -> fetch ONLY new draft(s), complete matching work_order,
       and delete both the instruction email and the processed draft email.
    """
    if not is_email_bridge_configured():
        return {"ok": False, "configured": False, "created_from_inbox": 0, "completed_from_drafts": 0}

    last_count, last_uidnext = await get_drafts_cursor()
    poll = await asyncio.to_thread(_poll_imap_blocking, last_count, last_uidnext)
    created_ids: list[str] = []
    completed_ids: list[str] = []
    cleaned_count = 0
    new_count = int(poll.get("drafts_count") or 0)
    new_uidnext = int(poll.get("drafts_uidnext") or 0)

    from app.routers.work_orders import (
        WorkOrderCompleteRequest,
        WorkOrderCreateRequest,
        complete_work_order,
        create_work_order,
    )

    for item in poll.get("inbox_items", []):
        idem = f"email_inbox:{item['message_id']}" if item.get("message_id") else None
        order = await create_work_order(
            WorkOrderCreateRequest(
                title=item["title"],
                prompt=item["prompt"],
                role_tag=item["role_tag"],
                idempotency_key=idem,
                cost_tier="oauth_free",
            )
        )
        # Record inbound email metadata so completion/cleanup can locate the instruction email
        try:
            await queue_db.execute(
                """
                INSERT INTO channel_deliveries(
                    id, order_id, channel_type, external_ref, callback_token_hash,
                    direction, delivery_status, raw_payload, expires_at, created_at
                ) VALUES (?, ?, 'email', ?, NULL, 'inbound', 'received', ?, NULL, ?)
                """,
                (
                    f"del_{uuid.uuid4().hex[:10]}",
                    order["id"],
                    item["title"][:200],
                    json.dumps(
                        {"from_addr": item.get("from") or "", "message_id": item.get("message_id") or ""},
                        ensure_ascii=False,
                    ),
                    settings.now_iso(),
                ),
            )
        except Exception:
            pass
        created_ids.append(order["id"])

    for ans in poll.get("draft_answers", []):
        oid = await _resolve_order_id_for_draft(ans)
        if not oid:
            continue
        row = await queue_db.fetch_one("SELECT status FROM work_orders WHERE id = ?", (oid,))
        if not row or str(row["status"]) in ("completed", "cancelled"):
            continue
        res = await complete_work_order(
            oid,
            WorkOrderCompleteRequest(
                agent_id="email-bridge",
                result_markdown=ans["answer"],
            ),
        )
        if res.get("quality_passed"):
            completed_ids.append(oid)
            # Delete both the instruction email (INBOX/Sent) and the processed draft email (Drafts)
            try:
                cleanup = await cleanup_completed_order_emails(
                    oid,
                    draft_uid=ans.get("draft_uid", ""),
                    extra_message_ids=[ans.get("in_reply_to", "")],
                )
                if cleanup.get("ok"):
                    cleaned_count += int(cleanup.get("deleted_drafts") or 0) + int(cleanup.get("deleted_inbox") or 0)
                    new_count = int(cleanup.get("drafts_count") or 0)
                    new_uidnext = int(cleanup.get("drafts_uidnext") or new_uidnext)
            except Exception as exc:
                logger.warning("Email cleanup failed for %s: %s", oid, exc)

    # Persist updated Drafts count & UIDNEXT baseline (reflecting post-deletion clean state)
    if new_count != last_count or new_uidnext != last_uidnext:
        await save_drafts_cursor(new_count, new_uidnext)

    return {
        "ok": True,
        "configured": True,
        "drafts_folder": poll.get("drafts_folder", "Drafts"),
        "drafts_count": new_count,
        "drafts_uidnext": new_uidnext,
        "drafts_increased": bool(poll.get("drafts_increased")),
        "created_from_inbox": len(created_ids),
        "completed_from_drafts": len(completed_ids),
        "cleaned_emails": cleaned_count,
        "created_ids": created_ids,
        "completed_ids": completed_ids,
    }
