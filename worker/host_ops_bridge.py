#!/usr/bin/env python3
"""Lightweight Host Ops Bridge for Agy Hub.

Polls Agy Hub for non-destructive host/Docker commands (e.g. docker ps, docker logs,
docker exec, chown, daemon restart) and executes them on the host without exposing
any inbound port.

Deletion & destructive commands are HARD-BLOCKED both on the server and locally here.
Uses Python standard library only (zero external dependencies).
"""

from __future__ import annotations

import json
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from typing import Any

HUB_URL = os.environ.get("AGY_HUB_URL", "http://127.0.0.1:7683").rstrip("/")
WORKER_TOKEN = os.environ.get("AGY_WORKER_TOKEN", "").strip()
AGENT_ID = os.environ.get("OPS_AGENT_ID", "host-main").strip() or "host-main"
DEFAULT_WORKDIR = os.environ.get("OPS_WORKDIR", "/opt/stacks").strip() or "/"
POLL_INTERVAL = float(os.environ.get("OPS_POLL_INTERVAL", "1.0"))
CMD_TIMEOUT = int(os.environ.get("OPS_CMD_TIMEOUT", "120"))
MAX_OUTPUT_CHARS = 100_000

_stop_event = threading.Event()

# Mirror of server-side blocklist (defense-in-depth)
_BLOCKED_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?:^|[;&|(`]\s*)(?:sudo\s+)?(?:/[\w/.-]*/)?(?:rm|rmdir|unlink|shred|srm|wipe)\b", re.IGNORECASE), "파일·폴더 삭제 명령(rm/rmdir/unlink/shred)은 차단되어 있습니다."),
    (re.compile(r"\bfind\b[^\n;|&]*\s-delete\b", re.IGNORECASE), "find -delete 삭제 옵션은 차단되어 있습니다."),
    (re.compile(r"\brsync\b[^\n;|&]*\s--delete(?:-[a-z]+)?\b", re.IGNORECASE), "rsync --delete 삭제 옵션은 차단되어 있습니다."),
    (re.compile(r"\b(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted|wipefs|truncate)\b", re.IGNORECASE), "디스크 포맷·파일 절단 명령은 차단되어 있습니다."),
    (re.compile(r"\bdd\b[^\n;|&]*\bof=", re.IGNORECASE), "dd 쓰기 명령은 차단되어 있습니다."),
    (re.compile(r"\bdocker\s+(?:container\s+|image\s+|volume\s+|network\s+)?(?:rm|rmi|prune)\b", re.IGNORECASE), "Docker 삭제·정리(rm/rmi/prune) 명령은 차단되어 있습니다."),
    (re.compile(r"\bdocker\s+system\s+prune\b", re.IGNORECASE), "Docker system prune 명령은 차단되어 있습니다."),
    (re.compile(r"\bdocker(?:\s+compose|-compose)\s+down\b[^\n;|&]*(?:-v|--volumes|--rmi)", re.IGNORECASE), "docker compose 볼륨/이미지 삭제 옵션은 차단되어 있습니다."),
    (re.compile(r"\bgit\s+(?:clean\b[^\n;|&]*-f|reset\s+--hard)\b", re.IGNORECASE), "git 파괴적 초기화/삭제 명령은 차단되어 있습니다."),
    (re.compile(r"\b(?:shutdown|reboot|poweroff|halt)\b", re.IGNORECASE), "호스트 전원/재부팅 명령은 차단되어 있습니다."),
    (re.compile(r"\b(?:drop\s+(?:table|database)|truncate\s+table)\b", re.IGNORECASE), "DB 테이블/데이터베이스 삭제 명령은 차단되어 있습니다."),
    (re.compile(r"(?:^|[;&|]\s*):\s*>", re.IGNORECASE), "파일 비우기(: >) 명령은 차단되어 있습니다."),
]


def _log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] [host-ops:{AGENT_ID}] {msg}", flush=True)


def _validate_safe_command(command: str) -> str | None:
    clean = (command or "").strip()
    if not clean:
        return "실행할 명령어가 비어 있습니다."
    for pattern, reason in _BLOCKED_PATTERNS:
        if pattern.search(clean):
            return reason
    return None


def _api_request(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    url = f"{HUB_URL}{path}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {WORKER_TOKEN}",
            "Content-Type": "application/json",
            "User-Agent": "agy-hub-host-ops/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else {}


def _execute_command(cmd_obj: dict[str, Any]) -> None:
    cmd_id = int(cmd_obj["id"])
    command = str(cmd_obj.get("command") or "").strip()
    workdir = str(cmd_obj.get("workdir") or "").strip() or DEFAULT_WORKDIR
    if not os.path.isdir(workdir):
        workdir = "/"

    blocked = _validate_safe_command(command)
    if blocked:
        _log(f"BLOCKED cmd #{cmd_id}: {command[:80]} -> {blocked}")
        _api_request(
            "POST",
            f"/api/ops/agent/complete/{cmd_id}",
            {"status": "blocked", "exit_code": 126, "stdout": "", "stderr": blocked},
        )
        return

    _log(f"Running cmd #{cmd_id} (cwd={workdir}): {command[:120]}")
    try:
        proc = subprocess.run(
            ["/bin/bash", "-lc", command],
            cwd=workdir,
            capture_output=True,
            text=True,
            timeout=CMD_TIMEOUT,
        )
        stdout = (proc.stdout or "")[:MAX_OUTPUT_CHARS]
        stderr = (proc.stderr or "")[:MAX_OUTPUT_CHARS]
        status_str = "done" if proc.returncode == 0 else "failed"
        _api_request(
            "POST",
            f"/api/ops/agent/complete/{cmd_id}",
            {
                "status": status_str,
                "exit_code": proc.returncode,
                "stdout": stdout,
                "stderr": stderr,
            },
        )
        _log(f"Finished cmd #{cmd_id} -> exit={proc.returncode}")
    except subprocess.TimeoutExpired as exc:
        stdout = (exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or ""))[:MAX_OUTPUT_CHARS]
        stderr = f"실행 시간({CMD_TIMEOUT}초)을 초과했습니다."
        _api_request(
            "POST",
            f"/api/ops/agent/complete/{cmd_id}",
            {"status": "failed", "exit_code": 124, "stdout": stdout, "stderr": stderr},
        )
    except Exception as exc:
        _api_request(
            "POST",
            f"/api/ops/agent/complete/{cmd_id}",
            {"status": "failed", "exit_code": 1, "stdout": "", "stderr": str(exc)},
        )


def main() -> None:
    if not WORKER_TOKEN:
        print(
            "Error: AGY_WORKER_TOKEN 환경 변수가 필요합니다.\n"
            "Agy Hub 웹 UI → [설정 › 보안] → API 키 발급(agy:worker 권한) 후 설정하세요.",
            file=sys.stderr,
        )
        sys.exit(1)

    def _handle_sig(_signum: int, _frame: Any) -> None:
        _log("Shutdown signal received.")
        _stop_event.set()

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    hostname = socket.gethostname()
    claim_payload = {
        "agent_id": AGENT_ID,
        "hostname": hostname,
        "workdir": DEFAULT_WORKDIR,
    }
    _log(f"Connected to {HUB_URL} (agent={AGENT_ID}, host={hostname}, cwd={DEFAULT_WORKDIR})")

    while not _stop_event.is_set():
        try:
            res = _api_request("POST", "/api/ops/agent/claim", claim_payload)
            cmd = res.get("command")
            if cmd:
                _execute_command(cmd)
                continue
        except urllib.error.HTTPError as exc:
            _log(f"HTTP error {exc.code}: {exc.reason}")
        except Exception as exc:
            _log(f"Poll error: {exc}")

        _stop_event.wait(POLL_INTERVAL)


if __name__ == "__main__":
    main()
