import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { CredentialRecord, CredentialStore } from '@olympus/memory-core';
import { issue, startSecondStep } from './engine-second-step-fixture.ts';

const dir = process.argv[2];
if (!dir) throw new Error('Expected a test data directory');
const credentialDir = join(dir, 'fixture-credentials');
await mkdir(credentialDir, { recursive: true });

function credentialPath(key: string) {
  return join(credentialDir, encodeURIComponent(key));
}

const credentials: CredentialStore = {
  async get(key) {
    try {
      return JSON.parse(await readFile(credentialPath(key), 'utf8')) as CredentialRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  async set(key, secret, metadata) {
    const path = credentialPath(key);
    const pending = path + '.pending';
    const file = await open(pending, 'w');
    try {
      await file.writeFile(JSON.stringify({ key, secret, metadata, updated_at: Date.now() }));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(pending, path);
  },
  async delete(key) {
    const exists = await this.get(key);
    await rm(credentialPath(key), { force: true });
    return exists !== null;
  },
  async listKeys(prefix = '') {
    const names = await readdir(credentialDir);
    return names
      .filter((name) => !name.endsWith('.pending'))
      .map(decodeURIComponent)
      .filter((key) => key.startsWith(prefix));
  },
  async withRefreshLock(_accountId, run) {
    return run();
  },
};

try {
  const engine = await startSecondStep(dir, { credentials });
  if (process.argv.includes('--seed')) {
    const cli = await issue(engine, 'cli');
    const dashboard = await issue(engine, 'dashboard');
    const agent = await issue(engine, 'openclaw', { secure: true });
    process.send?.({ url: engine.url, cli, dashboard, agent });
  } else {
    process.send?.({ url: engine.url });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
  process.disconnect?.();
}
