import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isoOffset, makeSpeechWav } from './formats.ts';
import { V1_WA_SOURCE } from './v1-names.ts';
import { PEOPLE, PLANTED_FACTS } from './world.ts';

export function writeArchiveSpools(
  v1Root: string,
  ts: string,
  speechProgram: string,
  workDir: string,
): void {
  const waSpool = join(v1Root, 'sources', `${V1_WA_SOURCE}/1/raw/whatsapp/spool`);
  const waAudio = join(v1Root, 'sources', `${V1_WA_SOURCE}/1/raw/whatsapp/media/audio`);
  const tgSpool = join(v1Root, 'sources', 'telegram.messages/1/raw/telegram-spool');
  const arcRaw = join(v1Root, 'sources', 'archive.imports/1/raw');
  for (const d of [waSpool, waAudio, tgSpool, arcRaw]) {
    mkdirSync(d, { recursive: true });
  }
  const vnEn = makeSpeechWav(PLANTED_FACTS.voiceTranscript, 'en', speechProgram, workDir);
  const vnPt = makeSpeechWav(PLANTED_FACTS.ptVoiceTranscript, 'pt', speechProgram, workDir);
  const vnSelf = makeSpeechWav(PLANTED_FACTS.selfVoiceTranscript, 'en', speechProgram, workDir);
  writeFileSync(join(waAudio, 'vn-en-01.wav'), vnEn.bytes);
  writeFileSync(join(waAudio, 'vn-pt-long.wav'), vnPt.bytes);
  writeFileSync(join(waAudio, 'vn-self-01.wav'), vnSelf.bytes);
  const spoolDefs = [
    ['wa-dm-voice', 2, 2, true, false, -40, 'vn-en-01.wav', vnEn.durationSec], // number-ok: min
    [
      'wa-dm-voice-pt-long',
      4,
      4,
      false,
      false,
      -12,
      'vn-pt-long.wav',
      vnPt.durationSec, // number-ok: min
    ],
    [
      'wa-dm-voice-self',
      4,
      0,
      false,
      true,
      -6,
      'vn-self-01.wav',
      vnSelf.durationSec, // number-ok: min
    ],
  ] as const;
  const spoolLines = spoolDefs.map(([id, cIdx, sIdx, lid, fromMe, min, file, dur]) => {
    const ch = PEOPLE[cIdx]!;
    const se = PEOPLE[sIdx]!;
    return JSON.stringify({
      id,
      chat_jid: ch.waJid,
      chat_name: ch.name,
      sender_jid: lid ? se.waLid : se.waJid,
      sender_name: se.name,
      sender_contact_name: se.name,
      from_me: fromMe,
      timestamp: isoOffset(min),
      text: '',
      media_type: 'audio',
      media_path: `media/audio/${file}`,
      media_mime: 'audio/wav',
      media_duration_seconds: dur,
    });
  });
  writeFileSync(join(waSpool, '2026-12-08.jsonl'), spoolLines.join('\n') + '\n');
  writeFileSync(
    join(tgSpool, '2026-12-08.jsonl'),
    JSON.stringify({
      id: 'tg-zoe-latest',
      chat_id: 'tg-chat-zoe',
      sender_id: PEOPLE[2]!.tgId,
      sender_name: PEOPLE[2]!.name,
      date: ts,
      text: 'Uploaded the final Marseille gallery floorplan to shared folder.',
    }) + '\n',
  );
  const arcMeta = {
    schemaVersion: 1,
    imports: [{ id: 'imp-1', family: 'note', format: 'reflect', importedAt: ts }],
  };
  writeFileSync(join(arcRaw, 'archive-imports.json'), JSON.stringify(arcMeta, null, 2) + '\n');
}
