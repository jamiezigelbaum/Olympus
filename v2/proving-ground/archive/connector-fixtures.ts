/**
 * Replayable connector fixtures for X bookmarks (olympus-v1/src/workers/x-bookmarks/api.ts:118-328
 * + X API v2 note_tweet/referenced_tweets/includes/entities.urls), WhatsApp (tagged
 * olympus-v1/tools/whatsapp-bridge/main.go:178-218 + v2 R42 + spoken voice notes), and email.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_CFG, isoOffset, makeSpeechWav } from './formats.ts';
import {
  GROUPS,
  PEOPLE,
  PLANTED_FACTS,
  X_FOLDERS,
  type XBookmarkSummary,
  type XLongPostFixture,
} from './world.ts';

const expandFacts = (s: string): string =>
  s.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k: string) =>
    String((PLANTED_FACTS as Record<string, string>)[k] ?? ''),
  );

function xTweetObj(p: XLongPostFixture, shortUrl: string, mediaKeys?: string[]) {
  const au = PEOPLE[p.authorIdx]!;
  const uStart = Math.max(0, p.fullText.indexOf(p.url));
  const urlEnt = {
    start: uStart,
    end: uStart + p.url.length,
    url: shortUrl,
    expanded_url: p.url,
    unwound_url: p.url,
    display_url: p.url.replace(/^https?:\/\//, ''),
    title: p.urlTitle,
  };
  return {
    id: p.id,
    text: p.shortText,
    author_id: `xu-${au.id}`,
    created_at: isoOffset(p.createdMin),
    lang: 'en',
    note_tweet: { text: p.fullText, entities: { urls: [urlEnt] } },
    entities: { urls: [urlEnt] },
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
  const richQuery = {
    'tweet.fields':
      'id,text,author_id,created_at,lang,attachments,entities,note_tweet,' +
      'referenced_tweets,conversation_id',
    expansions:
      'author_id,attachments.media_keys,referenced_tweets.id,referenced_tweets.id.author_id',
    'user.fields': 'id,name,username',
    'media.fields': 'media_key,type,url,alt_text',
  };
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
  const quoteUrl = PLANTED_FACTS.xRecentQuoteUrl;
  const xFixture = {
    source_shape_ref: 'olympus-v1/src/workers/x-bookmarks/api.ts:118-328',
    user_id: 'u-owner-1',
    exchanges: [
      ex(fd, { max_results: '2' }, 200, okH(179), {
        // number-ok: HTTP/RL
        data: X_FOLDERS.slice(0, 2),
        meta: { result_count: 2, next_token: 'fold-p2' },
      }),
      ex(fd, { max_results: '2', pagination_token: 'fold-p2' }, 200, okH(178), {
        // number-ok: HTTP
        data: X_FOLDERS.slice(2),
        meta: { result_count: 1 },
      }),
      ex(bm, { max_results: '2', ...richQuery }, 200, okH(177), {
        // number-ok: HTTP/RL
        data: [xTweetObj(fresh, `${sh}/synth01`, ['3_910001']), xTweetObj(recent, `${sh}/synth02`)],
        includes: {
          users: [xUser(jose!), xUser(zoe!), xUser(lukasz!)],
          tweets: [
            {
              id: recent.quotedId,
              text: recent.quotedText,
              author_id: `xu-${lukasz!.id}`,
              created_at: isoOffset(-90), // number-ok: offset
              entities: {
                urls: [
                  {
                    url: `${sh}/synth02q`,
                    expanded_url: quoteUrl,
                    unwound_url: quoteUrl,
                    display_url: quoteUrl.replace(/^https?:\/\//, ''),
                  },
                ],
              },
            },
          ],
          media: [
            {
              media_key: '3_910001',
              type: 'photo',
              url: `${FIXTURE_CFG.mediaBaseUrl}/spruce.jpg`,
              alt_text: 'Spruce soundboard resonance plot',
            },
          ],
        },
        meta: { result_count: 2, next_token: 'bm-p2' },
      }),
      ex(
        bm,
        { max_results: '2', pagination_token: 'bm-p2', ...richQuery },
        429, // number-ok: HTTP 429
        { ...okH(0), 'x-rate-limit-reset': resetTs },
        { title: 'Too Many Requests', type: 'about:blank', status: 429 }, // number-ok: HTTP 429
        1,
      ),
      ex(
        bm,
        { max_results: '2', pagination_token: 'bm-p2', ...richQuery },
        200, // number-ok: HTTP 200
        okH(179), // number-ok: rate limit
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
        200,
        {},
        {
          // number-ok: HTTP 200
          data: [{ id: recent.id }, { id: mayaChen.id }],
          meta: { result_count: 2 },
        },
      ),
      ex(
        '/2/tweets',
        { ids: `${fresh.id},700000000000000000`, ...richQuery },
        200, // number-ok: HTTP 200
        {},
        {
          data: [xTweetObj(fresh, `${sh}/synth01`)],
          includes: { users: [xUser(jose!)] },
          errors: [
            {
              resource_id: '700000000000000000',
              parameter: 'ids',
              title: 'Not Found Error',
              type: `${FIXTURE_CFG.problemBaseUrl}/resource-not-found`,
            },
          ],
        },
      ),
    ],
  };
  writeFileSync(join(dir, 'x-bookmarks.json'), JSON.stringify(xFixture, null, 2) + '\n');

  const audioMap = {
    en: {
      file: 'wa-vn-en-01.wav',
      lang: 'en' as const,
      t: PLANTED_FACTS.voiceTranscript,
      wav: makeSpeechWav(PLANTED_FACTS.voiceTranscript, 'en', speechProgram, workDir),
    },
    pt: {
      file: 'wa-vn-pt-long.wav',
      lang: 'pt' as const,
      t: PLANTED_FACTS.ptVoiceTranscript,
      wav: makeSpeechWav(PLANTED_FACTS.ptVoiceTranscript, 'pt', speechProgram, workDir),
    },
    self: {
      file: 'wa-vn-self-01.wav',
      lang: 'en' as const,
      t: PLANTED_FACTS.selfVoiceTranscript,
      wav: makeSpeechWav(PLANTED_FACTS.selfVoiceTranscript, 'en', speechProgram, workDir),
    },
  };
  const transcripts: Record<string, unknown> = {};
  for (const v of Object.values(audioMap)) {
    writeFileSync(join(waMedia, v.file), v.wav.bytes);
    transcripts[`whatsapp-media/${v.file}`] = {
      lang: v.lang,
      duration_seconds: v.wav.durationSec,
      speech_engine: v.wav.engine,
      transcript: v.t,
    };
  }
  writeFileSync(
    join(dir, 'whatsapp-transcripts.json'),
    JSON.stringify(transcripts, null, 2) + '\n',
  );

  const chatMap: Record<string, [string, string]> = {
    zoe: [zoe!.waJid!, zoe!.name],
    ana: [ana!.waJid!, ana!.name],
    lukasz: [lukasz!.waJid!, lukasz!.name],
    studio: [GROUPS.studioJid, GROUPS.studioName],
    pt: [GROUPS.ptJid, GROUPS.ptName],
    guild: [GROUPS.guildJid, GROUPS.guildName],
  };
  const events = FIXTURE_CFG.waEvents.map((ev) => {
    const [chat_jid, chat_name] = chatMap[ev.chat]!;
    const s = PEOPLE[ev.sender]!;
    const ts = isoOffset(ev.min);
    const base: Record<string, unknown> = {
      id: ev.id,
      chat_jid,
      chat_name,
      sender_jid: ev.useLid ? s.waLid : s.waJid,
      sender_name: 'sname' in ev && ev.sname !== undefined ? ev.sname : s.name,
      ...(ev.fromMe || ev.sname === '' ? {} : { sender_contact_name: s.name }),
      from_me: ev.fromMe,
      timestamp: ts,
      text: expandFacts(ev.text),
    };
    if ('audio' in ev && ev.audio) {
      const a = audioMap[ev.audio as keyof typeof audioMap];
      Object.assign(base, {
        media_type: 'audio',
        media_path: `whatsapp-media/${a.file}`,
        media_mime: 'audio/wav',
        media_duration_seconds: a.wav.durationSec,
        download_status: 'downloaded',
      });
    }
    if ('reaction' in ev && ev.reaction) {
      Object.assign(base, {
        media_type: 'reaction',
        reaction_target_id: ev.reaction,
        reaction_target_chat_jid: chat_jid,
        reaction_key: '👍',
        reaction_removed: false,
        reaction_sender_timestamp_ms: Date.parse(ts),
      });
    }
    if ('extra' in ev && ev.extra) {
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
  const emailAttach = {
    source_shape_ref:
      'olympus-v1/src/workers/google-connectors/gmail-mail-record.ts + v2 Amendment 4',
    items: FIXTURE_CFG.emailAttachments,
  };
  writeFileSync(join(dir, 'email-attachments.json'), JSON.stringify(emailAttach, null, 2) + '\n');
}
