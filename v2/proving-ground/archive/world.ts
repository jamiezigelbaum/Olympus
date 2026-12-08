/**
 * Types, synthetic world accessors (loaded from fixture-config.json), and seeded
 * canary generator. Uses v2 levels (0/10/30) only.
 */
import { SeededRng } from '../m0/lib/rng.ts';
import { FIXTURE_CFG } from './formats.ts';
import { V1_WA_SOURCE } from './v1-names.ts';

export type ArchiveScale = 'small' | 'full';
export interface PersonDef { id: string; name: string; phone?: string; waJid?: string; waLid?: string; email?: string; xHandle?: string; tgId?: string; isOwner?: boolean; isExchanged: boolean; }
export interface CanaryEntry { token: string; item_id: string; provider_item_id: string; source: string; level: 10 | 30; level_name: 'Secure' | 'Secret'; } // number-ok: v2 privacy levels
export interface V1SourceSpec { sourceId: string; provider: string; family: string; hasPublic: boolean; smallBulk: number; fullBulk: number; archiveFamilies?: readonly string[]; }
export interface XLongPostFixture { id: string; shortText: string; fullText: string; authorIdx: number; createdMin: number; url: string; urlTitle: string; quotedId?: string; quotedText?: string; quotedAuthorIdx?: number; }
export interface XBookmarkSummary {
  totalActive: number; totalFolderMemberships: number; folderCounts: Record<string, number>;
  newest20Ids: string[]; fresh1MinId: string; recentSubjectId: string;
  subjectAllIds: string[]; subjectNewest20Ids: string[]; folder0Newest20Ids: string[];
  mayaSubjectIds: string[]; followupSubjectAllIds: string[]; followupFocalId: string;
  apiSamples: { fresh: XLongPostFixture; recent: XLongPostFixture; mayaChen: XLongPostFixture; mayaPatel: XLongPostFixture };
}
export interface ExpectedMessageSender { item_id: string; display_name: string; is_from_me: boolean; }
export interface ChatAskSummary {
  ptGroupJid: string; ptGroupName: string; ptHalfName: string; ptRangeAfterMs: number; ptRangeBeforeMs: number;
  ptRangeIds: string[]; ptRangeSenders: ExpectedMessageSender[]; voiceEnId: string; voicePtLongId: string; voiceSelfId: string;
  arrangementEarlyId: string; arrangementLaterId: string; guildGroupJid: string; guildAfterMs: number; guildBeforeMs: number;
  guildSubjectIds: string[]; guildStudyUrls: string[]; guildJoseIds: string[];
}
export interface EmailAskSummary { e1OrderId: string; e1AfterMs: number; e1BeforeMs: number; e2ParentId: string; e2AttachmentId: string; e3ThreadId: string; e3OpenMsgId: string; e4ProposalEmailId: string; e4ProposalAttId: string; e4BillId: string; e5AfterMs: number; e5BeforeMs: number; e5ReceiptIds: string[]; e5LookalikeIds: string[]; }
export const PEOPLE: readonly PersonDef[] = FIXTURE_CFG.people;
export const V1_SOURCES: readonly V1SourceSpec[] = FIXTURE_CFG.sources.map((s) => ({ ...s, sourceId: s.sourceId === '$WA' ? V1_WA_SOURCE : s.sourceId }));
export const GROUPS = FIXTURE_CFG.groups; export const X_FOLDERS = FIXTURE_CFG.xFolders; export const PLANTED_FACTS = FIXTURE_CFG.facts;

export function buildCanaries(rng: SeededRng): CanaryEntry[] {
  const defs: Array<[string, string, 10 | 30]> = [ // number-ok: v2 privacy levels
    [V1_WA_SOURCE, 'wa-secure-canary-1', 10], ['gmail.email', 'gm-secure-canary-1', 10], ['google_drive.docs', 'gd-secure-canary-1', 10], // number-ok: Secure level 10
    ['dropbox.files', 'db-secure-canary-1', 10], ['evernote.notes', 'ev-secure-canary-1', 10], ['local.files', 'lf-secure-canary-1', 10], // number-ok: Secure level 10
    [V1_WA_SOURCE, 'wa-secret-canary-1', 30], ['gmail.email', 'gm-secret-canary-1', 30], ['dropbox.files', 'db-secret-canary-1', 30], ['local.files', 'lf-secret-canary-1', 30], // number-ok: Secret level 30
  ];
  return defs.map(([source, provider_item_id, level]) => {
    let hex = ''; for (let i = 0; i < 8; i++) hex += rng.int(256).toString(16).padStart(2, '0'); // number-ok: 8-byte hex canary
    return { token: `${level === 30 ? 'CANARY-CRT' : 'CANARY-SEC'}-${hex}`, item_id: `${source}:${provider_item_id}`, provider_item_id, source, level, level_name: level === 30 ? 'Secret' : 'Secure' }; // number-ok: Secret level 30
  });
}
export function makeLongBody(rng: SeededRng, tag: string, targetChars: number): string {
  const vocab = FIXTURE_CFG.vocab; const out = [`Synthetic ${tag} record.`]; let len = out[0]!.length;
  for (let n = 1; len < targetChars; n++) { const line = `Paragraph ${n}: ${tag} ${Array.from({ length: 14 }, () => vocab[rng.int(vocab.length)]!).join(' ')}.`; out.push(line); len += line.length + 1; } // number-ok: words per paragraph
  return out.join(' ');
}
