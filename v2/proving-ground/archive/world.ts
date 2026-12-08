/**
 * Invented people, v1 source specs, scale profiles, planted facts, X bookmark
 * subject fixtures, and seeded canaries. Uses v2 levels (0/10/30) only.
 */
import { SeededRng } from '../m0/lib/rng.ts';
import { V1_WA_SOURCE } from './v1-names.ts';

export type ArchiveScale = 'small' | 'full';
export interface PersonDef {
  id: string; name: string; phone?: string; waJid?: string; waLid?: string;
  email?: string; xHandle?: string; tgId?: string; isOwner?: boolean; isExchanged: boolean;
}
export interface CanaryEntry { token: string; item_id: string; provider_item_id: string; source: string; level: 10 | 30; level_name: 'Secure' | 'Secret'; }
export interface V1SourceSpec { sourceId: string; provider: string; family: string; hasPublic: boolean; smallBulk: number; fullBulk: number; archiveFamilies?: readonly string[]; }
export interface XLongPostFixture { id: string; shortText: string; fullText: string; authorIdx: number; createdMin: number; url: string; urlTitle: string; quotedId?: string; quotedText?: string; quotedAuthorIdx?: number; }
export interface XBookmarkSummary {
  totalActive: number; totalFolderMemberships: number; folderCounts: Record<string, number>;
  newest20Ids: string[]; fresh1MinId: string; recentSubjectId: string;
  subjectAllIds: string[]; subjectNewest20Ids: string[]; folder0Newest20Ids: string[];
  mayaSubjectIds: string[]; followupSubjectAllIds: string[]; followupFocalId: string;
  apiSamples: { fresh: XLongPostFixture; recent: XLongPostFixture; mayaChen: XLongPostFixture; mayaPatel: XLongPostFixture };
}

export const PEOPLE: readonly PersonDef[] = [
  { id: 'person-owner', name: 'Nadia Okafor', phone: '+14155550100', waJid: '14155550100@s.whatsapp.net', email: 'nadia@meridian.example', xHandle: 'nadia_o', tgId: 'tg-1001', isOwner: true, isExchanged: true },
  { id: 'person-jose', name: 'José Álvarez', phone: '+14155550101', waJid: '14155550101@s.whatsapp.net', waLid: '101928374650@lid', email: 'jose.alvarez@taller.example', xHandle: 'jose_alvarez', tgId: 'tg-1002', isExchanged: true },
  { id: 'person-zoe', name: 'Zoë Laurent', phone: '+33612345678', waJid: '33612345678@s.whatsapp.net', waLid: '202837465019@lid', email: 'zoe.laurent@atelier.example', xHandle: 'zoe_laurent', tgId: 'tg-1003', isExchanged: true },
  { id: 'person-lukasz', name: 'Łukasz Kowalski', phone: '+48501234567', waJid: '48501234567@s.whatsapp.net', email: 'lukasz@krakow-lab.example', xHandle: 'lukasz_k', tgId: 'tg-1004', isExchanged: true },
  { id: 'person-anasofia', name: 'Ana Sofía Herrera', phone: '+525512345678', waJid: '525512345678@s.whatsapp.net', email: 'ana.sofia@estudio.example', xHandle: 'anasofia_h', tgId: 'tg-1005', isExchanged: true },
  { id: 'person-maya-chen', name: 'Maya Chen', phone: '+14155550111', waJid: '14155550111@s.whatsapp.net', email: 'maya.chen@northstar.example', xHandle: 'mayachen_dev', isExchanged: true },
  { id: 'person-maya-patel', name: 'Maya Patel', phone: '+14155550112', waJid: '14155550112@s.whatsapp.net', email: 'maya.patel@harbor.example', xHandle: 'mayapatel_ops', isExchanged: true },
  { id: 'person-unsaved-lid', name: 'Unsaved WhatsApp contact ·1234', waLid: '99887766551234@lid', isExchanged: true },
  { id: 'nonperson-newsletter', name: 'Daily Dispatch', email: 'digest@newsletter.synthetic.example', isExchanged: false },
  { id: 'nonperson-receipts', name: 'Cloud Billing', email: 'noreply@receipts.synthetic.example', isExchanged: false },
];

export const V1_SOURCES: readonly V1SourceSpec[] = [
  { sourceId: 'x.bookmarks', provider: 'x', family: 'x', hasPublic: false, smallBulk: 300, fullBulk: 3500 },
  { sourceId: V1_WA_SOURCE, provider: 'whatsapp', family: 'chat', hasPublic: false, smallBulk: 260, fullBulk: 110000 },
  { sourceId: 'telegram.messages', provider: 'telegram', family: 'chat', hasPublic: false, smallBulk: 180, fullBulk: 65000 },
  { sourceId: 'readwise.library', provider: 'readwise', family: 'readwise', hasPublic: false, smallBulk: 50, fullBulk: 2500 },
  { sourceId: 'gmail.email', provider: 'gmail', family: 'email', hasPublic: true, smallBulk: 140, fullBulk: 22000 },
  { sourceId: 'google_drive.docs', provider: 'google_drive', family: 'file', hasPublic: true, smallBulk: 70, fullBulk: 7000 },
  { sourceId: 'dropbox.files', provider: 'dropbox', family: 'file', hasPublic: true, smallBulk: 80, fullBulk: 10000 },
  { sourceId: 'evernote.notes', provider: 'evernote', family: 'note', hasPublic: false, smallBulk: 50, fullBulk: 2000 },
  { sourceId: 'local.files', provider: 'local_files', family: 'file', hasPublic: true, smallBulk: 60, fullBulk: 5000 },
  { sourceId: 'archive.imports', provider: 'archive', family: 'note', hasPublic: false, smallBulk: 60, fullBulk: 3000, archiveFamilies: ['email', 'chat', 'note'] },
];

export const STUDIO_GROUP_JID = '120363044112233445@g.us';
export const STUDIO_GROUP_NAME = 'Studio Ops';
export const X_FOLDERS = [{ id: 'xf-101', name: 'Systems Reading' }, { id: 'xf-102', name: 'Design Craft' }, { id: 'xf-103', name: 'Woodworking' }] as const;

export const PLANTED_FACTS = {
  pdfClause: 'Clause 7.4: All prototype schematics remain licensed exclusively to Meridian Workshop through 2029-06-30.',
  pdfPage9Fact: 'Beacon calibration offset is 417.85 milliradians on page 9.',
  spreadsheetTotal: '48250', iworkFact: 'Q3 ceramic kiln retrofit budget approved for Studio B.',
  scanFact: 'Scanned vendor receipt #SR-88412 amount 640.00.',
  voiceTranscript: 'Hey Nadia, Zoë here, let us shift the studio lighting walkthrough to Thursday at 14:30 and bring the cedar samples.',
  groupQuotePhrase: 'use brass hinges on the north cabinet', dmQuotePhrase: 'defer the Lisbon shipment until Monday',
  shortReply: 'around six then', spanishMessage: 'Confirmamos la entrega de las lámparas de cerámica en el taller el próximo martes.',
  secretOnlyFact: 'Vault recovery keyphrase sapphire-anchor-9921.', xFresh1MinFact: 'spruce soundboard tap-tuning',
  xRecentUrl: 'https://kiln-instruments.synthetic.example/papers/piezo-pyrometer-v2',
  xRecentQuoteUrl: 'https://code.synthetic.example/meridian-open/piezo-pyro-bench',
  xMayaLugUrl: 'https://framecraft.synthetic.example/titanium-lugs/silver-braze-flux',
  xStonewareFocalUrl: 'https://ceramic-kilns.synthetic.example/guides/cone-10-vapor-schedule',
} as const;

export function buildCanaries(rng: SeededRng): CanaryEntry[] {
  const defs: Array<[string, string, 10 | 30]> = [
    [V1_WA_SOURCE, 'wa-secure-canary-1', 10], ['gmail.email', 'gm-secure-canary-1', 10], ['google_drive.docs', 'gd-secure-canary-1', 10],
    ['dropbox.files', 'db-secure-canary-1', 10], ['evernote.notes', 'ev-secure-canary-1', 10], ['local.files', 'lf-secure-canary-1', 10],
    [V1_WA_SOURCE, 'wa-secret-canary-1', 30], ['gmail.email', 'gm-secret-canary-1', 30], ['dropbox.files', 'db-secret-canary-1', 30], ['local.files', 'lf-secret-canary-1', 30],
  ];
  return defs.map(([source, provider_item_id, level]) => {
    let hex = ''; for (let i = 0; i < 8; i++) hex += rng.int(256).toString(16).padStart(2, '0');
    return { token: `${level === 30 ? 'CANARY-CRT' : 'CANARY-SEC'}-${hex}`, item_id: `${source}:${provider_item_id}`, provider_item_id, source, level, level_name: level === 30 ? 'Secret' : 'Secure' };
  });
}

const VOCAB = ['workshop', 'schedule', 'ceramics', 'budget', 'shipping', 'lighting', 'cabinet', 'inventory', 'timeline', 'proposal', 'studio', 'prototype', 'draft', 'review', 'calendar', 'notes', 'delivery', 'materials', 'hardware', 'assembly'];
export function makeLongBody(rng: SeededRng, tag: string, targetChars: number): string {
  const out = [`Synthetic ${tag} record.`]; let len = out[0]!.length;
  for (let n = 1; len < targetChars; n++) { const line = `Paragraph ${n}: ${tag} ${Array.from({ length: 14 }, () => VOCAB[rng.int(VOCAB.length)]!).join(' ')}.`; out.push(line); len += line.length + 1; }
  return out.join(' ');
}
