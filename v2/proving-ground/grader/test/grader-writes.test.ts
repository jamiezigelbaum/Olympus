import assert from 'node:assert/strict';
import { link, mkdir, readdir, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import { test, withTempDir } from '../../../testkit.ts';
import { createGraderFile } from '../schema.ts';
import { cli, grader, makeRunFixture, runProgram, withArchive, writeJson } from './run-fixture.ts';

test('all grader write-mode fs calls stay inside schema.ts', async () => {
  const writeNames = new Set([
    'writeFileSync',
    'writeFile',
    'writeSync',
    'openSync',
    'appendFileSync',
    'appendFile',
    'createWriteStream',
  ]);
  const owners = new Map<string, Set<string>>();
  for (const name of (await readdir(grader)).filter((f) => f.endsWith('.ts')).sort()) {
    const sf = ts.createSourceFile(
      name,
      await Bun.file(join(grader, name)).text(),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        const leaf = callee.split('.').at(-1) ?? '';
        if (writeNames.has(leaf) || callee === 'Bun.write') {
          const set = owners.get(name) ?? new Set<string>();
          set.add(callee);
          owners.set(name, set);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.deepEqual([...owners.keys()], ['schema.ts']);
  assert.deepEqual([...owners.get('schema.ts')!].sort(), ['openSync', 'writeSync']);
});

test('createGraderFile enforces wx and writes through its open handle across path replacement', () =>
  withTempDir('olympus-lh-writer-', async (dir) => {
    const sub = join(dir, 'real');
    await mkdir(sub);
    const existingInput = join(sub, 'token');
    await Bun.write(existingInput, 'secret-token');
    const symlinkToInput = join(dir, 'token-link');
    await symlink(existingInput, symlinkToInput);

    // Refuses symlink to existing input via O_CREAT | O_EXCL ('wx')
    assert.throws(
      () => createGraderFile(symlinkToInput, 'x'),
      (e: unknown) => e instanceof Error && e.message.includes(symlinkToInput),
    );
    assert.equal(await Bun.file(existingInput).text(), 'secret-token');

    // Creates with wx, writes through the open handle, refuses wx overwrite and post-close write
    const out = join(sub, 'out.jsonl');
    const handle = createGraderFile(out, 'first\n');
    handle.append('second\n');
    assert.equal(await Bun.file(out).text(), 'first\nsecond\n');
    assert.throws(
      () => createGraderFile(out, 'overwrite'),
      (e: unknown) => e instanceof Error && e.message.includes(out),
    );
    handle.close();
    assert.throws(
      () => handle.append('after-close\n'),
      (e: unknown) => e instanceof Error && e.message.includes('grader_output_closed'),
    );
    assert.equal(await Bun.file(out).text(), 'first\nsecond\n');

    // Writes go to the original inode even after the path is unlinked and replaced with a symlink
    const out2 = join(sub, 'out2.jsonl');
    const retained = join(sub, 'out2-retained.jsonl');
    const handle2 = createGraderFile(out2, 'line1\n');
    await link(out2, retained);
    await unlink(out2);
    await symlink(existingInput, out2);
    handle2.append('line2\n');
    handle2.close();
    assert.equal(await Bun.file(retained).text(), 'line1\nline2\n');
    assert.equal(await Bun.file(existingInput).text(), 'secret-token');
  }));

test('grader CLI refuses output_file pointing at an absent target_evidence input or proxy_log', () =>
  withArchive(async (archive) => {
    const fixture = await makeRunFixture(archive);
    try {
      await fixture.selectAsks([fixture.askDoc.asks[0]!]);
      const runFile = fixture.path('run.json');
      // Absent target_evidence input
      assert.equal(await Bun.file(fixture.evidenceFile).exists(), false);
      await writeJson(runFile, { ...fixture.config, output_file: fixture.evidenceFile });
      const r1 = await cli(runProgram, [runFile]);
      assert.notEqual(r1.code, 0);
      assert.ok(r1.stderr.includes(fixture.evidenceFile), r1.stderr);
      assert.equal(await Bun.file(fixture.evidenceFile).exists(), false);
      assert.equal(await Bun.file(fixture.logFile).exists(), false);

      // output_file === proxy_log (both absent)
      const shared = fixture.path('shared.out');
      await writeJson(runFile, { ...fixture.config, output_file: shared, proxy_log: shared });
      const r2 = await cli(runProgram, [runFile]);
      assert.notEqual(r2.code, 0);
      assert.ok(r2.stderr.includes(shared), r2.stderr);
      assert.equal(await Bun.file(shared).exists(), false);
    } finally {
      await fixture.close();
    }
  }));
