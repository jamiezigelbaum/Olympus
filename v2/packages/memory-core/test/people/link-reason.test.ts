import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import { token } from '../connectors/push-fixture.ts';
import { addAccount, item, limits, part, source, withStore } from '../queue/fixture.ts';
import { filesWithMarker } from '../queue/stored-marker.ts';

test('A42: ingest stores a connector-supplied link reason as explicit_link', async () => {
  await withStore(async (store, dataDir) => {
    const marker = 'made-up-connector-link-reason-marker';
    const account = await addAccount(store);
    const key = { kind: 'handle', value_norm: 'trail-walker' } as const;
    const { ingest } = createIngestHandler({ store, limits });
    try {
      const report = await ingest(
        { account_id: account.id, source, part },
        {
          items: [
            {
              ...item('field-note'),
              sender: {
                is_from_me: false,
                identities: [{ ...key, name_source: 'raw', link_reason: marker }],
              },
            },
          ],
        },
        token,
      );
      expect(report.accepted).toBe(1);
      expect(JSON.stringify(report)).not.toContain(marker);
    } finally {
      await store.settleJournal();
      expect(await filesWithMarker(dataDir, marker)).toEqual([]);
    }
    expect((await store.findIdentity({ ...key, source }))?.link_reason).toBe('explicit_link');
  });
});
