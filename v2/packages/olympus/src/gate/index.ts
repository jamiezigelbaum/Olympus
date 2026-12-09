// GateModule entry point and public gate exports (Amendments 11, 13, 15, 22, Wall 1).

import type { ReadScope } from '@olympus/memory-core';
import type { Gate, GateEngineDeps, GateModule } from '../contracts.ts';
import { createGateBundle, type GateExtraDeps } from './gate.ts';
import { mintBackgroundScope } from './scope.ts';

export { approvedUnitsOf, createApprovalStore, type ApprovalStore } from './approvals.ts';
export { createGateBundle, type GateBundle, type GateExtraDeps, type GateStatus } from './gate.ts';
export { getOwnerTapSpec, OWNER_TAP_OPS, type OwnerTapOpSpec } from './ops.ts';
export {
  ASKER_PERMISSIONS,
  createStandingJobGrantStore,
  STANDING_JOB_GRANTS_FILENAME,
  whoAsks,
  type StandingJobGrantStore,
} from './turn.ts';

export function createGateModule(extras: GateExtraDeps = {}): GateModule {
  let backgroundScope: ReadScope | null = null;
  return {
    mintEngineBackgroundReadScope: () => (backgroundScope ??= mintBackgroundScope()),
    createGate: (engine: GateEngineDeps): Gate => createGateBundle({ ...extras, ...engine }).gate,
  };
}

let moduleBackgroundScope: ReadScope | null = null;

export const mintEngineBackgroundReadScope = (): ReadScope =>
  (moduleBackgroundScope ??= mintBackgroundScope());

export const createGate = (engine: GateEngineDeps & GateExtraDeps): Gate =>
  createGateBundle(engine).gate;
