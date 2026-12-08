#!/usr/bin/env python3
"""
Cheap read-only Telethon authorization check for M0 Test 9.

Reads session path, api_id, and api_hash from environment variables (never argv),
connects, checks `is_user_authorized()` + `get_me()`, disconnects, and prints
ONLY `{"ok": true|false, "code": "<enum>"}`. Prints zero user or secret values.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys


async def check() -> dict[str, object]:
    session_path = os.environ.get("OLYMPUS_TELEGRAM_SESSION_PATH", "").strip()
    api_id_raw = os.environ.get("OLYMPUS_TELEGRAM_API_ID", "").strip()
    api_hash = os.environ.get("OLYMPUS_TELEGRAM_API_HASH", "").strip()
    if not session_path or not api_id_raw.isdigit() or not api_hash:
        return {"ok": False, "code": "missing_telegram_app_creds"}

    try:
        from telethon import TelegramClient  # type: ignore[import-not-found]
        from telethon.errors import (  # type: ignore[import-not-found]
            AuthKeyDuplicatedError,
            AuthKeyUnregisteredError,
            SessionRevokedError,
        )
    except Exception:
        return {"ok": False, "code": "telegram_telethon_missing"}

    client = TelegramClient(session_path, int(api_id_raw), api_hash)
    try:
        await client.connect()
        if not await client.is_user_authorized():
            return {"ok": False, "code": "telegram_not_authorized"}
        me = await client.get_me()
        if me is None:
            return {"ok": False, "code": "telegram_not_authorized"}
        return {"ok": True, "code": "ok"}
    except AuthKeyDuplicatedError:
        return {"ok": False, "code": "telegram_auth_key_duplicated"}
    except (AuthKeyUnregisteredError, SessionRevokedError):
        return {"ok": False, "code": "telegram_session_revoked"}
    except Exception:
        return {"ok": False, "code": "telegram_check_failed"}
    finally:
        try:
            await client.disconnect()
        except Exception:
            pass


def main() -> int:
    result = asyncio.run(check())
    sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
