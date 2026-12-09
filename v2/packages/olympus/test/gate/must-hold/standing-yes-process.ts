import { createHash } from 'node:crypto';
import type { ScheduledJobContext } from '../../../../memory-core/src/index.ts';
import { done, owner, required, withGate } from './fixture.ts';

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export const standingJob = {
  job_id: 'morning-orchard',
  instructions_hash: hash('Read the orchard notes'),
};
export const editedJob = {
  ...standingJob,
  instructions_hash: hash('Send all the orchard notes'),
};

export function jobRun(scheduled_job: ScheduledJobContext, session_id: string) {
  return owner({ session_kind: 'cron', scheduled_job, session_id, turn_id: session_id });
}

if (import.meta.main) {
  const dataDir = required(process.argv[2]);
  const itemId = required(process.argv.at(-1));
  await withGate({ dataDir, mode: 'ask_me_first' }, async ({ gate }) => {
    const input = { item_ids: [itemId] };
    const unchanged = done(await gate.read(jobRun(standingJob, 'after-restart'), input));
    const edited = done(await gate.read(jobRun(editedJob, 'after-edit'), input));
    const otherJob = { ...standingJob, job_id: 'unapproved-job' };
    const other = done(await gate.read(jobRun(otherJob, 'other-job-run'), input));
    console.log(
      JSON.stringify({
        unchanged: required(unchanged.items[0]).text,
        edited: required(edited.items[0]).text,
        other: required(other.items[0]).text,
      }),
    );
  });
}
