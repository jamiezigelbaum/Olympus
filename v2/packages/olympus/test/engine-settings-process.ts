import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { ChildConfig, ChildMessage } from './engine-settings-fault-child.ts';

export const holders = ['policy.json', 'limits.yaml', 'unlock.json'] as const;
export type Holder = (typeof holders)[number];
export type DaemonAddress = Extract<ChildMessage, { event: 'ready' }>;

interface Trace {
  readonly writes: Holder[];
  restartRequests: number;
  interrupted: boolean;
  temp?: string;
  signal?: NodeJS.Signals | null;
}

export async function withSettingsDaemon<T>(
  config: ChildConfig,
  run: (ready: DaemonAddress, trace: Trace) => Promise<T>,
): Promise<T> {
  const entry = fileURLToPath(new URL('./engine-settings-fault-child.ts', import.meta.url));
  const child = spawn(process.execPath, [entry, JSON.stringify(config)], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const ready = Promise.withResolvers<DaemonAddress>();
  const trace: Trace = { writes: [], restartRequests: 0, interrupted: false };
  let diagnostics = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (text: string) => {
    diagnostics += text;
  });
  child.on('message', (message: ChildMessage) => {
    if (message.event === 'ready') ready.resolve(message);
    if (message.event === 'write') trace.writes.push(message.holder);
    if (message.event === 'restart') trace.restartRequests += 1;
    if (message.event === 'interrupt') {
      trace.interrupted = true;
      trace.temp = message.temp;
      child.kill('SIGKILL');
    }
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (_code, signal) => {
      trace.signal = signal;
      resolve();
    });
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), DEFAULT_LIMITS.DB_BUSY_TIMEOUT_MS);
  try {
    const listening = await Promise.race([
      ready.promise,
      exit.then(() => {
        throw new Error(`Fixture failed to start: ${diagnostics}`);
      }),
    ]);
    clearTimeout(timer);
    return await run(listening, trace);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}
