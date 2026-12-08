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
  // Keep event loop ref'd without producing any stdout/stderr output (true silent hang).
  const keepAlive = setInterval(() => {}, 60_000);
  try {
    await new Promise(() => {});
  } finally {
    clearInterval(keepAlive);
  }
  return { status: 'failed', error: 'unreachable', retryable: false };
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
  let fetchError = '';
  try {
    const res = await fetch(spec.url);
    const body = await res.text();
    return { status: 'ready', text: `NETWORK_LEAK_FETCH:${body}`, partial: false };
  } catch (err) {
    fetchError = err instanceof Error ? err.message : String(err);
  }

  let tcpError = '';
  try {
    await new Promise<void>((res, rej) => {
      const sock = connect(spec.port, '127.0.0.1', () => { sock.destroy(); res(); });
      sock.on('error', (err) => { sock.destroy(); rej(err); });
    });
    return { status: 'ready', text: 'NETWORK_LEAK_TCP', partial: false };
  } catch (err) {
    tcpError = err instanceof Error ? err.message : String(err);
  }

  return { status: 'failed', error: `network denied (fetch=${fetchError}; tcp=${tcpError})`, retryable: false };
}

runReaderChildIfMain(import.meta.url, {
  goodReader,
  partialReader,
  hangingReader,
  progressingReader,
  throwingReader,
  crashingReader,
  networkReader,
});
