import { createHash } from 'node:crypto';
import { expect, withTempDir } from '../../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../../../memory-core/test/fixtures/secret-screen.ts';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  type CreateVerbs,
  type ModelJob,
  type ModelJobInputMap,
  type ModelJobOutputMap,
  type ModelRouter,
  type ModelRunResult,
  type OwnerRule,
  type SortVerdictLevel,
  type Store,
  type TurnFacts,
  type UpsertItemInput,
  type VerbOutcome,
  type Verbs,
  type VerbsDeps,
} from '../../../../memory-core/src/index.ts';
import type {
  EnginePolicy,
  Gate,
  GateCaller,
  GateModule,
  ManageExecutor,
} from '../../../src/contracts.ts';

import { createGateBundle, type GateBundle } from '../../../src/gate/index.ts';

export const limits = Object.freeze({ ...DEFAULT_LIMITS });
// These observers target individual fixtures. The Store dependency may still return an array
// until its implementation of Amendment 41 lands.
export async function readFixtureRules(
  store: Store,
  filter: Parameters<Store['listOwnerRules']>[0],
): Promise<readonly OwnerRule[]> {
  const page = await store.listOwnerRules(filter, { limit: limits.STORE_PAGE_ROWS });
  if (Array.isArray(page)) return page;
  expect(page.next_cursor).toBeNull();
  return page.rules;
}

export const topic = 'orchard';
export const privateText = `${topic} privatecanary résumé 🍐\r\n\r\n  indented notes\r\n`;
export const secureText = `${topic} securecanary`;
export const secretText = `${topic} secretcanary`;
export const ownerTarget = 'owner:fixture';
const source = 'synthetic-source';

export function owner(turn: Partial<TurnFacts> = {}): GateCaller {
  return {
    token: {
      id: 'registered-host',
      surface: 'openclaw',
      label: 'Fixture host',
      is_secure_model_agent: false,
      may_vouch_owner_turn: true,
      approval_channels: ['openclaw'],
      created_at: 0,
      revoked_at: null,
    },
    turn: {
      session_id: 'fixture-session',
      turn_id: 'fixture-turn',
      session_kind: 'owner_dm',
      sender_is_owner: true,
      supports_direct_send: true,
      approval_channel: 'openclaw_card',
      ...turn,
    },
    unlock: { unlocked: false, fresh_touch: false },
  };
}

export function done<T>(outcome: VerbOutcome<T>): { readonly status: 'done' } & T {
  if (outcome.status !== 'done') {
    throw new Error(`Expected settled verb, got ${JSON.stringify(outcome)}`);
  }
  return outcome;
}

export function required<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) {
    throw new Error('Expected the response to contain a value');
  }
  return value;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function recordingRouter(recorded: unknown[], answerText?: string): ModelRouter {
  const handlers: {
    [J in ModelJob]?: (input: ModelJobInputMap[J]) => ModelJobOutputMap[J];
  } = {
    embed: ({ items }) => ({
      vectors: items.map(({ id }) => ({ id, vector: new Float32Array([1]), dim: 1 })),
    }),
    rerank: ({ documents }) => ({
      results: documents.map(({ id }) => ({ id, score: 1 })),
    }),
    answer: ({ evidence }) => ({
      text: answerText ?? evidence.map(({ text }) => text).join('\n'),
      citations: evidence.map(({ item_id, start_char, end_char }) => ({
        item_id,
        start_char,
        end_char,
      })),
    }),
  };
  return {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      recorded.push({ job, input });
      const handler = handlers[job];
      if (!handler) {
        throw new Error(`Unexpected fixture model job: ${job}`);
      }
      return {
        job,
        output: handler(input),
        model_short_name: 'fixture-model',
        provider: 'fixture',
        latency_ms: 0,
        spend: { bucket: 'fixture', cost_microusd: 0 },
      };
    },
    getActiveModel: () => null,
    listJobAssignments: () => [],
  };
}

export interface Fixture {
  readonly gate: Gate;
  makeGate(storeOverride?: Store): Gate;
  makeGateBundle(nowMs: () => number): GateBundle;
  readonly store: Store;
  readonly modelInputs: unknown[];
  readonly importRoot: string;
  readonly dataDir: string;
  put(key: string, text: string, patch?: Partial<UpsertItemInput>): ReturnType<Store['upsertItem']>;
  judge(item: Awaited<ReturnType<Store['upsertItem']>>, level: SortVerdictLevel): Promise<void>;
}

interface Options {
  readonly dataDir?: string;
  readonly mode?: EnginePolicy['secure_send_mode'];
  readonly settings?: ManageExecutor;
  readonly answerText?: string;
  readonly wrapVerbs?: (verbs: Verbs) => Verbs;
  readonly requireRealVerbs?: boolean;
  readonly freshness?: VerbsDeps['freshness'];
}

import { openLaneStore } from '../harness/open-store.ts';
import { createLocalFallbackVerbs } from '../harness/store-backed-verbs.ts';

async function loadCreateVerbs(requireRealVerbs: boolean): Promise<CreateVerbs> {
  try {
    const verbsModule: { createVerbs: CreateVerbs } = await import(
      // @ts-ignore L10 supplies this module.
      '../../../../memory-core/src/verbs/index.ts'
    );
    return verbsModule.createVerbs;
  } catch (error) {
    if (requireRealVerbs) throw error;
    return createLocalFallbackVerbs;
  }
}

export async function withStore(
  run: (store: Store, dataDir: string) => Promise<void>,
): Promise<void> {
  await withTempDir('olympus-l12-', (dataDir) => withStoreAt(dataDir, run));
}

async function withStoreAt(
  dataDir: string,
  run: (store: Store, dataDir: string) => Promise<void>,
): Promise<void> {
  const store = await openLaneStore(dataDir, {
    limits,
    secretScreen: createScriptedSecretScreen(secretText),
  });
  try {
    await run(store, dataDir);
  } finally {
    await store.close();
  }
}

export async function withGate(options: Options, run: (fixture: Fixture) => Promise<void>) {
  // The composition entry may be adapted here when L12 wires up the frozen GateModule.
  const gateModule: GateModule = await import('../../../src/gate/index.ts');
  const createVerbs = await loadCreateVerbs(options.requireRealVerbs === true);
  const runWithStore =
    options.dataDir === undefined ? withStore : withStoreAt.bind(null, options.dataDir);
  await runWithStore(async (store, dataDir) => {
    const account = await store.upsertAccount({
      source,
      external_account_id: 'fixture-account',
      display_name: 'Fixture account',
    });
    const importRoot = `${dataDir}/imports`;
    const modelInputs: unknown[] = [];
    function verbsFor(verbStore: Store): Verbs {
      const verbs = createVerbs({
        store: verbStore,
        models: recordingRouter(modelInputs, options.answerText),
        freshness: options.freshness,
        limits,
      });
      return options.wrapVerbs?.(verbs) ?? verbs;
    }
    const settings = options.settings ?? {
      handles: () => false,
      execute: () => Promise.reject(new Error('Unexpected settings operation')),
    };
    const engine = {
      store,
      dataDir,
      importRoot,
      dashboardBaseUrl: 'http://localhost',
      limits,
      nowMs: Date.now,
      verbs: verbsFor(store),
      policy: {
        get: (): EnginePolicy => ({
          version: 1,
          policy_prompt: '',
          secure_send_mode: options.mode ?? 'send_it',
          owner_direct_send_target: ownerTarget,
          spending_caps_microusd: {},
          approved_limit_raises: {},
          updated_at: 0,
        }),
      },
      settings,
      executors: [settings],
    };
    const gate = gateModule.createGate(engine);
    await run({
      gate,
      makeGate(storeOverride = store) {
        const deps = {
          ...engine,
          store: storeOverride,
          verbs: storeOverride === store ? engine.verbs : verbsFor(storeOverride),
        };
        return gateModule.createGate(deps);
      },
      makeGateBundle(nowMs) {
        return createGateBundle({ ...engine, nowMs });
      },
      store,
      modelInputs,
      dataDir,
      importRoot,
      put(key, text, patch) {
        const hash = digest(text);
        return store.upsertItem({
          account_id: account.id,
          source,
          external_id: key,
          media_kind: 'document',
          title: key,
          body_text: text,
          body_hash: hash,
          extract_status: 'ready',
          chunks: [
            {
              chunk_index: 0,
              start_char: 0,
              end_char: text.length,
              text,
              text_hash: hash,
              index_version: 'fixture',
            },
          ],
          ...patch,
        });
      },
      async judge(item, level) {
        const verdict = await store.recordJudgeVerdict({
          item_id: item.item_id,
          judged_hash: required(item.body_hash),
          level,
          judge_version: 'fixture',
          model: 'fixture-sort',
        });
        expect(verdict.applied).toBe(true);
        expect(verdict.tier).toBe(level);
      },
    });
  });
}

export async function seedCanaries(fixture: Fixture) {
  const safe = await fixture.put('published notes', privateText);
  await fixture.judge(safe, LEVEL_PRIVATE);
  const secure = await fixture.put('restricted notes', secureText);
  const secret = await fixture.put('sealed notes', secretText);
  expect(secret.secret_detected).toBe(true);
  return [safe.item_id, secure.item_id, secret.item_id] as const;
}

export async function everyVerb(gate: Gate, caller: GateCaller, itemIds: readonly string[]) {
  return {
    list: done(await gate.list(caller, { kind: 'items' })),
    read: done(await gate.read(caller, { item_ids: itemIds })),
    search: done(await gate.search(caller, { query: topic })),
    answer: done(await gate.answer(caller, { question: 'Summarize the notes', item_ids: itemIds })),
  };
}
