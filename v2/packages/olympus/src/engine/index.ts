// Public barrel for @olympus/olympus engine lifecycle and installer functions (Wall 3).

export { type EngineDaemon, type EngineDaemonConfig, startEngineDaemon } from './daemon.ts';
export type {
  EngineConnectorContext,
  EngineConnectorContextInput,
  EngineCreateExecutors,
  EngineCredentialsDeps,
  EngineDataFolderHold,
  EngineDependencies,
  EngineExecutorsDeps,
  EngineExecutorsResult,
  EngineExtractorsDeps,
  EngineModelsContext,
  EnginePostGateDeps,
  EngineQueueConfig,
  EngineQueueExtraDeps,
  EngineSortStageDeps,
  EngineVerbsOptions,
  HoldDataFolder,
  UnsandboxedShellObservation,
} from './deps.ts';
export type { PolicyPatch, PolicyStep, PolicyStore, PolicyWriter } from './policy.ts';
export {
  renderLaunchdAgentPlist,
  renderSystemdUserUnit,
  type ServiceFileOptions,
} from './service-files.ts';
export {
  type AuthenticatedToken,
  createInitialCliToken,
  type IssuedSurfaceToken,
  type IssueTokenInput,
  type TokenGrant,
  type TokenManager,
} from './tokens.ts';
export {
  type PasskeyVerifier,
  resetEngineUnlock,
  type StoredPasskey,
  type UnlockManager,
  type UnlockSessionCheck,
} from './unlock.ts';
