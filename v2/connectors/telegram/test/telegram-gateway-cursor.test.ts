import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../../../testkit.ts';

const READER_SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../scripts/telegram-telethon-reader.py',
);

const PY_TEST_SCRIPT = `
import asyncio, importlib.util, json, sys, tempfile
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("tg_reader", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)

async def run():
    with tempfile.TemporaryDirectory() as tmp:
        d = Path(tmp)
        spool = d / "spool"
        state_path = d / "state.json"
        chat_id = -1001688680296
        chat_scope = f"acct:chat:{chat_id}"
        cfg = mod.GatewayConfig(
            account="acct",
            approved_scopes=(chat_scope,),
            state_dir=d,
            spool_dir=spool,
            state_path=state_path,
            report_path=d / "report.json",
            backfill_path=d / "backfill.jsonl",
            max_messages=150,
            interval_seconds=900,
            stale_threshold_seconds=64800,
        )
        state = {
            "schema_version": 1,
            "cycles": 0,
            "forward_cursors": {chat_scope: "min_id:1000"},
            "event_lane": {k: 0 for k in mod.EVENT_LANE_COUNTER_KEYS},
        }
        lock = asyncio.Lock()
        cache_lock = asyncio.Lock()
        cache = OrderedDict()
        seen = {}
        entity = SimpleNamespace(id=chat_id, title="Test Group", megagroup=True)
        async def get_sender():
            return SimpleNamespace(first_name="Kilgore", last_name="Trout", username=None)
        def mk_msg(mid, txt):
            return SimpleNamespace(
                id=mid, message=txt, raw_text=txt,
                date=datetime(2026, 12, 6, 14, 43, tzinfo=timezone.utc),
                sender_id=42, out=False, reply_to=None, fwd_from=None, media=None,
                entities=[], reactions=None, action=None, edit_date=None,
                get_sender=get_sender,
            )
        # Live event #1050 arrives before sweep catches up missed 1001..1049.
        ev = SimpleNamespace(chat_id=chat_id, chat=entity, message=mk_msg(1050, "live after gap"))
        await mod.capture_gateway_event(
            ev, cfg, state, lock, {str(chat_id): chat_scope}, {chat_scope: entity}, cache, cache_lock, seen
        )
        assert state["forward_cursors"][chat_scope] == "min_id:1000", state
        assert 1050 in seen[chat_scope]

        # Duplicate live event #1050 is skipped.
        await mod.capture_gateway_event(
            ev, cfg, state, lock, {str(chat_id): chat_scope}, {chat_scope: entity}, cache, cache_lock, seen
        )
        assert state["event_lane"]["events_appended"] == 1

        # Sweep from min_id:1000 catches missed 1001 & 1002 without re-spooling 1050 and advances cursor to 1050.
        page = {"messages": [
            {"id": "1001", "conversationId": str(chat_id), "chatId": str(chat_id), "text": "missed 1"},
            {"id": "1002", "conversationId": str(chat_id), "chatId": str(chat_id), "text": "missed 2"},
            {"id": "1050", "conversationId": str(chat_id), "chatId": str(chat_id), "text": "live after gap"},
        ]}
        page = mod.forward_page_after_cursor(page, state["forward_cursors"].get(chat_scope))
        newest = mod.newest_message_id(page)
        pending = mod.exclude_event_seen_messages(page, seen, chat_scope)
        appended = mod.append_gateway_page(cfg, chat_scope, pending, "forward")
        mod.advance_forward_cursor(state, chat_scope, newest)
        mod.prune_event_seen_ids(seen, chat_scope, newest)

        assert appended == 2, appended
        assert state["forward_cursors"][chat_scope] == "min_id:1050", state
        assert chat_scope not in seen, seen

        lines = [json.loads(l) for p in sorted(spool.glob("*.jsonl")) for l in p.read_text().splitlines() if l.strip()]
        ids = [r["message"]["id"] for r in lines]
        assert ids == ["1050", "1001", "1002"], ids
        print(json.dumps({"ok": True, "ids": ids}))

asyncio.run(run())
`;

test('2.0.1 regression: live Telegram gateway events never advance sweep forward_cursors over missed messages', () => {
  const res = spawnSync('python3', ['-c', PY_TEST_SCRIPT, READER_SCRIPT], { encoding: 'utf8' });
  expect(res.status).toBe(0);
  const parsed = JSON.parse(res.stdout.trim()) as { ok: boolean; ids: string[] };
  expect(parsed.ok).toBe(true);
  expect(parsed.ids).toEqual(['1050', '1001', '1002']);
});
