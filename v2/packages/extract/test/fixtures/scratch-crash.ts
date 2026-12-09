import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createExtractRunner } from '../../src/index.ts';
import { buildChildView, resolveFileSandbox } from '../../src/sandbox.ts';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { recordingRouter } from './decoded-media.ts';

export interface CrashCase {
  input: string;
  mime: string;
  bytes: number;
  allowedRoot: string;
  scratchRoot: string;
  modulePath: string;
  step: number;
  marker: string;
}

export const crashReceipt = 'crash-receipt.json';

export function crashRunner(spec: CrashCase, interrupt = false) {
  const { models } = recordingRouter();
  let step = 0;
  const searchPath = (process.env.PATH ?? '').split(':').filter((p) => p.startsWith('/'));
  const paths = { allowedRoot: spec.allowedRoot, scratchRoot: spec.scratchRoot, searchPath };
  return createExtractRunner({
    ...paths,
    limits: DEFAULT_LIMITS,
    models,
    readers: [
      { name: 'document', modulePath: spec.modulePath, supportedMimeTypes: ['application/pdf'] },
    ],
    ...(interrupt && {
      sandbox(platform) {
        const sandbox = resolveFileSandbox(platform);
        if (!sandbox.ok) return sandbox;
        return {
          ...sandbox,
          wrap(view, args) {
            if (++step !== spec.step) return sandbox.wrap(view, args);
            const script = join(view.scratchDir, 'interrupt.ts');
            writeFileSync(
              script,
              `
              import { renameSync, writeFileSync } from 'node:fs';
              writeFileSync('prepared.bin', process.argv[2]);
              writeFileSync('receipt.tmp', JSON.stringify({ pid: process.pid }));
              renameSync('receipt.tmp', ${JSON.stringify(crashReceipt)});
              setTimeout(() => process.exit(1), ${DEFAULT_LIMITS.EXTRACT_CHILD_STALL_MS});
            `,
            );
            const interruptView = buildChildView(platform, process.execPath, {
              scratchDir: view.scratchDir,
            });
            process.send?.({ scratch: view.scratchDir });
            return sandbox.wrap(interruptView, [script, spec.marker]);
          },
        };
      },
    }),
  });
}

if (import.meta.main) {
  const spec = JSON.parse(process.argv[2]!) as CrashCase;
  const result = await crashRunner(spec, true).extract({
    item_id: 'scratch-crash',
    file_path: spec.input,
    mime_type: spec.mime,
    size_bytes: spec.bytes,
  });
  process.send?.({ result });
  process.disconnect?.();
}
