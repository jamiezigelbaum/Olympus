// GateModule entry point and public gate exports (Amendments 11, 13, 15, 22, Wall 1).

import type { ReadScope } from '@olympus/memory-core';
import type { Gate, GateEngineDeps, GateModule } from '../contracts.ts';
import { createGateBundle, type GateBundle, type GateExtraDeps } from './gate.ts';
import { mintBackgroundScope } from './scope.ts';

export {
  approvedUnitsOf,
  callerBindingKey,
  createApprovalStore,
  hashGateRequest,
  type ApprovalStore,
} from './approvals.ts';
export { createTurnCapTracker, type ReadBudgetInspection, type TurnCapTracker } from './caps.ts';
export { createGateBundle, type GateBundle, type GateExtraDeps } from './gate.ts';
export {
  attachResolvedLabels,
  pickUniqueCandidate,
  resolveManageTargets,
  type ResolveManageResult,
} from './manage-names.ts';
export {
  getOwnerTapSpec,
  OWNER_TAP_OPS,
  resolveImportArchivePath,
  resolveRequiredTapFromTable,
  type GateTapRequirement,
  type OwnerTapOpSpec,
} from './ops.ts';
export { createOwnerRuleEngine, type OwnerRuleEngine } from './rules.ts';
export {
  mintBackgroundScope,
  mintCallerScope,
  mintMetadataScope,
  type GateScopeLevel,
} from './scope.ts';
export {
  ASKER_PERMISSIONS,
  assertCanDecideApproval,
  createStandingJobGrantStore,
  STANDING_JOB_GRANTS_FILENAME,
  whoAsks,
  type AgentTrust,
  type ApprovalDecisionRight,
  type Asker,
  type AskerColumn,
  type AskerKind,
  type AskerPermissions,
  type ScopeRight,
  type StandingJobGrantStore,
} from './turn.ts';

/**
 * Builds a `GateModule` bound to optional composition-root extras (`store`, `dataDir`,
 * `importRoot`, additional `ManageExecutor`s, `dashboardBaseUrl`).
 */
export function createGateModule(extras: GateExtraDeps = {}): GateModule {
  let backgroundScope: ReadScope | null = null;
  return {
    mintEngineBackgroundReadScope(): ReadScope {
      if (backgroundScope === null) {
        backgroundScope = mintBackgroundScope();
      }
      return backgroundScope;
    },
    createGate(engine: GateEngineDeps): Gate {
      return createGateBundle({ ...extras, ...engine }).gate;
    },
  };
}

let moduleBackgroundScope: ReadScope | null = null;

/** Top-level `GateModule.mintEngineBackgroundReadScope` for direct module import. */
export function mintEngineBackgroundReadScope(): ReadScope {
  if (moduleBackgroundScope === null) {
    moduleBackgroundScope = mintBackgroundScope();
  }
  return moduleBackgroundScope;
}

/** Top-level `GateModule.createGate` for direct module import. */
export function createGate(engine: GateEngineDeps & GateExtraDeps): Gate {
  return createGateBundle(engine).gate;
}
