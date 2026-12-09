import { join } from 'node:path';
import { generateArchive } from '../../archive/generate.ts';

export const speechProgram = process.platform === 'darwin' ? '/usr/bin/say' : '/usr/bin/espeak-ng';

export function generateTestArchive(
  options: Omit<Parameters<typeof generateArchive>[0], 'speechProgram'>,
  program = speechProgram,
): void {
  generateArchive({ ...options, speechProgram: program });
}

export function generateTestArchiveCli(outDir: string, program = speechProgram) {
  return Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, '../../archive/generate.ts'),
    '--seed',
    '1',
    '--out',
    outDir,
    '--scale',
    'small',
    '--speech-program',
    program,
  ]);
}
