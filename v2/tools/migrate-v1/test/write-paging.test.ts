import assert from 'node:assert/strict';
import { test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import { archive, migrationDoor, paths, successful, watchStore } from './write-door-fixtures.ts';

test('Rule 8: item and people page handles turn over through real Store writes before reading ahead', () =>
  withTempDir('l14-page-handles-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    await archive(p.root);
    const counts = {
      itemPages: 0,
      peoplePages: 0,
      liveItems: 0,
      livePeople: 0,
      peakItems: 0,
      peakPeople: 0,
    };
    let pending: 'items' | 'people' | undefined;
    let writes = 0;
    await successful(p, {
      createReader(deps) {
        const reader = createV1Reader(deps);
        return {
          ...reader,
          readDataRoot(root, options) {
            const snapshot = reader.readDataRoot(root, { ...options, batchSize: 1 });
            function* pages() {
              for (const page of snapshot.pages()) {
                if ('batch' in page) {
                  if (!page.batch.items.length) {
                    yield page;
                    continue;
                  }
                  counts.itemPages++;
                  counts.liveItems++;
                  counts.peakItems = Math.max(counts.peakItems, counts.liveItems);
                  pending = 'items';
                  yield page;
                  assert.equal(
                    counts.liveItems,
                    0,
                    'next item handle pulled before the current write',
                  );
                } else {
                  // Split real archive people pages at their door. At least the persons
                  // and identities have real independent Store writes for each page.
                  for (const row of page.rows) {
                    const written = page.kind === 'persons' || page.kind === 'identities';
                    if (written) {
                      counts.peoplePages++;
                      counts.livePeople++;
                      counts.peakPeople = Math.max(counts.peakPeople, counts.livePeople);
                      pending = 'people';
                    }
                    yield { ...page, rows: [row] } as typeof page;
                    if (written)
                      assert.equal(
                        counts.livePeople,
                        0,
                        'next people handle pulled before the current write',
                      );
                  }
                }
              }
            }
            return {
              ...snapshot,
              pages,
              *batches() {
                assert.fail('item-only iteration omits the people pages');
              },
            };
          },
        };
      },
      openStore: watchStore(
        () => {},
        (method) => {
          if (pending === 'items' && method === 'importSettledItem') {
            counts.liveItems--;
            writes++;
            pending = undefined;
          }
          if (pending === 'people' && ['upsertPerson', 'upsertIdentity'].includes(method)) {
            counts.livePeople--;
            pending = undefined;
          }
        },
      ),
    });
    assert.ok(counts.itemPages > counts.peakItems);
    assert.ok(counts.peoplePages > counts.peakPeople);
    assert.equal(writes, counts.itemPages);
  }));
