import assert from 'node:assert/strict';
import { mkdir, readdir, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';
import { test, withTempDir } from '../../../testkit.ts';
import { createGraderFile } from '../schema.ts';
import { cli, grader, makeRunFixture, runProgram, withArchive, writeJson } from './run-fixture.ts';

test('all grader write-mode fs calls stay inside schema.ts', async () => {
  const writeNames = new Set([
    'writeFileSync',
    'writeFile',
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
  assert.deepEqual([...owners.get('schema.ts')!].sort(), ['appendFileSync', 'writeFileSync']);
});

test('createGraderFile enforces wx, realpath input collisions, and append ownership', () =>
  withTempDir('olympus-lh-writer-', async (dir) => {
    const sub = join(dir, 'real');
    const linkDir = join(dir, 'link');
    await mkdir(sub);
    await symlink(sub, linkDir);
    const existingInput = join(sub, 'token');
    await Bun.write(existingInput, 'secret-token');
    const symlinkToInput = join(dir, 'token-link');
    await symlink(existingInput, symlinkToInput);
    const absentInput = join(sub, 'target-evidence.json');
    const viaLinkAbsent = join(linkDir, 'target-evidence.json');

    // Refuses symlink to existing input via realpath
    assert.throws(
      () => createGraderFile(symlinkToInput, 'x', [existingInput]),
      (e: unknown) => e instanceof Error && e.message.includes(symlinkToInput),
    );
    assert.equal(await Bun.file(existingInput).text(), 'secret-token');

    // Refuses non-existent input reached via symlinked directory
    assert.throws(
      () => createGraderFile(viaLinkAbsent, 'x', [absentInput]),
      (e: unknown) => e instanceof Error && e.message.includes(viaLinkAbsent),
    );
    assert.equal(await Bun.file(absentInput).exists(), false);

    // Creates with wx, allows append while owned, refuses after close or replacement
    const out = join(sub, 'out.jsonl');
    const handle = createGraderFile(out, 'first\n', [existingInput, absentInput]);
    handle.append('second\n');
    assert.equal(await Bun.file(out).text(), 'first\nsecond\n');
    assert.throws(
      () => createGraderFile(out, 'overwrite', []),
      (e: unknown) => e instanceof Error && e.message.includes(out),
    );
    handle.close();
    assert.throws(
      () => handle.append('after-close\n'),
      (e: unknown) => e instanceof Error && e.message.includes(out),
    );
    assert.equal(await Bun.file(out).text(), 'first\nsecond\n');

    // Refuses append if file is deleted and replaced with a symlink
    const out2 = join(sub, 'out2.jsonl');
    const handle2 = createGraderFile(out2, 'line1\n', []);
    await unlink(out2);
    await symlink(existingInput, out2);
    assert.throws(
      () => handle2.append('injected\n'),
      (e: unknown) => e instanceof Error && e.message.includes(out2),
    );
    assert.equal(await Bun.file(existingInput).text(), 'secret-token');
    handle2.close();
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
