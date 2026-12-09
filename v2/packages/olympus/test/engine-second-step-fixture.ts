import { createHash, randomUUID } from 'node:crypto';
import type { CredentialStore, Store, SurfaceKind } from '@olympus/memory-core';
import {
  EngineApiError,
  type Gate,
  type GateEngineDeps,
  type SignInDoor,
  type TapProof,
} from '../src/contracts.ts';
import { type EngineDaemonConfig, startEngineDaemon } from '../src/engine/index.ts';
import type { resolveInstall } from '../src/install-defaults.ts';
import type { folderHoldOnPort } from './engine-folder-hold-fixture.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
  createTestWebAuthnVerifier,
} from './engine-test-helpers.ts';
import { refusingGate, turn } from './engine-wall-fixture.ts';

export const origin = 'http://localhost';
export const phrase = 'A synthetic phrase for this daemon fixture';
export const source = 'fixture-source-a';
export const otherSource = 'fixture-source-b';
export const pushBody = {
  source,
  account_id: 'fixture-account',
  part: 'fixture-part',
  batch: { items: [] },
};
export const agentName = 'fixture secure agent';
export const bearerPrefix = 'oly_';
// A SHA-256 digest encoded as base64url has the same wire length as an issued bearer.
const exemplar = createHash('sha256').update('fixture').digest('base64url');
export const bearerForm = new RegExp(
  `\\b${bearerPrefix}[A-Za-z0-9_-]{${exemplar.length}}(?![A-Za-z0-9_-])`,
);

type Grant = { kind: 'surface' } | { kind: 'ingest'; source: string };
type FixtureEngine = Awaited<ReturnType<typeof startEngineDaemon>>;

export async function issue(
  engine: FixtureEngine,
  surface: SurfaceKind,
  options: { grant?: Grant; revoked?: boolean; secure?: boolean } = {},
) {
  const grant = options.grant ?? { kind: 'surface' };
  const input = {
    surface,
    grant,
    scope: grant.kind,
    ingest_source: grant.kind === 'ingest' ? grant.source : undefined,
    label: options.secure ? agentName : surface,
    is_secure_model_agent: options.secure ?? false,
  };
  const issued = await engine.tokens.issue(input);
  if (options.revoked) await engine.tokens.revoke(issued.record.id);
  return issued.token;
}

export async function storeDamagedBearer(
  credentials: CredentialStore,
  id: string,
  grant?: { kind: 'ingest'; source?: string },
) {
  const token = bearerPrefix + createHash('sha256').update(randomUUID()).digest('base64url');
  const record = {
    id,
    surface: 'cli',
    label: id,
    created_at: 1,
    revoked_at: null,
    is_secure_model_agent: false,
    may_vouch_owner_turn: false,
    approval_channels: [],
  };
  await credentials.set(
    `surface_token:${id}`,
    JSON.stringify({
      record,
      token_hash: createHash('sha256').update(token).digest('hex'),
      grant,
      scope: 'ingest',
      ingest_source: grant?.source,
    }),
  );
  return token;
}

export function recordMethods(target: object, part: string, calls: string[]) {
  for (const [name, method] of Object.entries(target)) {
    if (typeof method !== 'function') continue;
    Reflect.set(target, name, (...args: unknown[]) => {
      calls.push(`${part}.${name}`);
      return Reflect.apply(method, target, args);
    });
  }
}

export async function startSecondStep(
  dataDir: string,
  options: {
    credentials?: CredentialStore;
    signInDoor?: SignInDoor;
    createGate?: EngineDaemonConfig['deps']['gate']['createGate'];
    calls?: string[];
    observePush?: (source: string) => void;
    onQueueStart?: () => Promise<void>;
    nowMs?: () => number;
    restart?: EngineDaemonConfig['restart'];
    tap?: TapProof;
    includePolicyPrompt?: boolean;
    install?: ReturnType<typeof resolveInstall>;
    holdDataFolder?: ReturnType<typeof folderHoldOnPort>;
  } = {},
) {
  const { deps } = createFakeEngineHarness({
    dataDir,
    credentials: options.credentials,
    signInDoor: options.signInDoor,
  });
  const install = options.install ?? (await allocateTestInstall(dataDir));
  return startEngineDaemon({
    ...install,
    dashboardBaseUrl: `http://localhost:${install.port}`,
    holdDataFolder: options.holdDataFolder ?? createMemoryFolderHolder(),
    allowedOrigins: [origin],
    passkeyVerifier: createTestWebAuthnVerifier(),
    nowMs: options.nowMs,
    restart: options.restart ?? (() => {}),
    deps: {
      ...deps,
      queue: {
        ...deps.queue,
        createQueue(input) {
          const queue = deps.queue.createQueue(input);
          return {
            ...queue,
            async start() {
              await options.onQueueStart?.();
              await queue.start();
            },
          };
        },
      },
      async createExecutors(execDeps) {
        const res = await deps.createExecutors(execDeps);
        const signInDoor = 'signInDoor' in res ? res.signInDoor : undefined;
        if (options.calls && signInDoor) recordMethods(signInDoor, 'signIn', options.calls);
        return res;
      },
      async ingest(postGate) {
        const base = await deps.ingest(postGate);
        const wrapped = {
          async ingest(...args: Parameters<typeof base.ingest>) {
            options.observePush?.(args[0].source);
            return base.ingest(...args);
          },
        };
        if (options.calls) recordMethods(wrapped, 'ingest', options.calls);
        return wrapped;
      },
      async statusParts(postGate) {
        const base = await deps.statusParts(postGate);
        if (options.calls) recordMethods(base, 'status', options.calls);
        return base;
      },
      openStore: async () => ({ close: async () => {} }) as Store,
      gate: {
        ...deps.gate,
        createGate(engine) {
          if (options.calls) {
            for (const executor of engine.executors) {
              recordMethods(executor, 'settings', options.calls);
            }
          }
          return (
            options.createGate?.(engine) ??
            settingsGate(engine, options.tap ?? 'given', options.includePolicyPrompt ?? false)
          );
        },
      },
    },
  });
}

function settingsGate(engine: GateEngineDeps, tap: TapProof, includePolicyPrompt: boolean): Gate {
  return {
    ...refusingGate,
    async needsYou() {
      return [];
    },
    async manage(...[caller, operation, callId]: Parameters<Gate['manage']>) {
      if (operation.action === 'status' && operation.detail === 'summary') {
        // Expose the frozen policy reader through this fixture gate for the restart check.
        const policy = engine.policy.get();
        return {
          status: 'done' as const,
          action: 'setup' as const,
          summary: policy.secure_send_mode,
          ...(includePolicyPrompt ? { detail: { policy_prompt: policy.policy_prompt } } : {}),
        };
      }
      const executor = engine.executors.find((part) => part.handles(operation));
      if (!executor) {
        throw new EngineApiError('not_found', 'No fixture executor for this operation');
      }
      const result = await executor.execute(
        operation,
        {
          ...turn,
          ...caller.turn,
          surface: caller.token.surface,
          surface_token_id: caller.token.id,
          is_secure_model_agent: caller.token.is_secure_model_agent,
        },
        tap,
        callId,
      );
      if (result.status === 'needs_tap') {
        return { status: 'done' as const, action: 'setup' as const, summary: result.status };
      }
      if (result.status !== 'settled') throw new Error('Expected a settled setting');
      return result.outcome;
    },
  };
}
