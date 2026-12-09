import { join } from 'node:path';
import { generateArchive } from '../../archive/generate.ts';

export const speechProgram = process.platform === 'darwin' ? '/usr/bin/say' : '/usr/bin/espeak-ng';

export function generateTestArchive(
  options: Parameters<typeof generateArchive>[0],
  program = speechProgram,
): void {
  // The generator does not yet declare the fourth-step option.
  const input = { ...options, speechProgram: program };
  generateArchive(input);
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
