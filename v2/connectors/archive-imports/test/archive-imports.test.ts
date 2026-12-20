import { describe, expect, test } from '../../../testkit.ts';
import {
  ARCHIVE_IMPORTS_SOURCE_DESCRIPTOR,
  ArchiveParseError,
  chunkArchiveBatch,
  parseArchiveContent,
  parseArchiveContentBatches,
} from '../src/index.ts';

describe('@olympus/connector-archive-imports (all 7 archive formats)', () => {
  test('parses mbox, WhatsApp, Telegram, Reflect, Roam, Evernote .enex, ChatGPT, and Claude archives', () => {
    expect(ARCHIVE_IMPORTS_SOURCE_DESCRIPTOR.parts.map((p) => p.partId)).toEqual([
      'mbox',
      'whatsapp',
      'telegram',
      'reflect',
      'roam',
      'evernote',
      'chatgpt',
      'claude',
    ]);

    const mbox = parseArchiveContent(
      'mbox',
      [
        'From alice@example.com Sat Jan 10 10:00:00 2026',
        'From: Alice <alice@example.com>',
        'Subject: Quarterly Plan',
        'Date: Sat, 10 Jan 2026 10:00:00 GMT',
        'Message-ID: <m1@example.com>',
        '',
        'Let us review Q2 milestones.',
      ].join('\n'),
    );
    expect(mbox.items).toHaveLength(1);
    expect(mbox.items[0]?.title).toBe('Quarterly Plan');
    expect(mbox.items[0]?.sender?.identities[0]?.value_norm).toBe('alice@example.com');

    const wa = parseArchiveContent(
      'whatsapp',
      '[1/10/26, 10:15:00 AM] Bob: Meet at noon?\n[1/10/26, 10:16:00 AM] Carol: Yes!',
      { chatTitle: 'Lunch Crew' },
    );
    expect(wa.conversations?.[0]?.title).toBe('Lunch Crew');
    expect(wa.items).toHaveLength(2);
    expect(wa.items[0]?.sender?.identities[0]?.display_name).toBe('Bob');

    const tg = parseArchiveContent(
      'telegram',
      JSON.stringify({
        id: 55,
        name: 'Builders Group',
        type: 'private_supergroup',
        messages: [
          {
            id: 1,
            type: 'message',
            date_unixtime: '1768039200',
            from: 'Dave',
            text: ['Hi ', { text: 'team' }],
          },
          {
            id: 2,
            type: 'message',
            date_unixtime: '1768039260',
            from: 'Eve',
            reply_to_message_id: 1,
            text: 'Hello!',
          },
        ],
      }),
    );
    expect(tg.conversations?.[0]?.kind).toBe('group');
    expect(tg.items[0]?.body_text).toBe('Hi team');
    expect(tg.items[1]?.reply_to_external_ids).toEqual(['tg-chat:55:msg:1']);

    const refl = parseArchiveContent(
      'reflect',
      JSON.stringify({
        notes: [
          {
            id: 'r1',
            subject: 'Book Ideas',
            markdown: '# Ideas\n- Agents',
            created_at: '2026-01-10T00:00:00Z',
          },
        ],
      }),
    );
    expect(refl.items[0]?.title).toBe('Book Ideas');

    const roam = parseArchiveContent(
      'roam',
      JSON.stringify([
        {
          title: 'Daily Note',
          uid: 'u1',
          'create-time': 1_768_039_200_000,
          children: [{ string: 'Top bullet', children: [{ string: 'Nested child' }] }],
        },
      ]),
    );
    expect(roam.items[0]?.body_text).toBe('- Top bullet\n  - Nested child');

    const enex = parseArchiveContent(
      'evernote',
      '<en-export><note><title>Trip Checklist</title><created>20260110T100000Z</created>' +
        '<content><![CDATA[<en-note><div>Passport</div><div>Charger</div></en-note>]]></content>' +
        '<tag>travel</tag></note></en-export>',
    );
    expect(enex.items[0]?.title).toBe('Trip Checklist');
    expect(enex.items[0]?.body_text).toContain('Passport');
    expect(enex.items[0]?.body_text).toContain('Tags: travel');

    const gpt = parseArchiveContent(
      'chatgpt',
      JSON.stringify([
        {
          id: 'c1',
          title: 'Architecture Brainstorm',
          create_time: 1_768_039_200,
          mapping: {
            n1: {
              message: {
                id: 'm1',
                author: { role: 'user' },
                create_time: 1_768_039_200,
                content: { parts: ['Design a queue'] },
              },
            },
            n2: {
              message: {
                id: 'm2',
                author: { role: 'assistant' },
                create_time: 1_768_039_210,
                content: { parts: ['Use derived predicates.'] },
              },
            },
          },
        },
      ]),
    );
    expect(gpt.conversations?.[0]?.title).toBe('Architecture Brainstorm');
    expect(gpt.items).toHaveLength(2);
    expect(gpt.items[0]?.sender?.is_from_me).toBe(true);
    expect(gpt.items[1]?.sender?.identities[0]?.display_name).toBe('ChatGPT');

    const claude = parseArchiveContent(
      'claude',
      JSON.stringify([
        {
          uuid: 'cl-1',
          name: 'Privacy Review',
          chat_messages: [
            {
              uuid: 'cm-1',
              sender: 'human',
              text: 'Check secret screen',
              created_at: '2026-01-10T10:00:00Z',
            },
            {
              uuid: 'cm-2',
              sender: 'assistant',
              text: 'All clear.',
              created_at: '2026-01-10T10:01:00Z',
            },
          ],
        },
      ]),
    );
    expect(claude.conversations?.[0]?.title).toBe('Privacy Review');
    expect(claude.items).toHaveLength(2);
    expect(claude.items[1]?.sender?.identities[0]?.display_name).toBe('Claude');
  });

  test('decodes MIME multipart mbox messages + attachments, chunks large batches, and guards malformed JSON', () => {
    const rawMbox = [
      'From alice@example.com Sat Jan 10 10:00:00 2026',
      'From: =?UTF-8?B?QWxpY2UgU21pdGg=?= <alice@example.com>',
      'Subject: =?UTF-8?Q?Q4_Report=3A_Final?=',
      'Date: Sat, 10 Jan 2026 10:00:00 GMT',
      'Message-ID: <mime-1@example.com>',
      'Content-Type: multipart/mixed; boundary="BOUND42"',
      '',
      '--BOUND42',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Hello=20team,=0ASee attached CSV and PDF.',
      '--BOUND42',
      'Content-Type: text/csv; name="metrics.csv"',
      'Content-Disposition: attachment; filename="metrics.csv"',
      'Content-Transfer-Encoding: base64',
      '',
      btoa('quarter,revenue\nQ4,125000'),
      '--BOUND42',
      'Content-Type: application/pdf; name="board.pdf"',
      'Content-Disposition: attachment; filename="board.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      btoa('%PDF-1.4 fake'),
      '--BOUND42--',
    ].join('\r\n');

    const batch = parseArchiveContent('mbox', rawMbox);
    expect(batch.items).toHaveLength(3);
    expect(batch.items[0]?.title).toBe('Q4 Report: Final');
    expect(batch.items[0]?.sender?.identities[0]?.display_name).toBe('Alice Smith');
    expect(batch.items[0]?.body_text).toContain('Hello team,');
    expect(batch.items[0]?.body_text).toContain('See attached CSV and PDF.');
    // Text attachment child extracts inline text
    expect(batch.items[1]?.parent_external_id).toBe('mime-1@example.com');
    expect(batch.items[1]?.title).toBe('metrics.csv');
    expect(batch.items[1]?.body_text).toBe('quarter,revenue\nQ4,125000');
    // Binary attachment child emits searchable placeholder + MIME metadata
    expect(batch.items[2]?.parent_external_id).toBe('mime-1@example.com');
    expect(batch.items[2]?.title).toBe('board.pdf');
    expect(batch.items[2]?.body_text).toBe('[Attachment: board.pdf]');
    expect(batch.items[2]?.metadata?.mime_type).toBe('application/pdf');

    // Batch chunking bounds conversations and items to maxItems
    const batches = parseArchiveContentBatches('mbox', rawMbox, { maxItems: 2 });
    expect(batches).toHaveLength(2);
    expect(batches[0]?.items).toHaveLength(2);
    expect(batches[0]?.done).toBe(false);
    expect(batches[1]?.items).toHaveLength(1);
    expect(batches[1]?.done).toBe(true);
    expect(chunkArchiveBatch(batch, 10)).toHaveLength(1);

    // Malformed JSON raises ArchiveParseError cleanly instead of raw SyntaxError/TypeError
    const expectArchiveErr = (fn: () => unknown, pattern: RegExp) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught instanceof ArchiveParseError).toBe(true);
      expect(caught instanceof Error ? caught.message : '').toMatch(pattern);
    };
    expectArchiveErr(
      () => parseArchiveContent('telegram', '{bad json'),
      /Invalid telegram archive/,
    );
    expectArchiveErr(
      () => parseArchiveContent('chatgpt', '{"not":"an array"}'),
      /Invalid chatgpt archive/,
    );
    expectArchiveErr(() => parseArchiveContent('claude', 'null'), /Invalid claude archive/);
    expectArchiveErr(() => parseArchiveContent('reflect', '42'), /Invalid reflect archive/);
    expectArchiveErr(() => parseArchiveContent('roam', '{}'), /Invalid roam archive/);
  });
});
