#!/usr/bin/env python3
"""Local/private Telegram reader for Olympus.

Reads a single JSON request from stdin and writes a JSON object to stdout.
This script intentionally implements read-only operations only: message
history access (read_messages) and dialog metadata listing (list_dialogs,
for operator chat-selection — ids, kinds, titles; never message content). It
does not expose send, forward, mark-read, join, leave, or contact-management
operations.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import fcntl
import hashlib
import json
import os
import re
import shutil
import sys
import time
import uuid
from collections import OrderedDict
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any


MAX_MESSAGES_DEFAULT = 500
MAX_MESSAGES_HARD_CAP = 5000
TELEGRAM_GATEWAY_ENDPOINT_ID = "telegram_local_telethon_reader"
INTERNAL_TELEGRAM_CORPUS_ID = "internal.telegram.messages"
EVENT_SENDER_CACHE_MAX = 1024
EVENT_SEEN_IDS_MAX_PER_CHAT = 10_000
EVENT_LANE_COUNTER_KEYS = (
    "events_seen",
    "events_appended",
    "events_dropped_unapproved",
    "errors",
    "reactions_seen",
    "reactions_appended",
    "reactions_dropped_unapproved",
    "reactions_dropped_unresolved",
)

# Bounds mirroring src/core/source-index/reactions.ts. The store REFUSES an
# aggregate past any of them, and a refusal aborts a whole replay run, so
# capture selects down to what the store accepts instead of emitting a record
# that cannot land. Counted the way the TypeScript store counts (UTF-16 code
# units), so an emoji costs the same here as at the bound that would refuse it.
MAX_REACTION_TOKENS = 32
MAX_REACTION_KEY_CHARS = 64
MAX_REACTION_COUNT = 1_000_000
MAX_REACTION_ACTORS_PER_TOKEN = 32
MAX_REACTION_ACTOR_FIELD_CHARS = 120
MAX_REACTIONS_SERIALIZED_CHARS = 4_000
CUSTOM_REACTION_TOKEN_PREFIX = "custom:"


def main() -> int:
    try:
        if "--gateway" in sys.argv[1:]:
            asyncio.run(run_gateway("--once" in sys.argv[1:]))
            return 0
        request = json.loads(sys.stdin.read() or "{}")
        if not isinstance(request, dict):
            raise SafeConfigError("request_must_be_object")
        operation = request.get("operation")
        if operation == "list_dialogs":
            result = asyncio.run(list_dialogs(request))
        else:
            result = asyncio.run(read_messages(request))
        sys.stdout.write(json.dumps(result, separators=(",", ":")))
        sys.stdout.write("\n")
        return 0
    except SafeConfigError as error:
        sys.stderr.write(json.dumps({"error": error.code}, separators=(",", ":")) + "\n")
        return 2
    except Exception:
        sys.stderr.write(json.dumps({"error": "telegram_reader_failed"}, separators=(",", ":")) + "\n")
        return 1


class SafeConfigError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


async def list_dialogs(request: dict[str, Any]) -> dict[str, Any]:
    account = require_text(request, "account")
    approved_scopes = approved_dialog_scopes(request, account)
    api_id = require_int_env("OLYMPUS_TELEGRAM_API_ID")
    api_hash = require_env("OLYMPUS_TELEGRAM_API_HASH")
    session_path = require_env("OLYMPUS_TELEGRAM_SESSION_PATH")
    limit = normalize_max_messages(request.get("max_dialogs"))

    try:
        from telethon import TelegramClient
    except Exception as error:  # pragma: no cover - live runtime only
        raise SafeConfigError("telethon_not_installed") from error

    dialogs: list[dict[str, Any]] = []
    async with TelegramClient(session_path, api_id, api_hash) as client:
        provider_contacted_at = now_iso()
        async for dialog in client.iter_dialogs(limit=limit):
            entity = dialog.entity
            if dialog.is_user:
                kind = "bot" if bool(getattr(entity, "bot", False)) else "dm"
            elif dialog.is_channel and not bool(getattr(entity, "megagroup", False)):
                kind = "channel"
            else:
                kind = "group"
            chat_scope = f"{account}:chat:{dialog.id}"
            if "*" not in approved_scopes and chat_scope not in approved_scopes and f"{KIND_PREFIX}{kind}" not in approved_scopes:
                continue
            dialogs.append({
                "chat_id": dialog.id,
                "kind": kind,
                "title": str(dialog.name or "")[:120],
                "username": getattr(entity, "username", None),
                "last_message_at": dialog.date.isoformat() if dialog.date else None,
            })
    return {
        "kind": "telegram_dialogs",
        "account": account,
        "dialog_count": len(dialogs),
        "dialogs": dialogs,
        "provider_contacted_at": provider_contacted_at,
        "raw_source_exposed": False,
    }


async def read_messages(request: dict[str, Any]) -> dict[str, Any]:
    if request.get("operation") != "read_messages":
        raise SafeConfigError("unsupported_operation")

    chat_scope = require_text(request, "chat_scope")
    account = require_text(request, "account")
    provider_cursor = optional_text(request.get("provider_cursor"))
    sync_direction = sync_direction_from_request(request.get("sync_direction"), provider_cursor)
    chat_id = chat_id_from_scope(chat_scope)
    kinds = assert_chat_scope_allowed(chat_scope)

    api_id = require_int_env("OLYMPUS_TELEGRAM_API_ID")
    api_hash = require_env("OLYMPUS_TELEGRAM_API_HASH")
    session_path = require_env("OLYMPUS_TELEGRAM_SESSION_PATH")
    max_messages = normalize_max_messages(request.get("max_messages"))
    try:
        from telethon import TelegramClient
    except Exception as error:  # pragma: no cover - exercised only in live runtime
        raise SafeConfigError("telethon_not_installed") from error

    async with TelegramClient(session_path, api_id, api_hash) as client:
        if kinds and chat_type_from_entity(await client.get_entity(chat_id)) not in kinds:
            raise SafeConfigError("chat_scope_not_allowed")
        return await read_messages_with_client(
            client, account, chat_id, provider_cursor, sync_direction, max_messages
        )


async def read_messages_with_client(
    client: Any,
    account: str,
    chat_id: str | int,
    provider_cursor: str | None,
    sync_direction: str,
    max_messages: int,
) -> dict[str, Any]:
    offset_id = offset_id_from_cursor(provider_cursor) if sync_direction == "backfill" else 0
    min_id = min_id_from_cursor(provider_cursor) if sync_direction == "forward" else 0
    entity = await client.get_entity(chat_id)
    chat_title = chat_title_from_entity(entity)
    chat_type = chat_type_from_entity(entity)
    provider_contacted_at = gateway_now_iso()
    messages = []
    newest_id = None
    oldest_id = None
    oldest_date = None
    reverse = bool(sync_direction == "forward" and min_id > 0)
    sender_display_names: dict[str, str] = {}
    async for message in client.iter_messages(
        entity,
        limit=max_messages,
        offset_id=offset_id,
        min_id=min_id,
        reverse=reverse,
    ):
        normalized = normalize_message(message, account, str(chat_id), chat_title, chat_type,
                                       conversation_size=conversation_size_from_entity(entity))
        await capture_message_media(message, normalized)
        sender_id = normalized.get("senderId")
        if isinstance(sender_id, str):
            display_name = sender_display_names.get(sender_id)
            if display_name is None:
                try:
                    display_name = display_name_from_entity(await message.get_sender())
                except Exception:
                    display_name = None
                if display_name:
                    sender_display_names[sender_id] = display_name
            if display_name:
                normalized["senderDisplayName"] = display_name
                normalized["participantDisplayNames"] = {sender_id: display_name}
        messages.append(normalized)
        message_id = int(normalized["id"])
        newest_id = message_id if newest_id is None else max(newest_id, message_id)
        oldest_id = message_id if oldest_id is None else min(oldest_id, message_id)
        date_value = normalized.get("sentAt")
        if isinstance(date_value, str):
            oldest_date = date_value if oldest_date is None else min(oldest_date, date_value)

    result: dict[str, Any] = {
        "messages": messages,
        "providerContactedAt": provider_contacted_at,
        "coverageEnd": provider_contacted_at,
        "syncDirection": sync_direction,
    }
    if oldest_date:
        result["coverageStart"] = oldest_date
    if sync_direction == "forward" and newest_id is not None:
        result["providerCursor"] = f"min_id:{newest_id}"
    elif sync_direction == "backfill" and oldest_id is not None:
        result["providerCursor"] = f"offset_id:{oldest_id}"
    if newest_id is not None:
        result["sourceVersion"] = f"telethon:{newest_id}"
    return result


@dataclass(frozen=True)
class GatewayConfig:
    account: str
    approved_scopes: tuple[str, ...]
    state_dir: Path
    spool_dir: Path
    state_path: Path
    report_path: Path
    backfill_path: Path
    max_messages: int
    interval_seconds: int
    stale_threshold_seconds: int
    # Every chat of these kinds, including chats started later (#1075).
    approved_kinds: tuple[str, ...] = ()

    @property
    def whole_account(self) -> bool:
        return self.approved_scopes == ("*",)

    @property
    def grant_size(self) -> int:
        """Every distinct grant token, kinds included: the count the native supervisor checks."""
        return len(set(self.approved_scopes)) + len(set(self.approved_kinds))


@asynccontextmanager
async def gateway_client_session(client: Any, native: bool):
    if not native:
        async with client:
            yield client
        return
    # Telethon's normal context manager calls start(), which may initiate login.
    # Native capture only connects an already paired device, before any reads.
    await client.connect()
    try:
        if not await client.is_user_authorized():
            raise SafeConfigError("telegram_session_not_authorized")
        yield client
    finally:
        await client.disconnect()


async def run_gateway(run_once: bool = False) -> None:
    instance_id = os.environ.get("OLYMPUS_NATIVE_SERVICE_INSTANCE_ID", "").strip()
    if instance_id:
        try:
            if str(uuid.UUID(instance_id)) != instance_id:
                raise ValueError("noncanonical")
        except ValueError as error:
            raise SafeConfigError("invalid_native_service_instance_id") from error
    config = gateway_config()
    api_id = require_int_env("OLYMPUS_TELEGRAM_API_ID")
    api_hash = require_env("OLYMPUS_TELEGRAM_API_HASH")
    session_path = require_env("OLYMPUS_TELEGRAM_SESSION_PATH")
    try:
        from telethon import TelegramClient, events
        from telethon.tl.types import UpdateMessageReactions
    except Exception as error:  # pragma: no cover - live runtime only
        raise SafeConfigError("telethon_not_installed") from error

    config.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    config.spool_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(config.state_dir, 0o700)
    os.chmod(config.spool_dir, 0o700)
    with gateway_process_lock(config.state_dir / "gateway.lock"):
        media_start(media_dir())
        state = read_gateway_state(config.state_path)
        state_lock = asyncio.Lock()
        sender_cache_lock = asyncio.Lock()
        sender_display_names: OrderedDict[str, str | None] = OrderedDict()
        event_seen_ids: dict[str, set[int]] = {}
        reaction_entities: dict[str, Any] = {}
        async with gateway_client_session(TelegramClient(session_path, api_id, api_hash), bool(instance_id)) as client:
            event_scopes, event_entities = await resolve_gateway_event_scopes(client, config)

            async def capture_new_message(event: Any) -> None:
                await capture_gateway_event(
                    event,
                    config,
                    state,
                    state_lock,
                    event_scopes,
                    event_entities,
                    sender_display_names,
                    sender_cache_lock,
                    event_seen_ids,
                )

            async def capture_reaction(update: Any) -> None:
                await capture_gateway_reaction(
                    update,
                    client,
                    config,
                    state,
                    state_lock,
                    event_scopes,
                    event_entities,
                    reaction_entities,
                    sender_display_names,
                    sender_cache_lock,
                )

            client.add_event_handler(capture_new_message, events.NewMessage())
            # A reaction is delivered as a bare update, never as a message, so
            # the new-message lane cannot see one. It rides its own raw handler
            # and its own counters; the message lane above is untouched.
            client.add_event_handler(capture_reaction, events.Raw(types=[UpdateMessageReactions]))
            if instance_id:
                # Startup proof is separate from coverage: a long first history
                # sweep must not look like an unstarted process to its owner.
                write_json_atomic(config.state_dir / "native-service-readiness.json", {
                    "kind": "telegram_capture_service_readiness",
                    "instance_id": instance_id,
                    "pid": os.getpid(),
                    "authenticated": True,
                    "approved_chats": config.grant_size,
                    "generated_at": gateway_now_iso(),
                })
            while True:
                event_appended_before_cycle = gateway_event_lane_appended(state)
                # Give callbacks already queued by Telethon a chance to land before
                # the reconcile sweep snapshots its per-scope forward cursors.
                await asyncio.sleep(0)
                captured = 0
                roster_flood_limited = False
                sweep_scopes = await gateway_sweep_scopes(client, config)
                for chat_scope in sweep_scopes:
                    cursor = state["forward_cursors"].get(chat_scope)
                    page = await read_messages_with_client(
                        client,
                        config.account,
                        chat_id_from_scope(chat_scope),
                        cursor,
                        "forward",
                        config.max_messages,
                    )
                    async with state_lock:
                        page = forward_page_after_cursor(
                            page,
                            state["forward_cursors"].get(chat_scope),
                        )
                        page_newest = newest_message_id(page) if page.get("messages") else None
                        pending_page = exclude_event_seen_messages(
                            page,
                            event_seen_ids,
                            chat_scope,
                        )
                        appended = append_gateway_page(config, chat_scope, pending_page, "forward")
                        captured += appended
                        if page_newest is not None:
                            advance_forward_cursor(
                                state,
                                chat_scope,
                                page_newest,
                            )
                            prune_event_seen_ids(event_seen_ids, chat_scope, page_newest)
                        state["cycles"] += 1
                        write_json_atomic(config.state_path, state)
                    if not roster_flood_limited:
                        roster_status = await sync_single_group_roster(
                            client,
                            config,
                            state,
                            state_lock,
                            chat_scope,
                            event_entities,
                        )
                        if roster_status == "flood_wait":
                            roster_flood_limited = True

                captured += await process_backfill_requests(client, config, state, state_lock)
                # Media that waited for disk space is filled in once there is room again.
                captured += await retry_waiting_media(client, config, state_lock)
                captured += max(
                    0,
                    gateway_event_lane_appended(state) - event_appended_before_cycle,
                )
                report = gateway_report(config, state, captured)
                write_json_atomic(config.report_path, report)
                # A finished cycle read every approved chat, so the session is
                # alive whether or not anyone wrote: the importer tells a quiet
                # account from a stopped capture by this, beside the spool.
                write_capture_heartbeat(config.spool_dir)
                sys.stdout.write(json.dumps(report, separators=(",", ":")) + "\n")
                sys.stdout.flush()
                if run_once:
                    return
                await asyncio.sleep(config.interval_seconds)


ROSTER_SYNC_INTERVAL_SECONDS = 86400
ROSTER_MAX_MEMBERS = 500


def participant_role_from_user(user: Any) -> str:
    participant = getattr(user, "participant", None)
    kind = type(participant).__name__ if participant is not None else ""
    if "Creator" in kind:
        return "owner"
    if "Admin" in kind:
        return "admin"
    return "member"


async def sync_single_group_roster(
    client: Any,
    config: GatewayConfig,
    state: dict[str, Any],
    state_lock: asyncio.Lock,
    chat_scope: str,
    event_entities: dict[str, Any],
) -> str:
    """Sync one group's live participant roster into the spool (throttled to once/24h)."""
    if not hasattr(client, "get_participants"):
        return "skip"
    now_s = int(time.time())
    async with state_lock:
        roster_map = state.setdefault("roster_synced_at", {})
        if not isinstance(roster_map, dict):
            roster_map = {}
            state["roster_synced_at"] = roster_map
        prev = roster_map.get(chat_scope)
        if isinstance(prev, (int, float)) and (now_s - prev) < ROSTER_SYNC_INTERVAL_SECONDS:
            return "fresh"
    chat_id = chat_id_from_scope(chat_scope)
    entity = event_entities.get(chat_scope)
    if entity is None:
        try:
            entity = await client.get_entity(chat_id)
            event_entities[chat_scope] = entity
        except Exception:
            return "skip"
    chat_type = chat_type_from_entity(entity)
    if chat_type not in ("group", "supergroup"):
        return "skip"
    chat_title = chat_title_from_entity(entity) or ""
    total_hint = conversation_size_from_entity(entity)
    participants_out: list[dict[str, Any]] = []
    roster_complete = False
    try:
        users = await client.get_participants(entity, limit=ROSTER_MAX_MEMBERS)
        total_reported = getattr(users, "total", None)
        if isinstance(total_reported, int) and total_reported >= 0:
            total_hint = total_reported
        for u in users or []:
            uid = getattr(u, "id", None)
            if uid is None:
                continue
            entry: dict[str, Any] = {
                "id": str(uid),
                "role": participant_role_from_user(u),
            }
            dname = display_name_from_entity(u)
            if dname:
                entry["display_name"] = dname
            uname = getattr(u, "username", None)
            if isinstance(uname, str) and uname.strip():
                entry["username"] = uname.strip()
            phone = getattr(u, "phone", None)
            if isinstance(phone, str) and phone.strip():
                entry["phone"] = f"+{phone.strip().lstrip('+')}"
            p_obj = getattr(u, "participant", None)
            p_date = getattr(p_obj, "date", None) if p_obj is not None else None
            if isinstance(p_date, dt.datetime):
                ts = p_date if p_date.tzinfo is not None else p_date.replace(tzinfo=dt.timezone.utc)
                entry["joined_at"] = int(ts.timestamp() * 1000)
            participants_out.append(entry)
            if len(participants_out) >= ROSTER_MAX_MEMBERS:
                break
        if isinstance(total_hint, int) and total_hint >= 0:
            roster_complete = (
                total_hint <= ROSTER_MAX_MEMBERS and len(participants_out) >= total_hint
            )
        else:
            roster_complete = len(participants_out) < ROSTER_MAX_MEMBERS
    except Exception as error:
        if type(error).__name__ == "FloodWaitError":
            return "flood_wait"
        # Hidden members or admin-only lists: record incomplete honestly.
        roster_complete = False
        participants_out = []

    captured_at = gateway_now_iso()
    now_ms = int(time.time() * 1000)
    record = {
        "schema_version": 1,
        "capture_id": sha256_text(f"roster\x1f{config.account}\x1f{chat_id}\x1f{now_ms}"),
        "captured_at": captured_at,
        "provider": "telegram",
        "account": config.account,
        "chat_scope": chat_scope,
        "conversation_id": str(chat_id),
        "record_kind": "chat_roster",
        "chat_id": str(chat_id),
        "chat_title": chat_title,
        "chat_type": chat_type,
        "roster_complete": roster_complete,
        "roster_synced_at": now_ms,
        "participants": participants_out,
    }
    append_spool_records(config.spool_dir, [record], captured_at[:10])
    async with state_lock:
        roster_map = state.setdefault("roster_synced_at", {})
        roster_map[chat_scope] = now_s
        write_json_atomic(config.state_path, state)
    await asyncio.sleep(0.25)
    return "synced"


async def resolve_gateway_event_scopes(
    client: Any,
    config: GatewayConfig,
) -> tuple[dict[str, str], dict[str, Any]]:
    scopes: dict[str, str] = {}
    entities: dict[str, Any] = {}
    for chat_scope in (() if config.whole_account else config.approved_scopes):
        chat_ref = chat_id_from_scope(chat_scope)
        if isinstance(chat_ref, int):
            scopes[str(chat_ref)] = chat_scope
            continue
        try:
            entity = await client.get_entity(chat_ref)
            event_chat_id = await client.get_peer_id(entity)
        except Exception:
            # The periodic sweep remains the reconciliation path when an alias
            # cannot be resolved for event delivery at startup.
            continue
        scopes.setdefault(str(event_chat_id), chat_scope)
        entities[chat_scope] = entity
    return scopes, entities


async def capture_gateway_event(
    event: Any,
    config: GatewayConfig,
    state: dict[str, Any],
    state_lock: asyncio.Lock,
    event_scopes: dict[str, str],
    event_entities: dict[str, Any],
    sender_display_names: OrderedDict[str, str | None],
    sender_cache_lock: asyncio.Lock,
    event_seen_ids: dict[str, set[int]] | None = None,
) -> None:
    async with state_lock:
        gateway_event_lane(state)["events_seen"] += 1
    try:
        chat_scope = event_scopes.get(str(getattr(event, "chat_id", "")))
        if not chat_scope and config.whole_account:
            chat_scope = numeric_account_scope(config.account, getattr(event, "chat_id", None))
        if not chat_scope and config.approved_kinds:
            async def event_chat() -> Any:
                chat = getattr(event, "chat", None)
                return chat if chat is not None else await event.get_chat()
            chat_scope = await kind_scope(config, getattr(event, "chat_id", None), event_chat)
        if not chat_scope:
            async with state_lock:
                gateway_event_lane(state)["events_dropped_unapproved"] += 1
            return

        message = getattr(event, "message", None)
        if message is None:
            raise SafeConfigError("invalid_gateway_event")
        entity = getattr(event, "chat", None) or event_entities.get(chat_scope)
        chat_ref = chat_id_from_scope(chat_scope)
        normalized = normalize_message(
            message,
            config.account,
            str(chat_ref),
            chat_title_from_entity(entity),
            chat_type_from_entity(entity) if entity is not None else None,
            conversation_size=conversation_size_from_entity(entity),
        )
        await capture_message_media(message, normalized)
        sender_id = normalized.get("senderId")
        if isinstance(sender_id, str):
            display_name = await cached_sender_display_name(
                message,
                sender_id,
                sender_display_names,
                sender_cache_lock,
            )
            if display_name:
                normalized["senderDisplayName"] = display_name
                normalized["participantDisplayNames"] = {sender_id: display_name}
        message_id = normalized_message_id(normalized)

        async with state_lock:
            current_id = min_id_from_cursor(state["forward_cursors"].get(chat_scope))
            if message_id <= current_id or is_event_seen_id(event_seen_ids, chat_scope, message_id):
                write_json_atomic(config.state_path, state)
                return
            appended = append_gateway_page(
                config,
                chat_scope,
                {"messages": [normalized]},
                "forward",
            )
            if appended:
                # Live events are an acceleration lane only; never advance
                # forward_cursors here so a reconnect, dropped event, or
                # out-of-order delivery can never skip earlier messages in the
                # periodic contiguous sweep.
                record_event_seen_id(event_seen_ids, chat_scope, message_id)
                gateway_event_lane(state)["events_appended"] += appended
            write_json_atomic(config.state_path, state)
    except Exception:
        # Event capture is an acceleration lane. Any miss remains eligible for
        # the periodic sweep and must never terminate the long-lived gateway.
        try:
            async with state_lock:
                gateway_event_lane(state)["errors"] += 1
                write_json_atomic(config.state_path, state)
        except Exception:
            pass


async def capture_gateway_reaction(
    update: Any,
    client: Any,
    config: GatewayConfig,
    state: dict[str, Any],
    state_lock: asyncio.Lock,
    event_scopes: dict[str, str],
    event_entities: dict[str, Any],
    reaction_entities: dict[str, Any],
    sender_display_names: OrderedDict[str, str | None],
    sender_cache_lock: asyncio.Lock,
) -> None:
    """Capture a reaction as metadata on the message it reacted to.

    A reaction lands on a message of any age, so this lane deliberately does
    NOT consult the forward cursor — that cursor answers "how far forward have
    we read", which is a new-message test and would drop every reaction on an
    older message — and never advances it. What the sweep and the new-message
    lane believe about forward progress is exactly what they made it.

    There is no capture-side aggregation state: the record carries the
    provider's complete current aggregate, read from the fetched message. The
    capture id moves with the aggregate's digest and the store keeps the last
    record per message, so idempotence and ordering are free.

    Fail-closed at every step: a peer outside the approved scopes, a target
    that cannot be fetched, or any error at all drops the whole reaction and
    leaves a counter behind. Never a partial record.
    """
    async with state_lock:
        gateway_event_lane(state)["reactions_seen"] += 1
    try:
        chat_scope = await reaction_chat_scope(client, update, event_scopes)
        if not chat_scope and config.whole_account:
            chat_scope = numeric_account_scope(config.account, await client.get_peer_id(update.peer))
        if not chat_scope and config.approved_kinds:
            chat_scope = await kind_scope(config, await client.get_peer_id(update.peer), lambda: client.get_entity(update.peer))
        if not chat_scope:
            async with state_lock:
                gateway_event_lane(state)["reactions_dropped_unapproved"] += 1
                write_json_atomic(config.state_path, state)
            return

        chat_ref = chat_id_from_scope(chat_scope)
        entity = await reaction_chat_entity(
            client,
            chat_scope,
            chat_ref,
            event_entities,
            reaction_entities,
        )
        # The full original text has to ride every reaction record: the store
        # replaces an item's representation on write, and an empty re-emit
        # would delete the stored chunks of the message being confirmed.
        message = await client.get_messages(entity, ids=reaction_target_message_id(update))
        if message is None or getattr(message, "id", None) is None:
            async with state_lock:
                gateway_event_lane(state)["reactions_dropped_unresolved"] += 1
                write_json_atomic(config.state_path, state)
            return

        normalized = normalize_message(
            message,
            config.account,
            str(chat_ref),
            chat_title_from_entity(entity),
            chat_type_from_entity(entity) if entity is not None else None,
            conversation_size=conversation_size_from_entity(entity),
            reactions_known=True,
        )
        sender_id = normalized.get("senderId")
        if isinstance(sender_id, str):
            display_name = await cached_sender_display_name(
                message,
                sender_id,
                sender_display_names,
                sender_cache_lock,
            )
            if display_name:
                normalized["senderDisplayName"] = display_name
                normalized["participantDisplayNames"] = {sender_id: display_name}

        async with state_lock:
            appended = append_gateway_page(
                config,
                chat_scope,
                {"messages": [normalized]},
                "forward",
            )
            gateway_event_lane(state)["reactions_appended"] += appended
            write_json_atomic(config.state_path, state)
    except Exception:
        # Same containment as the new-message lane: a miss must never terminate
        # the long-lived gateway, and the reacted message stays eligible for the
        # next reaction on it or the periodic sweep.
        try:
            async with state_lock:
                gateway_event_lane(state)["errors"] += 1
                write_json_atomic(config.state_path, state)
        except Exception:
            pass


async def reaction_chat_scope(
    client: Any,
    update: Any,
    event_scopes: dict[str, str],
) -> str | None:
    """Approved scope for a reaction update's peer, or None to drop it.

    Same resolution the new-message lane uses, so an unapproved chat is
    invisible to the reaction lane too.
    """
    peer = getattr(update, "peer", None)
    if peer is None:
        raise SafeConfigError("invalid_gateway_reaction")
    return event_scopes.get(str(await client.get_peer_id(peer)))


async def reaction_chat_entity(
    client: Any,
    chat_scope: str,
    chat_ref: str | int,
    event_entities: dict[str, Any],
    cache: dict[str, Any],
) -> Any:
    """Chat entity for a reaction target, resolved once per scope.

    Resolution is lazy rather than done for every approved chat at startup:
    the reaction lane must not add provider calls to the gateway's boot path.
    A concurrent double-resolve is harmless — it costs one extra cached read.
    """
    entity = event_entities.get(chat_scope) or cache.get(chat_scope)
    if entity is not None:
        return entity
    entity = await client.get_entity(chat_ref)
    cache[chat_scope] = entity
    return entity


def reaction_target_message_id(update: Any) -> int:
    value = getattr(update, "msg_id", None)
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise SafeConfigError("invalid_gateway_reaction")
    return value


async def cached_sender_display_name(
    message: Any,
    sender_id: str,
    cache: OrderedDict[str, str | None],
    cache_lock: asyncio.Lock,
) -> str | None:
    async with cache_lock:
        if sender_id in cache:
            value = cache.pop(sender_id)
            cache[sender_id] = value
            return value
        try:
            value = display_name_from_entity(await message.get_sender())
        except Exception:
            value = None
        cache[sender_id] = value
        while len(cache) > EVENT_SENDER_CACHE_MAX:
            cache.popitem(last=False)
        return value


def normalized_message_id(message: dict[str, Any]) -> int:
    try:
        return int(str(message.get("id", "")))
    except ValueError as error:
        raise SafeConfigError("invalid_gateway_message") from error


def newest_message_id(page: dict[str, Any]) -> int:
    messages = page.get("messages", [])
    if not isinstance(messages, list) or not messages:
        raise SafeConfigError("invalid_gateway_message")
    return max(
        normalized_message_id(message)
        for message in messages
        if isinstance(message, dict)
    )


def forward_page_after_cursor(
    page: dict[str, Any],
    cursor: str | None,
) -> dict[str, Any]:
    current_id = min_id_from_cursor(cursor)
    messages = page.get("messages", [])
    if not isinstance(messages, list):
        raise SafeConfigError("invalid_gateway_message")
    return {
        **page,
        "messages": [
            message
            for message in messages
            if isinstance(message, dict) and normalized_message_id(message) > current_id
        ],
    }


def advance_forward_cursor(state: dict[str, Any], chat_scope: str, message_id: int) -> None:
    current_id = min_id_from_cursor(state["forward_cursors"].get(chat_scope))
    if message_id > current_id:
        state["forward_cursors"][chat_scope] = f"min_id:{message_id}"


def is_event_seen_id(
    event_seen_ids: dict[str, set[int]] | None,
    chat_scope: str,
    message_id: int,
) -> bool:
    return bool(event_seen_ids is not None and message_id in event_seen_ids.get(chat_scope, ()))


def record_event_seen_id(
    event_seen_ids: dict[str, set[int]] | None,
    chat_scope: str,
    message_id: int,
) -> None:
    if event_seen_ids is None:
        return
    seen = event_seen_ids.setdefault(chat_scope, set())
    if len(seen) >= EVENT_SEEN_IDS_MAX_PER_CHAT:
        seen.discard(min(seen))
    seen.add(message_id)


def prune_event_seen_ids(
    event_seen_ids: dict[str, set[int]] | None,
    chat_scope: str,
    complete_through_id: int,
) -> None:
    if event_seen_ids is None:
        return
    seen = event_seen_ids.get(chat_scope)
    if not seen:
        return
    remaining = {msg_id for msg_id in seen if msg_id > complete_through_id}
    if remaining:
        event_seen_ids[chat_scope] = remaining
    else:
        event_seen_ids.pop(chat_scope, None)


def exclude_event_seen_messages(
    page: dict[str, Any],
    event_seen_ids: dict[str, set[int]] | None,
    chat_scope: str,
) -> dict[str, Any]:
    if not event_seen_ids:
        return page
    seen = event_seen_ids.get(chat_scope)
    if not seen:
        return page
    messages = page.get("messages", [])
    if not isinstance(messages, list):
        raise SafeConfigError("invalid_gateway_message")
    return {
        **page,
        "messages": [
            message
            for message in messages
            if isinstance(message, dict) and normalized_message_id(message) not in seen
        ],
    }


async def process_backfill_requests(
    client: Any,
    config: GatewayConfig,
    state: dict[str, Any],
    state_lock: asyncio.Lock,
) -> int:
    captured = 0
    requests = replay_jsonl(config.backfill_path)
    start_line = int(state.get("backfill_request_line", 0))
    for line_number, request in enumerate(requests[start_line:], start=start_line + 1):
        if not isinstance(request, dict):
            raise SafeConfigError("invalid_backfill_request")
        request_id = require_text(request, "request_id")
        chat_scope = require_text(request, "chat_scope")
        if not gateway_scope_allowed(config, chat_scope):
            raise SafeConfigError("chat_scope_not_allowed")
        provider_cursor = require_text(request, "provider_cursor")
        offset_id_from_cursor(provider_cursor)
        max_messages = normalize_max_messages(request.get("max_messages"))
        page = await read_messages_with_client(
            client,
            config.account,
            chat_id_from_scope(chat_scope),
            provider_cursor,
            "backfill",
            max_messages,
        )
        captured += append_gateway_page(config, chat_scope, page, "backfill", request_id)
        next_cursor = optional_text(page.get("providerCursor"))
        if next_cursor:
            offset_id_from_cursor(next_cursor)
        async with state_lock:
            state["backfill_request_line"] = line_number
            state["last_backfill_result"] = {
                "request_id_hash": sha256_text(request_id),
                "records": len(page.get("messages", [])),
                **({"next_cursor_hash": sha256_text(next_cursor)} if next_cursor else {}),
            }
            write_json_atomic(config.state_path, state)
    return captured


def gateway_config() -> GatewayConfig:
    account = os.environ.get("OLYMPUS_SOURCE_INDEX_TELEGRAM_ACCOUNT", "telegram.personal").strip()
    approved_raw = first_env(
        "OLYMPUS_SOURCE_INDEX_TELEGRAM_APPROVED_CHAT_SCOPES",
        "OLYMPUS_TELEGRAM_ALLOWED_CHAT_SCOPES",
    )
    approved = capture_chat_scopes(approved_raw, account)
    approved_kinds = tuple(scope[len(KIND_PREFIX):] for scope in approved if scope.startswith(KIND_PREFIX))
    approved_scopes = [scope for scope in approved if not scope.startswith(KIND_PREFIX)]
    # Every approved chat is captured alike: each message is judged by its own
    # content downstream. No chat is routed Private as a whole (a user's own
    # rule for a chat is an owner rule, applied where every source's are).
    # Match the worker consumer and data-lifecycle custody paths, including
    # relocated XDG installations and the legacy drain spool override.
    home = Path(os.environ.get("HOME", "").strip() or str(Path.home()))
    state_home = Path(os.environ.get("XDG_STATE_HOME", "").strip() or str(home / ".local/state"))
    data_home = Path(os.environ.get("XDG_DATA_HOME", "").strip() or str(home / ".local/share"))
    state_dir = Path(first_env("OLYMPUS_TELEGRAM_GATEWAY_STATE_DIR")
                     or str(state_home / "olympus/telegram-capture-gateway"))
    spool_dir = Path(first_env("OLYMPUS_TELEGRAM_GATEWAY_SPOOL_DIR", "OLYMPUS_TELEGRAM_SPOOL_DRAIN_SPOOL_DIR")
                     or str(data_home / "olympus/telegram-capture/spool"))
    report_path = Path(value_after(sys.argv[1:], "--report") or os.environ.get(
        "OLYMPUS_TELEGRAM_GATEWAY_REPORT_PATH",
        "/tmp/olympus-source-processing-supervisor/telegram-capture-gateway-current.json",
    ))
    return GatewayConfig(
        account=account,
        approved_scopes=tuple(approved_scopes),
        approved_kinds=approved_kinds,
        state_dir=state_dir,
        spool_dir=spool_dir,
        state_path=state_dir / "state.json",
        report_path=report_path,
        backfill_path=Path(os.environ.get(
            "OLYMPUS_TELEGRAM_GATEWAY_BACKFILL_REQUESTS_PATH",
            str(state_dir / "backfill-requests.jsonl"),
        )),
        max_messages=positive_int_env("OLYMPUS_TELEGRAM_GATEWAY_MAX_MESSAGES", 150, MAX_MESSAGES_HARD_CAP),
        interval_seconds=positive_int_env("OLYMPUS_TELEGRAM_GATEWAY_INTERVAL_SECONDS", 900, 86400),
        stale_threshold_seconds=positive_int_env("OLYMPUS_TELEGRAM_GATEWAY_SPOOL_STALE_THRESHOLD_SECONDS", 64800, 604800),
    )


def append_gateway_page(
    config: GatewayConfig,
    chat_scope: str,
    page: dict[str, Any],
    sync_direction: str,
    request_id: str | None = None,
) -> int:
    captured_at = gateway_now_iso()
    classification = {
        "trust_domain": "internal",
        "reason": "approved_ordinary_chat",
        "source": "approved_chat_scopes",
    }
    corpus_id = INTERNAL_TELEGRAM_CORPUS_ID
    records = []
    for message in page.get("messages", []):
        if not isinstance(message, dict):
            raise SafeConfigError("invalid_gateway_message")
        conversation_id = str(message.get("conversationId", message.get("chatId", ""))).strip()
        message_id = str(message.get("id", "")).strip()
        if not conversation_id or not message_id or conversation_id != str(chat_id_from_scope(chat_scope)):
            raise SafeConfigError("gateway_message_outside_scope")
        capture_id = sha256_text("\x1f".join([
            config.account,
            conversation_id,
            message_id,
            str(message.get("sourceVersion", "")),
        ]))
        records.append({
            "schema_version": 1,
            "capture_id": capture_id,
            "captured_at": captured_at,
            "provider": "telegram",
            "account": config.account,
            "chat_scope": chat_scope,
            "conversation_id": conversation_id,
            "corpus_id": corpus_id,
            "trust_domain": classification["trust_domain"],
            "classification": classification,
            "sync_direction": sync_direction,
            **({"backfill_request_id": request_id} if request_id else {}),
            "message": message,
        })
    if records:
        append_spool_records(config.spool_dir, records, captured_at[:10])
    return len(records)


CAPTURE_SEQ_NAME = ".capture-seq"
CAPTURE_SEQ_LOCK_NAME = ".capture-seq.lock"


def capture_seq_test_crash(step: str) -> None:
    """Test seam: end the process at a named step, as a kill there would."""
    if os.environ.get("OLYMPUS_TELEGRAM_TEST_SEQ_CRASH") == step:
        os._exit(9)


def allocate_capture_seq(spool_dir: Path, count: int) -> int:
    """The first of `count` new capture sequence numbers, kept beside the spool.

    The number only grows, whatever happens to the day files, so the importer
    can order two captures of one message at the same capture time. It is
    taken under a lock file of its own (held across processes) and replaced
    whole: the new value is written to a temporary file, synced, renamed over
    the counter, and the folder synced, so a kill at any step leaves either
    the old value or the new one, never a torn or empty counter. Numbers are
    taken before any record names them; a crash after taking them only leaves
    a gap.
    """
    path = spool_dir / CAPTURE_SEQ_NAME
    lock_path = spool_dir / CAPTURE_SEQ_LOCK_NAME
    with open(lock_path, "a+b") as lock:
        os.chmod(lock_path, 0o600)
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        try:
            text = path.read_text(encoding="ascii").strip()
        except FileNotFoundError:
            text = ""
        current = int(text) if text.isdigit() else 0
        # What a killed writer left behind is never the counter: it goes.
        for stale in spool_dir.glob(f".{CAPTURE_SEQ_NAME}.tmp.*"):
            stale.unlink(missing_ok=True)
        temporary = spool_dir / f".{CAPTURE_SEQ_NAME}.tmp.{os.getpid()}"
        with open(temporary, "wb") as output:
            os.chmod(temporary, 0o600)
            output.write(str(current + count).encode("ascii"))
            capture_seq_test_crash("after_temp_write")
            output.flush()
            os.fsync(output.fileno())
        capture_seq_test_crash("after_temp_fsync")
        os.replace(temporary, path)
        capture_seq_test_crash("after_rename")
        directory = os.open(spool_dir, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    return current + 1


def append_spool_records(spool_dir: Path, records: list[dict[str, Any]], date_name: str) -> None:
    spool_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(spool_dir, 0o700)
    first_seq = allocate_capture_seq(spool_dir, len(records))
    records = [{**record, "capture_seq": first_seq + index} for index, record in enumerate(records)]
    path = spool_dir / f"{date_name}.jsonl"
    with open(path, "a+b") as spool:
        os.chmod(path, 0o600)
        fcntl.flock(spool.fileno(), fcntl.LOCK_EX)
        truncate_partial_tail(spool)
        spool.seek(0, os.SEEK_END)
        payload = "".join(json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n" for record in records)
        spool.write(payload.encode("utf-8"))
        spool.flush()
        os.fsync(spool.fileno())


def truncate_partial_tail(spool: Any) -> None:
    spool.seek(0, os.SEEK_END)
    size = spool.tell()
    if size == 0:
        return
    spool.seek(-1, os.SEEK_END)
    if spool.read(1) == b"\n":
        return
    position = size
    while position > 0:
        read_size = min(4096, position)
        position -= read_size
        spool.seek(position)
        block = spool.read(read_size)
        newline = block.rfind(b"\n")
        if newline >= 0:
            spool.truncate(position + newline + 1)
            return
    spool.truncate(0)


def replay_jsonl(path: Path) -> list[Any]:
    try:
        payload = path.read_bytes()
    except FileNotFoundError:
        return []
    complete = payload[:payload.rfind(b"\n") + 1] if b"\n" in payload else b""
    result = []
    for line in complete.splitlines():
        if not line.strip():
            continue
        try:
            result.append(json.loads(line))
        except json.JSONDecodeError as error:
            raise SafeConfigError("invalid_spool_record") from error
    return result


CAPTURE_HEARTBEAT_NAME = ".capture-heartbeat.json"
SPOOL_SCAN_CHUNK_BYTES = 1 << 20
# How far back from a spool file's end the report looks for its newest record.
SPOOL_TAIL_SCAN_BYTES = 16 << 20


def write_capture_heartbeat(spool_dir: Path) -> None:
    write_json_atomic(spool_dir / CAPTURE_HEARTBEAT_NAME, {
        "kind": "telegram_capture_heartbeat",
        "schema_version": 1,
        "cycle_completed_at": gateway_now_iso(),
    })


def count_spool_records(path: Path) -> int:
    """Complete non-blank lines, counted in chunks: the spool is never held whole."""
    count = 0
    pending_content = False
    try:
        with open(path, "rb") as spool:
            while True:
                chunk = spool.read(SPOOL_SCAN_CHUNK_BYTES)
                if not chunk:
                    break
                start = 0
                while True:
                    newline = chunk.find(b"\n", start)
                    if newline < 0:
                        if chunk[start:].strip():
                            pending_content = True
                        break
                    if pending_content or chunk[start:newline].strip():
                        count += 1
                    pending_content = False
                    start = newline + 1
    except FileNotFoundError:
        return 0
    return count


def newest_spool_captured_at(path: Path) -> str:
    """The newest `captured_at` among the complete records at a file's end.

    Records are appended in time order, so the last record that reads is the
    newest; a damaged one is passed over rather than failing the report.
    """
    try:
        with open(path, "rb") as spool:
            spool.seek(0, os.SEEK_END)
            size = spool.tell()
            start = max(0, size - SPOOL_TAIL_SCAN_BYTES)
            spool.seek(start)
            payload = spool.read(size - start)
    except FileNotFoundError:
        return ""
    complete = payload[:payload.rfind(b"\n") + 1] if b"\n" in payload else b""
    lines = complete.split(b"\n")
    if start > 0 and lines:
        lines = lines[1:]  # the first piece may be the end of a longer line
    for line in reversed(lines):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        value = record.get("captured_at") if isinstance(record, dict) else None
        if isinstance(value, str) and value:
            return value
    return ""


def gateway_report(config: GatewayConfig, state: dict[str, Any], captured: int) -> dict[str, Any]:
    # Only dated capture files count. The media waiting ledger is also JSONL
    # but is not a captured message and must not inflate coverage on low disk.
    paths = sorted(config.spool_dir.glob("????-??-??.jsonl"))
    spool_records = sum(count_spool_records(path) for path in paths)
    newest = ""
    for path in reversed(paths):
        newest = newest_spool_captured_at(path)
        if newest:
            break
    age = seconds_since(newest) if newest else None
    if age is None:
        freshness_status, freshness_reason = "unavailable", "no_valid_message_timestamp"
    elif age > config.stale_threshold_seconds:
        freshness_status, freshness_reason = "stale", "age_exceeds_threshold"
    else:
        freshness_status, freshness_reason = "fresh", "within_threshold"
    return {
        "kind": "telegram_capture_gateway_report",
        "provider": "telegram",
        "generated_at": gateway_now_iso(),
        "status": "attention" if freshness_status in ("stale", "unavailable") else "ok",
        "credential_endpoint_id": TELEGRAM_GATEWAY_ENDPOINT_ID,
        "approved_chats": config.grant_size,
        "records_captured": captured,
        "spool_records": spool_records,
        **({"spool_newest_age_seconds": age} if age is not None else {}),
        "spool_stale_threshold_seconds": config.stale_threshold_seconds,
        "spool_freshness_status": freshness_status,
        "spool_freshness_reason": freshness_reason,
        "backfill_requests_processed": int(state.get("backfill_request_line", 0)),
        "event_lane": dict(gateway_event_lane(state)),
        "policy": {
            "read_only": True,
            "send": False,
            "forward": False,
            "mark_read": False,
            "join": False,
            "leave": False,
            "contact_management": False,
            "connector_store_writes": False,
            "content_logged": False,
        },
    }


def read_gateway_state(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {
            "schema_version": 1,
            "forward_cursors": {},
            "backfill_request_line": 0,
            "cycles": 0,
            "event_lane": {key: 0 for key in EVENT_LANE_COUNTER_KEYS},
        }
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise SafeConfigError("invalid_gateway_state") from error
    if not isinstance(state, dict) or state.get("schema_version") != 1 or not isinstance(state.get("forward_cursors"), dict):
        raise SafeConfigError("invalid_gateway_state")
    state.setdefault("backfill_request_line", 0)
    state.setdefault("cycles", 0)
    gateway_event_lane(state)
    return state


def gateway_event_lane(state: dict[str, Any]) -> dict[str, int]:
    lane = state.setdefault("event_lane", {})
    if not isinstance(lane, dict):
        raise SafeConfigError("invalid_gateway_state")
    for key in EVENT_LANE_COUNTER_KEYS:
        value = lane.setdefault(key, 0)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise SafeConfigError("invalid_gateway_state")
    return lane


def gateway_event_lane_appended(state: dict[str, Any]) -> int:
    """Records the event lanes have spooled, both messages and reactions.

    The cycle report counts what was captured, and a reaction capture is a
    captured record like any other.
    """
    lane = gateway_event_lane(state)
    return lane["events_appended"] + lane["reactions_appended"]


def write_json_atomic(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path.parent, 0o700)
    temporary = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    with open(temporary, "w", encoding="utf-8") as output:
        os.chmod(temporary, 0o600)
        json.dump(value, output, sort_keys=True, separators=(",", ":"))
        output.write("\n")
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, path)


@contextmanager
def gateway_process_lock(path: Path):
    with open(path, "a", encoding="utf-8") as lock:
        os.chmod(path, 0o600)
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise SafeConfigError("gateway_already_running") from error
        yield


KIND_PREFIX = "kind:"
CHAT_KINDS = ("dm", "bot", "group", "channel")
# The kind each chat was last seen as, by numeric chat id: a kind grant reads
# a chat when its kind is on, including chats started after pairing.
CHAT_KIND_CACHE: dict[str, str] = {}


def capture_chat_scopes(value: str | None, account: str) -> list[str]:
    """The approved list: ["*"], or kind tokens (kind:dm) followed by exact chat scopes."""
    if (value or "").strip() == "*":
        return ["*"]
    kinds: list[str] = []
    exact: list[str] = []
    for part in (value or "").split(","):
        token = part.strip()
        if token.startswith("kind"):
            match = re.fullmatch(r"kind:([a-z]+)", token)
            if not match or match.group(1) not in CHAT_KINDS:
                raise SafeConfigError("invalid_chat_kind")
            if token not in kinds:
                kinds.append(token)
        elif token:
            exact.append(token)
    scopes = exact_chat_scopes(",".join(exact), account, None if kinds else "approved_chat_scopes_required")
    return kinds + scopes


def remember_chat_kind(chat_id: Any, entity: Any) -> str | None:
    if entity is None:
        return CHAT_KIND_CACHE.get(str(chat_id))
    kind = chat_type_from_entity(entity)
    CHAT_KIND_CACHE[str(chat_id)] = kind
    return kind


async def kind_scope(config: GatewayConfig, chat_id: Any, fetch_entity: Any = None) -> str | None:
    """The scope of a chat whose kind is approved, or None. The kind comes from the chat's entity, fetched once."""
    if not config.approved_kinds:
        return None
    scope = numeric_account_scope(config.account, chat_id)
    if not scope:
        return None
    kind = CHAT_KIND_CACHE.get(str(chat_id))
    if kind is None and fetch_entity is not None:
        try:
            kind = remember_chat_kind(chat_id, await fetch_entity())
        except Exception:
            # Unknown kind: fail closed; the next sweep or message asks again.
            return None
    return scope if kind in config.approved_kinds else None


def numeric_account_scope(account: str, chat_id: Any) -> str | None:
    text = str(chat_id)
    if not re.fullmatch(r"-?[1-9][0-9]*", text):
        return None
    return f"{account}:chat:{text}"


def gateway_scope_allowed(config: GatewayConfig, scope: str) -> bool:
    if config.whole_account:
        return scope.startswith(f"{config.account}:chat:") and numeric_account_scope(config.account, scope.rsplit(":", 1)[-1]) == scope
    if scope in config.approved_scopes:
        return True
    chat_id = scope.rsplit(":", 1)[-1]
    return bool(config.approved_kinds) and numeric_account_scope(config.account, chat_id) == scope \
        and CHAT_KIND_CACHE.get(chat_id) in config.approved_kinds


async def gateway_sweep_scopes(client: Any, config: GatewayConfig) -> tuple[str, ...]:
    if not config.whole_account and not config.approved_kinds:
        return config.approved_scopes
    # Refresh every sweep: whole-account and kind approvals include dialogs created later.
    scopes: list[str] = [] if config.whole_account else list(config.approved_scopes)
    async for dialog in client.iter_dialogs(limit=None):
        scope = numeric_account_scope(config.account, dialog.id)
        if not scope or scope in scopes:
            continue
        if config.whole_account or remember_chat_kind(dialog.id, getattr(dialog, "entity", None)) in config.approved_kinds:
            scopes.append(scope)
    return tuple(scopes)


def exact_chat_scopes(value: str | None, account: str, empty_error: str | None) -> list[str]:
    scopes = []
    for scope in (value or "").split(","):
        normalized = scope.strip()
        if not normalized:
            continue
        if "*" in normalized:
            raise SafeConfigError("wildcard_chat_scope_denied")
        if not normalized.startswith(f"{account}:chat:") or len(normalized.split(":")) != 3 or not normalized.rsplit(":", 1)[-1]:
            raise SafeConfigError("invalid_chat_scope")
        if normalized not in scopes:
            scopes.append(normalized)
    if not scopes and empty_error:
        raise SafeConfigError(empty_error)
    return scopes


def first_env(*names: str) -> str | None:
    for name in names:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    return None


def positive_int_env(name: str, default: int, hard_cap: int) -> int:
    value = os.environ.get(name, "").strip()
    if not value:
        return default
    try:
        parsed = int(value)
    except ValueError as error:
        raise SafeConfigError(f"invalid_{name.lower()}") from error
    if parsed < 1 or parsed > hard_cap:
        raise SafeConfigError(f"invalid_{name.lower()}")
    return parsed


def value_after(args: list[str], flag: str) -> str | None:
    try:
        value = args[args.index(flag) + 1].strip()
    except (ValueError, IndexError):
        return None
    return value or None


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def gateway_now() -> dt.datetime:
    frozen = os.environ.get("OLYMPUS_TELEGRAM_GATEWAY_NOW", "").strip()
    if frozen:
        try:
            value = dt.datetime.fromisoformat(frozen.replace("Z", "+00:00"))
        except ValueError as error:
            raise SafeConfigError("invalid_olympus_telegram_gateway_now") from error
        if value.tzinfo is None:
            raise SafeConfigError("invalid_olympus_telegram_gateway_now")
        return value.astimezone(dt.timezone.utc)
    return dt.datetime.now(dt.timezone.utc)


def gateway_now_iso() -> str:
    return gateway_now().isoformat().replace("+00:00", "Z")


def seconds_since(value: str) -> int | None:
    try:
        timestamp = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return None
    return max(0, int((gateway_now() - timestamp.astimezone(dt.timezone.utc)).total_seconds()))


def normalize_message(
    message: Any,
    account: str,
    chat_id: str,
    chat_title: str | None = None,
    chat_type: str | None = None,
    reactions_known: bool = False,
    conversation_size: str | None = None,
) -> dict[str, Any]:
    """Normalize one Telegram message into a spool record's `message` object.

    `reactions_known` is the reaction lane's flag: that lane only runs because
    the provider just spoke about this message's reactions, so a fetched
    message carrying no aggregate means every reaction was REMOVED, not that
    reactions are unknown. Only an explicit empty list can carry a clear to the
    store, and only a caller who knows the provider spoke may say it.
    """
    item: dict[str, Any] = {
        "id": str(message.id),
        "chatId": chat_id,
        "conversationId": chat_id,
        "sentAt": iso_or_none(getattr(message, "date", None)),
    }
    if chat_title:
        item["chatTitle"] = chat_title
    if chat_type:
        item["chatType"] = chat_type
    if conversation_size:
        item["conversationSize"] = conversation_size
    edit_date = iso_or_none(getattr(message, "edit_date", None))
    if edit_date:
        item["editedAt"] = edit_date
    sender_id = getattr(message, "sender_id", None)
    if sender_id is not None:
        item["senderId"] = str(sender_id)
    outgoing = getattr(message, "out", None)
    if isinstance(outgoing, bool):
        item["senderIsOwner"] = outgoing
    text = getattr(message, "raw_text", None)
    if isinstance(text, str) and text.strip():
        item["boundedText"] = text.strip()
    # raw_text is uncut; any media (including unsupported media) or service
    # action prevents a text-only attestation before normalization drops it.
    if isinstance(text, str) and getattr(message, "media", None) is None and getattr(message, "action", None) is None:
        item["textComplete"] = True
    reply_to = getattr(message, "reply_to_msg_id", None)
    if reply_to is not None:
        item["replyToMessageId"] = str(reply_to)
    forward = getattr(message, "forward", None)
    if forward is not None:
        item["forwardSource"] = "telegram_forward"
        forward_name = forward_origin_name(forward)
        if forward_name:
            item["forwardFromName"] = forward_name
    service = service_action_fields(getattr(message, "action", None))
    if service:
        item["service"] = service
    attachments = attachment_metadata(message)
    if attachments:
        item["attachments"] = attachments
    reactions = message_reaction_aggregate(message)
    if reactions is None and reactions_known:
        reactions = []
    if reactions is not None:
        item["reactions"] = reactions
    item["sourceVersion"] = f"{account}:{chat_id}:{message.id}:{edit_date or item.get('sentAt') or ''}"
    if reactions is not None:
        # The aggregate is part of what this capture observed, so it has to move
        # the source version: the capture id is a hash over it, and without this
        # a re-capture that only changed reactions would be indistinguishable
        # from the record already spooled. A message the provider said nothing
        # about keeps today's source version byte for byte.
        item["sourceVersion"] += f":r{sha256_text(serialize_reactions(reactions))[:8]}"
    # An explicit empty reaction list survives the strip: absence means "this
    # capture says nothing about reactions, keep what is stored", and an empty
    # list means "there are none any more". Dropping it would make a clear
    # inexpressible.
    return {
        key: value
        for key, value in item.items()
        if key == "reactions" or value not in (None, "", [])
    }


def message_reaction_aggregate(message: Any) -> list[dict[str, Any]] | None:
    """The provider's COMPLETE current reaction aggregate for one message.

    None means the provider said nothing about reactions. A list — possibly
    empty — is the whole truth as of this read: no deltas, no merging with
    anything captured before, no capture-side aggregation state. Telegram is
    the aggregation authority and every record carries its current answer.

    Selection is bounded BEFORE emitting, and it truncates rather than throws:
    the store refuses an over-sized aggregate with a run-aborting error, so
    capture must never hand it one. What survives is the largest counts, whose
    totals stay true even when their actor lists are capped.
    """
    container = getattr(message, "reactions", None)
    if container is None:
        return None
    actors_by_token = reaction_actors_by_token(container)
    entries: list[dict[str, Any]] = []
    seen: set[str] = set()
    for result in listed(getattr(container, "results", None)):
        key = reaction_token(getattr(result, "reaction", None))
        count = getattr(result, "count", None)
        if key is None or key in seen:
            continue
        if isinstance(count, bool) or not isinstance(count, int):
            continue
        if count < 1 or count > MAX_REACTION_COUNT:
            continue
        seen.add(key)
        actors = actors_by_token.get(key, [])[:MAX_REACTION_ACTORS_PER_TOKEN]
        entries.append({
            "key": key,
            # The provider's true total, never the length of a capped actor
            # list: the actor list is recent-only even before the cap.
            "count": count,
            **({"actors": actors} if actors else {}),
        })
    # Canonical order, matching the shared representation, so a provider that
    # reorders its results does not churn the digest or the stored aggregate.
    entries.sort(key=lambda entry: (-entry["count"], entry["key"]))
    del entries[MAX_REACTION_TOKENS:]
    while entries and utf16_length(serialize_reactions(entries)) > MAX_REACTIONS_SERIALIZED_CHARS:
        entries.pop()
    return entries


def reaction_actors_by_token(container: Any) -> dict[str, list[dict[str, str]]]:
    """Recent actors grouped by reaction token.

    Telegram's recent-reaction list is partial by design, and partial actors
    are legal downstream. Only the opaque provider id is carried: resolving a
    display name would cost an RPC per actor, and the store treats a missing
    label as "counts only".
    """
    grouped: dict[str, list[dict[str, str]]] = {}
    for entry in listed(getattr(container, "recent_reactions", None)):
        key = reaction_token(getattr(entry, "reaction", None))
        actor_id = reaction_actor_id(getattr(entry, "peer_id", None))
        if key is None or actor_id is None:
            continue
        actors = grouped.setdefault(key, [])
        if any(actor["providerActorId"] == actor_id for actor in actors):
            continue
        actors.append({"providerActorId": actor_id})
    for actors in grouped.values():
        actors.sort(key=lambda actor: actor["providerActorId"])
    return grouped


def reaction_token(reaction: Any) -> str | None:
    """Opaque token for one reaction, or None when it cannot be named.

    A standard reaction is its emoji. A custom emoji has no printable form
    without another RPC, so it becomes a stable prefixed token that survives
    unchanged through the store. A reaction shape this build does not
    understand is skipped rather than given an invented name.
    """
    emoticon = getattr(reaction, "emoticon", None)
    if isinstance(emoticon, str) and emoticon.strip():
        token = emoticon.strip()
    else:
        document_id = getattr(reaction, "document_id", None)
        if isinstance(document_id, bool) or not isinstance(document_id, (int, str)):
            return None
        token = f"{CUSTOM_REACTION_TOKEN_PREFIX}{str(document_id).strip()}"
    return token if bounded_reaction_field(token, MAX_REACTION_KEY_CHARS) else None


def reaction_actor_id(peer: Any) -> str | None:
    if isinstance(peer, bool):
        return None
    if isinstance(peer, int):
        value: int | None = peer
    else:
        value = None
        for attribute in ("user_id", "channel_id", "chat_id"):
            candidate = getattr(peer, attribute, None)
            if isinstance(candidate, int) and not isinstance(candidate, bool):
                value = candidate
                break
    if value is None:
        return None
    actor_id = str(value)
    return actor_id if bounded_reaction_field(actor_id, MAX_REACTION_ACTOR_FIELD_CHARS) else None


def bounded_reaction_field(value: str, limit: int) -> bool:
    if not value or utf16_length(value) > limit:
        return False
    # The rendered reaction line is a single line by contract downstream; a
    # token or actor id carrying a control character would corrupt it.
    return not any(ord(character) < 0x20 or ord(character) == 0x7F for character in value)


def serialize_reactions(entries: list[dict[str, Any]]) -> str:
    """Byte-for-byte what the TypeScript store serializes into its column."""
    return json.dumps(entries, ensure_ascii=False, separators=(",", ":"))


def utf16_length(value: str) -> int:
    """Length as the TypeScript store counts characters (UTF-16 code units)."""
    return len(value.encode("utf-16-le", "surrogatepass")) // 2


def listed(value: Any) -> list[Any]:
    return list(value) if isinstance(value, (list, tuple)) else []


def chat_title_from_entity(entity: Any) -> str | None:
    return display_name_from_entity(entity)


def display_name_from_entity(entity: Any) -> str | None:
    if entity is None:
        return None
    title = getattr(entity, "title", None)
    if not isinstance(title, str) or not title.strip():
        first_name = getattr(entity, "first_name", None)
        last_name = getattr(entity, "last_name", None)
        name_parts = [
            part.strip()
            for part in (first_name, last_name)
            if isinstance(part, str) and part.strip()
        ]
        title = " ".join(name_parts)
    if not isinstance(title, str) or not title.strip():
        username = getattr(entity, "username", None)
        if isinstance(username, str) and username.strip():
            title = "@" + username.strip().lstrip("@")
    if not isinstance(title, str) or not title.strip():
        return None
    return title.strip()[:120]


MEDIA_DIR_NAME = "media"
# The one safeguard, for the computer itself (owner, 2026-10-26: every message and every media file is ingested): new
# downloads pause while the volume's free space is under the larger of 5 GB and 5% of the disk. Nothing caps media.
MEDIA_DISK_FLOOR_BYTES = 5 * 1024 * 1024 * 1024
MEDIA_DISK_FLOOR_SHARE = 0.05
# While a download runs, free space is looked at again after at most this many new bytes.
MEDIA_DISK_CHECK_BYTES = 4 * 1024 * 1024
# Media waiting for disk space, one `{"chat", "message"}` line each, beside the spool; filled in once space returns.
# Appended to as media pauses and rewritten only as entries are done: it is never truncated, so no paused media is
# dropped however long the disk stays full (the plugin's card reads a non-empty file as media waiting).
MEDIA_WAITING_NAME = ".capture-media-waiting.jsonl"
# Messages fetched again per request when waiting media is filled in.
MEDIA_RETRY_BATCH = 50
MEDIA_WAITING = "waiting_for_disk"
MEDIA_EXTENSIONS = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif",
    "application/pdf": ".pdf", "audio/ogg": ".ogg", "audio/mpeg": ".mp3", "video/mp4": ".mp4",
    "text/plain": ".txt",
}
# A download in progress: `.<final name>.tmp.<pid>`, in the folder of its final file.
MEDIA_TEMPORARY_MARK = ".tmp."


class MediaDiskLow(Exception):
    """Free space fell under the floor while a download's bytes arrived."""


def media_dir() -> Path | None:
    """Where the gateway keeps the media it captures: beside its spool, in the account's folder."""
    spool = first_env("OLYMPUS_TELEGRAM_GATEWAY_SPOOL_DIR", "OLYMPUS_TELEGRAM_SPOOL_DRAIN_SPOOL_DIR")
    return Path(spool) / MEDIA_DIR_NAME if spool else None


def disk_space(path: Path) -> tuple[int, int]:
    """Free bytes (as this user may use them) and total bytes of the volume `path` is on."""
    usage = shutil.disk_usage(path)
    return int(usage.free), int(usage.total)


def disk_floor(total: int) -> int:
    """The free space new downloads keep: the larger of 5 GB and 5% of the disk (the plugin reads the same floor)."""
    return max(MEDIA_DISK_FLOOR_BYTES, int(total * MEDIA_DISK_FLOOR_SHARE))


def disk_low(folder: Path, need: int = 0) -> bool:
    """Whether `need` more bytes, and what downloads in flight have reserved, would take free space under the floor."""
    probe = folder if folder.exists() else folder.parent
    free, total = disk_space(probe)
    return free - int(media_usage["reserved"]) - need < disk_floor(total)


def pid_is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def sweep_media_temporaries(folder: Path | None) -> int:
    """Remove the downloads a stopped process left behind (its temporaries); a running process's own are kept."""
    if not folder or not folder.is_dir():
        return 0
    removed = 0
    for chat in folder.iterdir():
        if not chat.is_dir() or chat.is_symlink():
            continue
        for entry in chat.iterdir():
            name = entry.name
            if not name.startswith(".") or MEDIA_TEMPORARY_MARK not in name:
                continue
            owner = name.rsplit(MEDIA_TEMPORARY_MARK, 1)[1]
            if owner.isdigit() and int(owner) != os.getpid() and pid_is_running(int(owner)):
                continue
            try:
                entry.unlink()
                removed += 1
            except FileNotFoundError:
                pass
            except OSError:
                pass
    return removed


# What downloads in flight have reserved of the free space (their stated sizes), so overlapping downloads cannot each
# count the same room. Changed only under media_lock.
media_usage: dict[str, Any] = {"reserved": 0}
media_lock_holder: dict[str, asyncio.Lock] = {}


def media_lock() -> asyncio.Lock:
    lock = media_lock_holder.get("lock")
    if lock is None:
        lock = media_lock_holder["lock"] = asyncio.Lock()
    return lock


def read_media_waiting(spool_dir: Path) -> list[dict[str, str]]:
    """The media waiting for disk space, oldest first, each once: a chat and a message.

    Every whole entry on a line is read, so two run together (a write cut short, then the next append) are both kept;
    an unfinished entry at the end of a line, or anything else that does not read, is passed over, never the file."""
    items: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    decoder = json.JSONDecoder()
    try:
        with open(spool_dir / MEDIA_WAITING_NAME, "r", encoding="utf-8", errors="replace") as lines:
            for line in lines:
                at = 0
                while True:
                    start = line.find("{", at)
                    if start < 0:
                        break
                    try:
                        item, end = decoder.raw_decode(line, start)
                    except ValueError:
                        at = start + 1
                        continue
                    at = end
                    if not isinstance(item, dict) or not isinstance(item.get("chat"), str) or not isinstance(item.get("message"), str):
                        continue
                    key = (item["chat"], item["message"])
                    if key not in seen:
                        seen.add(key)
                        items.append({"chat": key[0], "message": key[1]})
    except OSError:
        return []
    return items


# The entries the waiting list holds, read once from its file and kept with it, so a pause already listed (a retry
# that still does not fit) is not appended again. None until first read.
media_waiting_keys: dict[str, set[tuple[str, str]] | None] = {"keys": None}


def media_waiting_known(spool_dir: Path) -> set[tuple[str, str]]:
    keys = media_waiting_keys["keys"]
    if keys is None:
        keys = {(item["chat"], item["message"]) for item in read_media_waiting(spool_dir)}
        media_waiting_keys["keys"] = keys
    return keys


def write_media_waiting(spool_dir: Path, items: list[dict[str, str]]) -> None:
    """The whole list again (after entries are done), atomically; an empty list leaves no file."""
    path = spool_dir / MEDIA_WAITING_NAME
    media_waiting_keys["keys"] = {(item["chat"], item["message"]) for item in items}
    if not items:
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        return
    temporary = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    with open(temporary, "w", encoding="utf-8") as out:
        for item in items:
            out.write(json.dumps({"chat": item["chat"], "message": item["message"]}, separators=(",", ":")) + "\n")
        out.flush()
        os.fsync(out.fileno())
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)


def append_whole(descriptor: int, data: bytes) -> None:
    """Every byte, however many writes it takes: a write may take fewer than it was given."""
    view = memoryview(data)
    while view:
        written = os.write(descriptor, view)
        if written <= 0:
            raise OSError("no progress writing the media waiting list")
        view = view[written:]


def media_waits(folder: Path, chat: str, message_id: str, attachment: dict[str, Any]) -> None:
    """New media paused for disk space: named on its message as waiting, and listed (once) to be filled in once space
    returns. Appended, never rewritten here."""
    attachment["mediaLeftOut"] = MEDIA_WAITING
    try:
        spool_dir = folder.parent
        known = media_waiting_known(spool_dir)
        key = (chat, message_id)
        if key in known:
            return
        path = spool_dir / MEDIA_WAITING_NAME
        line = (json.dumps({"chat": chat, "message": message_id}, separators=(",", ":")) + "\n").encode("utf-8")
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            # A line an earlier write left unfinished is closed first, so this entry starts a line of its own.
            size = os.fstat(descriptor).st_size
            if size > 0 and os.pread(descriptor, 1, size - 1) != b"\n":
                line = b"\n" + line
            append_whole(descriptor, line)
        finally:
            os.close(descriptor)
        known.add(key)
    except Exception:
        pass


def media_start(folder: Path | None) -> None:
    """At gateway start: sweep a stopped run's temporaries (no locator names them, so only this sweep removes them)."""
    sweep_media_temporaries(folder)


def media_identity_tag(message: Any, kind: str) -> str:
    """Which file a message carries: Telegram's id, access hash, size and date for it. A changed file is a new name."""
    media = getattr(message, "photo" if kind == "photo" else "document", None)
    parts = [kind]
    for attribute in ("id", "access_hash", "size", "date"):
        value = getattr(media, attribute, None)
        parts.append(value.isoformat() if isinstance(value, dt.datetime) else str(value))
    return hashlib.sha256("\x1f".join(parts).encode("utf-8")).hexdigest()[:12]


def remove_other_media_versions(target: Path, message_id: str) -> None:
    """The message's files of an earlier attachment, once the current one is in place.

    Leaves any version still referenced by an un-ingested spool file in place so
    the Olympus connector can drain older spool files before cleaning them up.
    """
    spool_root = target.parent.parent.parent
    pending_spool = ""
    try:
        chunks: list[str] = []
        for spool_file in spool_root.glob("*.jsonl"):
            if spool_file.is_file() and not spool_file.name.startswith("."):
                chunks.append(spool_file.read_text(encoding="utf-8", errors="ignore"))
        pending_spool = "\n".join(chunks)
    except OSError:
        pending_spool = ""
    for entry in target.parent.iterdir():
        if entry.name != target.name and entry.name.startswith(f"{message_id}.") and entry.is_file():
            if pending_spool and entry.name in pending_spool:
                continue
            try:
                entry.unlink()
            except OSError:
                pass


async def capture_message_media(message: Any, normalized: dict[str, Any]) -> None:
    """Keep a captured message's photo or file beside the spool, so its child item can be read.

    Only the gateway keeps media (it has a spool folder), and only a photo or
    a document; every one is kept, whatever its size. The one safeguard is the
    computer's own: while the volume's free space is under the floor (the
    larger of 5 GB and 5% of the disk), new downloads pause, the attachment
    says so (`mediaLeftOut: waiting_for_disk`) and the message is listed to be
    filled in once space returns (retry_waiting_media). The floor is checked
    before a download, with what downloads in flight have reserved, and again
    while its bytes arrive. The file is named by the chat, the message and
    which file it is (`<message>.<tag><ext>`, the tag from Telegram's id,
    access hash, size and date), so a changed attachment is downloaded again
    and replaces the old one. It is written to `.<name>.tmp.<pid>`, renamed
    into place, and removed on any failure; a stopped process's temporaries
    are swept at start and before every Secrets cleanup. Anything else that
    goes wrong leaves the attachment named and unreadable, never the capture
    failed.
    """
    attachments = normalized.get("attachments")
    folder = media_dir()
    if not folder or not isinstance(attachments, list) or not attachments:
        return
    attachment = attachments[0]
    if not isinstance(attachment, dict):
        return
    kind = str(attachment.get("attachmentId", "")).split(":", 1)[0]
    if kind not in ("photo", "document"):
        return
    size = attachment.get("sizeBytes")
    need = size if isinstance(size, int) and size > 0 else 0
    chat = str(normalized.get("conversationId", ""))
    message_id = str(normalized.get("id", ""))
    if not chat.lstrip("-").isdigit() and not chat.isidentifier():
        return
    if not message_id.lstrip("-").isdigit():
        return
    extension = ".jpg" if kind == "photo" else MEDIA_EXTENSIONS.get(str(attachment.get("mimeType", "")), ".bin")
    name = f"{message_id}.{media_identity_tag(message, kind)}{extension}"
    relative = f"{MEDIA_DIR_NAME}/{chat}/{name}"
    target = folder / chat / name
    temporary = target.with_name(f".{name}{MEDIA_TEMPORARY_MARK}{os.getpid()}")
    written: Any = None
    reserved = 0
    try:
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(folder, 0o700)
        os.chmod(target.parent, 0o700)
        if not target.exists():
            # Room is reserved before the download starts, under the lock: its stated size, against the free space
            # left above the floor once what other downloads reserved is taken off.
            async with media_lock():
                if disk_low(folder, need):
                    media_waits(folder, chat, message_id, attachment)
                    return
                media_usage["reserved"] = int(media_usage["reserved"]) + need
                reserved = need
            checked = {"at": 0}

            def floor_holds(received: int, total: int) -> None:
                # Looked at again every few MB while the bytes arrive: what other downloads write counts too.
                if received - checked["at"] < MEDIA_DISK_CHECK_BYTES:
                    return
                checked["at"] = received
                free, disk_total = disk_space(folder)
                if free < disk_floor(disk_total):
                    raise MediaDiskLow()

            written = await message.download_media(file=str(temporary), progress_callback=floor_holds)
            if not written:
                return
            os.chmod(temporary, 0o600)
            os.replace(temporary, target)
            remove_other_media_versions(target, message_id)
        attachment.pop("mediaLeftOut", None)
        attachment["mediaFile"] = relative
        attachment["sizeBytes"] = os.path.getsize(target)
    except MediaDiskLow:
        media_waits(folder, chat, message_id, attachment)
    except Exception:
        return
    finally:
        if reserved:
            media_usage["reserved"] = max(0, int(media_usage["reserved"]) - reserved)
        for leftover in {str(temporary), str(written) if isinstance(written, (str, Path)) else str(temporary)}:
            try:
                os.unlink(leftover)
            except FileNotFoundError:
                pass
            except OSError:
                pass


async def retry_waiting_media(client: Any, config: GatewayConfig, state_lock: asyncio.Lock) -> int:
    """Fill in media that waited for disk space, once there is room: the message is fetched again, its media kept, and
    the message captured again with it (its newer capture brings the readable child).

    An entry leaves the list only when its message was captured again with its file, or when the message is gone from
    Telegram or out of the approved chats. A fetch or download that fails keeps it for the next cycle. Media too large
    for the room left is skipped and the rest goes on; only free space under the floor itself pauses the whole pass."""
    folder = media_dir()
    if not folder:
        return 0
    spool_dir = folder.parent
    async with media_lock():
        waiting = read_media_waiting(spool_dir)
    if not waiting or disk_low(folder):
        return 0
    scopes = {str(chat_id_from_scope(scope)): scope for scope in config.approved_scopes if scope != "*"}
    done: set[tuple[str, str]] = set()
    appended = 0
    paused = False
    chats: dict[str, list[str]] = {}
    for item in waiting:
        chats.setdefault(item["chat"], []).append(item["message"])
    for chat, ids in chats.items():
        if paused:
            break
        scope = scopes.get(chat)
        if not scope and config.whole_account:
            scope = numeric_account_scope(config.account, chat)
        if not scope and config.approved_kinds:
            scope = await kind_scope(config, chat, lambda chat=chat: client.get_entity(int(chat)))
        if not scope:
            done.update((chat, message_id) for message_id in ids)
            continue
        chat_ref = chat_id_from_scope(scope)
        for start in range(0, len(ids), MEDIA_RETRY_BATCH):
            batch = ids[start:start + MEDIA_RETRY_BATCH]
            try:
                messages = list(await client.get_messages(chat_ref, ids=[int(message_id) for message_id in batch]) or [])
            except Exception:
                continue
            for message_id, message in zip(batch, messages):
                if message is None:
                    done.add((chat, message_id))
                    continue
                entity = getattr(message, "chat", None)
                normalized = normalize_message(
                    message,
                    config.account,
                    chat,
                    chat_title_from_entity(entity),
                    chat_type_from_entity(entity) if entity is not None else None,
                    conversation_size=conversation_size_from_entity(entity),
                )
                await capture_message_media(message, normalized)
                attachment = (normalized.get("attachments") or [{}])[0]
                if not isinstance(attachment, dict) or not attachment.get("mediaFile"):
                    if isinstance(attachment, dict) and attachment.get("mediaLeftOut") == MEDIA_WAITING and disk_low(folder):
                        # Free space itself is under the floor again: the rest waits for the next cycle.
                        paused = True
                        break
                    # Too large for the room left, or a download that failed: it stays listed, and the rest goes on.
                    continue
                sender_id = normalized.get("senderId")
                if isinstance(sender_id, str):
                    try:
                        display_name = display_name_from_entity(await message.get_sender())
                    except Exception:
                        display_name = None
                    if display_name:
                        normalized["senderDisplayName"] = display_name
                        normalized["participantDisplayNames"] = {sender_id: display_name}
                try:
                    async with state_lock:
                        stored = append_gateway_page(config, scope, {"messages": [normalized]}, "forward")
                except Exception:
                    continue
                if stored:
                    appended += stored
                    done.add((chat, message_id))
            if paused:
                break
    if done:
        async with media_lock():
            current = read_media_waiting(spool_dir)
            write_media_waiting(spool_dir, [item for item in current if (item["chat"], item["message"]) not in done])
    return appended


def forward_origin_name(forward: Any) -> str | None:
    """Who a forwarded message came from, from what Telethon already holds.

    A hidden sender is only a name (`from_name`); otherwise the original sender
    or channel is an entity Telethon resolved with the message. Nothing is
    fetched: a forward whose origin is not at hand keeps the bare flag.
    """
    name = getattr(forward, "from_name", None)
    if isinstance(name, str) and name.strip():
        return name.strip()[:120]
    for attribute in ("sender", "chat"):
        try:
            entity = getattr(forward, attribute, None)
        except Exception:
            entity = None
        resolved = display_name_from_entity(entity)
        if resolved:
            return resolved
    return None


# Telethon's service actions under the names Telegram Desktop's export uses,
# so both inputs of the Telegram connector describe one event the same way
# (src/workers/archive-import/telegram/message.ts reads these names).
SERVICE_ACTION_NAMES = {
    "MessageActionChatCreate": "create_group",
    "MessageActionChannelCreate": "create_channel",
    "MessageActionChatEditTitle": "edit_group_title",
    "MessageActionChatEditPhoto": "edit_group_photo",
    "MessageActionChatDeletePhoto": "delete_group_photo",
    "MessageActionChatAddUser": "invite_members",
    "MessageActionChatDeleteUser": "remove_members",
    "MessageActionChatJoinedByLink": "join_group_by_link",
    "MessageActionChatJoinedByRequest": "join_group_by_request",
    "MessageActionChatMigrateTo": "migrate_to_supergroup",
    "MessageActionChannelMigrateFrom": "migrate_from_group",
    "MessageActionPinMessage": "pin_message",
    "MessageActionHistoryClear": "clear_history",
    "MessageActionPhoneCall": "phone_call",
    "MessageActionGroupCall": "group_call",
    "MessageActionInviteToGroupCall": "invite_to_group_call",
    "MessageActionContactSignUp": "joined_telegram",
    "MessageActionSetMessagesTTL": "set_messages_ttl",
    "MessageActionTopicCreate": "topic_created",
    "MessageActionTopicEdit": "topic_edit",
    "MessageActionScreenshotTaken": "take_screenshot",
    "MessageActionPaymentSent": "send_payment",
    "MessageActionBoostApply": "boost_apply",
}

PHONE_CALL_DISCARD_REASONS = {
    "PhoneCallDiscardReasonMissed": "missed",
    "PhoneCallDiscardReasonBusy": "busy",
    "PhoneCallDiscardReasonHangup": "hangup",
    "PhoneCallDiscardReasonDisconnect": "disconnect",
}


def service_action_fields(action: Any) -> dict[str, Any] | None:
    """A service message's event as the export's `action` and plain fields.

    Only names, counts and durations are kept; member ids are not names, and
    who did it is the message's sender. An action this does not know keeps its
    own name, so it is still an event rather than an empty message.
    """
    if action is None:
        return None
    class_name = type(action).__name__
    if not class_name.startswith("MessageAction") or class_name == "MessageActionEmpty":
        return None
    name = SERVICE_ACTION_NAMES.get(class_name)
    if name is None:
        rest = class_name[len("MessageAction"):]
        name = "".join(("_" + char.lower()) if char.isupper() else char for char in rest).lstrip("_") or "service"
    fields: dict[str, Any] = {"action": name[:80]}

    def text_field(source: str, target: str) -> None:
        value = getattr(action, source, None)
        if isinstance(value, str) and value.strip():
            fields[target] = value.strip()[:200]

    def int_field(source: str, target: str) -> None:
        value = getattr(action, source, None)
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            fields[target] = value

    if name in ("create_group", "create_channel", "edit_group_title", "topic_created", "migrate_from_group"):
        text_field("title", "title")
    if name == "topic_edit":
        text_field("title", "new_title")
    if name == "phone_call":
        int_field("duration", "duration_seconds")
        reason = PHONE_CALL_DISCARD_REASONS.get(type(getattr(action, "reason", None)).__name__)
        if reason:
            fields["discard_reason"] = reason
    if name == "group_call":
        int_field("duration", "duration")
    if name == "set_messages_ttl":
        int_field("period", "period")
    if name == "send_payment":
        int_field("total_amount", "amount")
        text_field("currency", "currency")
    if name == "boost_apply":
        int_field("boosts", "boosts")
    return fields


def conversation_size_from_entity(entity: Any) -> str | None:
    """Queue hint only, from an entity already in hand; no membership lookup.

    Counts override topology. Without a count, a basic group is the smaller
    kind; a megagroup or broadcast is the large kind. Unknown stays unknown.
    """
    if entity is None:
        return None
    kind = chat_type_from_entity(entity)
    if kind in ("dm", "bot"):
        return "direct"
    count = getattr(entity, "participants_count", None)
    if isinstance(count, int) and not isinstance(count, bool) and count > 0:
        return "small" if count <= 20 else "large"
    if kind == "channel" or bool(getattr(entity, "megagroup", False)):
        return "large"
    return "small" if kind == "group" else None


def chat_type_from_entity(entity: Any) -> str:
    if bool(getattr(entity, "bot", False)):
        return "bot"
    if bool(getattr(entity, "broadcast", False)) and not bool(getattr(entity, "megagroup", False)):
        return "channel"
    if bool(getattr(entity, "megagroup", False)) or isinstance(getattr(entity, "title", None), str):
        return "group"
    return "dm"


def attachment_metadata(message: Any) -> list[dict[str, Any]]:
    media = getattr(message, "media", None)
    if media is None:
        return []
    document = getattr(message, "document", None)
    photo = getattr(message, "photo", None)
    if document is not None:
        mime_type = getattr(document, "mime_type", None)
        size = getattr(document, "size", None)
        name = document_file_name(document)
        return [{
            "attachmentId": f"document:{getattr(document, 'id', 'unknown')}",
            "type": attachment_type_from_mime(mime_type),
            **({"name": name} if name else {}),
            **({"mimeType": mime_type} if isinstance(mime_type, str) else {}),
            **({"sizeBytes": size} if isinstance(size, int) else {}),
        }]
    if photo is not None:
        return [{
            "attachmentId": f"photo:{getattr(photo, 'id', 'unknown')}",
            "type": "image",
        }]
    return [{
        "attachmentId": f"media:{type(media).__name__}",
        "type": "other",
    }]


def document_file_name(document: Any) -> str | None:
    for attribute in getattr(document, "attributes", None) or []:
        value = getattr(attribute, "file_name", None)
        if isinstance(value, str) and value.strip():
            return value.strip()[:512]
    return None


def attachment_type_from_mime(mime_type: Any) -> str:
    if not isinstance(mime_type, str):
        return "file"
    if mime_type.startswith("image/"):
        return "image"
    if mime_type.startswith("video/"):
        return "video"
    if mime_type.startswith("audio/"):
        return "audio"
    return "file"


def chat_id_from_scope(chat_scope: str) -> str | int:
    parts = chat_scope.split(":")
    if len(parts) != 3 or parts[-2] != "chat" or not parts[-1] or "*" in chat_scope:
        raise SafeConfigError("invalid_chat_scope")
    chat_ref = parts[-1]
    return int(chat_ref) if chat_ref.lstrip("-").isdigit() else chat_ref


def assert_chat_scope_allowed(chat_scope: str) -> tuple[str, ...]:
    """Refuses a chat outside the grant. Returns the approved kinds the chat must be one of when only a kind
    can allow it (the caller checks its entity), else an empty tuple."""
    account = os.environ.get("OLYMPUS_SOURCE_INDEX_TELEGRAM_ACCOUNT", "telegram.personal").strip()
    exact_chat_scopes(chat_scope, account, "invalid_chat_scope")
    configured_raw = os.environ.get("OLYMPUS_TELEGRAM_ALLOWED_CHAT_SCOPES", "").strip()
    if not configured_raw:
        return ()
    configured = capture_chat_scopes(configured_raw, account)
    if configured == ["*"] or chat_scope in configured:
        return ()
    kinds = tuple(scope[len(KIND_PREFIX):] for scope in configured if scope.startswith(KIND_PREFIX))
    if not kinds:
        raise SafeConfigError("chat_scope_not_allowed")
    return kinds


def approved_dialog_scopes(request: dict[str, Any], account: str) -> set[str]:
    raw = os.environ.get("OLYMPUS_TELEGRAM_ALLOWED_CHAT_SCOPES", "").strip()
    configured = capture_chat_scopes(raw, account) if raw else []
    requested = optional_text_list(request.get("approved_chat_scopes"))
    scopes = capture_chat_scopes(",".join(requested), account) if requested else configured
    if not scopes:
        raise SafeConfigError("approved_chat_scopes_required")
    if configured and configured != ["*"] and any(scope not in configured for scope in scopes):
        raise SafeConfigError("chat_scope_not_allowed")
    return set(scopes)


def offset_id_from_cursor(cursor: str | None) -> int:
    if not cursor:
        return 0
    if cursor.startswith("offset_id:"):
        try:
            return max(0, int(cursor.split(":", 1)[1]))
        except ValueError as error:
            raise SafeConfigError("invalid_provider_cursor") from error
    raise SafeConfigError("invalid_provider_cursor")


def min_id_from_cursor(cursor: str | None) -> int:
    if not cursor:
        return 0
    if cursor.startswith("min_id:"):
        try:
            return max(0, int(cursor.split(":", 1)[1]))
        except ValueError as error:
            raise SafeConfigError("invalid_provider_cursor") from error
    raise SafeConfigError("invalid_provider_cursor")


def sync_direction_from_request(value: Any, cursor: str | None) -> str:
    if value in ("forward", "backfill"):
        direction = str(value)
    elif cursor and cursor.startswith("offset_id:"):
        direction = "backfill"
    else:
        direction = "forward"
    if cursor:
        if direction == "forward" and not cursor.startswith("min_id:"):
            raise SafeConfigError("invalid_provider_cursor")
        if direction == "backfill" and not cursor.startswith("offset_id:"):
            raise SafeConfigError("invalid_provider_cursor")
    return direction


def optional_text_list(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise SafeConfigError("invalid_text_list")
    result: list[str] = []
    for item in value:
        if not isinstance(item, str):
            raise SafeConfigError("invalid_text_list")
        text = item.strip()
        if text:
            result.append(text)
    return result


def normalize_max_messages(value: Any) -> int:
    if value is None:
        return MAX_MESSAGES_DEFAULT
    if not isinstance(value, int):
        raise SafeConfigError("invalid_max_messages")
    return max(1, min(value, MAX_MESSAGES_HARD_CAP))


def require_text(request: dict[str, Any], key: str) -> str:
    value = request.get(key)
    if not isinstance(value, str) or not value.strip():
        raise SafeConfigError(f"missing_{key}")
    return value.strip()


def optional_text(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def require_env(key: str) -> str:
    value = os.environ.get(key, "").strip()
    if not value:
        raise SafeConfigError(f"missing_{key.lower()}")
    return value


def require_int_env(key: str) -> int:
    value = require_env(key)
    try:
        return int(value)
    except ValueError as error:
        raise SafeConfigError(f"invalid_{key.lower()}") from error


def iso_or_none(value: Any) -> str | None:
    if isinstance(value, dt.datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=dt.timezone.utc)
        return value.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    return None


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")


if __name__ == "__main__":
    raise SystemExit(main())
