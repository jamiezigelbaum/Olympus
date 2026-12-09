// Local-helper and conversation-alias conformance cases for Connector (L0 Amendments 17 & 18).
// Split from conformance/connector.ts so each conformance file stays well under the 800-line ceiling.

import { expect, test } from '../../../testkit.ts';
import type { NormalizedBatch, SourceLocalSpec } from '../src/contracts/connector.ts';
import {
  createScriptedConnectorContext,
  validateNormalizedBatch,
  type ConnectorFactory,
} from './connector.ts';

export function registerConnectorLocalAndAliasConformance(makeConnector: ConnectorFactory): void {
  test('A17: scripted local guards paths and hand-over removes; scripted http refuses file: addresses', async () => {
    const { connector } = await makeConnector();
    const handover = connector.descriptor.local?.handover ?? 'spool';
    const spec: SourceLocalSpec = connector.descriptor.local ?? {
      helper: 'synthetic-helper',
      handover,
    };

    // 1. No handler on a local descriptor -> every call returns item_bad.
    const bareHandle = createScriptedConnectorContext(connector.descriptor.sourceId, {
      local: spec,
    });
    expect((await bareHandle.ctx.local!.list('')).outcome).toBe('item_bad');
    expect((await bareHandle.ctx.local!.read(`${handover}/a.jsonl`)).outcome).toBe('item_bad');
    expect((await bareHandle.ctx.local!.remove(`${handover}/a.jsonl`)).outcome).toBe('item_bad');
    expect((await bareHandle.ctx.local!.run('pair')).outcome).toBe('item_bad');

    // 2. Bad paths refused before the handler is called; empty string valid for list only.
    let handlerCalls = 0;
    const guardedHandle = createScriptedConnectorContext(connector.descriptor.sourceId, {
      local: spec,
      localHandler: {
        list: () => {
          handlerCalls += 1;
          return { outcome: 'ok', entries: [] };
        },
        read: () => {
          handlerCalls += 1;
          return { outcome: 'ok', bytes: new Uint8Array(), modified_ms: 0 };
        },
        remove: () => {
          handlerCalls += 1;
          return { outcome: 'ok', removed: true };
        },
        run: () => {
          handlerCalls += 1;
          return { outcome: 'ok', exit_code: 0, output: '' };
        },
      },
      httpHandler: () => {
        handlerCalls += 1;
        return { outcome: 'ok', status: 200, headers: {}, bodyText: '{}' };
      },
    });

    const badPaths = [
      '/abs',
      '/',
      'a/',
      'a//b',
      '.',
      './a',
      'a/.',
      'a/./b',
      '..',
      '../a',
      'a/..',
      'a/../b',
      'a\\b',
      '\\a',
      'a\0b',
      '\0',
    ];
    for (const bad of badPaths) {
      expect((await guardedHandle.ctx.local!.list(bad)).outcome).toBe('item_bad');
      expect((await guardedHandle.ctx.local!.read(bad)).outcome).toBe('item_bad');
      expect((await guardedHandle.ctx.local!.remove(bad)).outcome).toBe('item_bad');
    }
    expect((await guardedHandle.ctx.local!.read('')).outcome).toBe('item_bad');
    expect((await guardedHandle.ctx.local!.remove('')).outcome).toBe('item_bad');

    // 3. remove refuses handover itself, a file beside it, and <handover>x/a without calling handler.
    expect((await guardedHandle.ctx.local!.remove(handover)).outcome).toBe('item_bad');
    expect((await guardedHandle.ctx.local!.remove('beside.txt')).outcome).toBe('item_bad');
    expect((await guardedHandle.ctx.local!.remove(`${handover}x/a`)).outcome).toBe('item_bad');

    // 4. http refuses file: addresses without calling handler.
    expect(
      (await guardedHandle.ctx.http({ method: 'GET', url: 'file:///tmp/secret' })).outcome,
    ).toBe('item_bad');
    expect(
      (await guardedHandle.ctx.http({ method: 'POST', url: 'FILE:///tmp/unlink' })).outcome,
    ).toBe('item_bad');

    expect(handlerCalls).toBe(0);

    // 5. list answers for the hand-over only (Amendment 35): the folder itself and any other
    // directory are item_bad before the handler; the hand-over and a file inside it for remove
    // invoke the handler.
    expect((await guardedHandle.ctx.local!.list('')).outcome).toBe('item_bad');
    expect((await guardedHandle.ctx.local!.list('beside')).outcome).toBe('item_bad');
    expect(handlerCalls).toBe(0);
    expect((await guardedHandle.ctx.local!.list(handover)).outcome).toBe('ok');
    expect((await guardedHandle.ctx.local!.remove(`${handover}/batch-001.jsonl`)).outcome).toBe(
      'ok',
    );
    expect(handlerCalls).toBe(2);
  });

  test('A18: scripted emit accepts valid conversation alias_external_ids and refuses invalid ones', async () => {
    const { connector } = await makeConnector();
    const handle = createScriptedConnectorContext(connector.descriptor.sourceId);

    const accepted = await handle.ctx.emit({
      conversations: [
        {
          external_id: 'conv-primary',
          alias_external_ids: ['conv-alt-1', 'conv-alt-2'],
          kind: 'dm',
          title: 'Chat with Aliases',
        },
      ],
      items: [],
      cursor: { step: 1 },
    });
    expect(accepted.accepted).toBe(0);
    expect(handle.emittedBatches).toHaveLength(1);
    expect(handle.committedCursors).toHaveLength(1);

    const badBatches: readonly NormalizedBatch[] = [
      {
        conversations: [
          {
            external_id: 'conv-bad-empty',
            alias_external_ids: [''],
            kind: 'dm',
            title: 'Empty alias',
          },
        ],
        items: [],
        cursor: { step: 2 },
      },
      {
        conversations: [
          {
            external_id: 'conv-bad-dup',
            alias_external_ids: ['dup-id', 'dup-id'],
            kind: 'dm',
            title: 'Duplicate alias',
          },
        ],
        items: [],
        cursor: { step: 3 },
      },
      {
        conversations: [
          {
            external_id: 'conv-bad-self',
            alias_external_ids: ['conv-bad-self'],
            kind: 'dm',
            title: 'Self alias',
          },
        ],
        items: [],
        cursor: { step: 4 },
      },
      {
        conversations: [
          {
            external_id: 'conv-bad-type',
            alias_external_ids: [123 as unknown as string],
            kind: 'dm',
            title: 'Non-string alias',
          },
        ],
        items: [],
        cursor: { step: 5 },
      },
      {
        conversations: [
          {
            external_id: 'conv-bad-list',
            alias_external_ids: 'not-a-list' as unknown as readonly string[],
            kind: 'dm',
            title: 'Non-list alias',
          },
        ],
        items: [],
        cursor: { step: 6 },
      },
    ];

    for (const bad of badBatches) {
      expect(validateNormalizedBatch(bad)).not.toBeNull();
      await expect(handle.ctx.emit(bad)).rejects.toThrow();
    }
    expect(handle.emittedBatches).toHaveLength(1);
    expect(handle.committedCursors).toHaveLength(1);
  });
}
