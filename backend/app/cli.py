from __future__ import annotations

import argparse
import asyncio
import getpass
import sys

from app.db import get_db, init_db, set_setting
from app.security import hash_pin, validate_pin_format


def _prompt_pin() -> str:
    pin = getpass.getpass("Enter new PIN (6-12 digits): ").strip()
    confirm = getpass.getpass("Confirm new PIN: ").strip()
    if pin != confirm:
        print("Error: PINs do not match.", file=sys.stderr)
        sys.exit(1)

    is_valid, err = validate_pin_format(pin)
    if not is_valid:
        print(f"Error: {err}", file=sys.stderr)
        sys.exit(1)
    return pin


async def _set_pin_in_db(pin_hash: str, pin_length: int) -> None:
    await init_db()
    async with get_db() as db:
        await set_setting(db, "pin_hash", pin_hash)
        await set_setting(db, "pin_length", str(pin_length))
        await db.execute("DELETE FROM auth_lockouts")
        await db.commit()


def main() -> None:
    parser = argparse.ArgumentParser(description="Agy Hub administration CLI")
    subparsers = parser.add_subparsers(dest="command", required=True)

    subparsers.add_parser(
        "hash-pin",
        help="Interactively generate an Argon2id hash string for APP_PIN_HASH",
    )
    subparsers.add_parser(
        "set-pin",
        help="Interactively set or reset the PIN directly in the SQLite database",
    )

    args = parser.parse_args()
    pin = _prompt_pin()
    hashed = hash_pin(pin)

    if args.command == "hash-pin":
        print("\nAdd this to your .env (wrap in single quotes so $ is not expanded):\n")
        print(f"APP_PIN_HASH='{hashed}'")
    elif args.command == "set-pin":
        asyncio.run(_set_pin_in_db(hashed, len(pin)))
        print("PIN updated in SQLite and all active lockouts cleared.")


if __name__ == "__main__":
    main()
