import type { Store } from '../../src/contracts/store.ts';

// Classify writes by the inputs to live-item resolution. Secret screening ends a row;
// a clean rescreen changes only the screening stamp, which the resolver does not read.
export const resolverInputWrites = {
  settleJournal: false,
  placeOriginal: false,
  applyFolderMembers: true,
  upsertItem: true,
  recordJudgeVerdict: true, // A verdict for the current body hash is a resolver input.
  recordExtractResult: true, // A different body hash changes which verdict applies.
  importSettledItem: true,
  replaceChunks: false,
  rescreenItem: false,
  upsertAccount: true, // Establishes an account's source for its items and source rules.
  updateAccountHealth: false,
  upsertConversation: true,
  upsertFolder: true,
  upsertPerson: false,
  upsertIdentity: true, // Establishes the sender identity's link to a person.
  joinPeople: true,
  ensureOwnerPerson: false,
  addPeopleExclusion: false,
  applyOwnerRuleChange: true,
  upsertOwnerRule: true,
  deleteOwnerRule: true,
  undoOwnerRuleChange: true,
  setActiveIndexVersion: false,
  recordWorkFailure: false,
  clearWorkFailure: false,
  recordChange: false,
  markChangeUndone: false,
  recordSpending: false,
} as const satisfies Partial<Record<keyof Store, boolean>>;

export type ResolverInputWrite = {
  [Name in keyof typeof resolverInputWrites]: (typeof resolverInputWrites)[Name] extends true
    ? Name
    : never;
}[keyof typeof resolverInputWrites];
