// Crash-safety test for policy.json (kill -9), startup read-before-background order (P16),
// gate-minted background ReadScope (Freeze Review D), service files, and doctor (R17).

import { spawn } from 'node:child_process';
import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isMintedReadScope, LEVEL_SECURE } from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  ENGINE_V1_ROUTES,
  type HealthResponse,
  type ManageResponse,
} from '../src/engine/api-types.ts';
import {
  renderLaunchdAgentPlist,
  renderSystemdUserUnit,
  resetEngineUnlock,
  startEngineDaemon,
} from '../src/engine/index.ts';
import { createPolicyStore } from '../src/engine/policy.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
  createSoftAuthenticator,
  createTestWebAuthnVerifier,
} from './engine-test-helpers.ts';

describe('policy.json crash safety, daemon startup, service files, and doctor', () => {
  test('policy.json acknowledged write survives immediate SIGKILL (kill -9)', async () => {
    await withTempDir('olympus-l4-kill9-', async (dir) => {
      const policyModule = resolve(import.meta.dirname, '../src/engine/policy.ts');
      const script = `
        import { createPolicyStore } from ${JSON.stringify(policyModule)};
        const store = await createPolicyStore(${JSON.stringify(dir)});
        await store.transact(() => ({
          write: true,
          patch: {
            policy_prompt: 'Keep medical and legal files secure',
            secure_send_mode: 'ask_me_first',
            owner_direct_send_target: 'tg:owner-synthetic-42',
            spending_caps_microusd: { synthetic_bucket: 750000 },
          },
          result: undefined,
        }));
        process.stdout.write('ACK\\n');
        setInterval(() => {}, 10000);
      `;

      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      await new Promise<void>((resolveAck, rejectAck) => {
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (out.includes('ACK')) resolveAck();
        });
        child.stderr.on('data', (chunk: Buffer) => {
          err += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          if (!out.includes('ACK'))
            rejectAck(new Error(`Child exited early (${String(code)}): ${err}`));
        });
      });

      // Immediately kill -9 the writer process right after write acknowledgment.
      child.kill('SIGKILL');
      await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));

      // Fresh PolicyStore reads exact acknowledged state with zero leftover .tmp files.
      const reopened = await createPolicyStore(dir);
      const p = reopened.get();
      expect(p.policy_prompt).toBe('Keep medical and legal files secure');
      expect(p.secure_send_mode).toBe('ask_me_first');
      expect(p.owner_direct_send_target).toBe('tg:owner-synthetic-42');
      expect(p.spending_caps_microusd.synthetic_bucket).toBe(750_000);

      const files = await readdir(dir);
      expect(files).toEqual(['policy.json']);
    });
  });

  test('P16 & Freeze Review D: daemon serves reads before background queue finishes and passes gate-minted scope', async () => {
    await withTempDir('olympus-l4-start-', async (dir) => {
      const harness = createFakeEngineHarness({ dataDir: dir, queueStartDelayMs: 120 });
      const receivedJudgeScopes: unknown[] = [];

      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        deps: {
          ...harness.deps,
          onBackgroundScope: (scope) => receivedJudgeScopes.push(scope),
        },
      });
      try {
        // Immediately ready for health + list BEFORE queue start finishes!
        expect(harness.queueEvents).not.toContain('start:end');
        const hAnon = (await (await fetch(`${daemon.url}${ENGINE_V1_ROUTES.health}`)).json()) as {
          status: string;
        };
        expect(hAnon).toEqual({ status: 'ok' });

        const tok = (await daemon.tokens.issue({ surface: 'openclaw', label: 'Plugin' })).token;
        const h = (await (
          await fetch(`${daemon.url}${ENGINE_V1_ROUTES.health}`, {
            headers: { Authorization: `Bearer ${tok}` },
          })
        ).json()) as HealthResponse;
        expect(h.status).toBe('ok');
        expect(h.ready_for_reads).toBe(true);
        const listRes = await fetch(`${daemon.url}${ENGINE_V1_ROUTES.verbList}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            input: { kind: 'items' },
            turn: {
              session_id: 's1',
              session_kind: 'owner_dm',
              sender_is_owner: true,
              supports_direct_send: true,
              approval_channel: 'openclaw_card',
            },
          }),
        });
        expect(listRes.status).toBe(200);

        // Verify factory composition (Amendment 2): QueueDeps received the single gate-minted elevatedScope,
        // VerbsDeps received store/models/vectorIndex/limits/connectorRegistry and freshness wired to queue.
        expect(harness.capturedQueueDeps).not.toBeNull();
        expect(harness.capturedQueueDeps?.elevatedScope).toBe(harness.backgroundScopes[0]);
        expect(harness.capturedQueueDeps?.credentialStore).toBe(harness.deps.credentials);
        expect(harness.capturedQueueDeps?.models).toBe(harness.deps.models);
        expect(harness.capturedVerbsDeps).not.toBeNull();
        expect(harness.capturedVerbsDeps?.store).toBe(harness.capturedQueueDeps?.store);
        expect(daemon.queue).not.toBeNull();
        expect(harness.capturedVerbsDeps?.freshness).toBe(daemon.queue ?? undefined);

        // /v1/status reads content-free stage counts directly from Queue.status().
        harness.queueStages.extract = { pending: 2, in_flight: 1, retrying: 0, parked: 0 };
        harness.queueStages.judge = { pending: 4, in_flight: 1, retrying: 1, parked: 0 };
        harness.queueStages.embed = { pending: 3, in_flight: 0, retrying: 0, parked: 0 };
        const stRes = await fetch(`${daemon.url}${ENGINE_V1_ROUTES.status}`, {
          headers: { Authorization: `Bearer ${tok}` },
        });
        expect(stRes.status).toBe(200);
        const stJson = (await stRes.json()) as Extract<ManageResponse, { action: 'status' }>;
        expect(stJson.data.in_progress.extracting).toBe(3);
        expect(stJson.data.in_progress.judging).toBe(6);
        expect(stJson.data.in_progress.embedding).toBe(3);

        // Wait for background startup to complete and verify the ONE gate-minted scope was passed to queue & judge hook.
        await new Promise((r) => setTimeout(r, 160));
        expect(harness.queueEvents).toContain('start:begin:10');
        expect(harness.queueEvents).toContain('start:end');
        expect(harness.backgroundScopes).toHaveLength(1);
        expect(receivedJudgeScopes).toHaveLength(1);
        expect(receivedJudgeScopes[0]).toBe(harness.backgroundScopes[0]);
        expect(isMintedReadScope(harness.backgroundScopes[0])).toBe(true);
        expect(harness.backgroundScopes[0]?.maxLevel).toBe(LEVEL_SECURE);
      } finally {
        await daemon.stop();
      }
      expect(harness.queueEvents).toContain('stop');
      expect(harness.lifecycleEvents).toEqual(['queue:stop', 'store:close']);
    });
  });

  test('service files (systemd & launchd) and doctor report tokens, passkeys with add day, and R17 warning', async () => {
    const unit = renderSystemdUserUnit({
      execPath: '/usr/local/bin/olympus-engine',
      dataDir: '/var/lib/olympus',
      port: 41_900,
    });
    expect(unit).toContain('ExecStart=/usr/local/bin/olympus-engine');
    expect(unit).toContain('OLYMPUS_DATA_DIR=/var/lib/olympus');
    expect(unit).toContain('OLYMPUS_PORT=41900');
    expect(unit).toContain('UMask=0077');

    const plist = renderLaunchdAgentPlist({
      execPath: '/usr/local/bin/olympus-engine',
      dataDir: '/Users/demo/Library/Application Support/Olympus2',
      port: 41_900,
    });
    expect(plist).toContain('<string>ai.olympusplugin.engine</string>');
    expect(plist).toContain('<key>OLYMPUS_DATA_DIR</key>');
    expect(plist).toContain('<string>41900</string>');

    await withTempDir('olympus-l4-doctor-', async (dir) => {
      const fixedNow = Date.UTC(2026, 11, 8, 18, 0, 0);
      const harness = createFakeEngineHarness({ dataDir: dir, unsandboxedDetected: true });
      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        deps: harness.deps,
        passkeyVerifier: createTestWebAuthnVerifier(),
        nowMs: () => fixedNow,
      });
      try {
        const dashTok = (await daemon.tokens.issue({ surface: 'dashboard', label: 'Dash' })).token;
        const origin = `http://localhost:${daemon.port}`;
        const auth = createSoftAuthenticator('localhost', origin);
        const ch = await daemon.unlock.createChallenge({
          purpose: 'register',
          origin,
          label: 'YubiKey',
          sessionCookie: null,
        });
        await daemon.unlock.verifyPasskey({
          challenge_id: ch.challenge_id,
          response_json: auth.register(ch.challenge),
          sessionCookie: null,
        });

        const res = await fetch(`${daemon.url}${ENGINE_V1_ROUTES.manage}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dashTok}` },
          body: JSON.stringify({
            operation: { action: 'doctor' },
            turn: {
              session_id: 'd1',
              session_kind: 'dashboard',
              sender_is_owner: true,
              supports_direct_send: false,
              approval_channel: 'approval_page',
            },
          }),
        });
        expect(res.status).toBe(200);
        const doc = (await res.json()) as {
          checks: Array<{ name: string; status: string; message: string }>;
          passkeys: Array<{ label: string; created_at: number }>;
        };
        expect(doc.checks.find((c) => c.name === 'engine')?.status).toBe('ok');
        expect(doc.checks.find((c) => c.name === 'store')?.status).toBe('ok');
        expect(doc.checks.find((c) => c.name === 'surface_tokens')?.status).toBe('ok');
        expect(doc.checks.find((c) => c.name === 'passkeys')?.message).toContain('2026-12-08');
        expect(doc.checks.find((c) => c.name === 'os_shell_isolation')?.status).toBe('warn');
        expect(doc.checks.find((c) => c.name === 'os_shell_isolation')?.message).toContain(
          'cannot inspect',
        );
        expect(doc.checks.find((c) => c.name === 'journal_clear')).toBeUndefined();
        expect(doc.passkeys).toHaveLength(1);
        expect(doc.passkeys[0]?.label).toBe('YubiKey');

        // Amendment 16: when Queue.status().journal_clear_owed_since is non-null, doctor warns in plain words.
        const owedAt = Date.UTC(2026, 11, 8, 17, 30, 0);
        harness.journalClearOwedSince = owedAt;
        const docOwedRes = await fetch(`${daemon.url}${ENGINE_V1_ROUTES.manage}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${dashTok}` },
          body: JSON.stringify({
            operation: { action: 'doctor' },
            turn: {
              session_id: 'd1',
              session_kind: 'dashboard',
              sender_is_owner: true,
              supports_direct_send: false,
              approval_channel: 'approval_page',
            },
          }),
        });
        expect(docOwedRes.status).toBe(200);
        const docOwed = (await docOwedRes.json()) as {
          checks: Array<{ name: string; status: string; message: string }>;
        };
        const journalWarn = docOwed.checks.find((c) => c.name === 'journal_clear');
        expect(journalWarn?.status).toBe('warn');
        expect(journalWarn?.message).toContain('Secret');
        expect(journalWarn?.message).toContain('journal');
        expect(journalWarn?.message).toContain('another program');
        expect(journalWarn?.message).toContain(new Date(owedAt).toISOString());
      } finally {
        await daemon.stop();
      }
    });
  });

  test('tokens.revoke takes only a token id and daemon requires absolute dataDir and homeDir (Amendment 22)', async () => {
    await withTempDir('olympus-l4-third-step-', async (dir) => {
      const fakeHome = join(dir, 'fake-home');
      await mkdir(join(fakeHome, '.codex'), { recursive: true });
      const dataDir = join(dir, 'data');
      await mkdir(dataDir, { recursive: true });

      const harness = createFakeEngineHarness({ dataDir });
      // Remove test override so doctor uses defaultInspectUnsandboxedShell(homeDir).
      const { inspectUnsandboxedShell: _unused, ...depsWithoutShellOverride } = harness.deps;

      const install = await allocateTestInstall(dataDir);
      const holdDataFolder = createMemoryFolderHolder();
      await expect(
        startEngineDaemon({
          ...install,
          holdDataFolder,
          dataDir: 'relative/data',
          deps: depsWithoutShellOverride,
        }),
      ).rejects.toThrow(/absolute/i);
      await expect(
        startEngineDaemon({
          ...install,
          holdDataFolder,
          homeDir: 'relative/home',
          deps: depsWithoutShellOverride,
        }),
      ).rejects.toThrow(/absolute/i);
      await expect(resetEngineUnlock('relative/data', holdDataFolder)).rejects.toThrow(/absolute/i);
      await expect(
        Reflect.apply(startEngineDaemon, undefined, [
          { ...install, deps: depsWithoutShellOverride },
        ]),
      ).rejects.toThrow(/holdDataFolder/i);
      await expect(Reflect.apply(resetEngineUnlock, undefined, [dataDir])).rejects.toThrow(
        /holdDataFolder/i,
      );

      const daemon = await startEngineDaemon({
        ...install,
        holdDataFolder,
        homeDir: fakeHome,
        deps: depsWithoutShellOverride,
      });
      try {
        const agent = await daemon.tokens.issue({
          surface: 'openclaw',
          label: 'Synthetic Agent Name',
          is_secure_model_agent: true,
        });
        // Name/label does NOT revoke; only exact token id does.
        expect(await daemon.tokens.revoke('Synthetic Agent Name')).toBe(false);
        expect(await daemon.tokens.authenticate(agent.token)).not.toBeNull();
        expect(await daemon.tokens.revoke(agent.record.id)).toBe(true);
        expect(await daemon.tokens.authenticate(agent.token)).toBeNull();

        // Doctor checks the handed-in homeDir for .openclaw / .claude / .codex existence only.
        const cli = await daemon.tokens.issue({ surface: 'cli', label: 'CLI' });
        const docRes = await fetch(`${daemon.url}${ENGINE_V1_ROUTES.manage}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cli.token}` },
          body: JSON.stringify({
            operation: { action: 'doctor' },
            turn: {
              session_id: 'c1',
              session_kind: 'cli',
              sender_is_owner: false,
              supports_direct_send: false,
              approval_channel: 'approval_page',
            },
          }),
        });
        expect(docRes.status).toBe(200);
        const doc = (await docRes.json()) as {
          checks: Array<{ name: string; status: string; message: string }>;
        };
        const shell = doc.checks.find((c) => c.name === 'os_shell_isolation');
        expect(shell?.status).toBe('warn');
        expect(shell?.message).toContain(join(fakeHome, '.codex'));
      } finally {
        await daemon.stop();
      }
    });
  });

  test('startup stops and names policy.json when approval reconciliation cannot write it', async () => {
    await withTempDir('olympus-l4-reconcile-ro-', async (dir) => {
      const install = await allocateTestInstall(dir);
      const policyPath = join(dir, 'policy.json');
      await writeFile(
        policyPath,
        `${JSON.stringify(
          {
            version: 1,
            policy_prompt: '',
            secure_send_mode: 'send_it',
            owner_direct_send_target: null,
            spending_caps_microusd: {},
            approved_limit_raises: { PRIVATE_MODEL_RAW_SECURE_ITEMS_PER_TURN: 5 },
            updated_at: 1,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      const holdDataFolder = createMemoryFolderHolder();
      await chmod(dir, 0o500);
      try {
        await expect(
          startEngineDaemon({
            ...install,
            holdDataFolder,
            deps: createFakeEngineHarness({ dataDir: dir }).deps,
          }),
        ).rejects.toThrow(/policy\.json/);
      } finally {
        await chmod(dir, 0o700);
      }
      // Failed startup must have released the folder hold.
      const afterFailedStart = holdDataFolder(dir);
      expect(afterFailedStart.released).toBe(false);
      afterFailedStart.release();
    });
  });

  test('writeFileAtomic reports temp-file unlink failure with the primary error', async () => {
    await withTempDir('olympus-l4-atomic-cleanup-', async (dir) => {
      const policyModule = resolve(import.meta.dirname, '../src/engine/policy.ts');
      const target = join(dir, 'policy.json');
      const script = `
        const fs = require('node:fs/promises');
        const origUnlink = fs.unlink;
        let capturedTmp = '';
        fs.rename = async (from) => {
          capturedTmp = String(from);
          throw Object.assign(new Error('primary rename failed'), { code: 'EACCES' });
        };
        fs.unlink = async (p) => {
          if (String(p) === capturedTmp) {
            throw Object.assign(new Error('temp unlink failed'), { code: 'EPERM' });
          }
          return origUnlink(p);
        };
        const { writeFileAtomic } = await import(${JSON.stringify(policyModule)});
        try {
          await writeFileAtomic(${JSON.stringify(target)}, '{"ok":true}\\n');
          process.exit(2);
        } catch (err) {
          const out = {
            isAggregate: err instanceof AggregateError,
            message: err instanceof Error ? err.message : String(err),
            count: err instanceof AggregateError ? err.errors.length : 0,
          };
          process.stdout.write(JSON.stringify(out));
        } finally {
          if (capturedTmp) await origUnlink(capturedTmp).catch(() => {});
        }
      `;
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (res, rej) => {
          const child = spawn(process.execPath, ['-e', script], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
          });
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          child.once('error', rej);
          child.once('close', (code) => res({ code, stdout, stderr }));
        },
      );
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout) as {
        isAggregate: boolean;
        message: string;
        count: number;
      };
      expect(parsed.isAggregate).toBe(true);
      expect(parsed.count).toBe(2);
      expect(parsed.message).toContain('primary rename failed');
      expect(parsed.message).toContain('temp unlink failed');
    });
  });

  test('daemon.stop runs every step in order, releases folder hold last, and aggregates all errors', async () => {
    await withTempDir('olympus-l4-stop-order-', async (dir) => {
      const install = await allocateTestInstall(dir);
      const events: string[] = [];
      const baseHold = createMemoryFolderHolder();
      const { deps } = createFakeEngineHarness({ dataDir: dir });
      const daemon = await startEngineDaemon({
        ...install,
        holdDataFolder: (targetDir) => {
          const hold = baseHold(targetDir);
          return {
            ...hold,
            release() {
              events.push('hold.release');
              hold.release();
              throw new Error('hold release fault');
            },
          };
        },
        deps: {
          ...deps,
          async openStore(limits) {
            const store = await deps.openStore(limits);
            return {
              ...store,
              close() {
                events.push('store.close');
                store.close();
                throw new Error('store close fault');
              },
            };
          },
          queue: {
            ...deps.queue,
            createQueue(input) {
              const queue = deps.queue.createQueue(input);
              return {
                ...queue,
                async start() {
                  events.push('queue.start');
                  throw new Error('queue start fault');
                },
                async stop() {
                  events.push('queue.stop');
                  throw new Error('queue stop fault');
                },
              };
            },
          },
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      let caught: unknown;
      try {
        await daemon.stop();
      } catch (err) {
        caught = err;
      }

      expect(events).toEqual(['queue.start', 'queue.stop', 'store.close', 'hold.release']);
      expect(caught instanceof AggregateError).toBe(true);
      const messages = (caught as AggregateError).errors.map((e) =>
        e instanceof Error ? e.message : String(e),
      );
      expect(messages).toEqual([
        'queue start fault',
        'queue stop fault',
        'store close fault',
        'hold release fault',
      ]);

      // Hold was released despite every step failing.
      const reacquired = baseHold(dir);
      expect(reacquired.released).toBe(false);
      reacquired.release();
    });
  });
});
