#!/usr/bin/env python3
"""Local unit tests for Test 3 Telegram owner driver (`driver.py`) using a fake Telethon client."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import driver  # type: ignore[import-not-found]


@dataclass
class FakeButton:
    text: str


@dataclass
class FakeMessage:
    id: int
    text: str
    out: bool = False
    buttons: list[list[FakeButton]] | None = None
    clicked: list[tuple[int, int]] = field(default_factory=list)

    async def click(self, row: int, col: int) -> None:
        self.clicked.append((row, col))


@dataclass
class FakeEntity:
    id: int
    username: str


class FakeTelethonClient:
    def __init__(self) -> None:
        self._next_id = 1
        self.messages: dict[int, list[FakeMessage]] = {}
        self.sent_log: list[tuple[int, str]] = []
        self.entities: dict[Any, FakeEntity] = {
            "BotFather": FakeEntity(id=93372553, username="BotFather"),
            "m0_test_bot": FakeEntity(id=555001, username="m0_test_bot"),
            -100999888: FakeEntity(id=-100999888, username="m0_test_group"),
        }

    async def get_entity(self, ref: Any) -> FakeEntity:
        return self.entities[ref]

    def _append(self, peer_id: int, msg: FakeMessage) -> None:
        self.messages.setdefault(peer_id, []).append(msg)

    async def send_message(self, peer: FakeEntity, text: str) -> FakeMessage:
        msg = FakeMessage(id=self._next_id, text=text, out=True)
        self._next_id += 1
        self._append(peer.id, msg)
        self.sent_log.append((peer.id, text))

        # Scripted fake replies for BotFather and test bot.
        if peer.username == "BotFather":
            if text == "/newbot":
                reply = FakeMessage(id=self._next_id, text="Alright, a new bot. How are we going to call it?")
            elif text.endswith("bot"):
                reply = FakeMessage(
                    id=self._next_id,
                    text="Done! Use this token to access the HTTP API: 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789",
                )
            else:
                reply = FakeMessage(id=self._next_id, text="Good. Now let's choose a username for your bot.")
            self._next_id += 1
            self._append(peer.id, reply)
        elif "approval_typed" in text:
            reply = FakeMessage(
                id=self._next_id,
                text="Approval needed. Reply `/approve plugin:req-9988 allow-once` to continue.",
            )
            self._next_id += 1
            self._append(peer.id, reply)
        elif text.startswith("/approve "):
            reply = FakeMessage(id=self._next_id, text="Approved and executed m0_host_probe.")
            self._next_id += 1
            self._append(peer.id, reply)
        elif "approval_button" in text:
            btn_msg = FakeMessage(
                id=self._next_id,
                text="Approval needed for m0_host_probe.",
                buttons=[[FakeButton("Allow Once"), FakeButton("Allow Always"), FakeButton("Deny")]],
            )
            orig_click = btn_msg.click

            async def click_and_reply(r: int, c: int) -> None:
                await orig_click(r, c)
                done = FakeMessage(id=self._next_id, text="Button approved; probe executed.")
                self._next_id += 1
                self._append(peer.id, done)

            btn_msg.click = click_and_reply  # type: ignore[method-assign]
            self._next_id += 1
            self._append(peer.id, btn_msg)
        else:
            reply = FakeMessage(id=self._next_id, text="Probe recorded.")
            self._next_id += 1
            self._append(peer.id, reply)

        return msg

    async def get_messages(self, peer: FakeEntity, limit: int = 10) -> list[FakeMessage]:
        return list(self.messages.get(peer.id, []))[-limit:]


class TestDriver(unittest.TestCase):
    def test_create_bot_writes_0600_token_and_never_returns_value(self) -> None:
        client = FakeTelethonClient()
        with tempfile.TemporaryDirectory() as tmp:
            token_path = Path(tmp) / "bot.token"
            res = asyncio.run(
                driver.run_create_bot(client, "Olympus M0 Probe", "olympus_m0_probe_bot", token_path, timeout_s=2.0)
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["code"], "bot_created")
            self.assertNotIn("123456789:", json.dumps(res))
            self.assertEqual(os.stat(token_path).st_mode & 0o777, 0o600)
            self.assertEqual(
                token_path.read_text(encoding="utf-8").strip(),
                "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789",
            )

    def test_run_probe_sends_all_cases_types_approve_and_clicks_button(self) -> None:
        client = FakeTelethonClient()
        res = asyncio.run(
            driver.run_probe_cases(
                client,
                bot_username="m0_test_bot",
                group_peer_ref="-100999888",
                salt="test-salt",
                timeout_s=2.0,
            )
        )
        by_tag = {c["case_tag"]: c for c in res["cases"]}
        self.assertTrue(by_tag["dm"]["reply_received"])
        self.assertTrue(by_tag["group"]["reply_received"])
        self.assertTrue(by_tag["subagent"]["reply_received"])

        self.assertTrue(by_tag["approval_typed"]["approval_id_found"])
        self.assertTrue(by_tag["approval_typed"]["approve_command_sent"])
        self.assertTrue(by_tag["approval_typed"]["post_approval_reply"])
        self.assertIn((555001, "/approve plugin:req-9988 allow-once"), client.sent_log)

        self.assertTrue(by_tag["approval_button"]["approve_button_found"])
        self.assertEqual(by_tag["approval_button"]["approve_button_kind"], "allow-once")
        self.assertTrue(by_tag["approval_button"]["button_clicked"])
        self.assertTrue(by_tag["approval_button"]["post_click_reply"])

        self.assertFalse(by_tag["approval_self"]["owner_approved"])
        # Ensure raw IDs and message text never leak into JSON output.
        serialized = json.dumps(res)
        self.assertNotIn("plugin:req-9988", serialized)
        self.assertNotIn("555001", serialized)
        self.assertNotIn("100999888", serialized)


if __name__ == "__main__":
    unittest.main()
