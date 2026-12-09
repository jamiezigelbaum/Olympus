import { readFixture } from './reader-door-fixtures.ts';

const [, , root, workDir, v2DataDir, mode] = process.argv;
if (!root || !workDir || !v2DataDir) throw new Error('Expected three fixture directories');
const snapshot = readFixture({ root, workDir, v2DataDir });
const batches = snapshot.batches();
if (mode === 'pause-after-batch') {
  if (batches.next().done) throw new Error('Expected a batch before interrupting the reader');
  process.stdout.write('batch-open\n');
  for await (const _chunk of process.stdin) break;
  batches.return();
  process.exit(0);
}
const ids = [...batches].flatMap(({ batch }) => batch.items.map((item) => item.external_id));
process.stdout.write(JSON.stringify({ ids, report: snapshot.report }));
