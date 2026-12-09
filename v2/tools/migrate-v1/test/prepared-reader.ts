import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '../../../testkit.ts';
import { sqlBuilderExports } from './reader-sql-variants.ts';

export function prepareReader(
  dir: string,
  pageSize?: number,
  batchBytes?: number,
  probe: 'pages' | 'schema' = 'pages',
) {
  const from = fileURLToPath(new URL('../src/read/', import.meta.url));
  cpSync(from, dir, { recursive: true });
  mkdirSync(join(dir, 'node_modules'));
  symlinkSync(
    realpathSync(fileURLToPath(new URL('../../../packages/', import.meta.url))),
    join(dir, 'node_modules', '@olympus'),
  );
  const sqlFile = join(dir, 'v1-sql.ts');
  const before = readFileSync(sqlFile, 'utf8');
  const open = /const db = (new BunSqlite\(target, \{ readonly: true, create: false \}\));/;
  expect(before).toMatch(open);
  const { module, wrap, run } =
    probe === 'pages'
      ? { module: './reader-page-counter.ts', wrap: 'countV1Reads', run: 'runPageProbe' }
      : { module: './reader-sql-audit.ts', wrap: 'auditV1Preparations', run: 'runSchemaProbe' };
  const helper = JSON.stringify(new URL(module, import.meta.url).href);
  // Expose the reader's SQLite constructor only in the throwaway schema probe.
  // TEST A needs write access solely to populate the empty, in-memory tagged schema.
  const schemaDriver =
    probe === 'schema'
      ? '\nexport const openEmptyAuditDb = () => new BunSqlite(":memory:", { readonly: false, create: true });\n'
      : '';
  writeFileSync(
    sqlFile,
    `import { ${wrap} } from ${helper};\n${before.replace(open, 'const db = ' + wrap + '($1);')}${schemaDriver}`,
  );
  const files = readdirSync(dir).filter((file) => file.endsWith('.ts'));
  const declarations = files.map((name) => {
    const file = join(dir, name);
    return { file, text: readFileSync(file, 'utf8') };
  });

  function changeLimit(declaration: RegExp, value: number | undefined) {
    if (value === undefined) return false;
    const owner = declarations.find(({ text }) => declaration.test(text));
    if (!owner) return false;
    const text = readFileSync(owner.file, 'utf8');
    writeFileSync(
      owner.file,
      text.replace(declaration, (match) => match.replace(/[\d_]+$/, String(value))),
    );
    return true;
  }

  if (probe === 'schema') {
    for (const { file } of declarations) {
      const current = readFileSync(file, 'utf8');
      writeFileSync(file, `${current}\n${sqlBuilderExports(file.split('/').pop()!, current)}\n`);
    }
  }

  const changedCommonPageSize = changeLimit(/\bconst V1_READ_PAGE_SIZE = [\d_]+\b/, pageSize);
  const changedBatchBytes = changeLimit(
    /\bconst V1_[A-Z_]*BATCH[A-Z_]*BYTES[A-Z_]* = [\d_]+\b/,
    batchBytes,
  );
  const entry = join(dir, 'read.ts');
  writeFileSync(
    entry,
    `
    import { createV1Reader } from './index.ts';
    import { ${run} } from ${helper};
    ${
      probe === 'schema'
        ? `
    import { openEmptyAuditDb, auditPage, auditInWhere } from './v1-sql.ts';
    import { auditConv, auditVerdict } from './v1-verdicts.ts';
    import { auditItemKeys, auditExistsKey, auditLedger, auditEmbed, auditItems, auditChunks } from './v1-sidecars.ts';
    import { auditJobs, auditFolders } from './v1-aux.ts';
    ${run}(createV1Reader, openEmptyAuditDb, {
      page: auditPage, inWhere: auditInWhere, conv: auditConv, verdict: auditVerdict,
      itemKeys: auditItemKeys, existsKey: auditExistsKey, ledger: auditLedger,
      embed: auditEmbed, items: auditItems, chunks: auditChunks, jobs: auditJobs, folders: auditFolders,
    });
    `
        : `${run}(createV1Reader);`
    }
  `,
  );
  return { entry, changedCommonPageSize, changedBatchBytes };
}

// Use the same static entrypoint pattern as the page and schema probes.
export function runReaderProbe<Name extends keyof typeof import('./reader-assertion-probe.ts')>(
  dir: string,
  assertion: Name,
  ...args: Parameters<typeof import('./reader-assertion-probe.ts')[Name]> extends [
    unknown,
    ...infer Args,
  ]
    ? Args
    : never
) {
  const script = join(dir, 'assert.ts');
  const helper = JSON.stringify(new URL('./reader-assertion-probe.ts', import.meta.url).href);
  writeFileSync(
    script,
    `import { createV1Reader } from './index.ts';
    import { ${assertion} } from ${helper};
    ${assertion}(createV1Reader, ...JSON.parse(process.argv[2]));`,
  );
  const probe = spawnSync(process.execPath, [script, JSON.stringify(args)], { encoding: 'utf8' });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
}
