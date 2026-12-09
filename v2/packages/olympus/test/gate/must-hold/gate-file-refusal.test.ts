// Class doors: Gate.read (audit append), GateModule.createGate and Gate.read (standing grants).
import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../../../../../testkit.ts';
import { owner, secureText, withGate } from './fixture.ts';
import { jobRun, standingJob } from './standing-yes-process.ts';

async function observeRefusal(run: () => Promise<unknown>) {
  try {
    await run();
    return { refused: false, code: undefined };
  } catch (error) {
    return { refused: true, code: (error as { code?: string }).code };
  }
}

test('must-hold: Secure audit append refuses a planted link without changing its target', async () => {
  await withGate({ requireRealVerbs: true }, async ({ gate, dataDir, put, makeGate }) => {
    const item = await put('Restricted orchard notes', secureText);
    const livePath = join(dataDir, 'audit.jsonl');
    const target = join(dataDir, 'untouched audit fixture');
    const original = 'Original text\n';
    await writeFile(target, original);
    await symlink(target, livePath);

    const caller = owner();
    const input = { item_ids: [item.item_id] };
    const linkRefusal = await observeRefusal(() => gate.read(caller, input));
    const actual = await readFile(target, 'utf8');
    expect({ refused: linkRefusal.refused, targetUnchanged: actual === original }).toEqual({
      refused: true,
      targetUnchanged: true,
    });
    expect(linkRefusal.code).toBeTruthy();

    await unlink(livePath);
    await mkdir(livePath);
    const directoryRefusal = await observeRefusal(() => makeGate().read(caller, input));
    expect(directoryRefusal).toEqual(linkRefusal);
  });
});

test('must-hold: standing grants refuse a planted link without trusting its target', async () => {
  await withGate({ requireRealVerbs: true }, async ({ dataDir, put, makeGate }) => {
    const item = await put('Restricted orchard notes', secureText);
    const livePath = join(dataDir, 'standing-job-grants.json');
    const target = join(dataDir, 'untouched standing grant fixture');
    const original = JSON.stringify({ version: 1, grants: [standingJob] });
    await writeFile(target, original);
    await symlink(target, livePath);

    const readJob = async () => {
      const gate = makeGate();
      return gate.read(jobRun(standingJob, 'synthetic scheduled run'), {
        item_ids: [item.item_id],
      });
    };
    const linkRefusal = await observeRefusal(readJob);
    expect(await readFile(target, 'utf8')).toBe(original);
    expect(linkRefusal.refused).toBe(true);
    expect(linkRefusal.code).toBeTruthy();

    await unlink(livePath);
    await mkdir(livePath);
    const directoryRefusal = await observeRefusal(readJob);
    expect(directoryRefusal).toEqual(linkRefusal);
  });
});
