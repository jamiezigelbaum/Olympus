import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  FORWARDED_ORIGIN_UNKNOWN,
  type ConnectorHelperRunResult,
  type CustomSessionContext,
} from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { WHATSAPP_DESCRIPTOR, createWhatsAppConnector, whatsappConnector } from '../src/index.ts';
import { makeLocalHandler } from './bridge-transport-fixture.ts';

describe('L7 regression suite (ctx.local hand-over, aliases, keys, items_skipped, and session lifecycle)', () => {
  test('Reads hand-over batches via ctx.local in name order, drains them, ignores dotfiles, and ignores group-names.json', async () => {
    await withTempDir('olympus-l7-spool-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });

      writeFileSync(
        join(helperDir, 'group-names.json'),
        JSON.stringify({
          version: 1,
          updated_at: '2026-12-08T10:00:00Z',
          groups: { '1203630111@g.us': 'Ignored Disk Title' },
        }),
      );
      writeFileSync(
        join(helperDir, 'capture-status.json'),
        JSON.stringify({
          kind: 'whatsapp_capture_status',
          updated_at: '2026-12-08T10:00:00Z',
          connected: true,
          connected_through: '2026-12-08T10:00:00Z',
          dropped_messages: 0,
        }),
      );
      writeFileSync(
        join(helperDir, 'native-service-readiness.json'),
        JSON.stringify({
          kind: 'whatsapp_capture_service_readiness',
          instance_id: '00000000-0000-0000-0000-000000000001',
          pid: 1234,
          paired: true,
          connected: true,
        }),
      );
      writeFileSync(
        join(helperDir, 'qr.png'),
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      writeFileSync(join(helperDir, 'pairing-status.json'), JSON.stringify({ status: 'linked' }));

      const line1 = JSON.stringify({
        id: 'sp-1',
        chat_jid: '1203630111@g.us',
        chat_name: '  ✦ Café ✦  ',
        sender_jid: '15550101@s.whatsapp.net',
        sender_name: 'Alice',
        from_me: false,
        timestamp: '2026-12-08T10:01:00Z',
        text: 'First batch',
      });
      const line2 = JSON.stringify({
        id: 'sp-2',
        chat_jid: '1203630111@g.us',
        chat_name: '',
        sender_jid: '15550101@s.whatsapp.net',
        sender_name: 'Alice',
        from_me: false,
        timestamp: '2026-12-08T10:02:00Z',
        text: 'Second batch',
      });
      // In-flight dotfile must never be listed or consumed
      writeFileSync(join(spoolDir, '.batch-in-progress.tmp'), '{"id":"partial');
      writeFileSync(join(spoolDir, '00000000000000000001.jsonl'), `${line1}\n`);
      writeFileSync(join(spoolDir, '00000000000000000002.jsonl'), `${line2}\n`);

      const connector = createWhatsAppConnector();
      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: {
          external_account_id: '15550000@s.whatsapp.net',
          display_name: 'Owner',
        },
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });

      const res = await connector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(2);
      expect(handle.httpCalls).toHaveLength(0);
      expect(handle.emittedBatches.flatMap((b) => b.items).map((i) => i.external_id)).toEqual([
        'sp-1',
        'sp-2',
      ]);
      expect(handle.emittedBatches.flatMap((b) => b.conversations ?? [])[0]?.title).toBe(
        '  ✦ Café ✦  ',
      );
      expect(readdirSync(spoolDir)).toEqual(['.batch-in-progress.tmp']);

      // Session lifecycle runs pair and reads helper status files via ctx.local
      const sessionCtx = handle.ctx as CustomSessionContext;
      const began = await connector.session!.begin(sessionCtx);
      expect(began.kind).toBe('qr');
      expect(began.data).toContain('data:image/png;base64,');
      const validated = await connector.session!.validate(sessionCtx);
      expect(validated.status).toBe('ok');
      expect(validated.message).toBeUndefined();
    });
  });

  test('Bare spool records emit known facts, never guess missing fields, and mark missing facts as unknown', async () => {
    await withTempDir('olympus-l7-unknown-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });

      const bareLines = [
        {
          id: 'b-1',
          chat_jid: '15550100@s.whatsapp.net',
          chat_name: 'Zoë Laurent',
          sender_jid: '15550100@s.whatsapp.net',
          sender_name: 'Zoe L.',
          sender_contact_name: 'Zoë Laurent',
          from_me: false,
          timestamp: '2026-12-08T10:00:00Z',
          text: 'Hello',
        },
        {
          id: 'b-2',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '777777@lid',
          sender_name: 'Zoe L.',
          from_me: false,
          timestamp: '2026-12-08T10:05:00Z',
          text: 'Forwarded: Edited: > Zoe said hi',
        },
      ];
      writeFileSync(
        join(spoolDir, '00000000000000000001.jsonl'),
        bareLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      );

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const res = await whatsappConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');

      const b2 = handle.emittedBatches
        .flatMap((b) => b.items)
        .find((i) => i.external_id === 'b-2')!;
      expect(b2.message_kind).toBe('message');
      expect(b2.sender?.forwarded_from).toBeUndefined();
      expect(b2.sender?.quoted_author).toBeUndefined();
      // Must never guess phone JID from display name
      expect(b2.sender?.identities.map((i) => i.kind)).toEqual(['whatsapp_lid']);
      const unknown = b2.metadata?.['unknown_facts'] as string[] | undefined;
      expect(Array.isArray(unknown)).toBe(true);
      expect(unknown).toContain('forwarded_from');
      expect(unknown).toContain('quoted_author');
      expect(unknown).toContain('edit_state');
      expect(unknown).toContain('sender_phone_jid');
    });
  });

  test('Failed unlink (transient, item_bad, non-zero exit code, null exit code, or unrecognized JSON) throws and preserves the session store', async () => {
    const failures: ConnectorHelperRunResult[] = [
      { outcome: 'transient', message: 'bridge unavailable' },
      { outcome: 'item_bad', message: 'unknown action' },
      { outcome: 'ok', exit_code: 1, output: '{"unlinked":true}' },
      { outcome: 'ok', exit_code: null, output: '{"unlinked":true}' },
      {
        outcome: 'ok',
        exit_code: 0,
        output: JSON.stringify({ ok: false, error: 'unlink_failed' }),
      },
    ];

    for (const failure of failures) {
      const handle = createScriptedConnectorContext('whatsapp', {
        includeSessionStore: true,
        initialSessionData: {
          paired: 'true',
          external_account_id: '15550000@s.whatsapp.net',
          display_name: 'Owner',
        },
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: { run: () => failure },
      });
      const sessionCtx = handle.ctx as CustomSessionContext;
      await expect(whatsappConnector.session!.revoke(sessionCtx)).rejects.toThrow();
      expect(await sessionCtx.sessionStore.get('paired')).toBe('true');
      expect(await sessionCtx.sessionStore.get('external_account_id')).toBe(
        '15550000@s.whatsapp.net',
      );
      expect((await sessionCtx.sessionStore.keys()).length).toBe(3);
    }
  });

  test('Legacy secret_redacted records are skipped, reported via items_skipped (not message), never upserted, and still drained from hand-over', async () => {
    await withTempDir('olympus-l7-secret-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      const audioDir = join(spoolDir, 'media', 'audio');
      mkdirSync(audioDir, { recursive: true });
      writeFileSync(join(audioDir, 'secret.ogg'), 'secret audio bytes');

      const secretLine = JSON.stringify({
        id: 'wa-sec-1',
        chat_jid: '15550100@s.whatsapp.net',
        chat_name: 'Zoë Laurent',
        sender_jid: '15550100@s.whatsapp.net',
        sender_name: 'Zoe L.',
        sender_contact_name: 'Zoë Laurent',
        from_me: false,
        timestamp: '2026-12-08T12:00:00Z',
        text: 'should-never-appear-if-present',
        media_type: 'audio',
        media_path: 'spool/media/audio/secret.ogg',
        secret_redacted: true,
      });
      const normalLine = JSON.stringify({
        id: 'wa-ok-1',
        chat_jid: '15550100@s.whatsapp.net',
        chat_name: 'Zoë Laurent',
        sender_jid: '15550100@s.whatsapp.net',
        sender_name: 'Zoe L.',
        from_me: false,
        timestamp: '2026-12-08T12:01:00Z',
        text: 'Normal follow-up',
      });
      writeFileSync(join(spoolDir, '00000000000000000001.jsonl'), `${secretLine}\n${normalLine}\n`);

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const res = await whatsappConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(1);
      expect(res.items_skipped).toBe(1);
      expect(res.message).toBeUndefined();
      expect(readdirSync(spoolDir).filter((n) => n.endsWith('.jsonl'))).toEqual([]);
      expect(readdirSync(audioDir)).toEqual([]);

      const items = handle.emittedBatches.flatMap((b) => b.items);
      expect(items.map((i) => i.external_id)).toEqual(['wa-ok-1']);
      expect(items[0]?.metadata?.['tier_floor']).toBeUndefined();

      // Batch with only a redacted line emits 0 items, reports items_skipped: 1, and drains the file
      writeFileSync(join(spoolDir, '00000000000000000002.jsonl'), `${secretLine}\n`);
      const handle2 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const res2 = await whatsappConnector.sync(handle2.ctx);
      expect(res2.outcome).toBe('ok');
      expect(res2.items_emitted).toBe(0);
      expect(res2.items_skipped).toBe(1);
      expect(res2.message).toBeUndefined();
      expect(handle2.emittedBatches.flatMap((b) => b.items)).toHaveLength(0);
      expect(readdirSync(spoolDir).filter((n) => n.endsWith('.jsonl'))).toEqual([]);
      expect(readdirSync(audioDir)).toEqual([]);
    });
  });

  test('Verbatim group titles preserve outer spaces in records and omit title when a later record carries no name', async () => {
    await withTempDir('olympus-l7-title-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });

      const exactTitle = '  ✦ Café ✦  ';
      writeFileSync(
        join(spoolDir, '00000000000000000001.jsonl'),
        JSON.stringify({
          id: 't-1',
          chat_jid: '1203630999@g.us',
          chat_name: exactTitle,
          sender_jid: '15550101@s.whatsapp.net',
          sender_name: 'Alice',
          from_me: false,
          timestamp: '2026-12-08T10:00:00Z',
          text: 'Hello',
        }) + '\n',
      );

      const h1 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      await whatsappConnector.sync(h1.ctx);
      expect(h1.emittedBatches.flatMap((b) => b.conversations ?? [])[0]?.title).toBe(exactTitle);

      // Next sync: event omits chat_name -> no title is carried in the cursor or invented from JID
      writeFileSync(
        join(spoolDir, '00000000000000000002.jsonl'),
        JSON.stringify({
          id: 't-2',
          chat_jid: '1203630999@g.us',
          chat_name: '',
          sender_jid: '15550101@s.whatsapp.net',
          sender_name: 'Alice',
          from_me: false,
          timestamp: '2026-12-08T10:05:00Z',
          text: 'Follow-up',
        }) + '\n',
      );

      const h2 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialCursor: await h1.ctx.getCursor(),
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      await whatsappConnector.sync(h2.ctx);
      expect(h2.emittedBatches.flatMap((b) => b.conversations ?? [])[0]?.title).toBe('');
    });
  });

  test('Respects merged ctx.limits.PUSH_BATCH_MAX_ITEMS and commits cursor only on final slice of each file', async () => {
    await withTempDir('olympus-l7-limits-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const n1 = JSON.stringify({
        id: 'n-1',
        chat_jid: '15550200@s.whatsapp.net',
        sender_jid: '15550200@s.whatsapp.net',
        from_me: false,
        timestamp: '2026-12-09T09:00:00Z',
        text: 'Next 1',
      });
      const n2 = JSON.stringify({
        id: 'n-2',
        chat_jid: '15550200@s.whatsapp.net',
        sender_jid: '15550200@s.whatsapp.net',
        from_me: false,
        timestamp: '2026-12-09T09:01:00Z',
        text: 'Next 2',
      });
      writeFileSync(join(spoolDir, '00000000000000000001.jsonl'), `${n1}\n${n2}\n`);

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
        limits: Object.freeze({ ...DEFAULT_LIMITS, PUSH_BATCH_MAX_ITEMS: 1 }),
      });
      const res = await whatsappConnector.sync(handle.ctx);
      expect(res.items_emitted).toBe(2);
      expect(handle.emittedBatches).toHaveLength(2);
      expect(handle.emittedBatches[0]?.cursor).toBeUndefined();
      expect(handle.emittedBatches[1]?.cursor).toBeDefined();
      expect(readdirSync(spoolDir)).toEqual([]);
    });
  });

  test('Amendment 7: edits target external_id without parent_external_id, reactions use reply_to_external_ids, and bare forwarded flag uses FORWARDED_ORIGIN_UNKNOWN', async () => {
    await withTempDir('olympus-l7-a7-', async (helperDir) => {
      const spoolDir = join(helperDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });

      const lines = [
        {
          id: 'orig-1',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550101@s.whatsapp.net',
          sender_name: 'Alice',
          from_me: false,
          timestamp: '2026-12-08T10:00:00Z',
          text: 'Original',
        },
        {
          id: 'edit-evt-1',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550101@s.whatsapp.net',
          sender_name: 'Alice',
          from_me: false,
          timestamp: '2026-12-08T10:01:00Z',
          text: 'Edited text',
          message_kind: 'edit',
          edited_target_id: 'orig-1',
        },
        {
          id: 'react-1',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:02:00Z',
          text: '',
          media_type: 'reaction',
          reaction_target_id: 'orig-1',
          reaction_key: '🔥',
          reaction_removed: false,
        },
        {
          id: 'fwd-1',
          chat_jid: '1203630111@g.us',
          chat_name: 'Studio',
          sender_jid: '15550102@s.whatsapp.net',
          sender_name: 'Bob',
          from_me: false,
          timestamp: '2026-12-08T10:03:00Z',
          text: 'Forwarded message without known origin',
          forwarded: true,
        },
      ];
      writeFileSync(
        join(spoolDir, '00000000000000000001.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      );

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const res = await whatsappConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      const items = handle.emittedBatches.flatMap((b) => b.items);

      const editItem = items.find((i) => i.message_kind === 'edit')!;
      expect(editItem.external_id).toBe('orig-1');
      expect(editItem.parent_external_id).toBeUndefined();
      expect(editItem.metadata?.['edit_event_id']).toBe('edit-evt-1');

      const reactItem = items.find((i) => i.message_kind === 'reaction')!;
      expect(reactItem.parent_external_id).toBeUndefined();
      expect(reactItem.reply_to_external_ids).toEqual(['orig-1']);

      const fwdItem = items.find((i) => i.external_id === 'fwd-1')!;
      expect(fwdItem.sender?.forwarded_from).toBe(FORWARDED_ORIGIN_UNKNOWN);
      expect(fwdItem.sender?.identities[0]?.value_norm).toBe('+15550102');
      expect((fwdItem.metadata?.['unknown_facts'] as string[] | undefined) ?? []).not.toContain(
        'forwarded_from',
      );
    });
  });

  test('Pairing ready receipt, failed pairing rejection, and run(unlink) receipt verification', async () => {
    await withTempDir('olympus-l7-session-', async (helperDir) => {
      mkdirSync(join(helperDir, 'spool'), { recursive: true });

      // 1. Pairing complete accepts stdout ready receipt even before pairing-status.json exists
      const hReady = createScriptedConnectorContext('whatsapp', {
        includeSessionStore: true,
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      const readyRes = await whatsappConnector.session!.complete(
        hReady.ctx as CustomSessionContext,
        {
          params: {
            receipt: JSON.stringify({
              event: 'ready',
              status: 'ready',
              proof: { authenticated: true, device_persisted: true },
              capture_started: false,
            }),
          },
        },
      );
      expect(readyRes.status).toBe('ok');

      // 2. Pairing complete rejects failed pairing-status.json even if a ready receipt is passed
      writeFileSync(
        join(helperDir, 'pairing-status.json'),
        JSON.stringify({ status: 'failed', reason: 'pairing_timeout' }),
      );
      const failRes = await whatsappConnector.session!.complete(
        hReady.ctx as CustomSessionContext,
        {},
      );
      expect(failRes.status).toBe('needs_owner');
      expect(failRes.message).toBe('pairing_timeout');

      // 3. Unlink invokes ctx.local.run('unlink') and clears sessionStore only on exit 0 + recognized JSON
      const hUnlink = createScriptedConnectorContext('whatsapp', {
        includeSessionStore: true,
        initialSessionData: { paired: 'true' },
        local: WHATSAPP_DESCRIPTOR.local!,
        localHandler: makeLocalHandler(helperDir),
      });
      await whatsappConnector.session!.revoke(hUnlink.ctx as CustomSessionContext);
      expect(hUnlink.localCalls).toEqual([{ kind: 'run', arg: 'unlink' }]);
      expect(await (hUnlink.ctx as CustomSessionContext).sessionStore.keys()).toEqual([]);
    });
  });
});
