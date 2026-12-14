#!/usr/bin/env python3
"""Simple CLI helper to send a rich notification to Agy Hub (replaces Telegram sendMessage)."""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request


def main() -> None:
    parser = argparse.ArgumentParser(description="Send a push notification to Agy Hub")
    parser.add_argument("--url", default=os.environ.get("AGY_HUB_URL", "http://127.0.0.1:7683"))
    parser.add_argument("--token", default=os.environ.get("AGY_PUSH_TOKEN", ""))
    parser.add_argument("--topic", default="general", help="Topic slug (e.g. system, alerts, agy)")
    parser.add_argument("--title", required=True, help="Notification title")
    parser.add_argument("--body", default="", help="Markdown/JSON/Text body (or pass '-' for stdin)")
    parser.add_argument("--format", default="markdown", choices=["markdown", "json", "text"])
    parser.add_argument("--priority", default="normal", choices=["low", "normal", "high"])
    parser.add_argument("--tags", default="", help="Comma-separated tags")
    parser.add_argument("--link", default="", help="Optional reference URL")
    parser.add_argument("--no-notify", action="store_true", help="Store only without Web Push alarm")
    args = parser.parse_args()

    if not args.token:
        print("Error: --token 또는 AGY_PUSH_TOKEN 환경 변수가 필요합니다.", file=sys.stderr)
        sys.exit(1)

    body = sys.stdin.read() if args.body == "-" else args.body
    tags = [t.strip() for t in args.tags.split(",") if t.strip()]

    payload = {
        "topic": args.topic,
        "title": args.title,
        "body": body,
        "format": args.format,
        "priority": args.priority,
        "tags": tags,
        "url": args.link,
        "notify": not args.no_notify,
    }

    endpoint = f"{args.url.rstrip('/')}/api/push"
    req = urllib.request.Request(
        endpoint,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {args.token}",
            "Content-Type": "application/json",
        },
    )

    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            print(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        print(f"HTTP {exc.code}: {err_body}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
