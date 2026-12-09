// Holds L1 fix 1 §1.7 / P17 and P21: SIGKILL with a write transaction open preserves every acknowledged write.
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { allOwnerRules } from '../../conformance/owner-rules-pages.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_SECURE, createElevatedReadScope, createPrivateReadScope } from '../../src/types.ts';

const source = 'synthetic-crash';
const interruptedBody = 'Unacknowledged synthetic write';
const itemCount = 12;
const accountInput = {
  source,
  external_account_id: 'crash-account',
  display_name: 'Synthetic account',
};

async function childWriter(dir: string): Promise<void> {
  const cleanScreen = createScriptedSecretScreen();
  const store = await openStore(dir, {
    limits: DEFAULT_LIMITS,
    secretScreen: {
      ...cleanScreen,
      screen(input) {
        if (input.body_text === interruptedBody) {
          // The SecretScreen contract calls this synchronously inside the Store write
          // transaction. Hold that transaction open until the parent sends SIGKILL.
          writeSync(1, 'IN_TRANSACTION\n');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return cleanScreen.screen(input);
      },
    },
  });
  const account = await store.upsertAccount(accountInput);
  const folder = await store.upsertFolder({
    account_id: account.id,
    external_id: 'ruled',
    name: 'Ruled folder',
  });
  const ackIds: string[] = [];
  for (let index = 0; index < itemCount; index++) {
    const item = await store.upsertItem({
      account_id: account.id,
      source,
      external_id: `ack-${index}`,
      media_kind: 'text',
      body_text: `Acknowledged synthetic payload ${index}`,
      body_hash: `hash-${index}`,
      extract_status: 'ready',
      folder_ids: index === 0 ? [folder.id] : [],
    });
    ackIds.push(item.item_id);
  }
  const { rule } = await store.upsertOwnerRule({
    target_kind: 'folder',
    target_id: folder.id,
    rule_kind: 'tier',
    tier: LEVEL_SECURE,
    source_origin: 'dashboard',
  });
  writeSync(
    1,
    JSON.stringify({ accountId: account.id, folderId: folder.id, ruleId: rule.id, ackIds }) + '\n',
  );
  await store.upsertItem({
    account_id: account.id,
    source,
    external_id: 'interrupted',
    media_kind: 'text',
    body_text: interruptedBody,
    body_hash: 'interrupted-hash',
    extract_status: 'ready',
  });
  throw new Error('Unacknowledged write left its transaction');
}

if (process.argv[2] === '--crash-writer') {
  await childWriter(process.argv[3]!);
} else {
  const { test, withTempDir } = await import('../../../../testkit.ts');
  test('SIGKILL after the child signals inside a write transaction loses no acknowledgments', async () => {
    await withTempDir('l1-kill9-', async (dir) => {
      const options = { secretScreen: createScriptedSecretScreen(), limits: DEFAULT_LIMITS };
      const probe = await openStore(dir, {
        ...options,
        limits: { ...DEFAULT_LIMITS, DB_BUSY_TIMEOUT_MS: 0 },
      });
      const child = spawn(
        process.execPath,
        [fileURLToPath(import.meta.url), '--crash-writer', dir],
        {
          stdio: ['ignore', 'pipe', 'inherit'],
          timeout: 4_000,
          killSignal: 'SIGKILL',
        },
      );
      const exit = once(child, 'exit');
      // Observe startup errors even if stdout fails before we wait for the exit event.
      void exit.catch(() => {});
      const lines = createInterface({ input: child.stdout });
      try {
        const output = lines[Symbol.asyncIterator]();
        const ack = await output.next();
        assert.equal(ack.done, false, 'child exited before acknowledging writes');
        const { accountId, folderId, ruleId, ackIds } = JSON.parse(ack.value) as {
          accountId: string;
          folderId: string;
          ruleId: string;
          ackIds: string[];
        };
        assert.equal(ackIds.length, itemCount);
        assert.equal(new Set(ackIds).size, itemCount);
        assert.equal((await output.next()).value, 'IN_TRANSACTION');

        // Verify the signal also coincides with SQLite's writer lock.
        await assert.rejects(
          probe.upsertAccount({
            ...accountInput,
            external_account_id: 'lock-probe',
          }),
          /database is locked|SQLITE_BUSY/i,
        );
        assert.equal(child.kill('SIGKILL'), true);
        assert.deepEqual(await exit, [null, 'SIGKILL']);

        const recovered = await openStore(dir, options);
        try {
          const low = createPrivateReadScope('crash-private');
          const high = createElevatedReadScope({
            maxLevel: LEVEL_SECURE,
            callerId: 'crash-secure',
            reason: 'verify synthetic rows after SIGKILL',
          });
          assert.equal(
            (await recovered.getAccount(accountId))?.display_name,
            accountInput.display_name,
          );
          const folders = await recovered.listFolders(high, {
            filter: { account_id: accountId },
            limit: 5,
          });
          assert.ok(
            folders.folders.some(
              (folder) => folder.folder_id === folderId && folder.name === 'Ruled folder',
            ),
          );
          const rules = await allOwnerRules(recovered, {
            target_kind: 'folder',
            target_id: folderId,
          });
          assert.ok(rules.some((rule) => rule.id === ruleId && rule.tier === LEVEL_SECURE));
          for (const [index, id] of ackIds.entries()) {
            assert.equal(
              (await recovered.getItem(high, id))?.body_text,
              `Acknowledged synthetic payload ${index}`,
            );
          }
          assert.equal((await recovered.getItem(low, ackIds[0]!))?.content_withheld, true);
          const { items } = await recovered.listItems(high, { limit: itemCount + 1 });
          assert.deepEqual(new Set(items.map((item) => item.id)), new Set(ackIds));
        } finally {
          await recovered.close();
        }
      } finally {
        lines.close();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exit.catch(() => {});
        await probe.close();
      }
    });
  });
}
