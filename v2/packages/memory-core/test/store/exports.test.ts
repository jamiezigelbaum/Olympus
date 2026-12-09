// Wall 3: openStore is the only value export and requires explicit limits.
import { strict as assert } from 'node:assert';
import { test, withTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../conformance/store.ts';
import * as storeModule from '../../src/store/index.ts';

test('the store entrypoint exports only openStore', () => {
  assert.deepEqual(Object.keys(storeModule).sort(), ['openStore']);
});

test('openStore rejects omitted limits', async () => {
  await withTempDir('l1-no-limits-', async (dir) => {
    const secretScreen = createScriptedSecretScreen();
    await assert.rejects(async () => {
      // @ts-expect-error StoreDeps requires limits.
      const store = await storeModule.openStore(dir, { secretScreen });
      await store.close();
    });
  });
});
