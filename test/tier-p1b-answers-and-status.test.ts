// P1b answers and status (design sections 2.3, 4.3, 5): every tier is
// searched through one visibility gate, Secret locations ride BESIDE the pack
// (never in it, so no model sees them), pending items become a counts-only
// coverage note, and status reports pending, superseded and moving counts
// with those chunks out of the parity denominator.

import { afterEach, describe, expect, test } from 'bun:test';
import { buildEvidencePackDetailed } from '../src/core/evidence-pack.ts';
import { buildSourceIndexCorpusRegistry } from '../src/core/source-index/corpus.ts';
import {
  createConnectorStoreContentProvider,
  createConnectorStoreCorpusAdapter,
  defineConnectorCorpus,
} from '../src/workers/connector-store/index.ts';
import { moveTieredItem } from '../src/workers/connector-store/tier-move.ts';
import { createTierVisibilityGate } from '../src/workers/connector-store/tier-visibility.ts';
import type { Analyst } from '../src/core/contracts.ts';
import {
  createAnalystSourceIndexAnswerHandler,
  expandSourceAnswerCorpusIds,
  releaseAnalystAnswer,
} from '../src/workers/source-index/analyst-answer.ts';
import { CHAT_SCOPE_FILTER_CODEC } from '../src/workers/chat/chat-scope-filter.ts';
import { createSourceIndexStatusHandler } from '../src/workers/source-index/status.ts';
import {
  fixtureSecretParents,
  CORPORA,
  FIXTURE_PLACEMENT,
  fixtureConnector,
  identityOf,
  openTierFixture,
  tempDir,
  type FixtureSpec,
  type TierFixture,
} from './helpers/tier-fixtures.ts';

const FAKE_AWS_KEY = ['AKIA', 'QRSTUVWXYZ234567'].join('');
const SPECS: FixtureSpec[] = [
  { id: 'garden', name: 'orchard-plan.txt', text: 'Orchard pruning plan for the apple trees this winter.' },
  { id: 'biopsy', name: 'biopsy results.txt', text: 'Orchard clinic: Patient: Morgan Example. Glucose 93 mg/dL; diagnosis recorded.' },
  { id: 'secret', name: 'orchard-deploy.env', text: `orchard deploy key ${FAKE_AWS_KEY} for the pipeline` },
];

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function fixture(): Promise<TierFixture> {
  const { dir, cleanup } = tempDir();
  const tiered = openTierFixture(dir);
  cleanups.push(() => {
    tiered.close();
    cleanup();
  });
  await tiered.set.sync(fixtureConnector(() => SPECS), { fetchContent: true, placement: FIXTURE_PLACEMENT });
  return tiered;
}

function lanes(tiered: TierFixture) {
  const stores = tiered.set.openStores();
  return {
    registry: buildSourceIndexCorpusRegistry(stores.map((store) => defineConnectorCorpus({
      corpusId: store.corpusId,
      family: store.family,
      trustDomain: store.trustDomain,
    }))),
    adapters: Object.fromEntries(stores.map((store) => [store.corpusId, createConnectorStoreCorpusAdapter({ store })])),
    contentProviders: Object.fromEntries(stores.map((store) => [store.corpusId, createConnectorStoreContentProvider({ store })])),
    visibilityGate: createTierVisibilityGate(() => [{ ledger: tiered.ledger, corpusIds: new Set(Object.values(CORPORA)) }]),
    // As the runtime does: only when the source's Private corpus was searched.
    secretLocations: (query: string, searched: readonly string[]) => (
      searched.includes(CORPORA.secure_local) ? tiered.secrets.search(query, {}, fixtureSecretParents(stores.filter(store => searched.includes(store.corpusId)), tiered.ledger)) : []
    ),
    classificationCoverage: (searched: readonly string[]) => searched.map((corpusId) => ({
      corpusId,
      pendingClassificationItems: tiered.ledger.corpusCopyCounts(corpusId).held,
    })),
  };
}

describe('P1b answers', () => {
  test('one query searches every tier; Secrets ride beside the pack by location only; pending is a coverage note', async () => {
    const tiered = await fixture();
    const detail = await buildEvidencePackDetailed({
      question: 'orchard',
      maxResults: 10,
      searchContext: { allowedTrustDomains: ['public_safe', 'internal', 'secure_local'] },
      ...lanes(tiered),
    });
    // Both tiers answered: the Personal plan and the (pending, Private) clinic note.
    expect(new Set(detail.candidateCorpusIds)).toEqual(new Set([CORPORA.internal, CORPORA.secure_local]));
    expect(detail.secretLocations).toEqual([expect.objectContaining({
      source: 'fixture',
      locator: '/Files/orchard-deploy.env',
      title: 'orchard-deploy.env',
      findingKinds: ['aws_access_key_id'],
    })]);
    expect(detail.classificationCoverage).toEqual([{ corpusId: CORPORA.internal, pendingClassificationItems: 1 }, { corpusId: CORPORA.secure_local, pendingClassificationItems: 1 }]);
    // Nothing of the Secret is in the pack the Analyst reads.
    const pack = JSON.stringify(detail.pack);
    expect(pack).not.toContain(FAKE_AWS_KEY);
    expect(pack).not.toContain('orchard-deploy');

    const internalCandidate = detail.pack.candidates[detail.candidateCorpusIds.indexOf(CORPORA.internal)]!;
    const released = releaseAnalystAnswer({
      detail,
      result: {
        answer: 'The orchard plan is to prune the apple trees this winter.',
        citations: [{ provenance: internalCandidate.provenance, claim: 'Orchard pruning plan for the apple trees this winter.' }],
        unanswered: [],
      },
      releaseSecureContent: true,
    });
    expect(released.answer).not.toContain('item(s) pending classification');
    expect(released.answer).toContain('1 Secret(s) matched by location only');
    expect(released.answer).not.toContain(FAKE_AWS_KEY);

    // On a zero-evidence answer, pending classification still surfaces as a coverage note.
    const emptyReleased = releaseAnalystAnswer({
      detail: { ...detail, pack: { ...detail.pack, candidates: [] }, candidateCorpusIds: [] },
      result: { answer: 'Nothing found.', citations: [], unanswered: [] },
      releaseSecureContent: true,
    });
    expect(emptyReleased.answer).toContain('2 item(s) pending classification in internal.fixture.files, secure_local.fixture.files were searched by keyword only.');
  });

  test('a superseded copy is never searched or served, and the gate keeps one tier per item', async () => {
    const tiered = await fixture();
    await moveTieredItem({
      set: tiered.set,
      identity: identityOf('garden'),
      target: { metadataTier: 'secure', contentTier: 'secure' },
    });
    const detail = await buildEvidencePackDetailed({
      question: 'pruning',
      maxResults: 10,
      searchContext: { allowedTrustDomains: ['public_safe', 'internal', 'secure_local'] },
      ...lanes(tiered),
    });
    expect(detail.candidateCorpusIds).toEqual([CORPORA.secure_local]);
    expect(detail.pack.candidates[0]?.trustDomain).toBe('secure_local');
  });

  test('narrowing source_answer to one tier corpus expands to eligible sibling tiers without escalating trust domains', async () => {
    const tiered = await fixture();
    const base = lanes(tiered);
    const tierSiblings = (corpusId: string) => [CORPORA.internal, CORPORA.secure_local].filter((sibling) => sibling !== corpusId);

    // Pure helper checks: allowedTrustDomains always gates which siblings join.
    expect(expandSourceAnswerCorpusIds([CORPORA.secure_local], base.registry, ['public_safe', 'internal', 'secure_local'], tierSiblings))
      .toEqual([CORPORA.secure_local, CORPORA.internal]);
    expect(expandSourceAnswerCorpusIds([CORPORA.secure_local], base.registry, ['public_safe', 'secure_local'], tierSiblings))
      .toEqual([CORPORA.secure_local]);
    expect(expandSourceAnswerCorpusIds([CORPORA.internal], base.registry, ['public_safe', 'internal'], tierSiblings))
      .toEqual([CORPORA.internal]);

    const analyst: Analyst = {
      async analyze(pack) {
        return {
          answer: pack.candidates.length > 0 ? 'The winter orchard plan is to prune the apple trees [1].' : 'Nothing found.',
          citations: pack.candidates.length > 0
            ? [{ provenance: pack.candidates[0]!.provenance, claim: 'Prune the apple trees this winter.' }]
            : [],
          unanswered: [],
        };
      },
    };
    const handler = createAnalystSourceIndexAnswerHandler({
      secureDerivativeDefault: 'allow',
      analyst,
      lanes: () => ({ ...base, tierSiblings }),
    });

    // Narrowing to the Private corpus still searches the Personal sibling (default include_internal=true)
    // and answers from the Personal orchard plan.
    const bothTiers = await handler.answer({
      question: 'pruning apple trees',
      corpus_id: CORPORA.secure_local,
      include_secure_local_content: true,
    });
    expect(new Set(bothTiers.audit.searched_corpora)).toEqual(new Set([CORPORA.internal, CORPORA.secure_local]));
    expect(bothTiers.answer).toContain('prune the apple trees');

    // Explicit include_internal=false stays on the Private corpus only.
    const privateOnly = await handler.answer({
      question: 'pruning apple trees',
      corpus_id: CORPORA.secure_local,
      include_internal: false,
    });
    expect(privateOnly.audit.searched_corpora).toEqual([CORPORA.secure_local]);

    // Explicit include_secure_local=false on Personal corpus never escalates to Private sibling.
    const personalOnly = await handler.answer({
      question: 'pruning apple trees',
      corpus_id: CORPORA.internal,
      include_secure_local: false,
    });
    expect(personalOnly.audit.searched_corpora).toEqual([CORPORA.internal]);
  });

  test('chat scope title matcher treats whatsapp as a stopword alongside telegram', () => {
    const resolved = CHAT_SCOPE_FILTER_CODEC.resolveConversationId(
      'Sala Amor WhatsApp group',
      () => ({
        truncated: false,
        candidates: [{ conversationId: '120363000000000000@g.us', title: 'Sala Amor Perfeito 💖🌈' }],
      }),
    );
    expect(resolved).toEqual({
      kind: 'title',
      conversationId: '120363000000000000@g.us',
      resolved: true,
    });
  });
});

describe('P1b status', () => {
  test('status publishes pending, superseded and moving counts and keeps them out of parity', async () => {
    const tiered = await fixture();
    // A verified raise supersedes the Personal copy and removes its content.
    await moveTieredItem({
      set: tiered.set,
      identity: identityOf('garden'),
      target: { metadataTier: 'secure', contentTier: 'secure' },
    });
    const handler = createSourceIndexStatusHandler({
      corpusDefinitions: tiered.set.openStores().map((store) => defineConnectorCorpus({
        corpusId: store.corpusId,
        family: store.family,
        trustDomain: store.trustDomain,
      })),
      connectorStores: tiered.set.openStores(),
    });
    const status = await handler.status({});
    const byCorpus = new Map(status.corpora.map((corpus) => [corpus.corpus_id, corpus]));
    const internal = byCorpus.get(CORPORA.internal) as { counts: Record<string, number> };
    const secure = byCorpus.get(CORPORA.secure_local) as { counts: Record<string, number> };
    expect(internal.counts).toMatchObject({ chunks: 0, embedded_chunks: 0, tier_move_in_progress: 0 });
    expect(internal.counts['superseded_chunks']).toBe(0);
    expect(secure.counts['pending_classification_items']).toBe(1);
  });
});
