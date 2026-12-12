import { describe, expect, test } from '../../../testkit.ts';
import {
  APPLE_MESSAGES_SOURCE_DESCRIPTOR,
  appleDateToUnixMs,
  buildAppleMessagesBatch,
  extractAttributedBodyText,
  normalizeHandle,
} from '../src/index.ts';

function makeTypedStreamBlob(text: string): string {
  const utf8 = Buffer.from(text, 'utf8');
  const head = Buffer.from('streamtyped...NSString\x01\x94\x84\x01+', 'latin1');
  const len = Buffer.from([utf8.length]);
  return Buffer.concat([head, len, utf8, Buffer.from('\x86\x84', 'latin1')]).toString('base64');
}

describe('@olympus/connector-apple-messages (M5)', () => {
  test('converts CoreData nanoseconds & seconds, extracts attributedBody, and resolves Mac Contacts', () => {
    expect(APPLE_MESSAGES_SOURCE_DESCRIPTOR.parts[0]?.freshness.mode).toBe('push');
    expect(appleDateToUnixMs(788_918_400)).toBe(Date.UTC(2026, 0, 1));
    expect(appleDateToUnixMs(788_918_400 * 1_000_000_000)).toBe(Date.UTC(2026, 0, 1));
    expect(normalizeHandle('+1 (415) 555-0199')).toEqual({ kind: 'phone', value: '+14155550199' });
    expect(extractAttributedBodyText(makeTypedStreamBlob('Dinner at 7?'))).toBe('Dinner at 7?');

    const batch = buildAppleMessagesBatch({
      contacts: [
        {
          display_name: 'Alice Rivera',
          phones: ['+1 (415) 555-0199'],
          emails: ['Alice@Example.com'],
        },
      ],
      chats: [
        {
          chat_guid: 'iMessage;-;+14155550199',
          display_name: null,
          is_group: false,
          participants: ['+14155550199'],
        },
      ],
      messages: [
        {
          rowid: 101,
          guid: 'msg-1',
          chat_guid: 'iMessage;-;+14155550199',
          text: null,
          attributed_body_b64: makeTypedStreamBlob('Dinner at 7?'),
          handle: '+14155550199',
          is_from_me: false,
          apple_date: 788_918_400 * 1_000_000_000,
        },
        {
          rowid: 102,
          guid: 'msg-2',
          chat_guid: 'iMessage;-;+14155550199',
          text: 'Sounds great!',
          handle: null,
          is_from_me: true,
          apple_date: 788_918_460 * 1_000_000_000,
          reply_to_guid: 'msg-1',
        },
      ],
      done: true,
    });

    expect(batch.conversations).toHaveLength(1);
    expect(batch.conversations?.[0]?.title).toBe('Alice Rivera');
    expect(batch.conversations?.[0]?.kind).toBe('dm');
    expect(batch.items).toHaveLength(2);
    expect(batch.items[0]?.body_text).toBe('Dinner at 7?');
    expect(batch.items[0]?.sender?.identities[0]?.display_name).toBe('Alice Rivera');
    expect(batch.items[0]?.sender?.identities[0]?.name_source).toBe('contact');
    expect(batch.items[1]?.reply_to_external_ids).toEqual(['msg-1']);
    expect(batch.cursor).toEqual({ last_rowid: 102 });
  });
});
