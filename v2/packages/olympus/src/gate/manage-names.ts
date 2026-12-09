// Single target-by-name resolver for Gate.manage (L0 Amendment 15).

import type {
  DisambiguationCandidate,
  OwnerRuleTargetKind,
  ReadScope,
  Verbs,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import type { ManageOperation, ManageResult } from '../engine/api-types.ts';

type CandidateKind = DisambiguationCandidate['kind'];

function normalizeName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
}

export function pickUniqueCandidate(
  query: string,
  candidates: readonly DisambiguationCandidate[],
): DisambiguationCandidate | null {
  const normQuery = normalizeName(query);
  const exact = candidates.filter((c) => !c.possibly_same && normalizeName(c.title) === normQuery);
  if (exact.length === 1) return exact[0]!;
  if (candidates.length === 1 && !candidates[0]!.possibly_same) return candidates[0]!;
  return null;
}

function kindsForPrivacyTarget(
  targetKind: OwnerRuleTargetKind | undefined,
): readonly CandidateKind[] | 'id_only' {
  if (targetKind === 'person') return ['person'];
  if (targetKind === 'conversation') return ['conversation'];
  if (targetKind === 'item') return ['item'];
  if (targetKind === 'source' || targetKind === 'account') return 'id_only';
  return targetKind ? ['folder'] : ['folder', 'conversation', 'person', 'item'];
}

export type ResolveManageResult =
  | {
      readonly status: 'resolved';
      readonly operation: ManageOperation;
      readonly resolvedLabels: readonly string[];
    }
  | { readonly status: 'ambiguous'; readonly result: ManageResult };

async function resolveTargetPair(params: {
  readonly action: 'setup' | 'privacy' | 'people';
  readonly bag: Record<string, unknown>;
  readonly idKey: string;
  readonly nameKey: string;
  readonly kinds: readonly CandidateKind[] | 'id_only';
  readonly targetKindLabel?: string;
  readonly verbs: Verbs;
  readonly scope: ReadScope;
  readonly labels: string[];
}): Promise<ResolveManageResult | null> {
  const { action, bag, idKey, nameKey, kinds, targetKindLabel, verbs, scope, labels } = params;
  const query = bag[nameKey];
  if (typeof query !== 'string') return null;
  if (kinds === 'id_only') {
    throw new EngineApiError(
      'bad_request',
      `Specify ${targetKindLabel ?? 'this target'} by ${idKey}, not ${nameKey}.`,
    );
  }
  const matches = query.trim().length > 0 ? await verbs.resolveNames(scope, query, kinds) : [];
  const winner = pickUniqueCandidate(query, matches);
  if (!winner) {
    const summary =
      matches.length === 0
        ? `No match found for "${query}".`
        : matches.length === 1
          ? `Possible match found for "${query}". Confirm by id.`
          : `Multiple matches found for "${query}". Choose one by id.`;
    return { status: 'ambiguous', result: { action, summary, candidates: matches } };
  }
  labels.push(winner.title);
  delete bag[nameKey];
  bag[idKey] = winner.id;
  return null;
}

export async function resolveManageTargets(
  operation: ManageOperation,
  verbs: Verbs,
  scope: ReadScope,
): Promise<ResolveManageResult> {
  if (
    operation.action !== 'setup' &&
    operation.action !== 'privacy' &&
    operation.action !== 'people'
  ) {
    return { status: 'resolved', operation, resolvedLabels: [] };
  }
  const bag: Record<string, unknown> = { ...operation };
  const labels: string[] = [];
  const pairs: readonly (readonly [string, string, readonly CandidateKind[] | 'id_only'])[] =
    operation.action === 'setup'
      ? [['folder_id', 'folder', ['folder']]]
      : operation.action === 'privacy'
        ? [
            ['item_id', 'item', ['item']],
            ['target_id', 'target', kindsForPrivacyTarget(operation.target_kind)],
          ]
        : [
            ['person_id', 'person', ['person']],
            ['other_person_id', 'other_person', ['person']],
            [
              'target_id',
              'target',
              operation.target_kind === 'item'
                ? ['item']
                : operation.target_kind === 'folder'
                  ? ['folder']
                  : ['folder', 'item'],
            ],
          ];

  for (const [idKey, nameKey] of pairs) {
    if (bag[idKey] !== undefined && bag[nameKey] !== undefined) {
      throw new EngineApiError('bad_request', `Give ${idKey} or ${nameKey}, never both.`);
    }
  }

  for (const [idKey, nameKey, kinds] of pairs) {
    const ambiguous = await resolveTargetPair({
      action: operation.action,
      bag,
      idKey,
      nameKey,
      kinds,
      targetKindLabel: 'target_kind' in operation ? operation.target_kind : undefined,
      verbs,
      scope,
      labels,
    });
    if (ambiguous) return ambiguous;
  }
  return {
    status: 'resolved',
    operation: bag as unknown as ManageOperation,
    resolvedLabels: labels,
  };
}

export function attachResolvedLabels(
  result: ManageResult,
  resolvedLabels: readonly string[],
): ManageResult {
  const missing = resolvedLabels.filter((label) => !result.summary.includes(label));
  if (missing.length === 0) return result;
  return { ...result, summary: `${result.summary} (${missing.join(', ')})` };
}
