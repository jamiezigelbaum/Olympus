// Runs L0's Amendment 15 Gate target-by-name conformance suite against L12's GateModule.

import { DEFAULT_LIMITS, type DisambiguationCandidate, type Verbs } from '@olympus/memory-core';
import { makeTempDir } from '../../../../testkit.ts';
import { createScriptedSecretScreen } from '../../../memory-core/conformance/store.ts';
import { runGateManageNameConformance } from '../../conformance/gate-manage-names.ts';
import type { EnginePolicy, ManageExecutor } from '../../src/contracts.ts';
import type { ManageOperation } from '../../src/engine/api-types.ts';
import { createGateModule } from '../../src/gate/index.ts';
import { openLaneStore } from './harness/open-store.ts';
import { owner, secretText } from './must-hold/fixture.ts';

const unexpectedVerb = () => Promise.reject(new Error('Unexpected content verb'));

runGateManageNameConformance(async () => {
  const uniqueFolder = { kind: 'folder', id: 'f-unique', title: 'Receipts 2026' } as const;
  const ambigA = { kind: 'folder', id: 'f-alpha', title: 'Project Alpha Notes' } as const;
  const ambigB = { kind: 'folder', id: 'f-beta', title: 'Project Beta Notes' } as const;
  const exactPerson = { kind: 'person', id: 'p-exact', title: 'René' } as const;
  const partialPerson = { kind: 'person', id: 'p-partial', title: 'René Laurent' } as const;
  const maybePerson = {
    kind: 'person',
    id: 'p-maybe',
    title: 'Samir Patel',
    possibly_same: true,
  } as const;
  const candidates = new Map<string, readonly DisambiguationCandidate[]>([
    [uniqueFolder.title, [uniqueFolder]],
    ['Project', [ambigA, ambigB]],
    ['rene', [partialPerson, exactPerson]],
    ['Samir', [maybePerson]],
  ]);

  const verbs: Verbs = {
    list: unexpectedVerb,
    read: unexpectedVerb,
    search: unexpectedVerb,
    answer: unexpectedVerb,
    async resolveNames(_scope, query, kinds) {
      return (candidates.get(query) ?? []).filter(({ kind }) => kinds.includes(kind));
    },
  };

  const executorCalls: ManageOperation[] = [];
  const recordingExecutor: ManageExecutor = {
    handles: (op) => op.action === 'setup' || op.action === 'privacy',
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
      throw new Error(`Unexpected management action: ${op.action}`);
    },
  };

  const { dir: dataDir, cleanup } = await makeTempDir('olympus-l12-manage-names-');
  const store = await openLaneStore(dataDir, {
    limits: DEFAULT_LIMITS,
    secretScreen: createScriptedSecretScreen(secretText),
  }).catch(async (error: unknown) => {
    await cleanup();
    throw error;
  });
  const gate = createGateModule().createGate({
    store,
    dataDir,
    dashboardBaseUrl: 'http://localhost',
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
    executors: [recordingExecutor],
    limits: DEFAULT_LIMITS,
    nowMs: Date.now,
  });

  return {
    harness: {
      gate,
      ownerCaller: owner(),
      getExecutorCalls: () => executorCalls,
      async cleanup() {
        try {
          await store.close();
        } finally {
          await cleanup();
        }
      },
    },
    fixture: {
      uniqueFolder: { name: uniqueFolder.title, id: uniqueFolder.id },
      ambiguousFolder: {
        query: 'Project',
        expectedIds: [ambigA.id, ambigB.id],
      },
      exactVsPartialPerson: {
        query: 'rene',
        exactId: exactPerson.id,
        exactTitle: exactPerson.title,
        partialId: partialPerson.id,
      },
      possiblySamePerson: {
        query: 'Samir',
        id: maybePerson.id,
      },
    },
  };
}, 'L12 Gate (manage by name)');
