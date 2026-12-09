/**
 * Replayable connector fixtures for X bookmarks (olympus-v1/src/workers/x-bookmarks/api.ts:118-328
 * + X API v2 note_tweet/referenced_tweets/includes/entities.urls), WhatsApp (tagged
 * olympus-v1/tools/whatsapp-bridge/main.go:178-218 + v2 R42 + spoken voice notes), and email.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_CFG, isoOffset, makeSpeechWav, type SpeechAudio } from './formats.ts';
import { expandFacts } from './plant.ts';
import {
  GROUPS,
  PEOPLE,
  PLANTED_FACTS,
  X_FOLDERS,
  type XBookmarkSummary,
  type XLongPostFixture,
} from './world.ts';

const writeJson = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v, null, 2) + '\n');

type WaEventRow = {
  id: string;
  chat: string;
  sender: number;
  useLid: boolean;
  sname?: string;
  fromMe: boolean;
  min: number;
  text: string;
  audio?: 'en' | 'pt' | 'self';
  reaction?: string;
  extra?: Record<string, unknown>;
};

const urlEnt = (
  url: string,
  shortUrl: string,
  span?: { start: number; end: number },
  title?: string,
) => ({
  ...(span ?? {}),
  url: shortUrl,
  expanded_url: url,
  unwound_url: url,
  display_url: url.replace(/^https?:\/\//, ''),
  ...(title ? { title } : {}),
});

function xTweetObj(p: XLongPostFixture, shortUrl: string, mediaKeys?: string[]) {
  const au = PEOPLE[p.authorIdx]!;
  const start = Math.max(0, p.fullText.indexOf(p.url));
  const ent = urlEnt(p.url, shortUrl, { start, end: start + p.url.length }, p.urlTitle);
  return {
    id: p.id,
    text: p.shortText,
    author_id: `xu-${au.id}`,
    created_at: isoOffset(p.createdMin),
    lang: 'en',
    note_tweet: { text: p.fullText, entities: { urls: [ent] } },
    entities: { urls: [ent] },
    ...(p.quotedId ? { referenced_tweets: [{ type: 'quoted', id: p.quotedId }] } : {}),
    ...(mediaKeys ? { attachments: { media_keys: mediaKeys } } : {}),
  };
}

export function writeConnectorFixtures(
  outDir: string,
  xSummary: XBookmarkSummary,
  speechProgram: string,
  workDir: string,
): void {
  const dir = join(outDir, 'connectors');
  const waMedia = join(dir, 'whatsapp-media');
  mkdirSync(waMedia, { recursive: true });
  const [, jose, zoe, lukasz, ana, mayaC, mayaP] = PEOPLE;
  const { fresh, recent, mayaChen, mayaPatel } = xSummary.apiSamples;
  const { richQuery, rateLimitBody, media, notFoundError } = FIXTURE_CFG.staticDocs.xApi;
  const xUser = (p: (typeof PEOPLE)[number]) => ({
    id: `xu-${p.id}`,
    name: p.name,
    username: p.xHandle,
  });
  const sh = FIXTURE_CFG.shortUrlBase;
  const okH = (rem: number) => ({
    'x-rate-limit-limit': '180',
    'x-rate-limit-remaining': String(rem),
  });
  const ex = (
    path: string,
    query: Record<string, string> | undefined,
    status: number,
    headers: Record<string, string>,
    body: unknown,
    attempt?: number,
  ) => ({
    request: { method: 'GET', path, ...(query ? { query } : {}), ...(attempt ? { attempt } : {}) },
    response: { status, headers, body },
  });
  const resetTs = String(Math.floor(Date.parse(isoOffset(15)) / 1000)); // number-ok: sec epoch
  const bm = '/2/users/u-owner-1/bookmarks';
  const fd = `${bm}/folders`;
  const bmP2 = { max_results: '2', pagination_token: 'bm-p2', ...richQuery };
  const ok = 200; // number-ok: HTTP 200
  writeJson(join(dir, 'x-bookmarks.json'), {
    source_shape_ref: 'olympus-v1/src/workers/x-bookmarks/api.ts:118-328',
    user_id: 'u-owner-1',
    exchanges: [
      ex(fd, { max_results: '2' }, ok, okH(179), {
        data: X_FOLDERS.slice(0, 2), // number-ok: RL
        meta: { result_count: 2, next_token: 'fold-p2' },
      }),
      ex(fd, { max_results: '2', pagination_token: 'fold-p2' }, ok, okH(178), {
        data: X_FOLDERS.slice(2), // number-ok: RL
        meta: { result_count: 1 },
      }),
      ex(bm, { max_results: '2', ...richQuery }, ok, okH(177), {
        data: [xTweetObj(fresh, `${sh}/synth01`, ['3_910001']), xTweetObj(recent, `${sh}/synth02`)], // number-ok: RL
        includes: {
          users: [xUser(jose!), xUser(zoe!), xUser(lukasz!)],
          tweets: [
            {
              id: recent.quotedId,
              text: recent.quotedText,
              author_id: `xu-${lukasz!.id}`,
              created_at: isoOffset(-90), // number-ok: offset
              entities: { urls: [urlEnt(PLANTED_FACTS.xRecentQuoteUrl, `${sh}/synth02q`)] },
            },
          ],
          media: [media],
        },
        meta: { result_count: 2, next_token: 'bm-p2' },
      }),
      ex(bm, bmP2, 429, { ...okH(0), 'x-rate-limit-reset': resetTs }, rateLimitBody, 1), // number-ok: HTTP 429
      ex(
        bm,
        bmP2,
        ok,
        okH(179), // number-ok: RL
        {
          data: [xTweetObj(mayaChen, `${sh}/synth03`), xTweetObj(mayaPatel, `${sh}/synth04`)],
          includes: {
            users: [xUser(mayaC!), xUser(mayaP!), xUser(jose!)],
            tweets: [
              {
                id: mayaChen.quotedId,
                text: mayaChen.quotedText,
                author_id: `xu-${jose!.id}`,
                created_at: isoOffset(-110), // number-ok: offset
              },
            ],
          },
          meta: { result_count: 2 },
        },
        2,
      ),
      ex(
        `${fd}/${X_FOLDERS[0]!.id}`,
        undefined,
        ok,
        {},
        {
          data: [{ id: recent.id }, { id: mayaChen.id }],
          meta: { result_count: 2 },
        },
      ),
      ex(
        '/2/tweets',
        { ids: `${fresh.id},700000000000000000`, ...richQuery },
        ok,
        {},
        {
          data: [xTweetObj(fresh, `${sh}/synth01`)],
          includes: { users: [xUser(jose!)] },
          errors: [notFoundError],
        },
      ),
    ],
  });

  const audioSpecs = [
    ['en', 'wa-vn-en-01.wav', 'en', PLANTED_FACTS.voiceTranscript],
    ['pt', 'wa-vn-pt-long.wav', 'pt', PLANTED_FACTS.ptVoiceTranscript],
    ['self', 'wa-vn-self-01.wav', 'en', PLANTED_FACTS.selfVoiceTranscript],
  ] as const;
  const audioMap = {} as Record<'en' | 'pt' | 'self', { file: string; wav: SpeechAudio }>;
  const transcripts: Record<string, unknown> = {};
  for (const [key, file, lang, t] of audioSpecs) {
    const wav = makeSpeechWav(t, lang, speechProgram, workDir);
    audioMap[key] = { file, wav };
    writeFileSync(join(waMedia, file), wav.bytes);
    transcripts[`whatsapp-media/${file}`] = {
      lang,
      duration_seconds: wav.durationSec,
      speech_engine: wav.engine,
      transcript: t,
    };
  }
  writeJson(join(dir, 'whatsapp-transcripts.json'), transcripts);

  const chatMap: Record<string, [string, string]> = {
    zoe: [zoe!.waJid!, zoe!.name],
    ana: [ana!.waJid!, ana!.name],
    lukasz: [lukasz!.waJid!, lukasz!.name],
    studio: [GROUPS.studioJid, GROUPS.studioName],
    pt: [GROUPS.ptJid, GROUPS.ptName],
    guild: [GROUPS.guildJid, GROUPS.guildName],
  };
  const events = (FIXTURE_CFG.waEvents as WaEventRow[]).map((ev) => {
    const [chat_jid, chat_name] = chatMap[ev.chat]!;
    const s = PEOPLE[ev.sender]!;
    const ts = isoOffset(ev.min);
    const a = ev.audio ? audioMap[ev.audio] : null;
    const base: Record<string, unknown> = {
      id: ev.id,
      chat_jid,
      chat_name,
      sender_jid: ev.useLid ? s.waLid : s.waJid,
      sender_name: ev.sname !== undefined ? ev.sname : s.name,
      ...(ev.fromMe || ev.sname === '' ? {} : { sender_contact_name: s.name }),
      from_me: ev.fromMe,
      timestamp: ts,
      text: expandFacts(ev.text),
      ...(a
        ? {
            media_type: 'audio',
            media_path: `whatsapp-media/${a.file}`,
            media_mime: 'audio/wav',
            media_duration_seconds: a.wav.durationSec,
            download_status: 'downloaded',
          }
        : {}),
      ...(ev.reaction
        ? {
            media_type: 'reaction',
            reaction_target_id: ev.reaction,
            reaction_target_chat_jid: chat_jid,
            reaction_key: '👍',
            reaction_removed: false,
            reaction_sender_timestamp_ms: Date.parse(ts),
          }
        : {}),
    };
    if (ev.extra) {
      for (const [k, val] of Object.entries(ev.extra)) {
        base[k] = typeof val === 'string' ? expandFacts(val) : val;
      }
    }
    return base;
  });
  writeFileSync(
    join(dir, 'whatsapp-stream.jsonl'),
    events.map((e) => JSON.stringify(e)).join('\n') + '\n',
  );
  writeJson(join(dir, 'email-attachments.json'), {
    source_shape_ref:
      'olympus-v1/src/workers/google-connectors/gmail-mail-record.ts + v2 Amendment 4',
    items: FIXTURE_CFG.emailAttachments,
  });
}
