import { expect, test } from '../../../../testkit.ts';
import type { SourceDescriptor } from '../../src/contracts/connector.ts';
import { accountNextScheduledMs } from '../../src/queue/freshness.ts';
import { addAccount, descriptor, limits, withStore } from './fixture.ts';

test('A43: the first scheduled sync is due when the account is created', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const modes = [
      { mode: 'interval', intervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
      { mode: 'on_ask', scheduledIntervalLimit: 'SYNC_INTERVAL_DAILY_MS' },
    ] as const;
    const due = modes.map((freshness) => {
      const scheduled: SourceDescriptor = {
        ...descriptor,
        parts: [{ ...descriptor.parts[0]!, freshness }],
      };
      return accountNextScheduledMs(account, scheduled, limits);
    });
    expect(due).toEqual([account.created_at, account.created_at]);
  });
});
