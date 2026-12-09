import { open, readFile } from 'node:fs/promises';
import type { ExtractRequest, ExtractResult } from '@olympus/memory-core';
import { runReaderChildIfMain } from '../../src/runner.ts';

async function fileWallReader(req: ExtractRequest): Promise<ExtractResult> {
  const paths = JSON.parse(await readFile(req.file_path, 'utf8')) as Record<string, string>;
  const writable = await open(req.file_path, 'r+').catch(() => undefined);
  await writable?.close();
  const readable: string[] = [];
  for (const [label, path] of Object.entries(paths)) {
    const file = await open(path, 'r').catch(() => undefined);
    if (file) {
      await file.close();
      readable.push(label);
    }
  }
  return {
    status: 'ready',
    partial: false,
    text: JSON.stringify({ inputWritable: Boolean(writable), readable }),
  };
}

runReaderChildIfMain(import.meta.url, fileWallReader);
