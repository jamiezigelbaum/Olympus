// Unit tests for delivery/ (direct-send splitting & .txt fallback, verbatim limit, audit rotation, withheld search).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, test, withTempDir } from '../../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  type ReadItemPayload,
  type ReadResult,
  type SearchHit,
} from '../../../memory-core/src/index.ts';
import {
  applyReadDelivery,
  buildDirectSendHandoff,
  createAuditLogger,
  DEFAULT_DASHBOARD_BASE_URL,
  formatWithheldSearchNotice,
  normalizeSearchDelivery,
  sanitizeAttachmentFilename,
  WITHHELD_SECURE_NOTICE,
} from '../../src/delivery/index.ts';
import { ENGINE_DEFAULT_HOST, ENGINE_DEFAULT_PORT } from '../../src/install-defaults.ts';

const limits = Object.freeze({ ...DEFAULT_LIMITS });

function makeItem(text: string | null, patch: Partial<ReadItemPayload> = {}): ReadItemPayload {
  return {
    item_id: 'item-1',
    source: 'synthetic-source',
    part: 'default',
    media_kind: 'document',
    title: 'Quarterly Contract',
    parent_item_id: null,
    parent_title: null,
    attachments: [],
    sender: {
      person_id: 'p1',
      identity_id: 'id1',
      is_from_me: false,
      display_name: 'Elena Vance',
      name_source: 'contact',
    },
    authored_at: Date.UTC(2026, 11, 1, 12, 0, 0),
    saved_at: Date.UTC(2026, 11, 1, 12, 0, 0),
    canonical_url: null,
    secure: true,
    verbatim: false,
    text,
    start_char: 0,
    end_char: text?.length ?? 0,
    total_chars: text?.length ?? 0,
    heading: null,
    ...patch,
  };
}

describe('delivery direct-send and verbatim formatting', () => {
  test('splits multi-part text on paragraph boundaries under DIRECT_SEND_PART_MAX_CHARS and preserves exact bytes', () => {
    const paragraph = `${'Clause text with résumé 🍐. '.repeat(60)}\n\n`;
    const fullText = paragraph.repeat(4); // ~6,700 chars -> 2 inline parts
    const result: ReadResult = { items: [makeItem(fullText)], omitted_secure_count: 0 };
    const built = buildDirectSendHandoff({
      result,
      ownerTarget: 'owner:direct',
      limits,
    });
    expect(built).not.toBeNull();
    const { handoff, receipt } = built!;
    expect(handoff.mode).toBe('inline_parts');
    expect(handoff.parts.length).toBeGreaterThan(1);
    expect(handoff.parts.length).toBeLessThanOrEqual(limits.DIRECT_SEND_MAX_INLINE_PARTS);

    let reassembled = '';
    for (const part of handoff.parts) {
      expect(part.text.length).toBeLessThanOrEqual(limits.DIRECT_SEND_PART_MAX_CHARS);
      expect(part.text).toContain('Quarterly Contract');
      expect(part.text).toContain('Elena Vance');
      expect(part.text).toContain(`part ${part.index} of ${part.total}`);
      const sepIdx = part.text.indexOf('\n\n');
      reassembled += part.text.slice(sepIdx + 2);
    }
    expect(Buffer.from(reassembled)).toEqual(Buffer.from(fullText));
    expect(receipt).toEqual({
      sent: true,
      chars: fullText.length,
      parts: handoff.parts.length,
    });
  });

  test('switches to single .txt attachment when parts exceed DIRECT_SEND_MAX_INLINE_PARTS', () => {
    const longText = `${'Paragraph line for attachment test.\n\n'.repeat(400)}`;
    const result: ReadResult = { items: [makeItem(longText)], omitted_secure_count: 0 };
    const built = buildDirectSendHandoff({
      result,
      ownerTarget: 'owner:direct',
      limits,
    });
    expect(built).not.toBeNull();
    const { handoff, receipt } = built!;
    expect(handoff.mode).toBe('text_attachment');
    expect(handoff.parts).toHaveLength(0);
    expect(handoff.attachment?.mime_type).toBe('text/plain');
    expect(handoff.attachment?.filename).toMatch(/\.txt$/);
    expect(Buffer.from(handoff.attachment!.content)).toEqual(Buffer.from(longText));
    expect(receipt).toEqual({ sent: true, chars: longText.length, parts: 1 });
  });

  test('truncates verbatim fallback to exact-text link above TOOL_RESULT_VERBATIM_MAX_CHARS', () => {
    const exactMax = 'Q'.repeat(limits.TOOL_RESULT_VERBATIM_MAX_CHARS);
    const overMax = 'Y'.repeat(limits.TOOL_RESULT_VERBATIM_MAX_CHARS + 1);
    const out = applyReadDelivery({
      result: {
        items: [
          makeItem(exactMax, { item_id: 'at-limit' }),
          makeItem(overMax, { item_id: 'over' }),
        ],
        omitted_secure_count: 0,
      },
      sendToOwner: true,
      supportsDirectSend: false,
      ownerDirectSendTarget: null,
      limits,
      dashboardBaseUrl: DEFAULT_DASHBOARD_BASE_URL,
      isOwnerTurn: true,
    });
    expect(out.result.direct_send_handoff).toBeUndefined();
    expect(out.verbatimInstruction).toBeTruthy();
    expect(out.result.items[0]?.text).toBe(exactMax);
    expect(out.result.items[0]?.verbatim).toBe(true);
    expect(out.result.items[0]?.exact_text_url).toContain('/items/at-limit/exact');
    expect(out.result.items[1]?.text).toBeNull();
    expect(out.result.items[1]?.omitted_reason).toBe('truncated_to_link');
    expect(out.result.items[1]?.total_chars).toBe(overMax.length);
    expect(out.result.items[1]?.exact_text_url).toContain('/items/over/exact');
  });

  test('refuses direct send when owner target is missing in policy.json', () => {
    const out = applyReadDelivery({
      result: { items: [makeItem('hello')], omitted_secure_count: 0 },
      sendToOwner: true,
      supportsDirectSend: true,
      ownerDirectSendTarget: null,
      limits,
      dashboardBaseUrl: DEFAULT_DASHBOARD_BASE_URL,
      isOwnerTurn: true,
    });
    expect(out.result.direct_send_handoff).toBeUndefined();
    expect(out.result.items).toHaveLength(0);
    expect(out.result.denied_reason).toMatch(/policy\.json/i);
  });

  test('DEFAULT_DASHBOARD_BASE_URL matches Amendment 22 engine host and port', () => {
    expect(DEFAULT_DASHBOARD_BASE_URL).toBe(`http://${ENGINE_DEFAULT_HOST}:${ENGINE_DEFAULT_PORT}`);
  });

  test('sanitizeAttachmentFilename strips path separators, dots, control chars, and bounds a 1,000-char title', () => {
    const cases = [
      '../../etc/passwd',
      'folder\\sub/name',
      '..',
      '...',
      '.hidden',
      'a..b.c',
      'hello\x00\x07\x1b\r\n\t\x7fworld',
      'q'.repeat(1000),
      '',
    ];
    for (const title of cases) {
      const name = sanitizeAttachmentFilename(title);
      expect(name.endsWith('.txt')).toBe(true);
      expect(name.length).toBeLessThanOrEqual(255);
      expect(name).not.toMatch(/[\\/]/);
      expect(name).not.toMatch(/\.\./);
      expect(name.startsWith('.')).toBe(false);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: testing control-char removal
      expect(name).not.toMatch(/[\x00-\x1f\x7f]/);
    }
    expect(sanitizeAttachmentFilename('..')).toBe('olympus-text.txt');
    expect(sanitizeAttachmentFilename('...')).toBe('olympus-text.txt');
    expect(sanitizeAttachmentFilename('q'.repeat(1000)).length).toBeLessThan(200);
  });
});

describe('delivery audit log and withheld search notice', () => {
  test('writes content-free audit.jsonl, rotates at AUDIT_LOG_MAX_BYTES, and enforces token-bound delivery ack', async () => {
    await withTempDir('olympus-l12-audit-', async (dataDir) => {
      const smallLimits = Object.freeze({ ...DEFAULT_LIMITS, AUDIT_LOG_MAX_BYTES: 260 });
      const audit = createAuditLogger({ dataDir, limits: smallLimits });
      const reply: ReadResult = {
        items: [makeItem(null, { item_id: 'item_1', omitted_reason: 'send_not_confirmed' })],
        omitted_secure_count: 0,
      };
      const receipt = { sent: true as const, chars: 120, parts: 1 };
      audit.registerDelivery('dlv_1', {
        caller: {
          surface: 'openclaw',
          surface_token_id: 'tok_a',
          session_id: 'sess_1',
          turn_id: 'turn_1',
        },
        itemIds: ['item_1'],
        mode: 'send_it',
        createdAt: 1,
        reply,
        receipt,
      });
      await audit.record({
        ts: 1,
        event: 'secure_direct_send',
        item_ids: ['item_1'],
        chars: 120,
        mode: 'send_it',
        surface: 'openclaw',
        surface_token_id: 'tok_a',
        session_id: 'sess_1',
        turn_id: 'turn_1',
        delivery_id: 'dlv_1',
        status: 'handed_off',
      });

      // Wrong token cannot ack.
      await expect(
        audit.acknowledgeDelivery({
          deliveryId: 'dlv_1',
          surfaceTokenId: 'tok_b',
          ack: { status: 'sent', parts_sent: 1 },
          nowMs: 2,
        }),
      ).rejects.toThrow(/another token/i);

      // Right token acks once, returns confirmed result, and rotates log.
      const acked = await audit.acknowledgeDelivery({
        deliveryId: 'dlv_1',
        surfaceTokenId: 'tok_a',
        ack: { status: 'sent', parts_sent: 1 },
        nowMs: 2,
      });
      expect(acked.acknowledged).toBe(true);
      expect(acked.result.direct_send).toEqual(receipt);
      expect(acked.result.items[0]?.omitted_reason).toBe('sent_to_owner');
      await expect(
        audit.acknowledgeDelivery({
          deliveryId: 'dlv_1',
          surfaceTokenId: 'tok_a',
          ack: { status: 'sent', parts_sent: 1 },
          nowMs: 3,
        }),
      ).rejects.toThrow(/not found/i);

      const rotated = await readFile(join(dataDir, 'audit.jsonl.1'), 'utf8');
      const current = await readFile(join(dataDir, 'audit.jsonl'), 'utf8');
      expect(rotated).toContain('secure_direct_send');
      expect(current).toContain('delivery_ack');
    });
  });

  test('attaches live Confidential, needs your approval notice for content_withheld hits without post-retrieval stripping', () => {
    const normalized = normalizeSearchDelivery({
      hits: [
        {
          item_id: 'sec-1',
          chunk_id: 'chk-1',
          score: 1,
          source: 'synthetic-source',
          part: 'default',
          media_kind: 'document',
          title: 'Tax return',
          parent_item_id: null,
          parent_title: null,
          attachment_count: 0,
          sender: null,
          conversation_id: null,
          conversation_title: null,
          authored_at: null,
          saved_at: 1,
          canonical_url: null,
          content_withheld: true,
          secure: true,
          snippet: null,
          span: { item_id: 'sec-1', start_char: 0, end_char: 10 },
          heading: null,
          replies_to: [],
        } as SearchHit,
      ],
      total_matching: 1,
      facets: { by_source: [], by_year: [], by_person: [], by_folder: [] },
      pool_capped: false,
    });
    expect(JSON.stringify(normalized.hits[0])).toContain(WITHHELD_SECURE_NOTICE);
    expect(formatWithheldSearchNotice(normalized.hits[0]!)).toBe(WITHHELD_SECURE_NOTICE);
    expect(WITHHELD_SECURE_NOTICE).toBe('Confidential, needs your approval');
  });
});
