import { describe, expect, test } from '../../../testkit.ts';
import { ARCHIVE_IMPORTS_SOURCE_DESCRIPTOR, parseArchiveContent } from '../src/index.ts';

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
});
