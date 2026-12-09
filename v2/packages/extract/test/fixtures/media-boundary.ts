import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { createExtractRunner } from '@olympus/extract';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type {
  ModelCallOptions,
  ModelJob,
  ModelJobInputMap,
  ModelRouter,
  ModelRunResult,
  SeeJobInput,
  TranscribeJobInput,
} from '@olympus/memory-core';
import { makeMultiPagePdf } from '../../../../proving-ground/archive/formats.ts';
import { toRecordExtractResultInput } from '../../src/boundary.ts';

export const canary = {
  text: 'l9_selectable_text_canary',
  exif: 'l9_exif_artist_canary',
  gps: 'l9_gps_datum_canary',
  xmp: 'l9_xmp_creator_canary',
  comment: 'l9_image_comment_canary',
  author: 'l9_embedded_author_canary',
  audio: 'l9_audio_container_canary',
  file: 'l9_filename_canary',
  directory: 'l9_directory_canary',
  provider: 'l9_provider_error_canary',
  ocr: 'l9_ocr_output_canary',
} as const;

export type Scenario =
  | 'pdf'
  | 'missing-audio'
  | 'raw-audio'
  | 'image'
  | 'audio'
  | 'ocr'
  | 'see-error'
  | 'first-audio-error'
  | 'later-audio-error'
  | 'bad-image'
  | 'outside-link'
  | 'outside-audio-link';

// PNG chunks have a length, four-byte name, data, and a CRC over name and data.
export function pngChunk(name: string, data: Buffer): Buffer {
  const payload = Buffer.concat([Buffer.from(name), data]);
  const word = Buffer.alloc(4); // number-ok: PNG word size
  word.writeUInt32BE(data.length);
  const length = Buffer.from(word);
  word.writeUInt32BE(crc32(payload));
  return Buffer.concat([length, payload, word]);
}

function exifEntry(tag: number, type: number, count: number, offset: number): Buffer {
  const entry = Buffer.alloc(12); // number-ok: TIFF directory entry size
  entry.writeUInt16LE(tag);
  entry.writeUInt16LE(type, 2);
  entry.writeUInt32LE(count, 4); // number-ok: TIFF entry count offset
  entry.writeUInt32LE(offset, 8); // number-ok: TIFF entry value offset
  return entry;
}

function exifWithGps(): Buffer {
  const artist = Buffer.from(canary.exif + '\0');
  const datum = Buffer.from(canary.gps + '\0');
  const tiffHeader = Buffer.from('49492a0008000000', 'hex');
  const nextDirectory = Buffer.alloc(4); // number-ok: TIFF directory terminator size
  const gpsDirectoryOffset = 38; // number-ok: TIFF header and two-entry IFD0
  const artistOffset = gpsDirectoryOffset + 18; // number-ok: single-entry GPS IFD length
  return Buffer.concat([
    tiffHeader,
    Buffer.from([2, 0]),
    exifEntry(0x013b, 2, artist.length, artistOffset), // number-ok: TIFF Artist tag
    exifEntry(0x8825, 4, 1, gpsDirectoryOffset), // number-ok: TIFF GPS IFD tag and LONG type
    nextDirectory,
    Buffer.from([1, 0]),
    exifEntry(0x0012, 2, datum.length, artistOffset + artist.length), // number-ok: GPSMapDatum
    nextDirectory,
    artist,
    datum,
  ]);
}

export function taggedPng(): Buffer {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const header = Buffer.from('00000001000000010802000000', 'hex'); // One RGB pixel.
  const scanline = Buffer.from('00527a9b', 'hex'); // Unfiltered RGB row.
  const xmp =
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<dc:creator><rdf:Seq><rdf:li>' +
    canary.xmp +
    '</rdf:li></rdf:Seq></dc:creator>' +
    '</rdf:Description></rdf:RDF></x:xmpmeta>';
  return Buffer.concat([
    signature,
    pngChunk('IHDR', header),
    pngChunk('eXIf', exifWithGps()),
    pngChunk('iTXt', Buffer.from('XML:com.adobe.xmp\0\0\0\0\0' + xmp)),
    pngChunk('tEXt', Buffer.from('Comment\0' + canary.comment)),
    pngChunk('tEXt', Buffer.from('Author\0' + canary.author)),
    pngChunk('IDAT', deflateSync(scanline)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function makeWav(samples: number, toneHz: number): Uint8Array {
  const rate = 8000; // number-ok: synthetic unsigned PCM sample rate
  const buf = Buffer.alloc(44 + samples); // number-ok: canonical WAV header size
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples, 4); // number-ok: RIFF chunk length offset
  buf.write('WAVEfmt ', 8); // number-ok: WAVEfmt offset
  buf.writeUInt32LE(16, 16); // number-ok: PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // number-ok: PCM audio format offset
  buf.writeUInt16LE(1, 22); // number-ok: mono channel count offset
  buf.writeUInt32LE(rate, 24); // number-ok: sample rate offset
  buf.writeUInt32LE(rate, 28); // number-ok: byte rate offset
  buf.writeUInt16LE(1, 32); // number-ok: block align offset
  buf.writeUInt16LE(8, 34); // number-ok: bits per sample offset
  buf.write('data', 36); // number-ok: data tag offset
  buf.writeUInt32LE(samples, 40); // number-ok: data length offset
  for (let i = 0; i < samples; i++) {
    buf[44 + i] = Math.round(128 + 48 * Math.sin((2 * Math.PI * toneHz * i) / rate)); // number-ok: unsigned PCM offset and tone amplitude
  }
  return buf;
}

export function taggedWav(seconds: number): Buffer {
  const sourceRate = 8000; // number-ok: synthetic unsigned PCM sample rate
  const toneHz = 440; // number-ok: synthetic fixture tone
  // Keep the original unsigned mono PCM fixture after LH moved to generated speech.
  const samples = Buffer.alloc(seconds * sourceRate);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(128 + 48 * Math.sin((2 * Math.PI * toneHz * i) / sourceRate)); // number-ok: unsigned PCM offset and tone amplitude
  }
  const header = Buffer.from(
    '524946460000000057415645666d74201000000001000100401f0000401f0000010008006461746100000000',
    'hex',
  );
  header.writeUInt32LE(samples.length, 40); // number-ok: WAV data length field
  const tag = Buffer.from(canary.audio + '\0');
  const info = Buffer.alloc(20); // number-ok: RIFF LIST/INFO and INAM headers
  info.write('LIST');
  info.writeUInt32LE(info.length - 8 + tag.length + (tag.length % 2), 4); // number-ok: RIFF offsets
  info.write('INFOINAM', 8); // number-ok: RIFF LIST payload offset
  info.writeUInt32LE(tag.length, 16); // number-ok: INAM length offset
  const list = Buffer.concat([info, tag, Buffer.alloc(tag.length % 2)]);
  const dataOffset = 36; // number-ok: archive WAV data chunk offset
  const result = Buffer.concat([
    header.subarray(0, dataOffset),
    list,
    header.subarray(dataOffset),
    samples,
  ]);
  result.writeUInt32LE(result.length - 8, 4); // number-ok: RIFF size field
  return result;
}

interface RecordedCall {
  readonly job: ModelJob;
  readonly input: unknown;
  readonly options?: ModelCallOptions;
  readonly media?: string;
}

export interface BoundaryObservation {
  readonly calls: RecordedCall[];
  readonly result: unknown;
}

async function observe(
  scenario: Scenario,
  dir: string,
  providerToken: string,
): Promise<BoundaryObservation> {
  const calls: RecordedCall[] = [];
  const models: Pick<ModelRouter, 'run'> = {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J], options?: ModelCallOptions) {
      const see = input as SeeJobInput;
      const path = job === 'see' ? see.image_path : (input as TranscribeJobInput).audio_path;
      const media =
        see.image_bytes ?? (path ? await readFile(path).catch(() => undefined) : undefined);
      calls.push({ job, input, options, media: media && Buffer.from(media).toString('latin1') });
      const shouldFail =
        scenario === 'see-error' ||
        scenario === 'first-audio-error' ||
        (scenario === 'later-audio-error' && calls.length > 1);
      if (shouldFail) throw new Error(providerToken);
      const output =
        scenario === 'ocr'
          ? { text: 'An ordinary photograph.', extracted_text: canary.ocr }
          : { text: 'Synthetic media read.' };
      return {
        job,
        output: output as ModelRunResult<J>['output'],
        model_short_name: 'fixture-model',
        provider: 'fixture-router',
        latency_ms: 0,
        spend: { bucket: job, cost_microusd: 0 },
      };
    },
  };

  const allowedRoot = join(dir, canary.directory);
  const scratchRoot = join(dir, 'extract-scratch');
  const searchPath = (process.env.PATH ?? '').split(':').filter((p) => p.startsWith('/'));
  await mkdir(allowedRoot, { recursive: true });
  await mkdir(scratchRoot, { recursive: true });
  const imagePath = join(allowedRoot, canary.file + '.png');
  const audioPath = join(allowedRoot, canary.file + '.wav');
  const pdfPath = join(allowedRoot, canary.file + '.pdf');
  const itemId = 'l9-synthetic-item';
  let result: unknown;
  try {
    if (scenario === 'missing-audio' || scenario === 'raw-audio') {
      const targetPath =
        scenario === 'raw-audio' ? audioPath : join(allowedRoot, canary.file + '.txt');
      let size = 0;
      if (scenario === 'raw-audio') {
        const wav = taggedWav(1);
        await writeFile(audioPath, wav);
        size = wav.length;
      }
      const extractor = createExtractRunner({
        models,
        allowedRoot,
        scratchRoot,
        searchPath,
        limits: DEFAULT_LIMITS,
      });
      const extraction = await extractor.extract({
        item_id: itemId,
        file_path: targetPath,
        filename: basename(targetPath),
        mime_type: 'audio/wav',
        size_bytes: size,
      });
      result = { extraction, receipt: toRecordExtractResultInput(itemId, extraction) };
    } else if (
      scenario === 'audio' ||
      scenario === 'first-audio-error' ||
      scenario === 'later-audio-error' ||
      scenario === 'outside-audio-link'
    ) {
      const wav = taggedWav(scenario === 'later-audio-error' ? 2 : 1);
      if (scenario !== 'outside-audio-link') await writeFile(audioPath, wav);
      const extractor = createExtractRunner({
        models,
        allowedRoot,
        scratchRoot,
        searchPath,
        limits: { ...DEFAULT_LIMITS, AUDIO_CHUNK_MAX_SECONDS: 1 },
      });
      const extraction = await extractor.extract({
        item_id: itemId,
        file_path: audioPath,
        filename: basename(audioPath),
        mime_type: 'audio/wav',
        size_bytes: wav.length,
      });
      result = { extraction, receipt: toRecordExtractResultInput(itemId, extraction) };
    } else {
      const isPdf = scenario === 'pdf';
      let size = 0;
      if (isPdf) {
        const pdf = makeMultiPagePdf([[canary.text]]);
        await writeFile(pdfPath, pdf);
        size = pdf.length;
      } else if (scenario !== 'bad-image' && scenario !== 'outside-link') {
        const png = taggedPng();
        await writeFile(imagePath, png);
        size = png.length;
      }
      const extractor = createExtractRunner({
        models,
        allowedRoot,
        scratchRoot,
        searchPath,
        limits: DEFAULT_LIMITS,
      });
      const extraction = await extractor.extract({
        item_id: itemId,
        file_path: isPdf ? pdfPath : imagePath,
        filename: basename(isPdf ? pdfPath : imagePath),
        mime_type: isPdf ? 'application/pdf' : 'image/png',
        size_bytes: size,
      });
      result = { extraction, receipt: toRecordExtractResultInput(itemId, extraction) };
    }
  } catch (error) {
    result = {
      rejected: true,
      details: error,
    };
  }
  return { calls, result };
}

function includeErrorDetails(_key: string, value: unknown): unknown {
  if (!(value instanceof Error)) return value;
  return { ...value, name: value.name, message: value.message, cause: value.cause };
}

if (import.meta.main) {
  const [scenario, dir, providerToken] = process.argv.slice(2) as [Scenario, string, string];
  const observation = await observe(scenario, dir, providerToken);
  await writeFile(join(dir, 'observation.json'), JSON.stringify(observation, includeErrorDetails));
}
