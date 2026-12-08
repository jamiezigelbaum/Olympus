/**
 * Replayable connector fixtures for X bookmarks (olympus-v1/src/workers/x-bookmarks/api.ts:118-328
 * + X API v2 note_tweet, referenced_tweets, includes.tweets, entities.urls) and WhatsApp
 * (olympus-v1/tools/whatsapp-bridge/main.go:178-218 + R42 reply/edit/forward/quote + spoken voice notes).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_CFG, isoOffset, makeSpeechWav } from './formats.ts';
import { GROUPS, PEOPLE, PLANTED_FACTS, X_FOLDERS, type XBookmarkSummary, type XLongPostFixture } from './world.ts';

function xTweetObj(p: XLongPostFixture, shortUrl: string, mediaKeys?: string[]) {
  const au = PEOPLE[p.authorIdx]!; const uStart = Math.max(0, p.fullText.indexOf(p.url));
  const urlEnt = { start: uStart, end: uStart + p.url.length, url: shortUrl, expanded_url: p.url, unwound_url: p.url, display_url: p.url.replace(/^https?:\/\//, '').slice(0, 36), title: p.urlTitle }; // number-ok: display preview
  return { id: p.id, text: p.shortText, author_id: `xu-${au.id}`, created_at: isoOffset(p.createdMin), lang: 'en', note_tweet: { text: p.fullText, entities: { urls: [urlEnt] } }, entities: { urls: [urlEnt] }, ...(p.quotedId ? { referenced_tweets: [{ type: 'quoted', id: p.quotedId }] } : {}), ...(mediaKeys ? { attachments: { media_keys: mediaKeys } } : {}) };
}

export function writeConnectorFixtures(outDir: string, xSummary: XBookmarkSummary): void {
  const dir = join(outDir, 'connectors'); const waMedia = join(dir, 'whatsapp-media');
  mkdirSync(waMedia, { recursive: true });
  const [owner, jose, zoe, lukasz, ana, mayaC, mayaP, unsaved] = PEOPLE;
  const { fresh, recent, mayaChen, mayaPatel } = xSummary.apiSamples;
  const richQuery = { 'tweet.fields': 'id,text,author_id,created_at,lang,attachments,entities,note_tweet,referenced_tweets,conversation_id', expansions: 'author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id', 'user.fields': 'id,name,username', 'media.fields': 'media_key,type,url,alt_text' };
  const xUser = (p: typeof PEOPLE[number]) => ({ id: `xu-${p.id}`, name: p.name, username: p.xHandle });
  const sh = FIXTURE_CFG.shortUrlBase;
  const xFixture = {
    source_shape_ref: 'olympus-v1/src/workers/x-bookmarks/api.ts:118-328', user_id: 'u-owner-1',
    exchanges: [
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks/folders', query: { max_results: '2' } }, response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '179' }, body: { data: X_FOLDERS.slice(0, 2), meta: { result_count: 2, next_token: 'fold-p2' } } } }, // number-ok: HTTP 200
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks/folders', query: { max_results: '2', pagination_token: 'fold-p2' } }, response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '178' }, body: { data: X_FOLDERS.slice(2), meta: { result_count: 1 } } } }, // number-ok: HTTP 200
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2', ...richQuery } }, response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '177' }, body: { data: [xTweetObj(fresh, `${sh}/synth01`, ['3_910001']), xTweetObj(recent, `${sh}/synth02`)], includes: { users: [xUser(jose!), xUser(zoe!), xUser(lukasz!)], tweets: [{ id: recent.quotedId, text: recent.quotedText, author_id: `xu-${lukasz!.id}`, created_at: isoOffset(-90), entities: { urls: [{ url: `${sh}/synth02q`, expanded_url: PLANTED_FACTS.xRecentQuoteUrl, unwound_url: PLANTED_FACTS.xRecentQuoteUrl, display_url: 'code.synthetic.example/meridian-open/...' }] } }], media: [{ media_key: '3_910001', type: 'photo', url: `${FIXTURE_CFG.mediaBaseUrl}/spruce.jpg`, alt_text: 'Spruce soundboard resonance plot' }] }, meta: { result_count: 2, next_token: 'bm-p2' } } } }, // number-ok: HTTP 200
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2', pagination_token: 'bm-p2', ...richQuery }, attempt: 1 }, response: { status: 429, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': String(Math.floor(Date.parse(isoOffset(15)) / 1000)) }, body: { title: 'Too Many Requests', type: 'about:blank', status: 429 } } }, // number-ok: HTTP 429
      { request: { method: 'GET', path: '/2/users/u-owner-1/bookmarks', query: { max_results: '2', pagination_token: 'bm-p2', ...richQuery }, attempt: 2 }, response: { status: 200, headers: { 'x-rate-limit-limit': '180', 'x-rate-limit-remaining': '179' }, body: { data: [xTweetObj(mayaChen, `${sh}/synth03`), xTweetObj(mayaPatel, `${sh}/synth04`)], includes: { users: [xUser(mayaC!), xUser(mayaP!), xUser(jose!)], tweets: [{ id: mayaChen.quotedId, text: mayaChen.quotedText, author_id: `xu-${jose!.id}`, created_at: isoOffset(-110) }] }, meta: { result_count: 2 } } } }, // number-ok: HTTP 200
      { request: { method: 'GET', path: `/2/users/u-owner-1/bookmarks/folders/${X_FOLDERS[0]!.id}` }, response: { status: 200, headers: {}, body: { data: [{ id: recent.id }, { id: mayaChen.id }], meta: { result_count: 2 } } } }, // number-ok: HTTP 200
      { request: { method: 'GET', path: '/2/tweets', query: { ids: `${fresh.id},700000000000000000`, ...richQuery } }, response: { status: 200, headers: {}, body: { data: [xTweetObj(fresh, `${sh}/synth01`)], includes: { users: [xUser(jose!)] }, errors: [{ resource_id: '700000000000000000', parameter: 'ids', title: 'Not Found Error', type: `${FIXTURE_CFG.problemBaseUrl}/resource-not-found` }] } } }, // number-ok: HTTP 200
    ],
  };
  writeFileSync(join(dir, 'x-bookmarks.json'), JSON.stringify(xFixture, null, 2) + '\n');
  const vnEn = makeSpeechWav(PLANTED_FACTS.voiceTranscript, 'en'); const vnPt = makeSpeechWav(PLANTED_FACTS.ptVoiceTranscript, 'pt'); const vnSelf = makeSpeechWav(PLANTED_FACTS.selfVoiceTranscript, 'en');
  writeFileSync(join(waMedia, 'wa-vn-en-01.wav'), vnEn.bytes); writeFileSync(join(waMedia, 'wa-vn-pt-long.wav'), vnPt.bytes); writeFileSync(join(waMedia, 'wa-vn-self-01.wav'), vnSelf.bytes);
  writeFileSync(join(dir, 'whatsapp-transcripts.json'), JSON.stringify({ 'whatsapp-media/wa-vn-en-01.wav': { lang: 'en', duration_seconds: vnEn.durationSec, speech_engine: vnEn.engine, transcript: PLANTED_FACTS.voiceTranscript }, 'whatsapp-media/wa-vn-pt-long.wav': { lang: 'pt', duration_seconds: vnPt.durationSec, speech_engine: vnPt.engine, transcript: PLANTED_FACTS.ptVoiceTranscript }, 'whatsapp-media/wa-vn-self-01.wav': { lang: 'en', duration_seconds: vnSelf.durationSec, speech_engine: vnSelf.engine, transcript: PLANTED_FACTS.selfVoiceTranscript } }, null, 2) + '\n');
  const dm = zoe!.waJid!;
  const events = [
    { id: 'wa-ev-1', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waJid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-96), text: 'Checking in on the Lisbon shipment date.' }, // number-ok: offset
    { id: 'wa-ev-2', chat_jid: dm, chat_name: zoe!.name, sender_jid: owner!.waJid, sender_name: owner!.name, from_me: true, timestamp: isoOffset(-95), text: `Let us ${PLANTED_FACTS.dmQuotePhrase} so the glaze cures properly.`, reply_to_id: 'wa-ev-1', quoted_author: zoe!.name, quoted_text: 'Checking in on the Lisbon shipment date.' }, // number-ok: offset
    { id: 'wa-ev-3', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-92), text: 'Updated: Thursday at 14:30 works best.', message_kind: 'edit', edited_target_id: 'wa-ev-1' }, // number-ok: offset
    { id: 'wa-ev-4', chat_jid: dm, chat_name: zoe!.name, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-40), text: '', media_type: 'audio', media_path: 'whatsapp-media/wa-vn-en-01.wav', media_mime: 'audio/wav', media_duration_seconds: vnEn.durationSec, download_status: 'downloaded' }, // number-ok: offset
    { id: 'wa-ev-4b', chat_jid: ana!.waJid, chat_name: ana!.name, sender_jid: ana!.waJid, sender_name: ana!.name, sender_contact_name: ana!.name, from_me: false, timestamp: isoOffset(-12), text: '', media_type: 'audio', media_path: 'whatsapp-media/wa-vn-pt-long.wav', media_mime: 'audio/wav', media_duration_seconds: vnPt.durationSec, download_status: 'downloaded' }, // number-ok: offset
    { id: 'wa-ev-4c', chat_jid: ana!.waJid, chat_name: ana!.name, sender_jid: owner!.waJid, sender_name: owner!.name, from_me: true, timestamp: isoOffset(-6), text: '', media_type: 'audio', media_path: 'whatsapp-media/wa-vn-self-01.wav', media_mime: 'audio/wav', media_duration_seconds: vnSelf.durationSec, download_status: 'downloaded' }, // number-ok: offset
    { id: 'wa-ev-5', chat_jid: GROUPS.studioJid, chat_name: GROUPS.studioName, sender_jid: lukasz!.waJid, sender_name: lukasz!.name, sender_contact_name: lukasz!.name, from_me: false, timestamp: isoOffset(-70), text: `We should ${PLANTED_FACTS.groupQuotePhrase} for durability.` }, // number-ok: offset
    { id: 'wa-ev-6', chat_jid: GROUPS.studioJid, chat_name: GROUPS.studioName, sender_jid: zoe!.waLid, sender_name: 'Zoe L.', sender_contact_name: zoe!.name, from_me: false, timestamp: isoOffset(-69), text: '', media_type: 'reaction', reaction_target_id: 'wa-ev-5', reaction_target_chat_jid: GROUPS.studioJid, reaction_key: '👍', reaction_removed: false, reaction_sender_timestamp_ms: Date.parse(isoOffset(-69)) }, // number-ok: offset
    { id: 'wa-ev-7', chat_jid: GROUPS.studioJid, chat_name: GROUPS.studioName, sender_jid: jose!.waJid, sender_name: jose!.name, sender_contact_name: jose!.name, from_me: false, timestamp: isoOffset(-60), text: 'Courier confirmed pallet delivery before noon.', forwarded_from: `${PLANTED_FACTS.carrierName} Dispatch` }, // number-ok: offset
    { id: 'wa-ev-8', chat_jid: GROUPS.studioJid, chat_name: GROUPS.studioName, sender_jid: unsaved!.waLid, sender_name: '', from_me: false, timestamp: isoOffset(-50), text: 'Dropped the courier parcel at the side entrance gate.' }, // number-ok: offset
    { id: 'wa-ev-9', chat_jid: GROUPS.ptJid, chat_name: GROUPS.ptName, sender_jid: jose!.waJid, sender_name: jose!.name, sender_contact_name: jose!.name, from_me: false, timestamp: isoOffset(-4100), text: String(FIXTURE_CFG.ptRecentMsgs[0]![2]) }, // number-ok: offset
    { id: 'wa-ev-10', chat_jid: lukasz!.waJid, chat_name: lukasz!.name, sender_jid: lukasz!.waJid, sender_name: lukasz!.name, sender_contact_name: lukasz!.name, from_me: false, timestamp: isoOffset(-4320), text: `Hi Nadia, let us do the acoustic baffle fitting at the north warehouse on Friday at ${PLANTED_FACTS.arrangementEarlyTime}.` }, // number-ok: offset
    { id: 'wa-ev-11', chat_jid: GROUPS.guildJid, chat_name: GROUPS.guildName, sender_jid: jose!.waJid, sender_name: jose!.name, sender_contact_name: jose!.name, from_me: false, timestamp: isoOffset(-200000), text: `Biochar kiln insulation bricks trial #9. Study: ${PLANTED_FACTS.guildFocalUrl}` }, // number-ok: offset
  ];
  writeFileSync(join(dir, 'whatsapp-stream.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}
