// People ManageExecutor: list (with linked identities/sources), rename, and owner-safe merge.

import type { CallerContext, Limits, ReadScope, Store } from '@olympus/memory-core';
import {
  EngineApiError,
  type ManageExecution,
  type ManageExecutor,
  type TapProof,
} from '../contracts.ts';
import type { ManageOperation, ManagePeopleOp } from '../engine/api-types.ts';

export interface PeopleExecutorDeps {
  readonly store: Store;
  readonly readScope: ReadScope;
  readonly limits: Limits;
}

export interface PersonIdentitySummary {
  readonly kind: string;
  readonly value: string;
  readonly display_name: string | null;
  readonly source: string;
}

export interface PersonListEntry {
  readonly person_id: string;
  readonly display_name: string;
  readonly is_owner: boolean;
  readonly item_count: number;
  readonly sources: readonly string[];
  readonly identities: readonly PersonIdentitySummary[];
}

const PEOPLE_OPS = new Set<ManagePeopleOp['op']>(['list', 'rename', 'merge']);
const MAX_IDENTITIES_PER_PERSON = 12; // number-ok: bounded identity preview per person row
const PEOPLE_LIST_CACHE_TTL_MS = 60_000; // number-ok: 60s cache for heavy person aggregation query

const settledPeople = (
  summary: string,
  detail?: Readonly<Record<string, unknown>>,
): ManageExecution => ({
  status: 'settled',
  outcome: {
    status: 'done',
    action: 'people',
    summary,
    ...(detail ? { detail } : {}),
  },
});

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new EngineApiError('bad_request', `${field} is required.`);
  }
  return value.trim();
}

export function createPeopleExecutor(deps: PeopleExecutorDeps): ManageExecutor {
  let listCache: {
    readonly at: number;
    readonly limit: number;
    readonly people: readonly PersonListEntry[];
    readonly total: number;
  } | null = null;

  function buildPersonEntry(
    full: NonNullable<Awaited<ReturnType<Store['getPersonWithIdentities']>>>,
    itemCount: number,
  ): PersonListEntry {
    const sourceSet = new Set<string>();
    const identities: PersonIdentitySummary[] = [];
    for (const id of full.identities) {
      if (id.source) sourceSet.add(id.source);
      if (identities.length < MAX_IDENTITIES_PER_PERSON) {
        identities.push({
          kind: id.kind,
          value: id.value_norm,
          display_name: id.display_name,
          source: id.source,
        });
      }
    }
    return {
      person_id: full.person.id,
      display_name: full.person.display_name,
      is_owner: full.person.is_owner,
      item_count: itemCount,
      sources: [...sourceSet].sort(),
      identities,
    };
  }

  async function handleList(op: ManagePeopleOp, tap: TapProof): Promise<ManageExecution> {
    const maxLimit = Math.min(deps.limits.LIST_MAX_LIMIT, deps.limits.STORE_PAGE_ROWS);
    const limit = op.limit ?? Math.min(deps.limits.LIST_DEFAULT_LIMIT, maxLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
      throw new EngineApiError('bad_request', `limit must be an integer between 1 and ${maxLimit}`);
    }
    if (tap === 'check') return { status: 'no_tap_needed' };

    if (typeof op.person_id === 'string' && op.person_id.trim()) {
      const full = await deps.store.getPersonWithIdentities(op.person_id.trim());
      if (!full) {
        return settledPeople('Found 0 person record(s).', { people: [], total_people: 0 });
      }
      const counted = await deps.store.countItems(deps.readScope, { person: full.person.id });
      const entry = buildPersonEntry(full, counted.exact_count);
      return settledPeople('Found 1 person record(s).', {
        people: [entry],
        total_people: 1,
      });
    }

    const now = Date.now();
    if (listCache && listCache.limit >= limit && now - listCache.at < PEOPLE_LIST_CACHE_TTL_MS) {
      const sliced = listCache.people.slice(0, limit);
      return settledPeople(`Found ${sliced.length} person record(s).`, {
        people: sliced,
        total_people: listCache.total,
      });
    }

    const counted = await deps.store.countItems(deps.readScope, {}, 'person');
    const top = counted.buckets.slice(0, limit);
    const people: PersonListEntry[] = [];
    for (const b of top) {
      const full = await deps.store.getPersonWithIdentities(b.key);
      if (!full) continue;
      people.push(buildPersonEntry(full, b.count));
    }
    if (people.length > 0) {
      listCache = { at: now, limit, people, total: counted.buckets.length };
    }
    return settledPeople(`Found ${people.length} person record(s).`, {
      people,
      total_people: counted.buckets.length,
    });
  }

  async function handleRename(op: ManagePeopleOp, tap: TapProof): Promise<ManageExecution> {
    const personId = requireId(op.person_id, 'person_id');
    const displayName = requireId(op.display_name, 'display_name');
    if (tap === 'check') return { status: 'no_tap_needed' };
    if (!deps.store.renamePerson) {
      throw new EngineApiError('engine_unavailable', 'Person rename is not supported by store.');
    }
    const updated = await deps.store.renamePerson(personId, displayName);
    if (!updated) throw new EngineApiError('not_found', 'Person not found.');
    listCache = null;
    return settledPeople(`Renamed person to "${updated.display_name}".`, {
      person_id: updated.id,
      display_name: updated.display_name,
    });
  }

  async function handleMerge(op: ManagePeopleOp, tap: TapProof): Promise<ManageExecution> {
    const firstId = requireId(op.person_id, 'person_id');
    const secondId = requireId(op.other_person_id, 'other_person_id');
    if (firstId === secondId) {
      throw new EngineApiError('bad_request', 'Choose two different people to merge.');
    }
    if (tap === 'check') return { status: 'no_tap_needed' };

    const [first, second] = await Promise.all([
      deps.store.getPersonWithIdentities(firstId),
      deps.store.getPersonWithIdentities(secondId),
    ]);
    if (!first || !second) {
      throw new EngineApiError('not_found', 'One or both people were not found.');
    }

    // Preserve the owner record when merging with "You" so merging succeeds in either direction.
    const flipped = first.person.is_owner && !second.person.is_owner;
    const fromId = flipped ? second.person.id : first.person.id;
    const intoId = flipped ? first.person.id : second.person.id;
    const fromName = flipped ? second.person.display_name : first.person.display_name;
    const intoName = flipped ? first.person.display_name : second.person.display_name;

    const res = await deps.store.joinPeople(fromId, intoId, 'explicit_link');
    if (res.status === 'refused') {
      const msg =
        res.reason === 'excluded'
          ? 'These two people were previously marked as distinct.'
          : res.reason === 'from_is_owner'
            ? 'Cannot merge away the owner record.'
            : 'Could not merge people.';
      throw new EngineApiError('bad_request', msg);
    }

    const desiredName =
      typeof op.display_name === 'string' && op.display_name.trim()
        ? op.display_name.trim()
        : flipped
          ? second.person.display_name
          : undefined;
    let finalName = intoName;
    if (desiredName && deps.store.renamePerson) {
      const renamed = await deps.store.renamePerson(intoId, desiredName);
      if (renamed) finalName = renamed.display_name;
    }
    listCache = null;

    return settledPeople(`Merged "${fromName}" into "${finalName}".`, {
      from_person_id: fromId,
      into_person_id: intoId,
      display_name: finalName,
      affected_item_count: res.status === 'joined' ? res.affected_item_count : 0,
    });
  }

  return {
    handles: (op: ManageOperation) => op.action === 'people' && PEOPLE_OPS.has(op.op),
    async execute(op: ManageOperation, caller: CallerContext, tap: TapProof) {
      if (op.action !== 'people' || !PEOPLE_OPS.has(op.op)) {
        throw new EngineApiError('bad_request', 'Unsupported people operation.');
      }
      if (!caller.sender_is_owner) {
        throw new EngineApiError('forbidden', 'Only the owner may manage people.');
      }
      if (op.op === 'list') return handleList(op, tap);
      if (op.op === 'rename') return handleRename(op, tap);
      return handleMerge(op, tap);
    },
  };
}
