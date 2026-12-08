/**
 * Canned made-up tool responses for M0 Test 6 (no DB, no real data).
 *
 * Every person, chat, document, handle, and message is 100% invented.
 */

import type { McpToolCallResult } from '../common/mcp-stdio-http.ts';
import { canonicalToolName } from './tool-defs.ts';

function okJson(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

export function cannedResponseForCall(toolName: string, args: Record<string, unknown>): McpToolCallResult {
  switch (canonicalToolName(toolName)) {
    case 'list': {
      const kind = typeof args.kind === 'string' ? args.kind : 'items';
      if (kind === 'count') {
        return okJson({
          kind: 'count',
          total: 412,
          groups: [
            { key: 'Architecture', count: 128 },
            { key: 'Cooking', count: 94 },
            { key: 'Woodworking', count: 112 },
            { key: 'Unsorted', count: 78 },
          ],
          freshness_note: 'checked_live',
        });
      }
      if (kind === 'conversations') {
        return okJson({
          kind: 'conversations',
          total_matching: 2,
          conversations: [
            { conversation_id: 'conv_cedar_01', source: 'whatsapp', kind: 'group', title: 'Cedar Road Renovation', last_item_at: 1796600000000 },
            { conversation_id: 'conv_nadia_01', source: 'whatsapp', kind: 'dm', title: 'Nadia Okafor', last_item_at: 1796590000000 },
          ],
        });
      }
      if (kind === 'folders') {
        return okJson({
          kind: 'folders',
          total_matching: 3,
          folders: [
            { folder_id: 'fld_arch', source: 'x', name: 'Architecture' },
            { folder_id: 'fld_cedar', source: 'dropbox', name: 'Cedar Road' },
            { folder_id: 'fld_greenhouse', source: 'gdrive', name: 'Greenhouse Notes' },
          ],
        });
      }
      return okJson({
        kind: 'items',
        total_matching: 3,
        items: [
          {
            item_id: 'item_bm_101',
            source: 'x',
            media_kind: 'bookmark',
            title: 'Joinery notes for mortise benches',
            author: '@marcus_dev',
            folder: 'Architecture',
            saved_at: 1796680000000,
            secure: false,
            preview: 'A quick thread on timber joints and moisture movement.',
          },
          {
            item_id: 'item_wa_201',
            source: 'whatsapp',
            media_kind: 'audio',
            title: 'Voice note from Nadia Okafor',
            sender: 'Nadia Okafor',
            conversation_id: 'conv_nadia_01',
            authored_at: 1796670000000,
            secure: true,
          },
          {
            item_id: 'item_doc_301',
            source: 'dropbox',
            media_kind: 'document',
            title: 'Northstar Lease.pdf',
            folder: 'Cedar Road',
            authored_at: 1796600000000,
            secure: true,
          },
        ],
      });
    }

    case 'read': {
      if (args.send_to_owner === true) {
        return okJson({
          sent: true,
          chars: 842,
          parts: 1,
          secure: true,
        });
      }
      if (typeof args.conversation_id === 'string' && args.conversation_id.length > 0) {
        return okJson({
          conversation_id: args.conversation_id,
          messages: [
            { item_id: 'msg_001', ts: 1796600100000, sender: 'Nadia Okafor', is_from_me: false, text: 'Are we meeting on Tuesday?' },
            { item_id: 'msg_002', ts: 1796600200000, sender: 'You', is_from_me: true, text: 'Around six then.' },
            { item_id: 'msg_003', ts: 1796600300000, sender: 'Unsaved WhatsApp contact ·4821', is_from_me: false, text: 'Tile samples arrived.' },
          ],
        });
      }
      const requestedIds = Array.isArray(args.item_ids) ? args.item_ids.map(String) : ['item_doc_301'];
      const capped = requestedIds.slice(0, 3);
      return okJson({
        items: capped.map((id) => ({
          item_id: id,
          secure: true,
          verbatim: true,
          text: `Synthetic verbatim text for ${id}: Clause 4.2 states that either party may renew with sixty days written notice.`,
        })),
        ...(requestedIds.length > 3
          ? { limit_note: 'Returned 3 Secure items (turn limit); ask again or use answer for more.' }
          : {}),
      });
    }

    case 'search': {
      return okJson({
        query: typeof args.query === 'string' ? args.query : '',
        total_matching: 2,
        facets: {
          by_source: { gmail: 1, whatsapp: 1 },
          by_year: { '2026': 2 },
          by_person: { 'Tomasz Kowalski': 1, 'Nadia Okafor': 1 },
        },
        hits: [
          {
            item_id: 'item_mail_401',
            source: 'gmail',
            title: 'Re: Cedar Road permit schedule',
            sender: 'Tomasz Kowalski',
            authored_at: 1794000000000,
            secure: false,
            relation: 'mentions',
            snippet: 'Confirmed the structural engineer review is set for the second week.',
            canonical_url: 'https://mail.example/msg/401',
          },
          {
            item_id: 'item_doc_301',
            source: 'dropbox',
            title: 'Northstar Lease.pdf',
            authored_at: 1793000000000,
            secure: true,
            relation: 'possibly_about',
          },
        ],
      });
    }

    case 'answer': {
      return okJson({
        answer: 'Based on the Cedar Road Renovation thread and Tomasz Kowalski\'s email, the tile delivery and permit sign-off were set for Tuesday at 18:00 [item_mail_401].',
        citations: [
          { item_id: 'item_mail_401', start_char: 0, end_char: 68, canonical_url: 'https://mail.example/msg/401' },
        ],
        coverage: {
          searched_sources: ['whatsapp', 'gmail', 'dropbox', 'x'],
          pending_items: 0,
          parked_items: 0,
          unreadable_items: 0,
          stale_accounts: [],
        },
        model_used: 'stub-secure-model',
      });
    }

    case 'olympus_status':
      return cannedManage('status', args);
    case 'olympus_doctor':
      return cannedManage('doctor', args);
    case 'olympus_setup':
      return cannedManage('setup', args);
    case 'olympus_privacy':
      return cannedManage('privacy', args);
    case 'olympus_people':
      return cannedManage('people', args);
    case 'olympus_models':
      return cannedManage('models', args);
    case 'olympus_undo':
      return cannedManage('undo', args);
    case 'olympus_manage': {
      const action = typeof args.action === 'string' ? args.action : 'status';
      return cannedManage(action, args);
    }
    default:
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `unknown_tool:${toolName}` }) }],
        isError: true,
      };
  }
}

function cannedManage(action: string, args: Record<string, unknown>): McpToolCallResult {
  switch (action) {
    case 'status':
      return okJson({
        ok: true,
        action: 'status',
        sources: [
          { source: 'x', status: 'active', last_success_age_min: 12 },
          { source: 'whatsapp', status: 'active', last_success_age_min: 2 },
          { source: 'gmail', status: 'stale', last_success_age_min: 4320 },
          { source: 'dropbox', status: 'active', last_success_age_min: 5 },
        ],
        needs_you: [{ kind: 'reconnect', source: 'gmail' }],
        spending_today_usd: 0.04,
      });
    case 'doctor':
      return okJson({
        ok: true,
        action: 'doctor',
        findings: [
          { source: 'gmail', code: 'auth_error', next_step: 'Reconnect Gmail from Sources -> Gmail -> Reconnect.' },
        ],
      });
    case 'setup':
      return okJson({
        ok: true,
        action: 'setup',
        operation: args.operation ?? 'sync_now',
        source: args.source ?? null,
        dashboard_url: 'http://127.0.0.1:41200/open/stub-one-time-token',
      });
    case 'privacy':
      return okJson({
        ok: true,
        action: 'privacy',
        operation: args.operation ?? 'inspect_why',
        change_id: 'chg_stub_001',
        requires_owner_click: args.level === 'Private',
      });
    case 'people':
      return okJson({
        ok: true,
        action: 'people',
        operation: args.operation ?? 'merge',
        change_id: 'chg_stub_002',
      });
    case 'models':
      return okJson({
        ok: true,
        action: 'models',
        operation: args.operation ?? 'show',
        job: args.job ?? 'answer',
        test_passed: true,
        change_id: 'chg_stub_003',
      });
    case 'undo':
      return okJson({
        ok: true,
        action: 'undo',
        reverted_change_id: typeof args.change_id === 'string' ? args.change_id : 'chg_stub_001',
      });
    default:
      return okJson({ ok: false, error: `unknown_action:${action}` });
  }
}
