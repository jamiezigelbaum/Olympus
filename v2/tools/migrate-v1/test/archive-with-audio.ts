import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { makeSpeechWav } from '../../../proving-ground/archive/formats.ts';
import { writeV1DataRoot } from '../../../proving-ground/archive/v1-writer.ts';

export const fixtureAudio: typeof makeSpeechWav = () => {
  // One short PCM marker. The reader tests inspect archive data, never speech quality.
  const header = Buffer.from(
    '524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100',
    'hex',
  );
  return { bytes: header, durationSec: 1, engine: 'test-pcm' };
};

type WriteOpts = Omit<Parameters<typeof writeV1DataRoot>[0], 'speechProgram' | 'workDir'> &
  Partial<Pick<Parameters<typeof writeV1DataRoot>[0], 'speechProgram' | 'workDir'>>;

export async function writeReaderArchive(
  scratch: string,
  opts: WriteOpts,
  audio: typeof makeSpeechWav,
) {
  const workDir = opts.workDir ?? join(scratch, 'archive-work');
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const wavPath = join(workDir, 'fixture.wav');
  writeFileSync(wavPath, audio('fixture', 'en', '/fixture', workDir).bytes);
  const speechProgram = opts.speechProgram ?? join(workDir, 'fixture-tts.sh');
  if (!opts.speechProgram) {
    writeFileSync(speechProgram, `#!/bin/sh\ncp ${JSON.stringify(wavPath)} "$4"\n`);
    chmodSync(speechProgram, 0o755);
  }
  return writeV1DataRoot({ ...opts, speechProgram, workDir });
}
