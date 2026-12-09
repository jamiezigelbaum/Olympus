// Gate target-by-name management conformance suite (L0 Amendment 15).
// Runs through v2/testkit.ts on both Bun and Node.

import { LEVEL_SECURE } from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import { EngineApiError, type Gate, type GateCaller } from '../src/contracts.ts';
import type { ManageOperation } from '../src/engine/api-types.ts';

export interface GateManageNameHarness {
  readonly gate: Gate;
  readonly ownerCaller: GateCaller;
  /** Returns every `ManageOperation` handed to executors so far, in order. */
  readonly getExecutorCalls: () => readonly ManageOperation[];
  readonly cleanup?: () => void | Promise<void>;
}

export interface GateManageNameFixture {
  /** Single-match folder name and its expected resolved id. */
  readonly uniqueFolder: { readonly name: string; readonly id: string };
  /** Ambiguous folder query returning at least two non-exact folder matches. */
  readonly ambiguousFolder: {
    readonly query: string;
    readonly expectedIds: readonly [string, string];
  };
  /** Query where an exact whole-name match (ignoring case and accents) beats a partial match. */
  readonly exactVsPartialPerson: {
    readonly query: string;
    readonly exactId: string;
    readonly exactTitle: string;
    readonly partialId: string;
  };
  /** Optional single candidate marked `possibly_same: true` that must never win on its own. */
  readonly possiblySamePerson?: { readonly query: string; readonly id: string };
}

export type GateManageNameFactory = () =>
  | { readonly harness: GateManageNameHarness; readonly fixture: GateManageNameFixture }
  | Promise<{ readonly harness: GateManageNameHarness; readonly fixture: GateManageNameFixture }>;

async function expectBadRequest(promise: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught instanceof EngineApiError).toBe(true);
  expect((caught as EngineApiError).code).toBe('bad_request');
}

export function runGateManageNameConformance(
  makeCase: GateManageNameFactory,
  label = 'Gate (manage by name)',
): void {
  describe(`${label} conformance`, () => {
    test('A15: one name with one match resolves to its id, calls executor with id only, and names it in summary', async () => {
      const { harness, fixture } = await makeCase();
      try {
        const res = await harness.gate.manage(harness.ownerCaller, {
          action: 'setup',
          op: 'set_folder_sync_mode',
          folder: fixture.uniqueFolder.name,
          sync_mode: 'names_only',
        });
        expect(res.status).toBe('done');
        if (res.status === 'done' && res.action === 'setup') {
          expect(res.candidates).toBeUndefined();
          expect(res.summary).toContain(fixture.uniqueFolder.name);
        }
        const calls = harness.getExecutorCalls();
        expect(calls).toHaveLength(1);
        const call = calls[0]!;
        expect(call.action).toBe('setup');
        if (call.action === 'setup') {
          expect(call.folder_id).toBe(fixture.uniqueFolder.id);
          expect(call.folder).toBeUndefined();
        }
      } finally {
        await harness.cleanup?.();
      }
    });

    test('A15: a name with two matches changes nothing and returns both candidates (and possibly_same never wins alone)', async () => {
      const { harness, fixture } = await makeCase();
      try {
        const res = await harness.gate.manage(harness.ownerCaller, {
          action: 'privacy',
          op: 'set_rule',
          target_kind: 'folder',
          target: fixture.ambiguousFolder.query,
          level: LEVEL_SECURE,
        });
        expect(res.status).toBe('done');
        expect(harness.getExecutorCalls()).toHaveLength(0);
        if (res.status === 'done' && res.action === 'privacy') {
          expect(res.candidates).toBeDefined();
          const ids = (res.candidates ?? []).map((c) => c.id);
          expect(ids).toContain(fixture.ambiguousFolder.expectedIds[0]);
          expect(ids).toContain(fixture.ambiguousFolder.expectedIds[1]);
          expect(res.summary.length).toBeGreaterThan(0);
        }

        if (fixture.possiblySamePerson) {
          const maybe = await harness.gate.manage(harness.ownerCaller, {
            action: 'people',
            op: 'rename',
            person: fixture.possiblySamePerson.query,
            display_name: 'Renamed',
          });
          expect(maybe.status).toBe('done');
          expect(harness.getExecutorCalls()).toHaveLength(0);
          if (maybe.status === 'done' && maybe.action === 'people') {
            expect(
              (maybe.candidates ?? []).some((c) => c.id === fixture.possiblySamePerson!.id),
            ).toBe(true);
          }
        }
      } finally {
        await harness.cleanup?.();
      }
    });

    test('A15: an exact whole-name match (ignoring case and accents) beats a partial match', async () => {
      const { harness, fixture } = await makeCase();
      try {
        const res = await harness.gate.manage(harness.ownerCaller, {
          action: 'people',
          op: 'rename',
          person: fixture.exactVsPartialPerson.query,
          display_name: 'Updated Name',
        });
        expect(res.status).toBe('done');
        if (res.status === 'done' && res.action === 'people') {
          expect(res.candidates).toBeUndefined();
          expect(res.summary).toContain(fixture.exactVsPartialPerson.exactTitle);
        }
        const calls = harness.getExecutorCalls();
        expect(calls).toHaveLength(1);
        const call = calls[0]!;
        expect(call.action).toBe('people');
        if (call.action === 'people') {
          expect(call.person_id).toBe(fixture.exactVsPartialPerson.exactId);
          expect(call.person).toBeUndefined();
        }
      } finally {
        await harness.cleanup?.();
      }
    });

    test('A15: providing both an id and a name for any target is refused with bad_request and calls no executor', async () => {
      const { harness, fixture } = await makeCase();
      try {
        await expectBadRequest(
          harness.gate.manage(harness.ownerCaller, {
            action: 'setup',
            op: 'set_folder_sync_mode',
            folder_id: fixture.uniqueFolder.id,
            folder: fixture.uniqueFolder.name,
            sync_mode: 'names_only',
          }),
        );
        await expectBadRequest(
          harness.gate.manage(harness.ownerCaller, {
            action: 'privacy',
            op: 'set_item_level',
            item_id: 'item-1',
            item: 'Passport Scan',
            level: LEVEL_SECURE,
          }),
        );
        await expectBadRequest(
          harness.gate.manage(harness.ownerCaller, {
            action: 'privacy',
            op: 'set_rule',
            target_kind: 'folder',
            target_id: fixture.uniqueFolder.id,
            target: fixture.uniqueFolder.name,
            level: LEVEL_SECURE,
          }),
        );
        await expectBadRequest(
          harness.gate.manage(harness.ownerCaller, {
            action: 'people',
            op: 'merge',
            person_id: fixture.exactVsPartialPerson.exactId,
            person: fixture.exactVsPartialPerson.exactTitle,
            other_person_id: fixture.exactVsPartialPerson.partialId,
          }),
        );
        await expectBadRequest(
          harness.gate.manage(harness.ownerCaller, {
            action: 'people',
            op: 'merge',
            person_id: fixture.exactVsPartialPerson.exactId,
            other_person_id: fixture.exactVsPartialPerson.partialId,
            other_person: 'Other',
          }),
        );
        await expectBadRequest(
          harness.gate.manage(harness.ownerCaller, {
            action: 'people',
            op: 'tag_about',
            person_id: fixture.exactVsPartialPerson.exactId,
            target_kind: 'folder',
            target_id: fixture.uniqueFolder.id,
            target: fixture.uniqueFolder.name,
          }),
        );
        expect(harness.getExecutorCalls()).toHaveLength(0);
      } finally {
        await harness.cleanup?.();
      }
    });
  });
}
