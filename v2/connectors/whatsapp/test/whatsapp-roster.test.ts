import { describe, expect, test } from '../../../testkit.ts';
import { normalizeRecordFile } from '../src/normalize.ts';

describe('WhatsApp live group roster normalization', () => {
  test('parses participants and roster_complete on chat_name records', () => {
    const line = JSON.stringify({
      record_version: 2,
      record_kind: 'chat_name',
      id: 'group-name:120363001@g.us:1:1',
      chat_jid: '120363001@g.us',
      chat_name: 'Product Team',
      timestamp: '2026-12-15T12:00:00Z',
      saved_at: '2026-12-15T12:00:00Z',
      roster_complete: true,
      roster_synced_at: 1_750_000_000_000,
      participants: [
        { jid: '14155550101@s.whatsapp.net', display_name: 'Alice', role: 'owner' },
        { jid: '14155550102@s.whatsapp.net', display_name: 'Bob', role: 'admin' },
        { jid: '998877@lid', display_name: 'Cara Silent', role: 'member' },
      ],
    });
    const out = normalizeRecordFile(new TextEncoder().encode(`${line}\n`), 'messages');
    expect(out).not.toBeNull();
    expect(out!.items).toHaveLength(0);
    expect(out!.conversations).toHaveLength(1);
    expect(out!.conversations[0]?.title).toBe('Product Team');
    expect(out!.conversations[0]?.roster_complete).toBe(true);
    expect(out!.conversations[0]?.roster_synced_at).toBe(1_750_000_000_000);
    expect(
      out!.conversations[0]?.participants?.map((p) => [p.kind, p.display_name, p.role]),
    ).toEqual([
      ['phone', 'Alice', 'owner'],
      ['phone', 'Bob', 'admin'],
      ['whatsapp_lid', 'Cara Silent', 'member'],
    ]);

    const unnamedLine = JSON.stringify({
      record_version: 2,
      record_kind: 'chat_name',
      id: 'group-name:120363002@g.us:1:2',
      chat_jid: '120363002@g.us',
      chat_name: '',
      timestamp: '2026-12-15T12:00:00Z',
      saved_at: '2026-12-15T12:00:00Z',
      roster_complete: true,
      roster_synced_at: 1_750_000_000_000,
      participants: [{ jid: '14155550101@s.whatsapp.net', role: 'member' }],
    });
    const unnamedOut = normalizeRecordFile(
      new TextEncoder().encode(`${unnamedLine}\n`),
      'messages',
    );
    expect(unnamedOut).not.toBeNull();
    expect(unnamedOut!.conversations[0]?.participants).toHaveLength(1);
  });
});
