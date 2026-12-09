import { expect, test, withTempDir } from '../../../../testkit.ts';
import { createPrivateReadScope } from '../../src/types.ts';
import { createVerbs } from '../../src/verbs/index.ts';
import { createFakeModelRouter, openTestStore } from './helpers.ts';
import { done, makeArchive, observeStore } from './observed-store.ts';

const scope = createPrivateReadScope('synthetic-amendment-30');

for (const status of ['failed', 'skipped'] as const) {
  for (const verb of ['list', 'search', 'read'] as const) {
    test(`${verb} says unreadable when a ${status} extract left no text`, async () => {
      await withTempDir('olympus-unreadable-', async (dir) => {
        const { store, limits } = await openTestStore(dir);
        try {
          const archive = await makeArchive(store);
          const title = 'Siltstone';
          const row = await archive.add({
            title,
            item: { extract_status: status, body_text: null },
          });
          const observed = observeStore(store);
          const models = createFakeModelRouter({ enableEmbed: false });
          const verbs = createVerbs({ store: observed.store, models: models.router, limits });
          const output =
            verb === 'list'
              ? done(await verbs.list(scope, { kind: 'items' })).items
              : verb === 'search'
                ? done(await verbs.search(scope, { query: title })).hits
                : done(await verbs.read(scope, { item_ids: [row.id] })).items;
          const returned = output?.find(({ item_id }) => item_id === row.id);
          expect(returned).toBeDefined();
          expect(returned?.omitted_reason).toBe('unreadable');
        } finally {
          await store.close();
        }
      });
    });
  }
}

test('registering a fresh call forgets expired ids but retains a live call', async () => {
  await withTempDir('olympus-call-expiry-', async (dir) => {
    const { store, limits } = await openTestStore(dir, {
      SURFACE_WAIT_BUDGET_MS: 5,
      ASYNC_CALL_TTL_MS: 100,
    });
    let release!: () => void;
    try {
      const archive = await makeArchive(store);
      const row = await archive.add({ body: 'A synthetic record of the ridge survey.' });
      const observed = observeStore(store);
      let now = 0;
      const gate = () =>
        new Promise<void>((resolve) => {
          release = resolve;
        });
      let wait = gate();
      const models = createFakeModelRouter({
        enableEmbed: false,
        answerGate: { wait: () => wait },
      });
      const deps = { store: observed.store, models: models.router, limits, nowMs: () => now };
      const verbs = createVerbs(deps);
      const input = { question: 'Summarize the ridge survey', item_ids: [row.id] };
      const expired = await verbs.answer(scope, input);
      if (expired.status !== 'running') throw new Error('Expected the gated call to yield an id');
      release();
      done(await verbs.answer(scope, { ...input, call_id: expired.call_id }));

      now = limits.ASYNC_CALL_TTL_MS - 1;
      const liveInput = { ...input, question: 'What did the survey record?' };
      wait = gate();
      const live = await verbs.answer(scope, liveInput);
      if (live.status !== 'running')
        throw new Error('Expected the second gated call to yield an id');
      release();
      done(await verbs.answer(scope, { ...liveInput, call_id: live.call_id }));
      now = limits.ASYNC_CALL_TTL_MS + 1;
      done(await verbs.list(scope, { kind: 'items' }));
      observed.calls.length = 0;
      done(await verbs.answer(scope, { ...liveInput, call_id: live.call_id }));
      expect(observed.calls).toHaveLength(0);

      // Compare to an empty registry with the same clock, caller, input and id. An expired
      // tombstone is observable if the two registries handle that id differently.
      const continuation = { ...input, call_id: expired.call_id };
      const outcome = (api: typeof verbs) =>
        api.answer(scope, continuation).then(
          (result) => ({ status: result.status }),
          (error: unknown) => ({ error: String(error) }),
        );
      const fresh = createVerbs(deps);
      expect(await outcome(verbs)).toEqual(await outcome(fresh));
    } finally {
      release?.();
      await store.close();
    }
  });
});
