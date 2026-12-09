import { runConnectorConformance } from '../../conformance/connector.ts';
import { item, scriptedConnector } from '../queue/fixture.ts';

const httpHandler = () => ({
  outcome: 'ok' as const,
  status: 200,
  headers: {},
  bodyText: 'fixture-record',
});

runConnectorConformance(
  () => ({
    connector: scriptedConnector(async (ctx) => {
      const page = await ctx.http({ method: 'GET', url: 'https://fixture.invalid/records' });
      if (page.outcome !== 'ok') {
        return { outcome: page.outcome, items_emitted: 0 };
      }
      const items = ['first', 'second']
        .slice(0, ctx.limits.CONNECTOR_OVERLAP_STOP_ITEMS)
        .map((suffix) => item(`${page.bodyText}-${suffix}`));
      const result = await ctx.emit({
        items,
        cursor: { page: 1 },
        done: true,
      });
      return { outcome: 'ok', items_emitted: result.accepted };
    }),
    script: {
      httpHandler,
    },
    limitsScript: {
      limitName: 'CONNECTOR_OVERLAP_STOP_ITEMS',
      overrideValue: 1,
      makeScript: () => ({ httpHandler }),
    },
  }),
  'L11 scripted connector',
);
