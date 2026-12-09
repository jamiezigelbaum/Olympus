import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { V1_FORMAT } from '../../../proving-ground/archive/formats.ts';
import { writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { SeededRng } from '../../../proving-ground/archive/util.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { fixtureAudio, writeReaderArchive } from './archive-with-audio.ts';
import { prepareReader } from './prepared-reader.ts';
import {
  ACCOUNT,
  BODY,
  doorDeps,
  makePaths,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';
import { inspectArchiveSchema } from './reader-sql-audit.ts';
import { IDS, PAGE_SIZE, plantPages } from './reader-sql-fixtures.ts';

test('TEST A: SQLite prepares the reader SQL on the empty tagged v1 schema', () =>
  withTempDir('l8-tagged-reader-sql-', (dir) => {
    const paths = makePaths(dir);
    const { models } = plantPages(paths.root);
    // v1's key includes the conversation. These rows share a provider ID
    // and account, which reaches the reader's representative-row join.
    const copy = storeRows(
      {
        id: 'shared-item',
        provider: 'x',
        account: `${ACCOUNT}-${IDS[0]}`,
        conversation: 'second-v1-conversation',
      },
      BODY,
      IDS.length + 1,
    );
    writeV1Store(`${storeStem(paths.root, undefined, 'x.bookmarks')}.sqlite`, {
      ...copy,
      chunks: [],
    });
    const { entry } = prepareReader(join(dir, 'reader'), PAGE_SIZE, undefined, 'schema');
    const result = spawnSync(
      process.execPath,
      [
        entry,
        JSON.stringify({
          deps: doorDeps(paths),
          models: [...models, V1_FORMAT.defaultEmbedModel],
        }),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stderr);
    const { readerError, failures, prepared, uncovered } = JSON.parse(result.stdout) as {
      readerError?: string;
      failures: string[];
      prepared: number;
      uncovered: string[];
    };
    assert.ok(prepared > 0);
    assert.deepEqual([...uncovered, ...failures, ...(readerError ? [readerError] : [])], []);
  }));

test('TEST B: the generated archive uses only tagged v1 tables and columns', () =>
  withTempDir('l8-generated-schema-', async (dir) => {
    const { root: v1Root, workDir, v2DataDir } = makePaths(dir);
    await writeReaderArchive(
      dir,
      {
        v1Root,
        rng: new SeededRng(42),
        scale: 'small',
        canaries: [],
      },
      fixtureAudio,
    );
    const { databases, differences } = inspectArchiveSchema(v1Root, workDir, v2DataDir);
    assert.ok(databases > 0);
    assert.deepEqual(differences, []);
  }));
