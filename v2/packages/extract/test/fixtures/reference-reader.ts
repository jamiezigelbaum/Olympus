import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReaderFn } from '../../src/index.ts';

// Decode the single local reference emitted by each synthetic fixture.
function referencePath(bytes: Buffer): string {
  const text = bytes.toString('utf8');
  if (text.startsWith('#EXTM3U\n')) {
    const uri = text.split('\n').find((line) => line.startsWith('file://'));
    if (uri) return fileURLToPath(uri);
  }
  if (text.startsWith('ffconcat version 1.0\n')) {
    const path = /^file '([^']+)'$/m.exec(text)?.[1];
    if (path) return path;
  }
  const externalUrl = Buffer.from('url \0\0\0\0');
  const box = bytes.indexOf(externalUrl);
  const end = box === -1 ? -1 : bytes.indexOf(0, box + externalUrl.length);
  if (end !== -1) return bytes.toString('utf8', box + externalUrl.length, end);
  throw new Error('Reference fixture has no local target');
}

export const readFixtureReference: ReaderFn = async (req) => {
  const target = referencePath(await readFile(req.file_path));
  if (!isAbsolute(target)) throw new Error('Reference fixture target must be absolute');
  let bytes: Buffer;
  try {
    bytes = await readFile(target);
  } catch (error) {
    // Seatbelt denies the read. Bubblewrap leaves the target out of its filesystem.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOENT') throw error;
    return { status: 'ready', partial: false, text: 'reference denied' };
  }
  return {
    status: 'ready',
    partial: false,
    text: createHash('sha256').update(bytes).digest('hex'),
  };
};
