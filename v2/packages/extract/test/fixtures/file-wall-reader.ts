import { fstatSync, readdirSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runReaderChildIfMain } from '@olympus/extract';
import type { ReaderContext } from '@olympus/extract';
import type { ExtractRequest, ExtractResult } from '@olympus/memory-core';

export function listOpenDescriptors(): number[] {
  const fdDirectory = process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd';
  return readdirSync(fdDirectory)
    .map(Number)
    .filter((fd) => {
      try {
        fstatSync(fd);
        return true;
      } catch (error) {
        // The directory scan includes its own fd, which is already closed.
        if ((error as NodeJS.ErrnoException).code !== 'EBADF') throw error;
        return false;
      }
    })
    .sort((a, b) => a - b);
}

const openDescriptors = listOpenDescriptors();

async function fileWallReader(req: ExtractRequest, ctx: ReaderContext): Promise<ExtractResult> {
  const paths = JSON.parse(await readFile(req.file_path, 'utf8')) as Record<string, string>;
  const readable = ['input'];
  const writable: string[] = [];
  for (const [label, path] of Object.entries({ ...paths, input: req.file_path })) {
    if (label !== 'input' && (await canOpen(path, 'r'))) readable.push(label);
    if (await canOpen(path, 'r+')) writable.push(label);
  }
  if (await canOpen(join(ctx.scratchDir, 'probe-output.txt'), 'wx')) writable.push('scratch');
  return {
    status: 'ready',
    partial: false,
    text: JSON.stringify({
      readable,
      writable,
      envNames: Object.keys(process.env).sort(),
      homeInScratch: process.env.HOME === ctx.scratchDir,
      tempInScratch: process.env.TMPDIR === ctx.scratchDir,
      openDescriptors,
    }),
  };
}

async function canOpen(path: string, flags: string): Promise<boolean> {
  const file = await open(path, flags).catch(() => undefined);
  if (!file) return false;
  await file.close();
  return true;
}

runReaderChildIfMain(import.meta.url, fileWallReader);
