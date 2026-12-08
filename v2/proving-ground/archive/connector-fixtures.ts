/**
 * Writes replayable connector fixtures for X bookmarks and WhatsApp:
 * - X API v2 pages, folders, paging, deleted post, and 429 shape from
 *   olympus-v1/src/workers/x-bookmarks/api.ts (lines 118-328).
 * - WhatsApp bridge JSONL stream matching spoolRecord from
 *   olympus-v1/tools/whatsapp-bridge/main.go (lines 178-218) + R42 fields.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isoOffset, makeWav } from './formats.ts';
import { PEOPLE, PLANTED_FACTS, STUDIO_GROUP_JID, STUDIO_GROUP_NAME, X_FOLDERS } from './world.ts';

export function writeConnectorFixtures(outDir: string): void {
  const dir = join(outDir, 'connectors');
  const waMedia = join(dir, 'whatsapp-media');
  mkdirSync(waMedia, { recursive: true });
  const [owner, jose, zoe, lukasz, , , , unsaved] = PEOPLE;

  // Source: olympus-v1/src/workers/x-bookmarks/api.ts:118-328
  const xFixture = {
    source_shape_ref: 'olympus-v1/src/workers/x-bookmarks/api.ts:118-328',
    user_id: 'u-owner-1',
    exchanges: [
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks/folders', query: { max_results: '2' } }, response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '179' }, body: { data: X_FOLDERS.slice(0, 2), meta: { result_count: 2, next_token: 'fold-p2' } } } },
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks/folders', query: { max_results: '2', pagination_token: 'fold-p2' } }, response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '178' }, body: { data: X_FOLDERS.slice(2), meta: { result_count: 1 } } } },
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2' } }, response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '177' }, body: { data: [{ id: '900000000000000100', text: 'Freshly saved post on kiln insulation ceramics.', author_id: 'xu-zoe', created_at: isoOffset(-30), lang: 'en', attachments: { media_keys: ['3_900100'] } }, { id: '900000000000000104', text: 'Deep dive on timber joinery without metal fasteners using mortise wedges and oak dowels.', author_id: 'xu-lukasz', created_at: isoOffset(-520), lang: 'en' }], includes: { users: [{ id: 'xu-zoe', name: zoe!.name, username: zoe!.xHandle }, { id: 'xu-lukasz', name: lukasz!.name, username: lukasz!.xHandle }], media: [{ media_key: '3_900100', type: 'photo', url: 'https://pbs.example/media/kiln.jpg', alt_text: 'Kiln brick layout' }] }, meta: { result_count: 2, next_token: 'bm-p2' } } } },
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2', pagination_token: 'bm-p2' }, attempt: 1 }, response: { status: 429, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': String(Math.floor(Date.parse(isoOffset(15)) / 1000)) }, body: { title: 'Too Many Requests', type: 'about:blank', status: 429 } } },
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2', pagination_token: 'bm-p2' }, attempt: 2 }, response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '179' }, body: { data: [{ id: '900000000000000102', text: 'Woodworking hand plane sharpening jig dimensions.', author_id: 'xu-jose', created_at: isoOffset(-600), lang: 'en' }], includes: { users: [{ id: 'xu-jose', name: jose!.name, username: jose!.xHandle }] }, meta: { result_count: 1 } } } },
      { request: { method: 'GET', path: `/2/users/u-owner-1/bookmarks/folders/${X_FOLDERS[0].id}` }, response: { status: 200, headers: {}, body: { data: [{ id: '900000000000000100' }, { id: '900000000000000104' }], meta: { result_count: 2 } } } },
      { request: { method: 'GET', path: '/2/tweets', query: { ids: '900000000000000100,700000000000000000' } }, response: { status: 200, headers: {}, body: { data: [{ id: '900000000000000100', text: 'Freshly saved post on kiln insulation ceramics.', author_id: 'xu-zoe', created_at: isoOffset(-30) }], includes: { users: [{ id: 'xu-zoe', name: zoe!.name, username: zoe!.xHandle }] }, errors: [{ resource_id: '700000000000000000', parameter: 'ids', title: 'Not Found Error', type: 'https://api.x.com/2/problems/resource-not-found' }] } } },
    ],
  };
  writeFileSync(join(dir, 'x-bookmarks.json'), JSON.stringify(xFixture, null, 2) + '\n');

  writeFileSync(join(waMedia, 'wa-vn-01.wav'), makeWav(8000, 440));
  writeFileSync(join(dir, 'whatsapp-transcripts.json'), JSON.stringify({ 'whatsapp-media/wa-vn-01.wav': PLANTED_FACTS.voiceTranscript }, null, 2) + '\n');

  // Source: olympus-v1/tools/whatsapp-bridge/main.go:178-218 (spoolRecord) + R42 reply/edit/forward/quote
  const dm = zoe!.waJid!;
  const events = [
    { id: 'wa-ev-1', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waJid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-96), text: 'Checking in on the Lisbon shipment date.' },
    { id: 'wa-ev-2', chat_jid: dm, chat_name: zoe!.name, sender_jid: owner!.waJid, sender_name: owner!.name, from_me: true, timestamp: isoOffset(-95), text: `Let us ${PLANTED_FACTS.dmQuotePhrase} so the glaze cures properly.`, reply_to_id: 'wa-ev-1', quoted_author: zoe!.name, quoted_text: 'Checking in on the Lisbon shipment date.' },
    { id: 'wa-ev-3', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-92), text: 'Updated: Thursday at 14:30 works best.', message_kind: 'edit', edited_target_id: 'wa-ev-1' },
    { id: 'wa-ev-4', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-40), text: '', media_type: 'audio', media_path: 'whatsapp-media/wa-vn-01.wav', media_mime: 'audio/wav', media_duration_seconds: 1, download_status: 'downloaded' },
    { id: 'wa-ev-5', chat_jid: STUDIO_GROUP_JID, chat_name: STUDIO_GROUP_NAME, sender_jid: lukasz!.waJid, sender_name: lukasz!.name, sender_contact_name: lukasz!.name, from_me: false, timestamp: isoOffset(-70), text: `We should ${PLANTED_FACTS.groupQuotePhrase} for durability.` },
    { id: 'wa-ev-6', chat_jid: STUDIO_GROUP_JID, chat_name: STUDIO_GROUP_NAME, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-69), text: '', media_type: 'reaction', reaction_target_id: 'wa-ev-5', reaction_target_chat_jid: STUDIO_GROUP_JID, reaction_key: '👍', reaction_removed: false, reaction_sender_timestamp_ms: Date.parse(isoOffset(-69)) },
    { id: 'wa-ev-7', chat_jid: STUDIO_GROUP_JID, chat_name: STUDIO_GROUP_NAME, sender_jid: jose!.waJid, sender_name: jose!.name, sender_contact_name: jose!.name, from_me: false, timestamp: isoOffset(-60), text: 'Courier confirmed pallet delivery before noon.', forwarded_from: 'NorthSea Logistics Dispatch' },
    { id: 'wa-ev-8', chat_jid: STUDIO_GROUP_JID, chat_name: STUDIO_GROUP_NAME, sender_jid: unsaved!.waLid, sender_name: '', from_me: false, timestamp: isoOffset(-50), text: 'Dropped the courier parcel at the side entrance gate.' },
  ];
  writeFileSync(join(dir, 'whatsapp-stream.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}
