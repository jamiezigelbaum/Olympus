import { readFixture } from './reader-door-fixtures.ts';

const [, , root, workDir, v2DataDir] = process.argv;
if (!root || !workDir || !v2DataDir) throw new Error('Expected three fixture directories');
const snapshot = readFixture({ root, workDir, v2DataDir });
const ids = [...snapshot.batches()].flatMap(({ batch }) =>
  batch.items.map((item) => item.external_id),
);
process.stdout.write(JSON.stringify({ ids, report: snapshot.report }));
