#!/usr/bin/env bun
/**
 * M0 Test 9 — Move WhatsApp linked-device `session.db` from v1 to v2 `credentials.enc`.
 *
 * Precondition: v1's WhatsApp bridge on this test machine MUST be stopped first
 * (Rule 6: one machine/process per live session).
 *
 * Copies v1's `session.db` read-only (never touches v1's files; if a WAL sidecar
 * exists beside v1's file, folds it in an isolated temp copy first), stores the
 * SQLite bytes encrypted inside v2 `credentials.enc`, materializes `session.db`
 * into an isolated `0700` dir, runs `olympus-whatsapp-bridge --list-chats` as
 * one cheap read-only connection check (discarding all chat/contact names), and
 * optionally checks v1's untouched `session.db` sequentially after. Prints NO value.
 */

import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  CredentialsEncStore,
  writeFileAtomicSync,
  type WhatsAppSessionCredentialEntry,
} from '../common/credentials-enc.ts';
import { assertValidResult } from '../common/validate-result.ts';
import {
  SIGNIN_PROBE_RESULT_SCHEMA,
  type SigninCode,
  type SigninMoveResult,
} from './schema.ts';
import {
  locateV1WhatsAppSession,
  parseCommonCliArgs,
  resolveV1Locations,
  type V1Locations,
} from './v1-reader.ts';

export type WhatsAppChecker = (stateDir: string) => { ok: boolean; code: SigninCode };

function readConsistentSqliteBytesReadOnly(dbPath: string): Buffer {
  const walPath = `${dbPath}-wal`;
  const tmpDir = mkdtempSync(join(tmpdir(), 'm0-t9-wa-snap-'));
  try {
    const tmpDb = join(tmpDir, 'session.db');
    copyFileSync(dbPath, tmpDb);
    if (existsSync(walPath)) copyFileSync(walPath, `${tmpDb}-wal`);
    const shmPath = `${dbPath}-shm`;
    if (existsSync(shmPath)) copyFileSync(shmPath, `${tmpDb}-shm`);
    const db = new Database(tmpDb);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
    } finally {
      db.close();
    }
    return readFileSync(tmpDb);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function defaultWhatsAppChecker(bridgeBin: string): WhatsAppChecker {
  return (stateDir: string) => {
    if (!existsSync(bridgeBin)) {
      return { ok: false, code: 'whatsapp_bridge_missing' };
    }
    const res = spawnSync(bridgeBin, ['--list-chats'], {
      encoding: 'utf8',
      timeout: 50_000,
      env: {
        ...process.env,
        OLYMPUS_WHATSAPP_STATE_DIR: stateDir,
      },
    });
    if (res.error) return { ok: false, code: 'whatsapp_check_failed' };
    if (res.status === 0) return { ok: true, code: 'ok' };
    const stderrLower = (res.stderr || '').toLowerCase();
    if (stderrLower.includes('session_not_paired')) {
      return { ok: false, code: 'whatsapp_session_not_paired' };
    }
    if (stderrLower.includes('logged_out') || stderrLower.includes('logged out') || stderrLower.includes('401')) {
      return { ok: false, code: 'whatsapp_logged_out' };
    }
    return { ok: false, code: 'whatsapp_check_failed' };
  };
}

export function runMoveWhatsApp(options: {
  v1: V1Locations;
  v2Dir: string;
  sessionPathOverride?: string;
  bridgeBin?: string;
  checkV1After?: boolean;
  checker?: WhatsAppChecker;
}): SigninMoveResult {
  const located = locateV1WhatsAppSession(options.v1, options.sessionPathOverride);
  if (!located.path) {
    return validate({
      source: 'whatsapp',
      tested: false,
      moved_works: false,
      code: 'missing_session_file',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'local_session',
      tied_to_v1_client_or_address: null,
    });
  }

  let sessionBytes: Buffer;
  try {
    sessionBytes = readConsistentSqliteBytesReadOnly(located.path);
  } catch {
    return validate({
      source: 'whatsapp',
      tested: false,
      moved_works: false,
      code: 'missing_session_file',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'local_session',
      tied_to_v1_client_or_address: null,
    });
  }

  const store = new CredentialsEncStore({
    credentialsPath: join(options.v2Dir, 'credentials.enc'),
    keyFilePath: join(options.v2Dir, 'credentials.key'),
  });

  const entry: WhatsAppSessionCredentialEntry = {
    kind: 'whatsapp_session',
    source: 'whatsapp',
    handle: 'whatsapp.personal_local',
    session_sqlite_b64: sessionBytes.toString('base64'),
    updated_at_ms: Date.now(),
  };

  try {
    store.setAccount('whatsapp.primary', entry);
  } catch {
    return validate({
      source: 'whatsapp',
      tested: true,
      moved_works: false,
      code: 'credentials_enc_write_failed',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'local_session',
      tied_to_v1_client_or_address: null,
    });
  }

  const loaded = store.getAccount('whatsapp.primary');
  if (!loaded || loaded.kind !== 'whatsapp_session') {
    return validate({
      source: 'whatsapp',
      tested: true,
      moved_works: false,
      code: 'credentials_enc_read_failed',
      v1_works_after: null,
      v1_after_code: null,
      rotated_refresh_token: null,
      provenance: 'local_session',
      tied_to_v1_client_or_address: null,
    });
  }

  const bridgeBin = options.bridgeBin ?? join(process.env.HOME ?? '', '.cache', 'olympus', 'olympus-whatsapp-bridge');
  const checker = options.checker ?? defaultWhatsAppChecker(bridgeBin);

  const stageDir = mkdtempSync(join(tmpdir(), 'm0-t9-wa-'));
  let movedOutcome: { ok: boolean; code: SigninCode };
  try {
    writeFileAtomicSync(join(stageDir, 'session.db'), Buffer.from(loaded.session_sqlite_b64, 'base64'), 0o600);
    movedOutcome = checker(stageDir);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  // Sequentially check v1's untouched copy (via its directory, never concurrently).
  let v1WorksAfter: boolean | null = null;
  let v1AfterCode: SigninCode | null = null;
  if (options.checkV1After !== false) {
    const v1Outcome = checker(dirname(located.path));
    v1WorksAfter = v1Outcome.ok;
    v1AfterCode = v1Outcome.code;
  }

  return validate({
    source: 'whatsapp',
    tested: true,
    moved_works: movedOutcome.ok,
    code: movedOutcome.code,
    v1_works_after: v1WorksAfter,
    v1_after_code: v1AfterCode,
    rotated_refresh_token: null,
    provenance: 'local_session',
    tied_to_v1_client_or_address: false,
  });
}

function validate(result: SigninMoveResult): SigninMoveResult {
  assertValidResult(result, SIGNIN_PROBE_RESULT_SCHEMA);
  return result;
}

if (import.meta.main) {
  const cli = parseCommonCliArgs(process.argv.slice(2));
  const v1 = resolveV1Locations({
    ...(cli.configDir ? { configDir: cli.configDir } : {}),
    ...(cli.dataDir ? { dataDir: cli.dataDir } : {}),
    ...(cli.captureDir ? { captureDir: cli.captureDir } : {}),
    ...(cli.stateDir ? { stateDir: cli.stateDir } : {}),
  });
  const result = runMoveWhatsApp({
    v1,
    v2Dir: cli.v2Dir,
    checkV1After: cli.checkV1After,
    ...(cli.extra['session-path'] ? { sessionPathOverride: cli.extra['session-path'] } : {}),
    ...(cli.extra['bridge-bin'] ? { bridgeBin: cli.extra['bridge-bin'] } : {}),
  });
  const text = JSON.stringify(result, null, 2) + '\n';
  if (cli.outPath) {
    mkdirSync(dirname(cli.outPath), { recursive: true });
    writeFileSync(cli.outPath, text, 'utf8');
  } else {
    process.stdout.write(text);
  }
}
