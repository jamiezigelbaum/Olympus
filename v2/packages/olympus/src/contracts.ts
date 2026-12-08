// Internal contracts between modules inside `@olympus/olympus` (freeze review A.7).
// Types only — no implementation.
//
// `olympus/src/privacy/` (lane L13) resolves what an owner rule means and calls
// `OwnerRuleWriter.apply(change, caller)`.
// `olympus/src/gate/` (lane L12) implements `OwnerRuleWriter` and is the sole
// runtime caller of the Store's owner-rule write methods (enforced by check-boundaries rule 3).

import type { CallerContext, UpsertOwnerRuleInput } from '@olympus/memory-core';

/** Set or replace an owner rule (including a single-item rule with `target_kind: 'item'`). */
export interface SetOwnerRuleChange {
  readonly kind: 'set_rule';
  readonly rule: UpsertOwnerRuleInput;
  readonly summary?: string;
}

/** Delete an existing owner rule by id (e.g. returning a grouping to "Judge each item"). */
export interface DeleteOwnerRuleChange {
  readonly kind: 'delete_rule';
  readonly rule_id: string;
  readonly summary?: string;
}

/** Undo a previously recorded owner-rule change (by id, or the latest undoable change when omitted). */
export interface UndoOwnerRuleChange {
  readonly kind: 'undo';
  readonly change_id?: string;
  readonly summary?: string;
}

/** Discriminated union of owner-rule mutations accepted by `OwnerRuleWriter.apply`. */
export type OwnerRuleChange =
  | SetOwnerRuleChange
  | DeleteOwnerRuleChange
  | UndoOwnerRuleChange;

export interface OwnerRuleAppliedResult {
  readonly status: 'applied';
  readonly affected_item_count: number;
  readonly change_id: string;
}

export interface OwnerRuleNeedsApprovalResult {
  readonly status: 'needs_approval';
  readonly approval_id: string;
}

export interface OwnerRuleRefusedResult {
  readonly status: 'refused';
  readonly reason: string;
}

export type OwnerRuleApplyResult =
  | OwnerRuleAppliedResult
  | OwnerRuleNeedsApprovalResult
  | OwnerRuleRefusedResult;

/**
 * Seam between `olympus/src/privacy/` (caller) and `olympus/src/gate/` (implementer).
 *
 * Semantics (freeze review A.7):
 * - A change that can lower a level (a rule setting Private, deleting a rule that holds
 *   items at Secure or Secret, or undoing a raise) returns `{ status: 'needs_approval', approval_id }`
 *   until the owner's tap is recorded.
 * - A change that only raises applies at once on a host-vouched owner turn and returns
 *   `{ status: 'applied', affected_item_count, change_id }`.
 * - Non-owner or otherwise disallowed callers receive `{ status: 'refused', reason }`.
 */
export interface OwnerRuleWriter {
  apply(change: OwnerRuleChange, caller: CallerContext): Promise<OwnerRuleApplyResult>;
}
