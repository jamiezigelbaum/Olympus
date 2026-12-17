import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  createElevatedReadScope,
  type ModelRouter,
} from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES } from '../src/engine/api-types.ts';
import { startComposedEngine } from '../src/engine/main.ts';
import { createCliSurfaceClient, runCli } from '../src/surfaces/cli/main.ts';
import { createEngineSurfaceClient } from '../src/surfaces/mcp/client.ts';

async function getFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('expected numeric port');
  const { port } = addr;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe('scoped export_all surface gating and prioritize_judge end-to-end', () => {
  test('enforces owner tap and surface privacy boundaries on scoped export_all and runs prioritize_judge by name', async () => {
    await withTempDir('olympus-exp-prio-', async (root) => {
      const dataDir = join(root, 'data');
      const binDir = join(root, 'bin');
      const port = await getFreePort();

      // Seed data before starting the engine (single-writer lock on dataDir).
      const seedStore = await openStore(dataDir, {
        limits: DEFAULT_LIMITS,
        secretScreen: createSecretScreen(),
      });
      let happyId = '';
      try {
        const acct = await seedStore.upsertAccount({
          source: 'chat-src',
          part: 'messages',
          external_account_id: 'chat-1',
          display_name: 'Chat',
          status: 'active',
        });
        const happy = await seedStore.upsertConversation({
          account_id: acct.id,
          external_id: 'happy-5th',
          title: 'Happy 5th',
          kind: 'group',
        });
        happyId = happy.id;
        const other = await seedStore.upsertConversation({
          account_id: acct.id,
          external_id: 'other-group',
          title: 'Other Group',
          kind: 'group',
        });

        await seedStore.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          external_id: 'h-pending',
          conversation_id: happy.id,
          media_kind: 'text',
          body_text: 'PENDING_BODY_HAPPY_5TH',
          authored_at: 1_700_000_000_000,
          saved_at: 1_700_000_000_000,
          extract_status: 'ready',
        });
        const priv = await seedStore.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          external_id: 'h-private',
          conversation_id: happy.id,
          media_kind: 'text',
          body_text: 'PRIVATE_BODY_HAPPY_5TH',
          authored_at: 1_710_000_000_000,
          saved_at: 1_710_000_000_000,
          extract_status: 'ready',
        });
        const elevated = createElevatedReadScope({
          maxLevel: LEVEL_SECURE,
          callerId: 'seed',
          reason: 'seed test',
        });
        const privRow = await seedStore.getItem(elevated, priv.item_id);
        await seedStore.recordJudgeVerdict({
          item_id: priv.item_id,
          judged_hash: privRow!.body_hash!,
          level: LEVEL_PRIVATE,
          judge_version: 'v1',
          model: 'test-sort',
          judged_at: 1_710_000_001_000,
        });
        const sec = await seedStore.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          external_id: 'h-secret',
          conversation_id: happy.id,
          media_kind: 'text',
          body_text: 'SECRET_BODY_NEVER_LEAK',
          authored_at: 1_720_000_000_000,
          saved_at: 1_720_000_000_000,
          extract_status: 'ready',
        });
        await seedStore.upsertOwnerRule({
          target_kind: 'item',
          target_id: sec.item_id,
          tier: LEVEL_SECRET,
          rule_kind: 'tier',
          source_origin: 'dashboard',
        });
        await seedStore.upsertItem({
          account_id: acct.id,
          source: 'chat-src',
          external_id: 'other-1',
          conversation_id: other.id,
          media_kind: 'text',
          body_text: 'OTHER_GROUP_BODY',
          authored_at: 1_730_000_000_000,
          saved_at: 1_730_000_000_000,
          extract_status: 'ready',
        });
      } finally {
        await seedStore.close();
      }

      // Hold sort model unavailable so items remain pending_judge while testing export & priority.
      const silentModels: ModelRouter = {
        run: async () => {
          throw new Error('sort paused for test');
        },
        getActiveModel: () => null,
        listJobAssignments: () => [],
      };

      const engine = await startComposedEngine({
        dataDir,
        installBinDir: binDir,
        host: '127.0.0.1',
        port,
        connectors: [],
        createModels: () => silentModels,
        installSignalHandlers: false,
      });

      try {
        const cliIssued = await engine.tokens.issue({ surface: 'cli', label: 'Test CLI' });
        const secureAgentIssued = await engine.tokens.issue({
          surface: 'openclaw',
          label: 'Local Secure Agent',
          is_secure_model_agent: true,
        });
        const privateAgentIssued = await engine.tokens.issue({
          surface: 'openclaw',
          label: 'Private-model Agent',
          is_secure_model_agent: false,
        });
        const dashIssued = await engine.tokens.issue({
          surface: 'dashboard',
          label: 'Test Dashboard',
        });

        const setupRes = await fetch(`${engine.url}${ENGINE_V1_ROUTES.unlockVerifyPhrase}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${dashIssued.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ purpose: 'setup', phrase: 'test-owner-passphrase-1234' }),
        });
        expect(setupRes.status).toBe(200);
        const dashboardCookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

        const approveById = async (approvalId: string): Promise<void> => {
          const decideRes = await fetch(
            `${engine.url}${ENGINE_V1_ROUTES.approvalDecide.replace(':approval_id', approvalId)}`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${dashIssued.token}`,
                cookie: dashboardCookie,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ decision: 'approve', channel: 'dashboard_touch' }),
            },
          );
          expect(decideRes.status).toBe(200);
        };

        // 1. CLI prioritize-judge resolves conversation by name without needing a tap
        const cliClient = createCliSurfaceClient({
          baseUrl: engine.url,
          token: cliIssued.token,
        });
        const prioCli = await runCli(
          ['prioritize-judge', '--conversation', 'Happy 5th', '--json'],
          {
            client: cliClient,
            sessionId: 'cli-sess-1',
          },
        );
        expect(prioCli.exitCode).toBe(0);
        const prioOut = JSON.parse(prioCli.stdout) as {
          summary: string;
          detail: { pending_in_scope: number; targets: { conversation_id: string }[] };
        };
        expect(prioOut.summary).toContain('Happy 5th');
        expect(prioOut.detail.pending_in_scope).toBe(1);
        expect(prioOut.detail.targets[0]!.conversation_id).toBe(happyId);

        const clearCli = await runCli(['prioritize-judge', '--clear', '--json'], {
          client: cliClient,
          sessionId: 'cli-sess-1',
        });
        expect(clearCli.exitCode).toBe(0);

        // 2. CLI scoped export-all prints approval URL + --session-id, then exports non-Secret on re-run
        const cliOutDir = join(root, 'out-cli');
        const cliFirst = await runCli(
          ['export-all', '--out', cliOutDir, '--conversation', 'Happy 5th', '--top-level-only'],
          { client: cliClient },
        );
        expect(cliFirst.exitCode).toBe(0);
        expect(cliFirst.stdout).toContain('Owner approval required:');
        expect(cliFirst.stdout).toContain('Approve in dashboard:');
        const approvalMatch = /Approval ID:\s*(\S+)/.exec(cliFirst.stdout);
        const sessionMatch = /--session-id\s+(\S+)/.exec(cliFirst.stdout);
        expect(approvalMatch?.[1]).toBeTruthy();
        expect(sessionMatch?.[1]).toBeTruthy();
        await approveById(approvalMatch![1]!);

        const cliSecond = await runCli(
          [
            'export-all',
            '--out',
            cliOutDir,
            '--conversation',
            'Happy 5th',
            '--top-level-only',
            '--session-id',
            sessionMatch![1]!,
          ],
          { client: cliClient },
        );
        expect(cliSecond.exitCode).toBe(0);
        expect(cliSecond.stdout).toContain('Exported 2 non-Secret');
        const cliJsonl = readFileSync(join(cliOutDir, 'items.jsonl'), 'utf8');
        expect(cliJsonl).toContain('PENDING_BODY_HAPPY_5TH');
        expect(cliJsonl).toContain('PRIVATE_BODY_HAPPY_5TH');
        expect(cliJsonl).not.toContain('SECRET_BODY_NEVER_LEAK');
        expect(cliJsonl).not.toContain('OTHER_GROUP_BODY');

        // 3. Secure-model local agent gets full non-Secret scoped export after owner tap
        const secureClient = createEngineSurfaceClient({
          baseUrl: engine.url,
          token: secureAgentIssued.token,
          surfaceKind: 'openclaw',
        });
        const secureOutDir = join(root, 'out-secure-agent');
        const secureTurn = {
          session_kind: 'owner_dm' as const,
          session_id: 'oc-secure-1',
          sender_is_owner: true,
          approval_channel: 'openclaw_card' as const,
          supports_direct_send: false,
        };
        const secFirst = await secureClient.manage(
          { action: 'setup', op: 'export_all', out_dir: secureOutDir, conversation_id: happyId },
          secureTurn,
        );
        expect(secFirst.status === 'done' && secFirst.approval_required?.approval_id).toBeTruthy();
        await approveById(
          secFirst.status === 'done' ? secFirst.approval_required!.approval_id : '',
        );
        const secSecond = await secureClient.manage(
          { action: 'setup', op: 'export_all', out_dir: secureOutDir, conversation_id: happyId },
          secureTurn,
        );
        expect(secSecond.status).toBe('done');
        const secJsonl = readFileSync(join(secureOutDir, 'items.jsonl'), 'utf8');
        expect(secJsonl).toContain('PENDING_BODY_HAPPY_5TH');
        expect(secJsonl).toContain('PRIVATE_BODY_HAPPY_5TH');
        expect(secJsonl).not.toContain('SECRET_BODY_NEVER_LEAK');

        // 4. Private-model agent gets Private-only export even after owner tap (Secure/pending bodies withheld!)
        const privateClient = createEngineSurfaceClient({
          baseUrl: engine.url,
          token: privateAgentIssued.token,
          surfaceKind: 'openclaw',
        });
        const privateOutDir = join(root, 'out-private-agent');
        const privateTurn = {
          session_kind: 'owner_dm' as const,
          session_id: 'oc-priv-1',
          sender_is_owner: true,
          approval_channel: 'openclaw_card' as const,
          supports_direct_send: false,
        };
        const privFirst = await privateClient.manage(
          { action: 'setup', op: 'export_all', out_dir: privateOutDir, conversation_id: happyId },
          privateTurn,
        );
        expect(
          privFirst.status === 'done' && privFirst.approval_required?.approval_id,
        ).toBeTruthy();
        await approveById(
          privFirst.status === 'done' ? privFirst.approval_required!.approval_id : '',
        );
        const privSecond = await privateClient.manage(
          { action: 'setup', op: 'export_all', out_dir: privateOutDir, conversation_id: happyId },
          privateTurn,
        );
        expect(privSecond.status).toBe('done');
        const privJsonl = readFileSync(join(privateOutDir, 'items.jsonl'), 'utf8');
        expect(privJsonl).toContain('PRIVATE_BODY_HAPPY_5TH');
        expect(privJsonl).not.toContain('PENDING_BODY_HAPPY_5TH');
        expect(privJsonl).not.toContain('SECRET_BODY_NEVER_LEAK');
        const privManifest = JSON.parse(
          readFileSync(join(privateOutDir, 'export.json'), 'utf8'),
        ) as {
          scope_mode: string;
          withheld_secure_items: number;
          pending_judge_items: number;
        };
        expect(privManifest.scope_mode).toBe('private_only');
        expect(privManifest.withheld_secure_items).toBe(1);
        expect(privManifest.pending_judge_items).toBe(1);
      } finally {
        await engine.stop();
      }
    });
  }, 30_000);
});
