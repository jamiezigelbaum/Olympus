import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_LIMITS,
  FORWARDED_ORIGIN_UNKNOWN,
  type ConnectorHttpRequest,
  type ConnectorHttpResponse,
  type CustomSessionContext,
} from '@olympus/memory-core';
import { createScriptedConnectorContext } from '@olympus/memory-core/conformance/connector';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { createWhatsAppConnector, whatsappConnector } from '../src/index.ts';

function makeLocalStateDirHandler(
  stateDir: string,
  override?: (req: ConnectorHttpRequest) => ConnectorHttpResponse | undefined,
): (req: ConnectorHttpRequest) => ConnectorHttpResponse {
  const rootPrefix = `${pathToFileURL(stateDir).href.replace(/\/+$/, '')}/`;
  return (req: ConnectorHttpRequest): ConnectorHttpResponse => {
    const custom = override?.(req);
    if (custom) return custom;
    if (!req.url.startsWith('file://')) {
      return {
        outcome: 'item_bad',
        status: 400,
        message: `expected file:// state-dir URL, got ${req.url}`,
      };
    }
    if (!req.url.startsWith(rootPrefix) && req.url !== rootPrefix.slice(0, -1)) {
      return { outcome: 'item_bad', status: 403, message: `URL escapes stateDir: ${req.url}` };
    }
    const targetPath = fileURLToPath(req.url);
    if (req.method !== 'GET') {
      return { outcome: 'item_bad', status: 405, message: `unsupported method ${req.method}` };
    }
    if (!existsSync(targetPath)) {
      return { outcome: 'item_bad', status: 404, message: `not found: ${targetPath}` };
    }
    if (statSync(targetPath).isDirectory()) {
      return {
        outcome: 'ok',
        status: 200,
        headers: { 'content-type': 'application/json' },
        bodyText: JSON.stringify(readdirSync(targetPath).sort()),
      };
    }
    const bodyBytes = new Uint8Array(readFileSync(targetPath));
    return {
      outcome: 'ok',
      status: 200,
      headers: {
        'content-type': targetPath.endsWith('.png') ? 'image/png' : 'text/plain; charset=utf-8',
      },
      bodyText: new TextDecoder().decode(bodyBytes),
      bodyBytes,
    };
  };
}

describe('L7 audit regression suite (Findings 1-5 & 8)', () => {
  test('Finding 1: reads real carried-bridge state-dir spool files via file:// with file:line cursor, \\n framing, and group-names.json', async () => {
    await withTempDir('olympus-l7-spool-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

      writeFileSync(
        join(spoolDir, 'group-names.json'),
        JSON.stringify({
          version: 1,
          updated_at: '2026-12-08T10:00:00Z',
          groups: { '1203630111@g.us': '  ✦ Café ✦  ' },
        }),
      );
      writeFileSync(
        join(spoolDir, 'capture-status.json'),
        JSON.stringify({
          kind: 'whatsapp_capture_status',
          updated_at: '2026-12-08T10:00:00Z',
          connected: true,
          connected_through: '2026-12-08T10:00:00Z',
          dropped_messages: 0,
        }),
      );
      writeFileSync(
        join(stateDir, 'native-service-readiness.json'),
        JSON.stringify({
          kind: 'whatsapp_capture_service_readiness',
          instance_id: '00000000-0000-0000-0000-000000000001',
          pid: 1234,
          paired: true,
          connected: true,
        }),
      );
      writeFileSync(
        join(stateDir, 'qr.png'),
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      writeFileSync(join(stateDir, 'pairing-status.json'), JSON.stringify({ status: 'linked' }));

      const line1 = JSON.stringify({
        id: 'sp-1',
        chat_jid: '1203630111@g.us',
        chat_name: '',
        sender_jid: '15550101@s.whatsapp.net',
        sender_name: 'Alice',
        from_me: false,
        timestamp: '2026-12-08T10:01:00Z',
        text: 'First line',
      });
      const partialLine2 = JSON.stringify({
        id: 'sp-2',
        chat_jid: '1203630111@g.us',
        chat_name: '',
        sender_jid: '15550101@s.whatsapp.net',
        sender_name: 'Alice',
        from_me: false,
        timestamp: '2026-12-08T10:02:00Z',
        text: 'Second line',
      });
      // Trailing line lacks '\n' -> write-in-progress, must NOT be consumed yet
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${line1}\n${partialLine2.slice(0, 40)}`);

      const connector = createWhatsAppConnector({ stateDirUrl });
      const handle1 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: {
          state_dir_url: stateDirUrl,
          external_account_id: '15550000@s.whatsapp.net',
          display_name: 'Owner',
        },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });

      const res1 = await connector.sync(handle1.ctx);
      expect(res1.outcome).toBe('ok');
      expect(res1.items_emitted).toBe(1);
      expect(handle1.httpCalls.every((c) => c.url.startsWith('file://'))).toBe(true);
      expect(handle1.emittedBatches.flatMap((b) => b.conversations ?? [])[0]?.title).toBe(
        '  ✦ Café ✦  ',
      );

      const cursor1 = await handle1.ctx.getCursor();
      expect(cursor1['spool_file']).toBe('2026-12-08.jsonl');
      expect(cursor1['spool_line']).toBe(1);

      // Complete line 2 with '\n' and add a second day's spool file
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${line1}\n${partialLine2}\n`);
      const line3 = JSON.stringify({
        id: 'sp-3',
        chat_jid: '1203630111@g.us',
        chat_name: '  ✦ Café ✦  ',
        sender_jid: '15550101@s.whatsapp.net',
        sender_name: 'Alice',
        from_me: false,
        timestamp: '2026-12-09T08:00:00Z',
        text: 'Next day line',
      });
      writeFileSync(join(spoolDir, '2026-12-09.jsonl'), `${line3}\n`);

      const handle2 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialCursor: cursor1,
        initialSessionData: {
          state_dir_url: stateDirUrl,
          external_account_id: '15550000@s.whatsapp.net',
          display_name: 'Owner',
        },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      const res2 = await connector.sync(handle2.ctx);
      expect(res2.outcome).toBe('ok');
      expect(res2.items_emitted).toBe(2);
      expect(handle2.emittedBatches.flatMap((b) => b.items).map((i) => i.external_id)).toEqual([
        'sp-2',
        'sp-3',
      ]);
      const cursor2 = await handle2.ctx.getCursor();
      expect(cursor2['spool_file']).toBe('2026-12-09.jsonl');
      expect(cursor2['spool_line']).toBe(1);

      // Session lifecycle reads real bridge files (qr.png, pairing-status.json, native-service-readiness.json)
      const sessionCtx = handle2.ctx as CustomSessionContext;
      const began = await connector.session!.begin(sessionCtx);
      expect(began.kind).toBe('qr');
      expect(began.data).toContain('data:image/png;base64,');
      const validated = await connector.session!.validate(sessionCtx);
      expect(validated.status).toBe('ok');
    });
  });

  test('Finding 2: bare carried-bridge spool records emit known facts, never guess missing fields, and mark missing facts as unknown', async () => {
    await withTempDir('olympus-l7-unknown-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

      const bareLines = [
        // Known contact in DM so name "Zoe L." exists in this batch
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
        // Group message from unmapped LID whose push name matches Zoe L. and whose text looks like forward/edit/quote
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
        join(spoolDir, '2026-12-08.jsonl'),
        bareLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      );

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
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

  test('Finding 3: DM first received as 42@lid and later resolved to 15550100@s.whatsapp.net emits one conversation ID across pages', async () => {
    await withTempDir('olympus-l7-dm-id-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

      const page1Line = JSON.stringify({
        id: 'dm-1',
        chat_jid: '42@lid',
        chat_name: '',
        sender_jid: '42@lid',
        sender_name: 'Alex',
        from_me: false,
        timestamp: '2026-12-08T10:00:00Z',
        text: 'First message while only LID is known',
      });
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${page1Line}\n`);

      const h1 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      const r1 = await whatsappConnector.sync(h1.ctx);
      expect(r1.outcome).toBe('ok');
      const item1 = h1.emittedBatches.flatMap((b) => b.items)[0]!;
      const convId1 = item1.conversation_external_id!;

      // Page 2: same DM resolves 42@lid <-> 15550100@s.whatsapp.net
      const page2LineA = JSON.stringify({
        id: 'dm-2',
        chat_jid: '15550100@s.whatsapp.net',
        chat_name: 'Alex Rivera',
        sender_jid: '42@lid',
        sender_name: 'Alex',
        sender_contact_name: 'Alex Rivera',
        from_me: false,
        timestamp: '2026-12-08T10:10:00Z',
        text: 'Now resolved to phone JID',
      });
      const page2LineB = JSON.stringify({
        id: 'dm-3',
        chat_jid: '15550100@s.whatsapp.net',
        chat_name: 'Alex Rivera',
        sender_jid: '15550100@s.whatsapp.net',
        sender_name: 'Alex',
        sender_contact_name: 'Alex Rivera',
        from_me: false,
        timestamp: '2026-12-08T10:15:00Z',
        text: 'Subsequent message under phone JID',
      });
      writeFileSync(
        join(spoolDir, '2026-12-08.jsonl'),
        `${page1Line}\n${page2LineA}\n${page2LineB}\n`,
      );

      const h2 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialCursor: await h1.ctx.getCursor(),
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      const r2 = await whatsappConnector.sync(h2.ctx);
      expect(r2.outcome).toBe('ok');
      const items2 = h2.emittedBatches.flatMap((b) => b.items);
      expect(items2).toHaveLength(2);
      expect(items2[0]?.conversation_external_id).toBe(convId1);
      expect(items2[1]?.conversation_external_id).toBe(convId1);

      const allConvIds = new Set([
        ...h1.emittedBatches.flatMap((b) => (b.conversations ?? []).map((c) => c.external_id)),
        ...h2.emittedBatches.flatMap((b) => (b.conversations ?? []).map((c) => c.external_id)),
      ]);
      expect(allConvIds.size).toBe(1);
    });
  });

  test('Finding 4: failed unlink (503 transient, 429, 401, 400, or error body) throws and preserves the local session store', async () => {
    const failures: ConnectorHttpResponse[] = [
      { outcome: 'transient', status: 503, message: 'bridge unavailable' },
      { outcome: 'rate_limited', status: 429, retryAfterMs: 1000, message: 'slow down' },
      { outcome: 'auth_expired', status: 401, message: 'unauthorized' },
      { outcome: 'item_bad', status: 400, message: 'bad request' },
      {
        outcome: 'ok',
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ ok: false, error: 'unlink_failed' }),
      },
    ];

    for (const failure of failures) {
      const handle = createScriptedConnectorContext('whatsapp', {
        includeSessionStore: true,
        initialSessionData: {
          paired: 'true',
          external_account_id: '15550000@s.whatsapp.net',
          display_name: 'Owner',
          state_dir_url: 'file:///tmp/wa-state',
        },
        httpHandler: () => failure,
      });
      const sessionCtx = handle.ctx as CustomSessionContext;
      await expect(whatsappConnector.session!.revoke(sessionCtx)).rejects.toThrow();
      expect(await sessionCtx.sessionStore.get('paired')).toBe('true');
      expect(await sessionCtx.sessionStore.get('external_account_id')).toBe(
        '15550000@s.whatsapp.net',
      );
      expect((await sessionCtx.sessionStore.keys()).length).toBe(4);
    }
  });

  test('Finding 5 (Fable 23:27Z ruling): secret_redacted records are skipped, counted in sync result, never upserted, and never carry tier_floor', async () => {
    await withTempDir('olympus-l7-secret-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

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
        preview_title: 'secret title',
        preview_url: 'https://secret.example/token',
        quoted_text: 'secret quote',
        quoted_author: 'Zoë Laurent',
        forwarded_from: 'Vault',
        media_type: 'audio',
        media_path: 'media/secret.ogg',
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
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${secretLine}\n${normalLine}\n`);

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      const res = await whatsappConnector.sync(handle.ctx);
      expect(res.outcome).toBe('ok');
      expect(res.items_emitted).toBe(1);
      expect(res.message).toContain('1');
      expect(res.message).toContain('redacted');

      const items = handle.emittedBatches.flatMap((b) => b.items);
      expect(items.map((i) => i.external_id)).toEqual(['wa-ok-1']);
      expect(items[0]?.metadata?.['tier_floor']).toBeUndefined();
      expect(items[0]?.metadata?.['tier_floor_basis']).toBeUndefined();
      expect((await handle.ctx.getCursor())['spool_line']).toBe(2);

      // Spool with only a redacted line emits 0 items, counts it, and advances the cursor
      writeFileSync(join(spoolDir, '2026-12-09.jsonl'), `${secretLine}\n`);
      const handle2 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialCursor: await handle.ctx.getCursor(),
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      const res2 = await whatsappConnector.sync(handle2.ctx);
      expect(res2.outcome).toBe('ok');
      expect(res2.items_emitted).toBe(0);
      expect(res2.message).toContain('1');
      expect(handle2.emittedBatches.flatMap((b) => b.items)).toHaveLength(0);
      expect((await handle2.ctx.getCursor())['spool_file']).toBe('2026-12-09.jsonl');
      expect((await handle2.ctx.getCursor())['spool_line']).toBe(1);
    });
  });

  test('Finding 8 (FOLLOW-UP): verbatim chat and group titles preserve outer spaces across events, group-names.json, and cursor resume', async () => {
    await withTempDir('olympus-l7-title-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

      const exactTitle = '  ✦ Café ✦  ';
      const line1 = JSON.stringify({
        id: 't-1',
        chat_jid: '1203630999@g.us',
        chat_name: exactTitle,
        sender_jid: '15550101@s.whatsapp.net',
        sender_name: 'Alice',
        from_me: false,
        timestamp: '2026-12-08T10:00:00Z',
        text: 'Hello',
      });
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${line1}\n`);

      const h1 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      await whatsappConnector.sync(h1.ctx);
      expect(h1.emittedBatches.flatMap((b) => b.conversations ?? [])[0]?.title).toBe(exactTitle);

      // Next sync: event omits chat_name -> title comes from persisted cursor group_names verbatim
      const line2 = JSON.stringify({
        id: 't-2',
        chat_jid: '1203630999@g.us',
        chat_name: '',
        sender_jid: '15550101@s.whatsapp.net',
        sender_name: 'Alice',
        from_me: false,
        timestamp: '2026-12-08T10:05:00Z',
        text: 'Follow-up',
      });
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${line1}\n${line2}\n`);

      const h2 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialCursor: await h1.ctx.getCursor(),
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      await whatsappConnector.sync(h2.ctx);
      expect(h2.emittedBatches.flatMap((b) => b.conversations ?? [])[0]?.title).toBe(exactTitle);
    });
  });

  test('Whole-kind checks: reverse phone->LID DM canonical ID, truncated/vanished spool recovery, and merged limits override', async () => {
    await withTempDir('olympus-l7-extra-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

      // 1. Reverse DM: phone first, LID second -> keeps phone conversation ID
      const p1 = JSON.stringify({
        id: 'rev-1',
        chat_jid: '15550200@s.whatsapp.net',
        chat_name: 'Sam',
        sender_jid: '15550200@s.whatsapp.net',
        sender_name: 'Sam',
        from_me: false,
        timestamp: '2026-12-08T10:00:00Z',
        text: 'One',
      });
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${p1}\n`);
      const h1 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      await whatsappConnector.sync(h1.ctx);
      const revConv1 = h1.emittedBatches.flatMap((b) => b.items)[0]!.conversation_external_id;

      const p2 = JSON.stringify({
        id: 'rev-2',
        chat_jid: '88@lid',
        chat_name: '',
        sender_jid: '88@lid',
        sender_phone_jid: '15550200@s.whatsapp.net',
        sender_name: 'Sam',
        from_me: false,
        timestamp: '2026-12-08T10:05:00Z',
        text: 'Two',
      });
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${p1}\n${p2}\n`);
      const h2 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialCursor: await h1.ctx.getCursor(),
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      await whatsappConnector.sync(h2.ctx);
      expect(h2.emittedBatches.flatMap((b) => b.items)[0]?.conversation_external_id).toBe(revConv1);

      // 2. Truncated spool file recovery (file replaced with 1 line when cursor was at line 2) + merged limits batching
      const r1 = JSON.stringify({
        id: 'rec-1',
        chat_jid: '15550200@s.whatsapp.net',
        sender_jid: '15550200@s.whatsapp.net',
        from_me: false,
        timestamp: '2026-12-08T11:00:00Z',
        text: 'Recovered 1',
      });
      writeFileSync(join(spoolDir, '2026-12-08.jsonl'), `${r1}\n`);
      const h3 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialCursor: await h2.ctx.getCursor(),
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
      });
      const res3 = await whatsappConnector.sync(h3.ctx);
      expect(res3.items_emitted).toBe(1);
      expect(h3.emittedBatches.flatMap((b) => b.items)[0]?.external_id).toBe('rec-1');

      // 3. Vanished cursor file + merged limits batching via ctx.limits (PUSH_BATCH_MAX_ITEMS: 1)
      rmSync(join(spoolDir, '2026-12-08.jsonl'), { force: true });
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
      writeFileSync(join(spoolDir, '2026-12-09.jsonl'), `${n1}\n${n2}\n`);
      const limitedConn = createWhatsAppConnector({ stateDirUrl });
      const h4 = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialCursor: await h3.ctx.getCursor(),
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
        limits: Object.freeze({ ...DEFAULT_LIMITS, PUSH_BATCH_MAX_ITEMS: 1 }),
      });
      const res4 = await limitedConn.sync(h4.ctx);
      expect(res4.items_emitted).toBe(2);
      expect(h4.emittedBatches).toHaveLength(2);
      expect(h4.emittedBatches[0]?.cursor).toBeUndefined();
      expect(h4.emittedBatches[1]?.cursor?.['spool_file']).toBe('2026-12-09.jsonl');
    });
  });

  test('Amendment 7: edits target external_id without parent_external_id, reactions use reply_to_external_ids, and bare forwarded flag uses FORWARDED_ORIGIN_UNKNOWN', async () => {
    await withTempDir('olympus-l7-a7-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const stateDirUrl = pathToFileURL(stateDir).href;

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
        join(spoolDir, '2026-12-08.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      );

      const handle = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: stateDirUrl },
        httpHandler: makeLocalStateDirHandler(stateDir),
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

  test('Fix pass 2: stdout ready receipt, failed pairing rejection, POST /unlink receipt, and single JSON-array listing format', async () => {
    await withTempDir('olympus-l7-fp2-', async (stateDir) => {
      const spoolDir = join(stateDir, 'spool');
      mkdirSync(spoolDir, { recursive: true });
      const root = pathToFileURL(stateDir).href;

      // 1. Pairing complete accepts stdout ready receipt even before pairing-status.json exists
      const hReady = createScriptedConnectorContext('whatsapp', {
        includeSessionStore: true,
        initialSessionData: { state_dir_url: root },
        httpHandler: makeLocalStateDirHandler(stateDir),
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
        join(stateDir, 'pairing-status.json'),
        JSON.stringify({ status: 'failed', reason: 'pairing_timeout' }),
      );
      const failRes = await whatsappConnector.session!.complete(
        hReady.ctx as CustomSessionContext,
        {},
      );
      expect(failRes.status).toBe('needs_owner');
      expect(failRes.message).toBe('pairing_timeout');

      // 3. Unlink sends POST <root>/unlink (never DELETE session.db) and clears only on recognized receipt
      let unlinkReq: ConnectorHttpRequest | undefined;
      const hUnlink = createScriptedConnectorContext('whatsapp', {
        includeSessionStore: true,
        initialSessionData: { state_dir_url: root, paired: 'true' },
        httpHandler: (req) => {
          unlinkReq = req;
          return { outcome: 'ok', status: 200, headers: {}, bodyText: '{"unlinked":true}' };
        },
      });
      await whatsappConnector.session!.revoke(hUnlink.ctx as CustomSessionContext);
      expect(unlinkReq?.method).toBe('POST');
      expect(unlinkReq?.url).toBe(`${root}/unlink`);
      expect(await (hUnlink.ctx as CustomSessionContext).sessionStore.keys()).toEqual([]);

      // 4. Single listing format: non-array spool directory body yields 0 files (no legacy fallback)
      const hList = createScriptedConnectorContext('whatsapp', {
        partId: 'messages',
        includeSessionStore: true,
        initialSessionData: { state_dir_url: root },
        httpHandler: (req) => {
          if (req.url === `${root}/spool/`) {
            return {
              outcome: 'ok',
              status: 200,
              headers: {},
              bodyText: JSON.stringify({ files: ['2026-12-08.jsonl'] }),
            };
          }
          return makeLocalStateDirHandler(stateDir)(req);
        },
      });
      const listSync = await whatsappConnector.sync(hList.ctx);
      expect(listSync.outcome).toBe('ok');
      expect(listSync.items_emitted).toBe(0);
    });
  });
});
