import { withTempDir } from '../../../testkit.ts';
import { refusingGate, startFixture } from './engine-wall-fixture.ts';

await withTempDir('engine-wall-child-', async (dir) => {
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  process.once('message', () => release.resolve());
  const engine = await startFixture(dir, {
    createGate: () => ({
      ...refusingGate,
      async list() {
        return { status: 'done', kind: 'count', items: [], total_matching: 0, next_cursor: null };
      },
    }),
    async onQueueStart() {
      process.send?.({ event: 'queue-starting' });
      await release.promise;
    },
    onClose() {
      closed.resolve();
    },
  });
  const { token } = await engine.tokens.issue({ surface: 'cli', label: 'fixture CLI' });
  process.send?.({ event: 'listen', url: engine.url, token });
  await closed.promise;
  process.disconnect?.();
});
