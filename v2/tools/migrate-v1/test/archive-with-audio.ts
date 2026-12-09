import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { makeSpeechWav } from '../../../proving-ground/archive/formats.ts';
import type { writeV1DataRoot } from '../../../proving-ground/archive/v1-writer.ts';

export const fixtureAudio: typeof makeSpeechWav = () => {
  // One short PCM marker. The reader tests inspect archive data, never speech quality.
  const header = Buffer.from(
    '524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100',
    'hex',
  );
  return { bytes: header, durationSec: 1, engine: 'test-pcm' };
};

export async function writeReaderArchive(
  scratch: string,
  opts: Parameters<typeof writeV1DataRoot>[0],
  audio: typeof makeSpeechWav,
) {
  // LH's v1 writer does not yet forward an audio argument to writeArchiveSpools.
  // Inject at that import in a scratch copy. Never replace a live module export.
  const original = fileURLToPath(new URL('../../../proving-ground/archive/', import.meta.url));
  const local = join(scratch, 'archive-writer');
  mkdirSync(local);
  for (const file of readdirSync(original)) {
    if (file !== 'spools.ts' && file !== 'v1-writer.ts')
      symlinkSync(join(original, file), join(local, file));
  }
  const spools = readFileSync(join(original, 'spools.ts'), 'utf8');
  const speechImport = "import { isoOffset, makeSpeechWav } from './formats.ts';";
  if (!spools.includes(speechImport)) throw new Error('Update the test archive audio seam');
  // Pass the stand-in into this instance of the spool writer before any archive is written.
  const standIn = join(local, 'spools.ts');
  writeFileSync(
    standIn,
    spools.replace(
      speechImport,
      "import { isoOffset } from './formats.ts';\nlet makeSpeechWav;\nexport function setAudio(audio) { makeSpeechWav = audio; }",
    ),
  );
  const writer = join(local, 'v1-writer.ts');
  writeFileSync(writer, readFileSync(join(original, 'v1-writer.ts')));
  const { setAudio } = await import(standIn);
  setAudio(audio);
  const loaded = (await import(writer)) as { writeV1DataRoot: typeof writeV1DataRoot };
  return loaded.writeV1DataRoot(opts);
}
