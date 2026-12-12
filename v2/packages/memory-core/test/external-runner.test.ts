import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIMITS,
  createExternalConnector,
  type NormalizedBatch,
} from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';

const EXAMPLE_SCRIPT = fileURLToPath(
  new URL('../../../examples/markdown-user-connector.ts', import.meta.url),
);

describe('user-added sources external JSON-lines runner (M5, R31)', () => {
  test('runs example Markdown connector (<150 LOC) with cursor resume and idempotent re-runs', async () => {
    await withTempDir('olympus-user-conn-', async (dir) => {
      writeFileSync(join(dir, 'hello.md'), '# Hello World\nFirst note body.\n');
      writeFileSync(join(dir, 'second.md'), 'Plain second note.\n');

      const conn = createExternalConnector({
        sourceId: 'custom-markdown',
        displayName: 'Custom Markdown',
        command: [process.execPath, EXAMPLE_SCRIPT, dir],
        auth: { kind: 'none' },
      });

      let cursor: Record<string, unknown> = {};
      const batches: NormalizedBatch[] = [];
      const makeCtx = () => ({
        sourceId: 'custom-markdown',
        accountId: 'acct-custom',
        partId: 'default',
        limits: DEFAULT_LIMITS,
        signal: new AbortController().signal,
        nowMs: Date.now,
        getCursor: async () => cursor,
        isKnownExternalId: async () => false,
        http: async () => ({ outcome: 'item_bad' as const, status: 0, message: 'unused' }),
        emit: async (batch: NormalizedBatch) => {
          batches.push(batch);
          cursor = (batch.cursor ?? {}) as Record<string, unknown>;
          return { accepted: batch.items.length };
        },
      });

      const r1 = await conn.sync(makeCtx());
      expect(r1.outcome).toBe('ok');
      expect(r1.items_emitted).toBe(2);
      expect(batches[0]?.items.map((i) => i.title)).toEqual(['Hello World', 'second']);

      // Re-run with saved cursor -> 0 new items emitted (idempotent incremental sync)
      const r2 = await conn.sync(makeCtx());
      expect(r2.outcome).toBe('ok');
      expect(r2.items_emitted).toBe(0);
    });
  });
});
