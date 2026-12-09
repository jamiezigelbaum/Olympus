// Class tests through runCli: create-only link EEXIST race and non-swallowed unlink failure.
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, withTempDir } from '../../../testkit.ts';
import { surfaceTokenPath } from '../src/install-defaults.ts';
import { runCli, type CliSetupProvisioner } from '../src/surfaces/cli/index.ts';
import { startFakeEngine } from './surface-fake-engine.ts';

test('setup reports failed rollback unlink instead of swallowing it', async () => {
  const engine = await startFakeEngine();
  try {
    await withTempDir('olympus-cli-unlink-fail-', async (home) => {
      const dataDir = join(home, 'data');
      const servicePath = join(home, 'service', 'engine');
      const serviceDir = dirname(servicePath);
      const tokenPath = surfaceTokenPath(dataDir, 'cli');
      const tokenDir = dirname(tokenPath);
      const token = 'oly_test_cli_token';
      await mkdir(serviceDir, { recursive: true });
      await mkdir(tokenDir, { recursive: true });

      const provisioner: CliSetupProvisioner = {
        homeDir: home,
        renderServiceFile: () => ({ path: servicePath, content: 'unit\n' }),
        startEngine: async () => {},
        issueCliToken: async () => ({ token }),
        dashboardUrl: async () => {
          // Block unlinking servicePath while keeping tokenDir writable.
          await chmod(serviceDir, 0o555);
          throw new Error('Injected dashboard failure');
        },
      };

      try {
        const res = await runCli(['setup', '--data-dir', dataDir, '--port', String(engine.port)], {
          setupProvisioner: provisioner,
        });
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain('Injected dashboard failure');
        expect(res.stderr).toContain('cleanup failed');
        expect(res.stderr).toContain(servicePath);
        // The writable file created by this run was still unlinked.
        await expect(stat(tokenPath)).rejects.toThrow();
      } finally {
        await chmod(serviceDir, 0o755);
      }
    });
  } finally {
    await engine.close();
  }
});

test('setup link EEXIST race leaves concurrent file untouched and rolls back earlier files', async () => {
  const engine = await startFakeEngine();
  try {
    await withTempDir('olympus-cli-link-race-', async (home) => {
      const dataDir = join(home, 'data');
      const servicePath = join(home, 'service', 'engine');
      const tokenPath = surfaceTokenPath(dataDir, 'cli');
      const racerBytes = 'concurrently-placed-content\n';
      await mkdir(dirname(servicePath), { recursive: true });
      await mkdir(dirname(tokenPath), { recursive: true });

      const provisioner: CliSetupProvisioner = {
        homeDir: home,
        renderServiceFile: () => ({ path: servicePath, content: 'unit\n' }),
        startEngine: async () => {},
        issueCliToken: async () => {
          // Simulate another process creating tokenPath after pre-flight read.
          await writeFile(tokenPath, racerBytes, 'utf8');
          return { token: 'oly_test_cli_token' };
        },
      };

      const res = await runCli(['setup', '--data-dir', dataDir, '--port', String(engine.port)], {
        setupProvisioner: provisioner,
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(tokenPath);
      expect(res.stderr).toMatch(/\bremove\b/i);
      expect(await readFile(tokenPath, 'utf8')).toBe(racerBytes);
      expect(await readdir(dirname(tokenPath))).toEqual(['cli.token']);
      expect(await readdir(dirname(servicePath))).toEqual([]);
    });
  } finally {
    await engine.close();
  }
});
