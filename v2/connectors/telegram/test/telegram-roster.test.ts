import { describe, expect, test } from '../../../testkit.ts';
import { normalizeSpoolFile } from '../src/normalize.ts';

describe('Telegram live group roster normalization', () => {
  test('parses chat_roster spool records with roles and roster_complete without emitting message items', () => {
    const line = JSON.stringify({
      record_kind: 'chat_roster',
      chat_id: '-1005551234',
      chat_title: 'Founders Circle',
      chat_type: 'supergroup',
      roster_complete: true,
      roster_synced_at: 1_750_000_000_000,
      participants: [
        { id: '11', display_name: 'Alice', username: 'alice', role: 'owner' },
        { id: '22', display_name: 'Bob', role: 'admin' },
        { id: '33', display_name: 'Cara Silent', role: 'member' },
      ],
    });
    const out = normalizeSpoolFile(
      new TextEncoder().encode(`${line}\n`),
      'messages',
      1_750_000_000_000,
    );
    expect(out.items).toHaveLength(0);
    expect(out.conversations).toHaveLength(1);
    expect(out.conversations[0]?.external_id).toBe('-1005551234');
    expect(out.conversations[0]?.title).toBe('Founders Circle');
    expect(out.conversations[0]?.roster_complete).toBe(true);
    expect(out.conversations[0]?.roster_synced_at).toBe(1_750_000_000_000);
    expect(out.conversations[0]?.participants?.map((p) => [p.display_name, p.role])).toEqual([
      ['Alice', 'owner'],
      ['Bob', 'admin'],
      ['Cara Silent', 'member'],
    ]);
  });
});
