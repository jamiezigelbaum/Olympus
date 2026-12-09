import { expect, test } from '../../../../testkit.ts';
import { createIngestHandler } from '../../src/connectors/ingest.ts';
import type { NormalizedSenderIdentity } from '../../src/contracts/connector.ts';
import { token } from '../connectors/push-fixture.ts';
import { elevatedScope, item, limits, part, withStore } from '../queue/fixture.ts';

const commonName = 'L11 Generated Person';
type Appearance = {
  label: string;
  source: string;
  primary: NormalizedSenderIdentity;
  others?: readonly NormalizedSenderIdentity[];
};

function generatedAppearances(): Appearance[] {
  const local = 'fixture-north';
  const remote = 'fixture-south';
  const third = 'fixture-west';
  const rows: Appearance[] = [];
  for (const n of [1, 2, 3]) {
    const identity = (
      kind: NormalizedSenderIdentity['kind'],
      value_norm: string,
      additions: Partial<NormalizedSenderIdentity> = {},
    ): NormalizedSenderIdentity => ({
      kind,
      value_norm,
      name_source: 'profile',
      display_name: commonName,
      ...additions,
    });
    const handle = identity('handle', `walker-${n}`);
    const companion = identity('handle', `companion-${n}`);
    const stranger = identity('handle', `stranger-${n}`);
    const neighbor = identity('handle', `neighbor-${n}`);
    const email = identity('email', `Walker-${n}@Fixture.Invalid`);
    const emailAgain = identity('email', ` walker-${n}@fixture.invalid `);
    const phone = identity('phone', `+1 (555) 010-200${n}`);
    const phoneAgain = identity('phone', `+1555010200${n}`);
    const directoryId = identity('provider_id', `directory-${n}`, {
      link_reason: 'fixture directory link',
    });
    const shared = identity('email', `trail-team-${n}@fixture.invalid`, { is_shared: true });
    rows.push(
      { label: `handle-local-${n}`, source: local, primary: handle },
      { label: `handle-remote-${n}`, source: remote, primary: handle },
      { label: `companion-${n}`, source: local, primary: companion },
      { label: `coincident-${n}`, source: local, primary: handle, others: [companion, shared] },
      { label: `new-coincident-${n}`, source: local, primary: stranger, others: [neighbor] },
      { label: `neighbor-${n}`, source: local, primary: neighbor },
      { label: `email-${n}`, source: local, primary: email },
      { label: `phone-${n}`, source: third, primary: phone },
      { label: `directory-${n}`, source: third, primary: directoryId },
      {
        label: `bridge-${n}`,
        source: remote,
        primary: emailAgain,
        others: [
          { ...phoneAgain, link_reason: 'fixture contact explicitly links email and phone' },
        ],
      },
      { label: `phone-again-${n}`, source: remote, primary: phoneAgain, others: [directoryId] },
      { label: `shared-with-other-${n}`, source: local, primary: companion, others: [shared] },
    );
  }
  return rows;
}

// The oracle builds a graph from fixture facts and asks only about transitive reachability.
function expectedComponents(rows: readonly Appearance[]) {
  const edges = new Map<string, Set<string>>();
  const key = (identity: NormalizedSenderIdentity, source: string) => {
    const value = identity.value_norm.trim();
    if (!identity.is_shared && identity.kind === 'email') {
      return `email:${value.toLowerCase()}`;
    }
    if (!identity.is_shared && identity.kind === 'phone') {
      return `phone:${value.replace(/[^+\d]/g, '')}`;
    }
    // Amendment 25: a non-strong identity has one row per source, even with a link reason.
    return `${source}:${identity.kind}:${value}`;
  };
  const connect = (a: string, b: string) => {
    const from = edges.get(a) ?? new Set<string>();
    const to = edges.get(b) ?? new Set<string>();
    from.add(b);
    to.add(a);
    edges.set(a, from);
    edges.set(b, to);
  };
  for (const row of rows) {
    const primary = key(row.primary, row.source);
    connect(row.label, primary);
    for (const other of row.others ?? []) {
      if (!other.is_shared && other.link_reason) {
        connect(primary, key(other, row.source));
      }
    }
  }
  return (label: string) => {
    const seen = new Set([label]);
    for (const current of seen) {
      for (const adjacent of edges.get(current) ?? []) {
        seen.add(adjacent);
      }
    }
    return seen;
  };
}

test('(h) ingest people match the generated graph of strong links and source-local weak identities', async () => {
  await withStore(async (store) => {
    const rows = generatedAppearances();
    const component = expectedComponents(rows);
    const { ingest } = createIngestHandler({ store, limits });
    const accounts = new Map<string, string>();
    for (const source of new Set(rows.map((row) => row.source))) {
      const account = await store.upsertAccount({
        source,
        part,
        external_account_id: source,
        display_name: source,
      });
      accounts.set(source, account.id);
    }
    for (const row of rows) {
      const envelope = { account_id: accounts.get(row.source)!, source: row.source, part };
      const result = await ingest(
        envelope,
        {
          items: [
            {
              ...item(row.label),
              sender: { identities: [row.primary, ...(row.others ?? [])], is_from_me: false },
            },
          ],
        },
        token,
      );
      expect(result.accepted).toBe(1);
    }
    const ownerByIdentity = new Map<string, string>();
    for (const person of await store.findPeopleByQuery(commonName, limits.LIST_MAX_LIMIT)) {
      const details = await store.getPersonWithIdentities(person.id);
      for (const identity of details?.identities ?? []) {
        ownerByIdentity.set(identity.id, person.id);
      }
    }
    const stored = (await store.listItems(elevatedScope, { limit: limits.LIST_MAX_LIMIT })).items;
    const personByLabel = new Map(
      stored.map((row) => [row.external_id, ownerByIdentity.get(row.sender_identity_id ?? '')]),
    );
    const mismatches: string[] = [];
    for (const [i, row] of rows.entries()) {
      const person = personByLabel.get(row.label);
      if (!person) {
        mismatches.push(`${row.label}: sender identity has no stored person`);
        continue;
      }
      const connected = component(row.label);
      for (const other of rows.slice(i + 1)) {
        const expected = connected.has(other.label);
        const actual = person === personByLabel.get(other.label);
        if (actual !== expected) {
          mismatches.push(
            `${row.label} / ${other.label}: expected ${expected ? 'same' : 'different'} person`,
          );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});
