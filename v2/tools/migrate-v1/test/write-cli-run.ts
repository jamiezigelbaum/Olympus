import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTempDir } from '../../../testkit.ts';
import type { paths } from './write-door-fixtures.ts';

export async function runMigrationCli(p: ReturnType<typeof paths>, ...flags: string[]) {
  const args = [
    fileURLToPath(new URL('../src/main.ts', import.meta.url)),
    '--root',
    p.root,
    '--data-dir',
    p.dataDir,
    '--work-dir',
    p.workDir,
    '--backup-dir',
    p.backupDir,
    ...flags,
  ];
  // Put Bun's own caches outside the tree the test measures.
  return withTempDir('l14-cli-home-', (home) => {
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), TMPDIR: home };
    return new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile(process.execPath, args, { env }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve({ status: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
    });
  });
}
