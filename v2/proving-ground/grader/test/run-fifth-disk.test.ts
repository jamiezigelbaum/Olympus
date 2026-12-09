import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { test, withTempDir } from '../../../testkit.ts';
import { measurePackageLines } from '../record.ts';
import { cli, makeRunFixture, runProgram, withArchive, writeJson } from './run-fixture.ts';

const oldTime = new Date('2000-01-01T00:00:00Z');

for (const name of ['token', 'run.json', 'existing.txt']) {
  test('Rule 7: proxy_log refuses the existing ' + name + ' without changing files', () =>
    withArchive(async (archive) => {
      const fixture = await makeRunFixture(archive);
      try {
        await fixture.selectAsks([fixture.askDoc.asks[0]!]);
        const path = fixture.path(name);
        const runFile = fixture.path('run.json');
        if (name === 'existing.txt') await Bun.write(path, 'made-up existing bytes\n');
        await writeJson(runFile, { ...fixture.config, proxy_log: path });
        const files = [...new Set([path, runFile, fixture.config.token_file])];
        for (const file of files) await utimes(file, oldTime, oldTime);
        const snapshot = () =>
          Promise.all(
            files.map(async (file) => ({
              bytes: await readFile(file),
              mtime: (await stat(file)).mtimeMs,
            })),
          );
        const before = await snapshot();
        let engineRequests = 0;
        fixture.setBeforeEngine(async () => {
          engineRequests++;
        });

        const result = await cli(runProgram, [runFile]);

        assert.deepEqual(await snapshot(), before, 'proxy_log modified an existing file: ' + path);
        assert.notEqual(result.code, 0);
        assert.ok(result.stderr.includes(path), result.stderr);
        assert.equal(engineRequests, 0);
        assert.equal(await Bun.file(fixture.outFile).exists(), false);
      } finally {
        await fixture.close();
      }
    }),
  );
}

const unknownPackage = 'v2/tools/audit-made-up';
const ceilings = { [unknownPackage]: 100 };

test('the run refuses a ceiling for a package outside the built-in list', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks([fixture.askDoc.asks[0]!]);
      await writeJson(fixture.ceilingsFile, ceilings);
      const result = await fixture.run();
      assert.ok(
        result.stderr.includes(unknownPackage),
        'the CLI accepted the key: ' + unknownPackage,
      );
      assert.notEqual(result.code, 0);
      assert.equal(result.record, null);
    } finally {
      await fixture.close();
    }
  }));

test('an unknown ceiling is refused before opening any package source file', () =>
  withTempDir('olympus-lh-ceilings-', async (root) => {
    const dir = join(root, 'v2/proving-ground');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'unreadable.ts');
    await Bun.write(file, 'export {};\n');
    await chmod(file, 0);
    // Without an invalid key, the ordinary scan reaches this file and gets EACCES.
    assert.throws(() => measurePackageLines(root, {}, 400), { code: 'EACCES' });
    assert.throws(
      () => measurePackageLines(root, ceilings, 400),
      (error: unknown) => error instanceof Error && error.message.includes(unknownPackage),
    );
  }));
