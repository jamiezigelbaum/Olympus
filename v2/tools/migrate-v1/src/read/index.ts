// Public entry point for v1 read-only migrator reader (Wall 4: one door, explicit exports).

export { createV1Reader } from './v1-reader.ts';

export type {
  MigratedOwnerRule,
  MigratedPeopleData,
  V1OwnerRulesOptions,
  V1RuleMatchKind,
  V1RulePlace,
} from './v1-aux.ts';
export type {
  V1LevelPlaceId,
  V1LevelPlaceSpec,
  V1LevelRecord,
  V1MappedClaim,
  V1PlaceContainer,
  V1PlaceDecisionKind,
  V1RecordAbout,
  V1ResolvedLevel,
} from './v1-levels.ts';
export type {
  MigratedBatch,
  MigratedChunk,
  MigratedFolder,
  MigratedItem,
  MigratedItemSettlement,
  MigratedSecretItem,
  MigratedSourceBatch,
  ReadV1Options,
  V1DataRootSnapshot,
  V1ItemParityFact,
  V1LevelPlaceCount,
  V1Reader,
  V1ReaderDeps,
  V1ReadReport,
} from './v1-reader.ts';
export type { V1SourceSpec, V1TierSet, V1TrustDomainName } from './v1-sources.ts';
export type { V1StagedStoreReport } from './v1-sql.ts';
