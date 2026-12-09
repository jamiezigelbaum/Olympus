import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, withTempDir } from '../../../../../testkit.ts';
import { done, owner, required, secureText, withGate } from './fixture.ts';
import { editedJob, jobRun, standingJob } from './standing-yes-process.ts';

test('must-hold: standing yes survives restart and expires on an instructions change', async () => {
  await withTempDir('olympus-l12-restart-', async (dataDir) => {
    let itemId = '';
    await withGate({ dataDir, mode: 'ask_me_first' }, async ({ gate, put }) => {
      const item = await put('Scheduled orchard notes', secureText);
      itemId = item.item_id;
      const input = { item_ids: [itemId] };
      const first = done(await gate.read(jobRun(standingJob, 'before-approval'), input));
      expect(required(first.items[0]).text).toBeNull();
      const approvalId = required(first.approval_required).approval_id;
      const granted = await gate.decideApproval(owner(), approvalId, 'approve', 'openclaw');
      expect(granted.kind).toBe('scheduled_job_grant');
      expect(granted.status).toBe('approved');

      const allowed = done(await gate.read(jobRun(standingJob, 'after-approval'), input));
      expect(required(allowed.items[0]).text).toBe(secureText);
      const changed = done(await gate.read(jobRun(editedJob, 'changed-before-restart'), input));
      expect(required(changed.items[0]).text).toBeNull();
    });

    const script = fileURLToPath(new URL('./standing-yes-process.ts', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [script, dataDir, itemId]);
    const restarted = JSON.parse(stdout);
    expect(restarted.edited).toBeNull();
    expect(restarted.other).toBeNull();
    expect(restarted.unchanged).toBe(secureText);
  });
});
