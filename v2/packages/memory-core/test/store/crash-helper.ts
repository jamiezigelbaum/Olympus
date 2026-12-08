// Child helper spawned by must-hold.test.ts to verify P17 and P21 crash safety under SIGKILL (kill -9).

import { createScriptedSecretScreen } from '../../conformance/store.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../../src/types.ts';

const dataDir = process.argv[2];
if (!dataDir) {
  console.error('Usage: crash-helper.ts <dataDir>');
  process.exit(2);
}

const store = await openStore(dataDir, { secretScreen: createScriptedSecretScreen() });
const acct = await store.upsertAccount({
  source: 'syn-crash',
  external_account_id: 'crash-acct',
  display_name: 'Crash Account',
});
const folder = await store.upsertFolder({
  account_id: acct.id,
  external_id: 'crash-folder',
  name: 'Crash Folder',
});

const ackIds: string[] = [];
for (let i = 0; i < 15; i += 1) {
  const res = await store.upsertItem({
    account_id: acct.id,
    source: 'syn-crash',
    external_id: `ack-${i}`,
    media_kind: 'text',
    title: `Ack Item ${i}`,
    body_text: `Durable payload ${i}`,
    body_hash: `hash-ack-${i}`,
    saved_at: Date.UTC(2026, 0, 1) + i,
    extract_status: 'ready',
    folder_ids: i === 0 ? [folder.id] : undefined,
  });
  await store.recordJudgeVerdict({
    item_id: res.item_id,
    judged_hash: `hash-ack-${i}`,
    level: LEVEL_PRIVATE,
    judge_version: 'v1',
    model: 'syn-judge',
  });
  ackIds.push(res.item_id);
}

// Persist an owner rule that raises item 0 (in folder) to Secure (P17).
const ruleRes = await store.upsertOwnerRule({
  target_kind: 'folder',
  target_id: folder.id,
  rule_kind: 'tier',
  tier: LEVEL_SECURE,
  source_origin: 'dashboard',
});

process.stdout.write(
  `READY ${JSON.stringify({ accountId: acct.id, folderId: folder.id, ruleId: ruleRes.rule.id, ackIds })}\n`,
);

// Keep writing continuously until the parent sends SIGKILL (kill -9).
let seq = 0;
while (true) {
  seq += 1;
  await store.upsertItem({
    account_id: acct.id,
    source: 'syn-crash',
    external_id: `inflight-${seq}`,
    media_kind: 'text',
    body_text: `In-flight payload ${seq}`,
    body_hash: `hash-inflight-${seq}`,
    extract_status: 'ready',
  });
}
