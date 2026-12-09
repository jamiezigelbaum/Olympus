// Runs L0's Amendment 15 Gate target-by-name conformance suite against L12's GateModule.

import {
  DEFAULT_LIMITS,
  type DisambiguationCandidate,
  type ModelRouter,
} from '@olympus/memory-core';
import { makeTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../../memory-core/conformance/store.ts';
import { runGateManageNameConformance } from '../../conformance/gate-manage-names.ts';
import type { EnginePolicy, ManageExecutor } from '../../src/contracts.ts';
import type { ManageOperation } from '../../src/engine/api-types.ts';
import { createGate } from '../../src/gate/index.ts';
import { createLocalFallbackVerbs, openLocalFallbackStore } from './harness/local-store-verbs.ts';
import { owner } from './must-hold/fixture.ts';

const noopModels: ModelRouter = {
  run: () => Promise.reject(new Error('Unexpected model call in manage-names conformance')),
  getActiveModel: () => null,
  listJobAssignments: () => [],
};

runGateManageNameConformance(async () => {
  const tmp = await makeTempDir('olympus-l12-a15-');
  const limits = Object.freeze({ ...DEFAULT_LIMITS });
  const store = await openLocalFallbackStore(tmp.dir, {
    limits,
    secretScreen: createScriptedSecretScreen('SECRET_NONE'),
  });
  const account = await store.upsertAccount({
    source: 'synthetic-source',
    external_account_id: 'a15-acct',
    display_name: 'A15 Account',
  });
  const uniqueFolder = await store.upsertFolder({
    account_id: account.id,
    external_id: 'f-unique',
    name: 'Receipts 2026',
  });
  const ambigA = await store.upsertFolder({
    account_id: account.id,
    external_id: 'f-ambig-a',
    name: 'Project Alpha Notes',
  });
  const ambigB = await store.upsertFolder({
    account_id: account.id,
    external_id: 'f-ambig-b',
    name: 'Project Beta Notes',
  });
  const exactPerson = await store.upsertPerson({ display_name: 'René' });
  const partialPerson = await store.upsertPerson({ display_name: 'René Laurent' });
  const maybePerson = await store.upsertPerson({ display_name: 'Samir Patel' });

  const baseVerbs = createLocalFallbackVerbs({ store, models: noopModels, limits });
  const verbs = {
    ...baseVerbs,
    async resolveNames(
      scope: Parameters<typeof baseVerbs.resolveNames>[0],
      query: string,
      kinds: readonly DisambiguationCandidate['kind'][],
    ): Promise<readonly DisambiguationCandidate[]> {
      const found = await baseVerbs.resolveNames(scope, query, kinds);
      return found.map((c) => (c.id === maybePerson.id ? { ...c, possibly_same: true } : c));
    },
  };

  const executorCalls: ManageOperation[] = [];
  const recordingExecutor: ManageExecutor = {
    handles: (op) => op.action === 'setup' || op.action === 'privacy' || op.action === 'people',
    async execute(op, _caller, tap) {
      if (tap === 'check') return { status: 'no_tap_needed' };
      executorCalls.push(structuredClone(op));
      if (op.action === 'setup') {
        return {
          status: 'settled',
          outcome: { status: 'done', action: 'setup', summary: 'Updated' },
        };
      }
      if (op.action === 'privacy') {
        return {
          status: 'settled',
          outcome: { status: 'done', action: 'privacy', summary: 'Updated' },
        };
      }
      return {
        status: 'settled',
        outcome: { status: 'done', action: 'people', summary: 'Updated' },
      };
    },
  };

  const gate = createGate({
    verbs,
    policy: {
      get: (): EnginePolicy => ({
        version: 1,
        policy_prompt: '',
        secure_send_mode: 'send_it',
        owner_direct_send_target: 'owner:test',
        spending_caps_microusd: {},
        approved_limit_raises: {},
        updated_at: 0,
      }),
    },
    settings: recordingExecutor,
    limits,
    nowMs: Date.now,
    store,
    dataDir: tmp.dir,
  });

  return {
    harness: {
      gate,
      ownerCaller: owner(),
      getExecutorCalls: () => executorCalls,
      async cleanup() {
        await store.close();
        await tmp.cleanup();
      },
    },
    fixture: {
      uniqueFolder: { name: uniqueFolder.name, id: uniqueFolder.id },
      ambiguousFolder: {
        query: 'Project',
        expectedIds: [ambigA.id, ambigB.id],
      },
      exactVsPartialPerson: {
        query: 'rene',
        exactId: exactPerson.id,
        exactTitle: exactPerson.display_name,
        partialId: partialPerson.id,
      },
      possiblySamePerson: {
        query: 'Samir',
        id: maybePerson.id,
      },
    },
  };
}, 'L12 Gate (manage by name)');
