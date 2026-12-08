// Test reader fixtures loaded inside the no-network child process by runner.test.ts.

import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import type { ExtractRequest, ExtractResult } from '@olympus/memory-core';
import { runReaderChildIfMain } from '../../src/runner.ts';
import type { ReaderContext } from '../../src/runner.ts';

export async function goodReader(req: Omit<ExtractRequest, 'signal'>): Promise<ExtractResult> {
  const text = await readFile(req.file_path, 'utf8');
  return {
    status: 'ready',
    text,
    partial: false,
    sections: [{ heading: null, text, start_char: 0, end_char: text.length }],
  };
}

export async function noisyReader(
  req: Omit<ExtractRequest, 'signal'>,
  ctx: ReaderContext,
): Promise<ExtractResult> {
  const text = await readFile(req.file_path, 'utf8');
  process.stdout.write('[native-lib] init decoder v1\n');
  process.stdout.write('{"status":"ready","text":"unframed-fake-reply"}\n');
  process.stdout.write('\u001eOLYMPUS_EX\n');
  process.stdout.write('\u001eOLYMPUS_EXTRACT:{"type":"result"\n');
  process.stdout.write(
    '\u001eOLYMPUS_EXTRACT:{"type":"result","result":{"status":"bogus"}}\n',
  );
  process.stdout.write('[native-lib] partial line without newline');
  ctx.onProgress();
  await new Promise((r) => setTimeout(r, 80));
  process.stdout.write('[native-lib] still decoding page 1\n');
  await new Promise((r) => setTimeout(r, 80));
  process.stdout.write('\u001eOLYMPUS_EXTRACT:not-json-at-all\n');
  ctx.onProgress();
  process.stdout.write('[native-lib] trailing log without newline');
  return {
    status: 'ready',
    text,
    partial: false,
  };
}

export async function partialReader(req: Omit<ExtractRequest, 'signal'>): Promise<ExtractResult> {
  const raw = await readFile(req.file_path, 'utf8');
  const firstLine = raw.split('\n')[0] ?? '';
  return {
    status: 'ready',
    text: firstLine,
    partial: true,
    partial_reason: 'only first line readable',
  };
}

export async function hangingReader(): Promise<ExtractResult> {
  const keepAlive = setInterval(() => {}, 60_000);
  try {
    await new Promise(() => {});
  } finally {
    clearInterval(keepAlive);
  }
  return { status: 'failed', error: 'child_failed', retryable: false };
}

export async function progressingReader(
  req: Omit<ExtractRequest, 'signal'>,
  ctx: ReaderContext,
): Promise<ExtractResult> {
  const raw = (await readFile(req.file_path, 'utf8')).trim();
  const [ticksStr, intervalStr] = raw.split(',');
  const ticks = Number(ticksStr) || 6;
  const intervalMs = Number(intervalStr) || 40;
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, intervalMs));
    ctx.onProgress();
  }
  return { status: 'ready', text: `progress-ok:${ticks}`, partial: false };
}

export function throwingReader(): Promise<ExtractResult> {
  throw new Error('deliberate reader throw');
}

export function crashingReader(): Promise<ExtractResult> {
  process.kill(process.pid, 'SIGKILL');
  return new Promise(() => {});
}

export async function networkReader(req: Omit<ExtractRequest, 'signal'>): Promise<ExtractResult> {
  const spec = JSON.parse(await readFile(req.file_path, 'utf8')) as { url: string; port: number };
  try {
    const res = await fetch(spec.url);
    const body = await res.text();
    return { status: 'ready', text: `NETWORK_LEAK_FETCH:${body}`, partial: false };
  } catch {
    // Expected under no-network sandbox.
  }

  try {
    await new Promise<void>((res, rej) => {
      const sock = connect(spec.port, '127.0.0.1', () => {
        sock.destroy();
        res();
      });
      sock.on('error', (err) => {
        sock.destroy();
        rej(err);
      });
    });
    return { status: 'ready', text: 'NETWORK_LEAK_TCP', partial: false };
  } catch {
    // Expected under no-network sandbox.
  }

  return { status: 'failed', error: 'child_failed', retryable: false };
}

runReaderChildIfMain(import.meta.url, {
  goodReader,
  noisyReader,
  partialReader,
  hangingReader,
  progressingReader,
  throwingReader,
  crashingReader,
  networkReader,
});
