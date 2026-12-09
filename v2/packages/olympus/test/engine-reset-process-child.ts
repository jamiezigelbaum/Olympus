import { resetEngineUnlock } from '../src/engine/index.ts';
import { folderHoldOnPort } from './engine-folder-hold-fixture.ts';

const [, , dataDir, port] = process.argv;
if (!dataDir || !port) throw new Error('Expected the test data folder and hold port');

// Pass the hold dependency to the public terminal entry, including on the pre-fix signature.
await Reflect.apply(resetEngineUnlock, undefined, [dataDir, folderHoldOnPort(Number(port))]);
