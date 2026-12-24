// Migrator command and entry point (Amendments 22, 23, 45 & 47).
// Sole file under tools/migrate-v1/ that imports the Store factory or resolveInstall.
// Takes the data-folder hold before opening the writable Store and hands it down.

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { argv as procArgv, env as hostEnv, platform as hostPlatform } from 'node:process';
import { createCredentialStore, DataFolderLockedError, holdDataFolder } from '@olympus/lifecycle';
import { loadLimitsFromDataDir, type Account, type Store } from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore as defaultOpenStore } from '@olympus/memory-core/store';
import { resolveInstall } from '@olympus/olympus';
import { verifySourceBatch } from './parity/parity.ts';
import { createV1Reader } from './read/index.ts';
import { backupV1Root, validateMigrationFolders } from './write/backup.ts';
import { accountKey, writeSourceBatch } from './write/items.ts';
import { writePeoplePage } from './write/people.ts';
import { writeStaticOwnerRules } from './write/rules.ts';
import { copyV1OAuthSignIns } from './write/sign-ins.ts';
import {
  emptyMigrationCounts,
  type MigrationOptions,
  type MigrationResult,
} from './write/types.ts';
import { resolveVectorCarryPolicy } from './write/vectors.ts';

const REMOTE_SIGN_IN_SOURCES = new Set([
  'gmail',
  'gdrive',
  'dropbox',
  'telegram',
  'whatsapp',
  'evernote',
  'x',
  'readwise',
]);

function failureResult(code: string): MigrationResult {
  return { exitCode: 1, writes: 0, codes: [code], counts: emptyMigrationCounts() };
}

export async function migrateV1(options: MigrationOptions): Promise<MigrationResult> {
  const verifyOnly = Boolean(options.verifyOnly);
  const overlapCode = validateMigrationFolders({
    root: options.root,
    dataDir: options.dataDir,
    workDir: options.workDir,
    backupDir: options.backupDir,
    verifyOnly,
  });
  if (overlapCode !== null) return failureResult(overlapCode);

  if (!verifyOnly) {
    try {
      holdDataFolder(options.dataDir);
    } catch (err) {
      if (err instanceof DataFolderLockedError) return failureResult('data_folder_locked');
      throw err;
    }

    const backup = backupV1Root({
      root: options.root,
      backupDir: options.backupDir,
      freeBytes: options.freeBytes,
      onV1Open: options.onV1Open,
    });
    if (!backup.ok) return failureResult(backup.code);
  }

  const vectorPolicy = await resolveVectorCarryPolicy({
    dataDir: options.dataDir,
    shippedModelsFile: options.shippedModelsFile,
    modelsFile: options.modelsFile,
  });

  const store: Store = await (options.openStore ?? defaultOpenStore)(options.dataDir, {
    limits: options.limits,
    secretScreen: createSecretScreen(),
    readonly: verifyOnly,
  });

  const counts = emptyMigrationCounts();
  const failureCodes = new Set<string>();
  let writes = 0;
  let parityOk = true;
  const migratedRemoteSources = new Set<string>();

  try {
    const accounts = new Map<string, Account>();
    const preExistingAccountIds = new Set<string>();
    for (const acct of await store.listAccounts()) {
      accounts.set(accountKey(acct.source, acct.part, acct.external_account_id), acct);
      preExistingAccountIds.add(acct.id);
    }
    const seenFolderIds = new Set<string>();

    const reader = (options.createReader ?? createV1Reader)({
      limits: options.limits,
      v1Roots: [options.root],
      workDir: options.workDir,
      v2DataDir: options.dataDir,
      ownerConfigDir: options.ownerConfigDir ?? null,
      homeDir: options.homeDir ?? null,
      whatsappStateDir: options.whatsappStateDir ?? null,
    });
    const snapshot = reader.readDataRoot(options.root, {
      carryVectors: true,
      ...(options.v1Sources?.length ? { v1Sources: options.v1Sources } : {}),
      onReadPath: options.onV1Open,
    });

    if (!verifyOnly) writes += await writeStaticOwnerRules(store, snapshot.ownerRules);

    const ctx = {
      store,
      dataDir: options.dataDir,
      limits: options.limits,
      accounts,
      preExistingAccountIds,
      seenFolderIds,
      ownerRules: snapshot.ownerRules,
      vectorPolicy,
      counts,
      failureCodes,
      onV1Open: options.onV1Open,
      onParityRow: options.onParityRow,
    };

    for (const page of snapshot.pages()) {
      if ('batch' in page) {
        if (verifyOnly) {
          const acct = accounts.get(accountKey(page.source, page.part, page.account_external_id));
          if (!(await verifySourceBatch(ctx, acct?.id ?? null, page, null))) parityOk = false;
        } else {
          const res = await writeSourceBatch(ctx, page);
          writes += res.writes;
          if (REMOTE_SIGN_IN_SOURCES.has(page.source)) {
            migratedRemoteSources.add(page.source);
          }
          if (!(await verifySourceBatch(ctx, res.accountId, page, res.preInspected))) {
            parityOk = false;
          }
        }
      } else if (!verifyOnly) {
        writes += await writePeoplePage(store, page, snapshot.ownerRules);
      }
    }
    if (!verifyOnly) {
      for (const acct of await store.listAccounts()) {
        if (acct.last_success_at !== null) {
          migratedRemoteSources.delete(acct.source);
        }
      }
    }
  } finally {
    await store.close();
  }

  const ok = parityOk && failureCodes.size === 0;
  const codes = [...failureCodes];
  if (!verifyOnly && ok && writes === 0) codes.push('no_changes');
  const sourcesNeedingSignIn = !verifyOnly && ok ? [...migratedRemoteSources].sort() : [];
  return {
    exitCode: ok ? 0 : 1,
    writes,
    codes,
    counts,
    ...(sourcesNeedingSignIn.length > 0 ? { sources_needing_sign_in: sourcesNeedingSignIn } : {}),
  };
}

async function runCli(): Promise<void> {
  const argv = procArgv.slice(2);
  const flags = new Map<string, string>();
  const v1Sources: string[] = [];
  let verifyOnly = false;
  let copySignInsOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--verify-only') verifyOnly = true;
    else if (arg === '--copy-sign-ins') copySignInsOnly = true;
    else if (arg === '--v1-source' && argv[i + 1]) {
      for (const s of argv[++i]!.split(',')) {
        const trimmed = s.trim();
        if (trimmed) v1Sources.push(trimmed);
      }
    } else if (arg.startsWith('--') && argv[i + 1]) flags.set(arg, resolve(argv[++i]!));
  }
  const home = homedir();
  const dataDirFlag = flags.get('--data-dir');
  const install = resolveInstall(
    { ...(dataDirFlag ? { dataDir: dataDirFlag } : {}) },
    { platform: hostPlatform === 'darwin' ? 'darwin' : 'linux', home, env: hostEnv },
  );
  if (copySignInsOnly) {
    const ownerConfigDir = flags.get('--owner-config-dir');
    if (!ownerConfigDir) {
      throw new Error('migrate-v1 --copy-sign-ins requires --owner-config-dir');
    }
    holdDataFolder(install.dataDir);
    const { values: limits } = await loadLimitsFromDataDir(install.dataDir);
    const store = await defaultOpenStore(install.dataDir, {
      limits,
      secretScreen: createSecretScreen(),
    });
    const credentials = await createCredentialStore({ dataDir: install.dataDir, limits });
    const fallbackClientSecrets = new Map<string, string>();
    const desktopId = hostEnv.OLYMPUS_GOOGLE_DESKTOP_CLIENT_ID?.trim();
    const desktopSecret = hostEnv.OLYMPUS_GOOGLE_DESKTOP_CLIENT_SECRET?.trim();
    if (desktopId && desktopSecret) fallbackClientSecrets.set(desktopId, desktopSecret);
    try {
      const result = await copyV1OAuthSignIns({
        ownerConfigDir,
        store,
        credentials,
        fallbackClientSecrets,
      });
      console.log(JSON.stringify(result));
    } finally {
      await store.close();
    }
    return;
  }
  const [root, workDir, backupDir] = [
    flags.get('--root'),
    flags.get('--work-dir'),
    flags.get('--backup-dir'),
  ];
  if (!root || !workDir || !backupDir) {
    throw new Error('migrate-v1 requires --root, --work-dir, and --backup-dir');
  }
  const { values: limits } = await loadLimitsFromDataDir(install.dataDir);
  const result = await migrateV1({
    root,
    dataDir: install.dataDir,
    workDir,
    backupDir,
    limits,
    verifyOnly,
    ...(v1Sources.length > 0 ? { v1Sources } : {}),
    modelsFile: flags.get('--models-file'),
    ownerConfigDir: flags.get('--owner-config-dir') ?? null,
    homeDir: home,
    whatsappStateDir: flags.get('--whatsapp-state-dir') ?? null,
    onParityRow: (row) => console.log(JSON.stringify(row)),
  });
  console.log(JSON.stringify(result));
  if (!verifyOnly && result.exitCode === 0 && (result.sources_needing_sign_in?.length ?? 0) > 0) {
    const srcList = result.sources_needing_sign_in!.join(', ');
    const ownerCfg = flags.get('--owner-config-dir');
    console.error(
      `\nNext steps — migrated items are indexed, but these sources need sign-in to resume live syncing: ${srcList}`,
    );
    if (ownerCfg) {
      console.error(
        `  1. Copy existing 1.x OAuth sign-ins: olympus migrate-v1 --copy-sign-ins --data-dir ${install.dataDir} --owner-config-dir ${ownerCfg}`,
      );
      console.error(
        '  2. Or reconnect each source directly: olympus sign-in <source> (or Home -> Needs you -> Reconnect in the dashboard).',
      );
    } else {
      console.error(
        '  - Reconnect each source with `olympus sign-in <source>` (or Home -> Needs you -> Reconnect in the dashboard),',
      );
      console.error(
        `    or copy 1.x OAuth sign-ins with \`olympus migrate-v1 --copy-sign-ins --data-dir ${install.dataDir} --owner-config-dir <v1-config-dir>\`.`,
      );
    }
  }
  process.exitCode = result.exitCode;
}

if (import.meta.main) {
  await runCli();
}
