/**
 * The private answer panel's model: the built-in private model
 * (src/core/analyst-built-in.ts), behind the panel's PrivateAnswerModel
 * contract (private-answer-contract.ts).
 *
 * - status: `ready` only once the model is downloaded and verified on this
 *   Mac; `model_downloading` (with its percent) while it installs; otherwise
 *   `no_model`. Reads the install status file; never starts a download.
 * - answerPrivately: the Private evidence (each matched item with its own
 *   passages, read locally) becomes the built-in model's evidence items
 *   (title, passages, locator, source, date); an item with no readable text
 *   is left out and reported as unreadable, never answered from its title.
 *   The model reads only the few most relevant items: ranked by how close
 *   each item's name and text are to the question (local embeddings, when
 *   this computer has them), cut at a relevance floor below the best, in a
 *   compact rendering that puts each item's name and date first. When one
 *   or two items clearly lead the rest, only they are read, in depth (their
 *   whole text, re-read from the store, within a larger prompt), with room
 *   for a longer answer, so "all the details" of an item are there to give.
 *   The answer (without evidence numbers), the cited items (title, and where
 *   each opens) and the unanswered gaps become the panel's plaintext.
 *   Nothing here leaves this computer except through the sealed panel
 *   payload; a source's local path stays here (the panel gets a one-time
 *   open token for it, private-answer-jobs.ts).
 * - reset: stops the model's server process (it restarts on the next answer).
 */
import { runWithLocalInferenceGuard } from '../answer-activity.ts';
import type {
  AnswerPrivatelyOptions,
  BuiltInAnalystModel,
  PrivateAnswer,
  PrivateEvidenceItem as BuiltInEvidenceItem,
} from '../../core/analyst-built-in.ts';
import type { SourceEmbeddingProvider } from '../source-index/embeddings.ts';
import type { AnalystModel, AnalystModelRequest } from '../../core/analyst.ts';
import { BUILT_IN_ANALYST_NAME } from '../../core/analyst-built-in.ts';
import { markModelCall } from '../../core/model-call-trace.ts';
import { localAnalystPromptBytesForWindow } from '../source-index/local-analyst-window.ts';
import { SourceModelPolicyDeniedError } from '../../core/source-model-policy.ts';
import { EVIDENCE_COPY_SIMILARITY, evidenceDateValue, evidenceVersionGroups, evidenceVersions } from '../../core/evidence-versions.ts';
import type { SourceFamily } from '../../core/source-index/types.ts';
import { conversationCitationTitle } from '../../core/parent-label.ts';
import { providerSourceLabel } from '../../core/remote-result.ts';
import {
  NoPrivateEvidenceError,
  checkPrivateEvidence,
  type PrivateEvidenceGuard,
  type PrivateAnswerModel,
  type PrivateAnswerSourceCitation,
  type PrivateEvidenceItem,
} from './private-answer-contract.ts';

export interface BuiltInPrivateAnswerModelOptions {
  /** The worker's one built-in model instance (shared with the sniffer and the answer pool). */
  model: BuiltInAnalystModel | undefined;
  /** Downloaded, verified and prepared in this process. */
  available: () => boolean;
  /** analyst-built-in.ts answerPrivately (injected, so tests run a stub). */
  answer: (question: string, evidence: readonly BuiltInEvidenceItem[], options: AnswerPrivatelyOptions) => Promise<PrivateAnswer>;
  /**
   * Whether each evidence item may be read by a model right now, from live
   * state. Called immediately before every model submission (the document
   * embeddings, the depth re-read, each answer-model call); an item it does
   * not vouch for is dropped. Without it nothing is read.
   */
  eligible: PrivateEvidenceGuard;
  /** The panel's work bound (PANEL_ANSWER_LIMITS by default). */
  limits?: Partial<PanelAnswerLimits>;
  /**
   * Scores each readable item's relevance to the question (higher is closer),
   * one number per item, or undefined when it cannot. Local only: Private
   * names and text never leave this computer for it. Without it, items keep
   * their retrieval order.
   */
  relevance?: PanelRelevance;
  /**
   * Re-reads one evidence item's own text, up to `maxChars`, with its
   * passages chosen for `question` (the whole item when it fits), from the
   * store on this computer. The panel reads the items it picked through it.
   * Without it, the passages the evidence carries are read.
   * Undefined, or a policy denial, means the store refuses the item now (its
   * tier, the owner's scope, or it is gone): the item is dropped, never read
   * from the passages it carried. Any other failure, or an empty result, keeps
   * the passages it carried only if `eligible` confirms the item after the
   * read; otherwise it is dropped.
   */
  readItem?: PanelItemReader;
  /**
   * Where one evidence item can be opened: its web address and, when the
   * file is on this computer, its local path (kept on this computer: the
   * panel gets a one-time open token for it, never the path). Undefined
   * when the item has neither.
   */
  sourceLinks?: (item: PrivateEvidenceItem) => PrivateSourceLinks | undefined;
  /**
   * The owner's own Private answer model (the one Ask's Private answers use),
   * chosen per answer by the one private-model chooser
   * (engine/runtime/private-analysts.ts createLocalPrivateRoute). Undefined:
   * the owner has nothing but the built-in model, which answers.
   * `unavailable`: the owner's model is set up but not answering now; the
   * answer fails and says so, and never falls to the built-in model (owner
   * ruling, 2026-11-16). Never a cloud model.
   */
  route?: () => Promise<PanelAnswerRoute | PanelRouteUnavailable | undefined>;
}

/** The owner's Private model is set up but not answering now. */
export interface PanelRouteUnavailable {
  unavailable: true;
  modelId: string;
}

/** Thrown when the owner's own Private model is not answering: the panel shows it as a failed answer. */
export class PrivateRouteUnavailableError extends Error {
  readonly modelId: string;
  constructor(modelId: string) {
    super(`The Private answer model ${modelId} is not answering right now.`);
    this.name = 'PrivateRouteUnavailableError';
    this.modelId = modelId;
  }
}

export interface PanelAnswerRoute {
  model: AnalystModel;
  /** The served model's id, for the answer's model label. */
  modelId: string;
  /** The model's served context window, in tokens. */
  windowTokens: number;
}

export type PanelItemReader = (
  item: PrivateEvidenceItem,
  request: { question: string; maxChars: number },
  signal?: AbortSignal,
) => Promise<readonly string[] | undefined>;

export interface PrivateSourceLinks {
  /** An https address that opens the item in its service. */
  url?: string;
  /** The item's file on this computer. Never leaves this computer. */
  localPath?: string;
}

/**
 * Scores items' relevance to the question. `items()` runs the eligibility
 * guard and returns each item's name and text, or undefined for an item no
 * longer eligible: a relevance call must invoke it immediately before it
 * submits item text to any model (no other wait in between) and submit only
 * the items it returns. One score per entry (any value for an undefined one).
 */
export type PanelRelevance = (
  question: string,
  items: () => Promise<ReadonlyArray<{ title?: string; source?: string; authorLabel?: string; text: string } | undefined>>,
  signal?: AbortSignal,
) => Promise<readonly number[] | undefined>;

/**
 * How much work one panel answer may cost. The panel waits for it live, on
 * a small local model, so it reads only the most relevant readable items
 * (the evidence arrives in relevance order), each with its best passages, in
 * one tight prompt, and skips the Analyst's second (audit) pass, which would
 * cost a second full prompt. Generic: no question or source is consulted.
 */
export interface PanelAnswerLimits {
  /** Readable items read, most relevant first. */
  maxItems: number;
  /**
   * With relevance scores: items scoring more than this below the best item
   * are left out (the relevance floor). The best item is always read.
   */
  relevanceMargin: number;
  /** Characters of passage text per item. */
  maxPassageChars: number;
  /** Ceiling on the prompt's UTF-8 bytes (answerPrivately fits the evidence to it). */
  maxPromptBytes: number;
  /** The answer's character budget (bounds generation). */
  maxAnswerChars: number;
  audit: boolean;
  /**
   * At most this many items can lead (0 turns leading off). When the top
   * one or two items clearly lead the rest by relevance, the panel reads
   * only them (an item merely within the relevance floor is left out),
   * re-read for their best passages within `leadingEvidenceChars`.
   */
  maxLeadingItems: number;
  /**
   * The top k items lead when the drop from the k-th to the next item is at
   * least this, and at least the spread among the k (so the k are close
   * together and clearly apart from the rest).
   */
  leadGap: number;
  /** Characters of the leading items' text a summary answer reads (their best passages). */
  leadingEvidenceChars: number;
  /**
   * Characters of text a summary answer without a clear lead reads, shared
   * by the items read, each re-read for its best passages at its share.
   */
  summaryEvidenceChars: number;
  /**
   * `detail: "full"`: characters of item text read in depth (whole items
   * when they fit), shared by the items read, with the larger prompt and
   * answer budgets below. ChatGPT's model asks for it through the tool's
   * `detail` argument when the user wants every detail.
   */
  deepEvidenceChars: number;
  /** The prompt ceiling when reading in depth (about 6k tokens). */
  deepPromptBytes: number;
  /** The answer budget when reading in depth (the answer field takes about half). */
  deepAnswerChars: number;
}

export const PANEL_ANSWER_LIMITS: Readonly<PanelAnswerLimits> = {
  maxItems: 4,
  relevanceMargin: 0.04,
  maxPassageChars: 2_400,
  maxPromptBytes: 11_000,
  // About 1.1k characters of answer (the answer field is 55% of the
  // budget). At 1k a two-clause answer about a contract stopped mid-word at
  // 550 (2026-10-10 live); the model stops sooner when it is done, so only
  // an answer that needs the room pays its generation time.
  maxAnswerChars: 2_000,
  audit: false,
  maxLeadingItems: 2,
  // On EmbeddingGemma 2's narrow cosine scale 0.01 let a near-tie lead, so
  // the panel read one item and dropped the answer ranked just behind it.
  // On the owner's blind sets (2026-10-10, 63 answerable questions) the item
  // that answers was read for 37 at 0.01, 41 at 0.02, 42 at 0.03 and 43 at
  // 0.05, the reads per question rising from 2.0 to 3.0: 0.03 keeps most of
  // the gain while a clear leader is still read alone, in depth.
  leadGap: 0.03,
  leadingEvidenceChars: 5_000,
  // Search fits a dozen items' passages into one pack (about 1.6k characters
  // each); the panel reads at most four, so it re-reads them at a share of
  // this. Within the standard prompt with the rules and labels around it.
  summaryEvidenceChars: 8_000,
  // Full detail on a small local model is bounded by prefill and generation
  // speed: on a loaded Mac 10k characters of evidence and a 3.7k answer budget
  // took 179 s. About 7k characters of the item's text and an answer of about
  // 1.5k characters (the answer field is 55% of the budget) keep it well
  // inside its deadline.
  deepEvidenceChars: 7_000,
  deepPromptBytes: 11_500,
  deepAnswerChars: 2_700,
};

// The answer budget grows more slowly than the evidence: a longer read lists
// more values, not longer prose about each.
const PANEL_ROUTE_OUTPUT_TOKENS = 2_048;

/**
 * The panel's limits for a served model's window: items, evidence characters
 * and prompt bytes grow together by the share of the window the local
 * Analyst's prompt may use (localAnalystPromptBytesForWindow), never below
 * `base`. A question whose answer needs several items (a value across a few
 * years of reports) is read from as many as the window holds, instead of the
 * four sized for the small built-in model.
 */
export function panelLimitsForWindow(base: PanelAnswerLimits, windowTokens: number): PanelAnswerLimits {
  const bytes = localAnalystPromptBytesForWindow(windowTokens, PANEL_ROUTE_OUTPUT_TOKENS);
  const scale = Math.max(1, bytes / base.maxPromptBytes);
  const grow = (value: number, by = scale) => Math.round(value * by);
  return {
    ...base,
    maxItems: Math.max(base.maxItems, Math.floor(base.maxItems * scale)),
    maxPromptBytes: Math.max(base.maxPromptBytes, bytes),
    maxAnswerChars: grow(base.maxAnswerChars, Math.sqrt(scale)),
    leadingEvidenceChars: grow(base.leadingEvidenceChars),
    summaryEvidenceChars: grow(base.summaryEvidenceChars),
    deepEvidenceChars: grow(base.deepEvidenceChars),
    deepPromptBytes: Math.max(base.deepPromptBytes, bytes),
    deepAnswerChars: grow(base.deepAnswerChars, Math.sqrt(scale)),
  };
}

export function createBuiltInPrivateAnswerModel(options: BuiltInPrivateAnswerModelOptions): PrivateAnswerModel {
  const { model } = options;
  const baseLimits: PanelAnswerLimits = { ...PANEL_ANSWER_LIMITS, ...options.limits };
  return {
    status() {
      if (!model) return options.route ? { state: 'ready' } : { state: 'no_model' };
      if (options.available()) return { state: 'ready' };
      let status;
      try {
        status = model.status();
      } catch {
        return { state: 'no_model' };
      }
      if (status.state === 'downloading' || status.state === 'verifying' || status.state === 'loading') {
        return { state: 'model_downloading', ...(Number.isFinite(status.percent) ? { percent: status.percent } : {}) };
      }
      return { state: 'no_model' };
    },
    async answerPrivately(question, evidence, signal, observe, request) {
      const full = request?.detail === 'full';
      // A chooser that fails is the owner's model not answering: never the built-in model in its place.
      const chosen = await options.route?.().catch((): PanelRouteUnavailable => ({ unavailable: true, modelId: 'the Private answer model' }));
      if (chosen && 'unavailable' in chosen) throw new PrivateRouteUnavailableError(chosen.modelId);
      const route = chosen;
      if (!model && !route) throw new Error('no private answer model');
      // Today's limits on every model until the window-sized ones are proven
      // on the held-out set (panelLimitsForWindow).
      const limits = baseLimits;
      const read = privateEvidence(evidence, limits.maxPassageChars);
      let unreadable = read.unreadable;
      const readableHits = new Set(read.sources);
      /** Matched items with no readable text: only counted, and only while still eligible (a neighbour is not a match). */
      const unreadableHits = evidence.filter((hit, index) => !readableHits.has(index) && hit.neighbour !== true);
      const hitOf = (index: number) => evidence[read.sources[index]!]!;
      // The readable items (indexes into read.items) still eligible now, by
      // the live guard. Every model submission below is issued right after
      // one of these returns, with no other wait in between.
      const admit = async (indexes: readonly number[]): Promise<number[]> => {
        const ok = await checkPrivateEvidence(options.eligible, indexes.map(hitOf));
        return indexes.filter((_, position) => ok[position]);
      };
      let live = read.items.map((_, index) => index);
      let scores: number[] | undefined;
      if (options.relevance && live.length > 1) {
        const offered = live;
        let admitted: number[] | undefined;
        let raw: readonly number[] | undefined;
        try {
          raw = await options.relevance(question, async () => {
            admitted = await admit(offered);
            const kept = new Set(admitted);
            return offered.map((index) => {
              if (!kept.has(index)) return undefined;
              const item = read.items[index]!;
              return { ...(item.title ? { title: item.title } : {}), text: item.text };
            });
          }, signal);
        } catch {
          raw = undefined;
        }
        if (admitted) live = admitted;
        if (raw && raw.length === offered.length) {
          const byIndex = new Map(offered.map((index, position) => [index, raw![position]!]));
          const kept = live.map((index) => byIndex.get(index)!);
          scores = kept.every((score) => Number.isFinite(score)) ? kept : undefined;
        }
      }
      // Nearest neighbours the search did not return (searchPrivateEvidence)
      // are read only when they outrank every match (panelSelection).
      const liveRead = {
        items: live.map((index) => read.items[index]!),
        neighbours: live.map((index) => hitOf(index).neighbour === true),
      };
      const selection = await panelSelection(question, liveRead, limits, scores ? async () => scores : undefined, signal);
      let picked = selection.items.map((position) => live[position]!);
      /** The depth re-read's text for an item, by index into read.items. */
      const deepItems = new Map<number, BuiltInEvidenceItem>();
      // Full: the items read are re-read whole (or their best passages)
      // within the deep budget. Summary: the items read are re-read for their
      // best passages (results pages, not page headers) within a
      // summary-sized budget, the leading items' own when they lead. The
      // search-time passages were cut to share a pack with every match.
      // A picked item the live guard drops was revoked mid-answer (a fresh
      // search may find another); one the store will not read in depth is not.
      let pickedRevoked = false;
      if (options.readItem && picked.length > 0) {
        const before = picked.length;
        picked = await admit(picked);
        pickedRevoked = picked.length < before;
        const deep = await readInDepth(
          question,
          picked.map((index) => read.items[index]!),
          picked.map(hitOf),
          full ? limits.deepEvidenceChars : selection.leading ? limits.leadingEvidenceChars : limits.summaryEvidenceChars,
          options.readItem,
          signal,
        );
        // An item its store now refuses (re-tiered, out of scope, deleted) is
        // dropped: neither its deeper text nor its earlier passages are read.
        const kept = deep.flatMap((item, position) => (item ? [{ item, index: picked[position]! }] : []));
        picked = kept.map((entry) => entry.index);
        for (const entry of kept) deepItems.set(entry.index, entry.item);
      }
      // Readable items there were, but none may be read now: no evidence.
      // That includes readable neighbours with no match to read beside them,
      // unless the matches are unreadable (then the answer says so).
      const hadReadable = read.items.length > 0;
      const readableMatch = read.sources.some((source) => evidence[source]!.neighbour !== true);
      // Other versions of the items read, not read themselves: only their
      // dates may reach the answer's version note, and only if eligible now.
      const siblings = unreadVersions(live, picked, (index) => read.items[index]!);
      let eligibleSiblings: number[] = [];
      // Immediately before the answer: only items still eligible now (and
      // only still-eligible unreadable items are counted), in one lookup.
      {
        const ok = await checkPrivateEvidence(options.eligible, [...picked.map(hitOf), ...siblings.map(hitOf), ...unreadableHits]);
        eligibleSiblings = siblings.filter((_, position) => ok[picked.length + position]);
        const before = picked.length;
        picked = picked.filter((_, position) => ok[position]);
        pickedRevoked ||= picked.length < before;
        unreadable = ok.slice(ok.length - unreadableHits.length).filter(Boolean).length;
      }
      if (hadReadable && picked.length === 0 && (readableMatch || unreadable === 0)) {
        throw new NoPrivateEvidenceError(pickedRevoked ? 'revoked' : 'none_readable');
      }
      const items = picked.map((index) => deepItems.get(index) ?? read.items[index]!);
      try {
        observe?.evidence?.({
          items: items.length,
          unreadable,
          bytes: items.reduce((sum, item) => sum + utf8Bytes(item.text), 0),
          // Every input item that can reach the output: the items read, and
          // the other versions whose existence and date the version note may
          // name. The callers' final check before anything is shown or sealed
          // covers all of them, so a version re-tiered during synthesis
          // withdraws the answer.
          used: [...picked, ...eligibleSiblings].map((index) => read.sources[index]!),
        });
      } catch {
        // A reporting hook never fails the answer.
      }
      if (items.length === 0) {
        if (unreadable === 0) throw new Error('no private evidence');
        // Never answer from titles alone: say plainly that nothing was readable.
        return { answer: unreadableAnswer(unreadable), citations: [], unanswered: [] };
      }
      // Every model call the answer makes (its main call, any retry or
      // audit) re-checks the items in its prompt first; one no longer
      // eligible stops the answer, and nothing it produced is used.
      const prompted = picked.map(hitOf);
      let revoked = false;
      const answering: AnalystModel = route?.model ?? model!;
      const guarded: BuiltInAnalystModel = {
        name: BUILT_IN_ANALYST_NAME,
        spec: route ? { ...(model?.spec ?? ({} as BuiltInAnalystModel['spec'])), modelId: route.modelId } : model!.spec,
        prepare: () => model?.prepare() ?? Promise.resolve(),
        status: () => model?.status() ?? ({ state: 'ready' } as ReturnType<BuiltInAnalystModel['status']>),
        stop: () => model?.stop() ?? Promise.resolve(),
        async complete(modelRequest: AnalystModelRequest) {
          const guard = async () => {
            const ok = await checkPrivateEvidence(options.eligible, prompted);
            if (!ok.every(Boolean)) {
              revoked = true;
              throw new NoPrivateEvidenceError('revoked');
            }
          };
          return runWithLocalInferenceGuard(guard, async () => {
            await guard();
            markModelCall('guards_done');
            observe?.modelStarting?.();
            return answering.complete(modelRequest);
          });
        },
      };
      let result: Awaited<ReturnType<typeof options.answer>>;
      try {
        result = await options.answer(question, items, {
          model: guarded,
          maxPromptBytes: full ? limits.deepPromptBytes : limits.maxPromptBytes,
          maxAnswerChars: full ? limits.deepAnswerChars : limits.maxAnswerChars,
          audit: limits.audit,
          evidenceFormat: 'compact',
          ...(observe?.modelCall ? { onModelCall: (call) => observe.modelCall?.(call) } : {}),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (revoked) throw new NoPrivateEvidenceError('revoked');
        throw error;
      }
      if (revoked) throw new NoPrivateEvidenceError('revoked');
      const byId = new Map(items.map((item, position) => [item.id, { item, hit: hitOf(picked[position]!) }]));
      const citations: PrivateAnswerSourceCitation[] = [];
      const seen = new Set<string>();
      // Only the items the answer cites are its sources.
      for (const citation of result.citations) {
        if (seen.has(citation.id)) continue;
        seen.add(citation.id);
        const entry = byId.get(citation.id);
        // Only an item the model was given can be a source (never one the
        // depth re-read dropped).
        if (!entry) continue;
        const item = entry.item;
        const title = conversationCitationTitle(citation.title ?? item.title, item.conversationLabel, item.authorLabel);
        let links: PrivateSourceLinks | undefined;
        try {
          links = entry?.hit && options.sourceLinks ? options.sourceLinks(entry.hit) : undefined;
        } catch {
          links = undefined;
        }
        citations.push({
          ...(title ? { title } : {}),
          ...(item?.source ? { source: item.source } : {}),
          ...(item?.date ? { date: item.date } : {}),
          ...(links?.url ? { url: links.url } : {}),
          ...(links?.localPath ? { localPath: links.localPath } : {}),
        });
      }
      const unanswered = withoutRepeatedEntries(result.unanswered);
      if (unreadable > 0) unanswered.push(unreadableNote(unreadable));
      // A small model can loop on one sentence (live 2026-10-11: one balance
      // line three times); repeats are taken out before the answer is sealed.
      const answerText = withoutRepeatedSentences(withoutEvidenceMarkers(result.answer));
      // Versions are judged with the search-time text the selection grouped
      // them by, over the items read and their other versions that passed the
      // final eligibility check, so the note also says so when only the
      // newest version was read.
      const versionNote = citedVersionNote([...picked, ...eligibleSiblings].map((index) => read.items[index]!), result.citations.map((citation) => citation.id));
      return {
        answer: versionNote ? `${answerText} ${versionNote}` : answerText,
        citations,
        unanswered,
      };
    },
    async reset() {
      await model?.stop();
    },
  };
}

/**
 * One sentence saying which version the answer read, when a cited item is
 * one of several versions of a document among the matched items (a small model
 * does not reliably say it itself). Dates and the citation ids only; the
 * answer's text is not consulted.
 */
export function citedVersionNote(items: readonly BuiltInEvidenceItem[], citedIds: readonly string[]): string | undefined {
  const groups = evidenceVersionGroups(items.map(versionText));
  const cited = new Set(citedIds);
  for (const group of groups) {
    const members = group.map((index) => items[index]!);
    const used = members.filter((item) => cited.has(item.id));
    if (used.length === 0 || members.some((item) => !Number.isFinite(evidenceDateValue(item.date)))) continue;
    const label = versionDateLabel(members.map((item) => item.date!));
    const newest = members[0]!;
    if (used.includes(newest)) {
      return `Several versions of ${quoteTitle(newest)} were found; this answer uses the newest, saved ${label(newest.date!)}.`;
    }
    return `This answer uses an older version of ${quoteTitle(used[0]!)}, saved ${label(used[0]!.date!)}; the newest version was saved ${label(newest.date!)}.`;
  }
  return undefined;
}

function versionText(item: BuiltInEvidenceItem): { text: string; date?: string; family?: string } {
  return { text: item.text, ...(item.date ? { date: item.date } : {}), ...(item.family ? { family: item.family } : {}) };
}

/** Indexes in `live`, not in `picked`, that are other versions of a picked item. */
function unreadVersions(live: readonly number[], picked: readonly number[], itemAt: (index: number) => BuiltInEvidenceItem): number[] {
  const chosen = new Set(picked);
  const out: number[] = [];
  for (const group of evidenceVersionGroups(live.map((index) => versionText(itemAt(index))))) {
    const members = group.map((position) => live[position]!);
    if (!members.some((index) => chosen.has(index))) continue;
    for (const index of members) if (!chosen.has(index)) out.push(index);
  }
  return out;
}

function quoteTitle(item: BuiltInEvidenceItem): string {
  return item.title ? `“${item.title}”` : 'this document';
}

/** "1 December 2025", with the time when two versions share a day. */
function versionDateLabel(dates: readonly string[]): (date: string) => string {
  const day = (date: string) => new Date(Date.parse(date)).toISOString().slice(0, 10);
  const sameDay = new Set(dates.map(day)).size < dates.length;
  return (date) => {
    const at = new Date(Date.parse(date));
    const text = at.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    return sameDay ? `${text}, ${at.toISOString().slice(11, 16)} UTC` : text;
  };
}

/**
 * Private evidence (the shared EvidencePack's Private candidates, or worker
 * search hits) as the built-in model's evidence items. An item is read only
 * from its own text: its passages (`chunks`), or a bounded passage the worker
 * returned. An item with no readable text is left out and counted as
 * unreadable, never answered from its title.
 */
export function privateEvidence(
  hits: readonly PrivateEvidenceItem[],
  maxPassageChars = MAX_PASSAGE_CHARS,
): { items: BuiltInEvidenceItem[]; unreadable: number; sources: number[] } {
  const items: BuiltInEvidenceItem[] = [];
  /** Each readable item's index in `hits`. */
  const sources: number[] = [];
  let unreadable = 0;
  hits.forEach((hit, index) => {
    const provenance = record(hit.provenance);
    const sourceItem = record(hit.sourceItem) ?? record(provenance?.sourceItem);
    const citation = record(provenance?.citation);
    const content = record(hit.internalContent);
    const title = string(citation?.title) ?? string(hit.title);
    const conversationLabel = string(citation?.conversationLabel);
    const authorLabel = string(citation?.authorLabel);
    const chunks = Array.isArray(hit.chunks)
      ? hit.chunks.filter((chunk): chunk is string => typeof chunk === 'string' && chunk.trim() !== '').map((chunk) => chunk.trim())
      : [];
    const passage = (chunks.length > 0 ? chunks.join('\n…\n') : undefined)
      ?? string(content?.passage) ?? string(hit.excerpt) ?? string(hit.text);
    const text = passage?.slice(0, maxPassageChars);
    if (!text) {
      unreadable += 1;
      return;
    }
    const id = string(sourceItem?.localItemId) ?? string(sourceItem?.providerItemId) ?? `item-${index + 1}`;
    const locator = string(hit.locator) ?? string(citation?.uri) ?? string(content?.url);
    const source = string(citation?.sourceLabel) ?? string(sourceItem?.provider);
    const date = string(citation?.authoredAt) ?? string(content?.authoredAt) ?? string(citation?.updatedAt);
    const updatedAt = string(citation?.updatedAt);
    const family = string(sourceItem?.family) as SourceFamily | undefined;
    sources.push(index);
    items.push({
      id: items.some((item) => item.id === id) ? `${id}#${index + 1}` : id,
      text,
      ...(title ? { title } : {}),
      ...(conversationLabel ? { conversationLabel } : {}),
      ...(authorLabel ? { authorLabel } : {}),
      ...(locator ? { locator } : {}),
      ...(source ? { source } : {}),
      ...(date ? { date } : {}),
      ...(updatedAt && updatedAt !== date ? { updatedAt } : {}),
      ...(family ? { family } : {}),
    });
  });
  return { items, unreadable, sources };
}

/**
 * Which readable items the panel's model reads, as indexes into `read.items`,
 * most relevant first: by relevance score when there is one (ties keep
 * retrieval order), cut at `relevanceMargin` below the best and at
 * `maxItems`; otherwise the first `maxItems` in retrieval order. Generic: no
 * question, source or document kind is consulted, only the scores.
 */
export async function panelItems(
  question: string,
  read: { items: readonly BuiltInEvidenceItem[] },
  limits: Pick<PanelAnswerLimits, 'maxItems' | 'relevanceMargin'> & Partial<Pick<PanelAnswerLimits, 'maxLeadingItems' | 'leadGap'>>,
  relevance?: PanelRelevance,
  signal?: AbortSignal,
): Promise<number[]> {
  return (await panelSelection(question, read, limits, relevance, signal)).items;
}

/**
 * panelItems, and whether the picked items lead: one or two items (at most
 * `maxLeadingItems`) clearly ahead of every other item by relevance
 * (leadingCount), or the only readable item. Leading items are read alone,
 * in depth; an item merely within the relevance floor of them is left out.
 *
 * Nearest neighbours (`read.neighbours`, analyst-answer.ts privateNeighbours:
 * items the search did not return, offered so a cross-language item just
 * under the vector bar can still be read) are read only when they outrank
 * every match: a neighbour scoring at least the best readable match's score.
 * One that does not is no closer to the question than what the search found,
 * and reading it crowds the answer with an unrelated item (live 2026-10-11:
 * a blood-test question read a bank statement neighbour, and the answer
 * quoted its balance). Without scores, or with no readable match to measure
 * against, no neighbour is read.
 *
 * Versions of one document (evidence-versions.ts: nearly the same text):
 * when any version is read, the group's newest version is read right after
 * it, whatever its own score or retrieval order, so every run over the same
 * matches reads the same newest version (owner report 2026-10-08). Near-exact
 * copies of an item read are left out, so copies cannot crowd out other
 * documents; other versions keep their own place in the ranking (a question
 * may ask about an earlier one, or about one of several look-alike items).
 */
export async function panelSelection(
  question: string,
  read: { items: readonly BuiltInEvidenceItem[]; neighbours?: readonly boolean[] },
  limits: Pick<PanelAnswerLimits, 'maxItems' | 'relevanceMargin'> & Partial<Pick<PanelAnswerLimits, 'maxLeadingItems' | 'leadGap'>>,
  relevance?: PanelRelevance,
  signal?: AbortSignal,
): Promise<{ items: number[]; leading: boolean }> {
  const max = Math.max(1, limits.maxItems);
  const maxLeading = Math.max(0, Math.floor(limits.maxLeadingItems ?? 0));
  const isNeighbour = (index: number) => read.neighbours?.[index] === true;
  const all = read.items.map((_, index) => index);
  const matches = all.filter((index) => !isNeighbour(index));
  if (matches.length === 0) return { items: [], leading: false };
  if (all.length === 1) return { items: all, leading: maxLeading > 0 };
  let scores: readonly number[] | undefined;
  if (relevance) {
    try {
      scores = await relevance(question, async () => read.items.map((item) => ({ ...(item.title ? { title: item.title } : {}), text: item.text })), signal);
    } catch {
      scores = undefined;
    }
  }
  const versions = evidenceVersions(read.items.map(versionText));
  const groupOf = new Map<number, readonly number[]>();
  for (const group of versions.groups) {
    for (const member of group) groupOf.set(member, group);
  }
  // Ranked items as units: an item alone, or a version followed by its
  // group's newest when that is not placed yet. Near-exact copies of a
  // placed item are left out.
  const units = (ranked: readonly number[]): number[][] => {
    const placed = new Set<number>();
    const copies = new Set<number>();
    const out: number[][] = [];
    for (const index of ranked) {
      if (placed.has(index) || copies.has(index)) continue;
      const unit = [index];
      const group = groupOf.get(index);
      if (group) {
        const newest = group[0]!;
        if (newest !== index && !placed.has(newest)) unit.push(newest);
        for (const member of group) {
          if (!unit.includes(member) && unit.some((kept) => versions.similarity(kept, member) >= EVIDENCE_COPY_SIMILARITY)) copies.add(member);
        }
      }
      for (const member of unit) placed.add(member);
      out.push(unit);
    }
    return out;
  };
  // Units in order up to `max` items; a unit that does not fit whole keeps
  // its last members (a version's newest).
  const flatten = (picked: readonly number[][]): number[] => {
    const items: number[] = [];
    for (const unit of picked) {
      const room = max - items.length;
      if (room <= 0) break;
      items.push(...(unit.length <= room ? unit : unit.slice(-room)));
    }
    return items;
  };
  if (!scores || scores.length !== all.length || scores.some((score) => !Number.isFinite(score))) {
    const items = flatten(units(matches).slice(0, max));
    // The only readable match, read alone, leads (as a single item does).
    return { items, leading: matches.length === 1 && items.length === 1 && maxLeading > 0 };
  }
  // A neighbour joins the ranking only when it outranks every match (a newer
  // version of an item read still follows it, through units).
  const bestMatch = Math.max(...matches.map((index) => scores![index]!));
  const order = all.filter((index) => !isNeighbour(index) || scores![index]! >= bestMatch);
  const ranked = units([...order].sort((a, b) => (scores![b]! - scores![a]!) || (a - b)));
  const unitScore = (unit: readonly number[]) => scores![unit[0]!]!;
  const floor = unitScore(ranked[0]!) - Math.max(0, limits.relevanceMargin);
  const picked = ranked.filter((unit) => unitScore(unit) >= floor).slice(0, max);
  const leading = leadingCount(ranked.map(unitScore), Math.min(maxLeading, picked.length), limits.leadGap ?? 0);
  return leading > 0 ? { items: flatten(picked.slice(0, leading)), leading: true } : { items: flatten(picked), leading: false };
}

/**
 * How many of the top items lead, from scores sorted best first: the k (1 to
 * maxLeading) whose drop to the next score is largest, counting only a k
 * whose drop is at least `gap` and at least the spread among the k. 0 when
 * none leads. Scores only: no question, source or content is consulted.
 */
export function leadingCount(sorted: readonly number[], maxLeading: number, gap: number): number {
  let best = 0;
  let bestDrop = Number.NEGATIVE_INFINITY;
  for (let k = 1; k <= Math.min(maxLeading, sorted.length); k += 1) {
    const drop = k < sorted.length ? sorted[k - 1]! - sorted[k]! : Number.POSITIVE_INFINITY;
    const spread = sorted[0]! - sorted[k - 1]!;
    if (drop >= gap && drop >= spread && drop > bestDrop) {
      best = k;
      bestDrop = drop;
    }
  }
  return best;
}

/**
 * The leading items' text, re-read in depth: each item's whole text when
 * all of them fit `budget` characters; otherwise the shorter ones whole and
 * the rest an equal share of what is left, each re-read for its best
 * passages at that size. Undefined at an item's position when its store
 * refuses it now (re-tiered, out of scope, gone, or a policy denial): the
 * caller drops it and never falls back to the passages it carried. An item
 * whose re-read only fails (or comes back empty or shorter) keeps the
 * passages it carried here; the caller reads them only if the live guard
 * confirms the item after this read.
 */
async function readInDepth(
  question: string,
  items: readonly BuiltInEvidenceItem[],
  hits: readonly PrivateEvidenceItem[],
  budget: number,
  readItem: PanelItemReader,
  signal?: AbortSignal,
): Promise<Array<BuiltInEvidenceItem | undefined>> {
  type Read = { kind: 'text'; text: string } | { kind: 'refused' } | { kind: 'failed' };
  const read = async (index: number, maxChars: number): Promise<Read> => {
    let chunks: readonly string[] | undefined;
    try {
      chunks = await readItem(hits[index]!, { question, maxChars }, signal);
    } catch (error) {
      // A policy denial is the store refusing the item, not a failed read.
      return error instanceof SourceModelPolicyDeniedError ? { kind: 'refused' } : { kind: 'failed' };
    }
    if (chunks === undefined) return { kind: 'refused' };
    const text = chunks.map((chunk) => chunk.trim()).filter(Boolean).join('\n…\n');
    return text ? { kind: 'text', text: text.slice(0, maxChars) } : { kind: 'failed' };
  };
  const whole = await Promise.all(items.map((_, index) => read(index, budget)));
  const sizes = whole.map((entry, index) => (entry.kind === 'text' ? entry.text.length : items[index]!.text.length));
  // Fair shares among the items still readable: the shorter whole, the rest split what is left.
  const share = new Array<number>(items.length).fill(0);
  const byLength = sizes
    .map((size, index) => ({ size, index }))
    .filter(({ index }) => whole[index]!.kind !== 'refused')
    .sort((a, b) => a.size - b.size);
  let remaining = budget;
  byLength.forEach(({ size, index }, position) => {
    const fair = Math.floor(remaining / (byLength.length - position));
    share[index] = Math.min(size, fair);
    remaining -= share[index]!;
  });
  return Promise.all(items.map(async (item, index): Promise<BuiltInEvidenceItem | undefined> => {
    const first = whole[index]!;
    if (first.kind === 'refused') return undefined;
    if (first.kind === 'failed') return item;
    let text = first.text;
    if (text.length > share[index]!) {
      const again = await read(index, share[index]!);
      if (again.kind === 'refused') return undefined;
      text = again.kind === 'text' ? again.text : text.slice(0, share[index]!);
    }
    return text.length > item.text.length ? { ...item, text } : item;
  }));
}

/** How much an item's name counts against its name plus passages in its relevance. */
const TITLE_WEIGHT = 0.7;
/**
 * Passage characters embedded per item for its relevance. The embedding model
 * is shared with search (one queue), so this stays small: on the owner's lab
 * files 400 characters ranked like the whole passage at a quarter of the cost.
 */
const RELEVANCE_TEXT_CHARS = 400;

/**
 * PanelRelevance from a local embedding model: the question's cosine
 * similarity to each item's name (weighted most: a file's or message's name
 * says what it is about) and to its name plus the start of its passages. An item without a
 * name is scored by its text alone. One batch per kind, query embedded once.
 */
export function embeddingPanelRelevance(
  provider: () => Pick<SourceEmbeddingProvider, 'embed' | 'backend' | 'dimension'> | undefined,
): PanelRelevance {
  return async (question, items, signal) => {
    const model = provider();
    // Local only: a cloud embedding service never sees Private names or text.
    if (!model || model.backend !== 'local') return undefined;
    const [query] = await model.embed([{ text: question }], { taskType: 'RETRIEVAL_QUERY' });
    if (signal?.aborted || !query) return undefined;
    // The eligibility guard runs now, after the question's embedding, and
    // the documents are submitted in the same turn it returns.
    const offered = await items();
    const present = offered.flatMap((item, index) => (item ? [{ index, item }] : []));
    if (present.length === 0) return undefined;
    const headerOf = (item: { title?: string; source?: string; authorLabel?: string }): string => {
      const title = item.title?.trim() ?? '';
      const rawSource = item.source?.trim();
      const source = rawSource ? (providerSourceLabel(rawSource) ?? rawSource) : undefined;
      const author = item.authorLabel?.trim();
      return [
        source && source !== title ? source : '',
        title,
        author && author !== title ? `from: ${author}` : '',
      ].filter(Boolean).join(' · ');
    };
    const named = present.filter((entry) => headerOf(entry.item).length > 0);
    const [titles, texts] = await Promise.all([
      named.length > 0
        ? model.embed(named.map((entry) => ({ text: headerOf(entry.item) })), { taskType: 'RETRIEVAL_DOCUMENT' })
        : Promise.resolve([] as number[][]),
      model.embed(present.map(({ item }) => {
        const header = headerOf(item);
        const head = item.text.slice(0, RELEVANCE_TEXT_CHARS);
        return { text: header ? `${header}\n${head}` : head };
      }), { taskType: 'RETRIEVAL_DOCUMENT' }),
    ]);
    if (texts.length !== present.length || titles.length !== named.length) return undefined;
    const titleScore = new Map(named.map((entry, position) => [entry.index, cosine(query, titles[position]!)]));
    const textScore = new Map(present.map((entry, position) => [entry.index, cosine(query, texts[position]!)]));
    return offered.map((_, index) => {
      const text = textScore.get(index);
      if (text === undefined) return Number.NaN;
      const title = titleScore.get(index);
      return title === undefined ? text : TITLE_WEIGHT * title + (1 - TITLE_WEIGHT) * text;
    });
  };
}

function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return Number.NaN;
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index]! * b[index]!;
    left += a[index]! * a[index]!;
    right += b[index]! * b[index]!;
  }
  return left > 0 && right > 0 ? dot / Math.sqrt(left * right) : Number.NaN;
}

/** privateEvidence's readable items alone. */
export function privateEvidenceItems(hits: readonly PrivateEvidenceItem[]): BuiltInEvidenceItem[] {
  return privateEvidence(hits).items;
}

/**
 * The Analyst cites by evidence number ("… [1]."); the panel lists its
 * sources by title under the answer ("From: …"), so the numbers point at
 * nothing there and are taken out.
 */
export function withoutEvidenceMarkers(answer: string): string {
  return answer
    .replace(/\s*\[\d{1,2}(?:\s*[,;–-]\s*\d{1,2})*\]/g, '')
    .trim();
}

/** A sentence this short (in words) is never treated as a repeat: "Dr.", "Yes.". */
const MIN_REPEAT_WORDS = 3;

/**
 * The answer with a sentence taken out where it only repeats the sentence
 * right before it in the same prose paragraph (a small model looping),
 * conservatively: the two must match after case, spacing and trailing
 * punctuation are set aside. A blank line, a heading, a list item or a table
 * row ends the paragraph, and those lines are never touched, so the same
 * value under two subjects ("September: the fee is €25." and "October: …")
 * stays. Sentences of fewer than three words are never dropped; a reworded
 * repeat stays. An answer with no such repeat is returned as given.
 */
export function withoutRepeatedSentences(answer: string): string {
  const lines: string[] = [];
  let changed = false;
  /** The last sentence kept in the current prose paragraph. */
  let previous: string | undefined;
  for (const line of answer.split('\n')) {
    if (!line.trim() || !isProseLine(line)) {
      previous = undefined;
      lines.push(line);
      continue;
    }
    const sentences = sentencesOf(line.trim());
    const kept = sentences.filter((sentence) => {
      const key = repeatKey(sentence);
      if (key !== undefined && key === previous) return false;
      previous = key;
      return true;
    });
    if (kept.length === sentences.length) {
      lines.push(line);
      continue;
    }
    changed = true;
    if (kept.length > 0) lines.push(`${/^\s*/.exec(line)![0]}${kept.join(' ')}`);
  }
  return changed ? lines.join('\n').trim() : answer;
}

/**
 * A line of running prose: not a heading (markdown #, a line in bold alone,
 * or a short label ending in a colon), a list item or a table row.
 */
function isProseLine(line: string): boolean {
  const text = line.trim();
  if (/^#{1,6}\s/u.test(text)) return false;
  if (/^(?:[-*+•]|\d{1,3}[.)])\s+/u.test(text)) return false;
  if (text.startsWith('|')) return false;
  if (/^(?:\*\*|__)[^*_]+(?:\*\*|__):?$/u.test(text)) return false;
  if (text.endsWith(':') && wordCount(text) <= 8) return false;
  return true;
}

/** Each entry once, by the same comparison as withoutRepeatedSentences. */
export function withoutRepeatedEntries(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = repeatKey(entry);
    if (key === undefined) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * A line's sentences: split after . ! or ? and a space; a one-word piece
 * ("Dr.", "U.S.", "1.") stays joined to the next, so an abbreviation or a
 * list number never stands alone.
 */
function sentencesOf(line: string): string[] {
  const out: string[] = [];
  let carry = '';
  for (const piece of line.split(/(?<=[.!?])\s+(?=\S)/u)) {
    const sentence = carry ? `${carry} ${piece}` : piece;
    if (wordCount(piece) <= 1 && /[.!?]$/u.test(piece)) {
      carry = sentence;
      continue;
    }
    carry = '';
    out.push(sentence);
  }
  if (carry) out.push(carry);
  return out;
}

function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
}

/** The comparison key, or undefined for a sentence too short to count as a repeat. */
function repeatKey(sentence: string): string | undefined {
  if (wordCount(sentence) < MIN_REPEAT_WORDS) return undefined;
  return sentence
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+([,.;:!?])/gu, '$1')
    .replace(/[\s.,;:!?…]+$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function unreadableNote(count: number): string {
  return count === 1
    ? '1 matching private item has no readable text on this computer, so it was not read.'
    : `${count} matching private items have no readable text on this computer, so they were not read.`;
}

function unreadableAnswer(count: number): string {
  return count === 1
    ? 'The matching private item has no readable text on this computer, so there is no private answer.'
    : `None of the ${count} matching private items has readable text on this computer, so there is no private answer.`;
}

const MAX_PASSAGE_CHARS = 6_000;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
