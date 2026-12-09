/**
 * Plants synthetic v1 assets, migration cases, X bookmarks, chat/email/file items.
 * Zero SQL here; called by archive/v1-writer.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FIXTURE_CFG,
  isoOffset,
  makeDocx,
  makeJpeg,
  makeMultiPagePdf,
  makeScanPdf,
  makeXlsx,
  makeZip,
  sha256Hex,
  V1_FORMAT,
} from './formats.ts';
import type { SeededRng } from './util.ts';
import { V1_DOMAINS, V1_TIERS, V1_WA_SOURCE, type V1Domain, type V1Tier } from './v1-names.ts';
import {
  type ChatAskSummary,
  type EmailAskSummary,
  type ExpectedMessageSender,
  GROUPS,
  makeLongBody,
  PEOPLE,
  PLANTED_FACTS,
  type V1SourceSpec,
  X_FOLDERS,
  type XLongPostFixture,
} from './world.ts';

const T_LOW = V1_TIERS.low;
const T_MID = V1_TIERS.mid;
const D_INT = V1_DOMAINS.internal;
const D_SEC = V1_DOMAINS.secureLocal;
const writeJson = (p: string, v: unknown) => writeFileSync(p, JSON.stringify(v, null, 2) + '\n');

export interface ItemInput {
  id: string;
  domain: V1Domain;
  tier: V1Tier;
  title: string;
  text: string;
  conv?: string;
  threadId?: string;
  locator?: string;
  mime?: string;
  senderId?: string;
  senderLabel?: string;
  senderIsOwner?: 0 | 1;
  authoredMin?: number;
  fetchedMin?: number;
  decidedBy?: string;
  reasons?: string[];
  folderKeys?: string[];
  labels?: string[];
  reactions?: unknown;
  overrideTier?: V1Tier;
  windows?: 'all' | 'partial' | 'none';
  contentPending?: 0 | 1;
  tombstoned?: 0 | 1;
  syncRunId?: string;
  mediaPath?: string;
  mediaSha256?: string;
  searchText?: string;
  alsoInSecure?: boolean;
  supersededInSecure?: boolean;
  parentId?: string;
  deferredLocator?: string;
  sizeBytes?: number;
}
type LowInput = Omit<ItemInput, 'domain' | 'tier'>;
type RawMig = {
  id: string;
  dom: keyof typeof V1_DOMAINS;
  tier: keyof typeof V1_TIERS;
  title: string;
  text?: string;
  longTag?: string;
  longLen?: number;
  ownerRule?: boolean;
  overrideLow?: boolean;
} & Pick<
  ItemInput,
  'decidedBy' | 'reasons' | 'windows' | 'contentPending' | 'alsoInSecure' | 'supersededInSecure'
>;
type RawGm = Partial<LowInput> & {
  id: string;
  title: string;
  asset?: 'e2' | 'e4';
  senderIdx?: number;
  authoredIso?: string;
};

export const expandFacts = (s: string): string =>
  s.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k: string) =>
    k === 'shortUrlBase'
      ? FIXTURE_CFG.shortUrlBase
      : String((PLANTED_FACTS as Record<string, string>)[k] ?? ''),
  );

export function writeStaticAssets(v1Root: string, ts: string) {
  for (const d of ['media-cache', 'olympus-config', 'files']) {
    mkdirSync(join(v1Root, d), { recursive: true });
  }
  writeFileSync(join(v1Root, '.synthetic-marker'), 'synthetic-lh-v1-fixture\n');
  const docs = FIXTURE_CFG.staticDocs;
  writeJson(join(v1Root, 'olympus-config', 'tier-rules.json'), {
    schemaVersion: 1,
    rules: docs.tierRules.map(({ tierKey, ...rest }) => ({
      ...rest,
      tier: V1_TIERS[tierKey as keyof typeof V1_TIERS],
    })),
  });
  writeJson(join(v1Root, 'olympus-config', 'privacy.json'), { ...docs.privacy, updatedAt: ts });
  const photos = FIXTURE_CFG.photos.map(([id, title, ocr, verdict]) => {
    const bytes = makeJpeg(`${id}-v1`);
    const sha256 = sha256Hex(bytes);
    const relPath = `media-cache/${sha256}.jpg`;
    writeFileSync(join(v1Root, relPath), bytes);
    return { id: id!, title: title!, ocr: ocr!, verdict: verdict!, sha256, relPath };
  });
  const pdfPages = Array.from({ length: 12 }, (_, i) => [
    // number-ok: 12-page PDF
    `Meridian Workshop Charter 2026 - Page ${i + 1} of 12`,
    `Section ${i + 1}: Operations and studio design governance.`,
    ...(i === 6 ? [PLANTED_FACTS.pdfClause] : []), // number-ok: page 7
    ...(i === 8 ? [PLANTED_FACTS.pdfPage9Fact] : []), // number-ok: page 9
    ...Array.from(
      { length: 6 }, // number-ok: clauses/page
      (__, k) =>
        `Clause ${i + 1}.${k + 1}: Standard materials, safety logs, and archive retention.`,
    ),
  ]);
  const xlsxRows = docs.xlsxRows as (string | number)[][];
  const e2Lines = docs.e2PdfLines.map(expandFacts);
  const e4Lines = docs.e4PdfLines.map(expandFacts);
  const e2PdfBytes = makeMultiPagePdf([e2Lines]);
  const e4PdfBytes = makeMultiPagePdf([e4Lines]);
  const wf = (name: string, b: Uint8Array) => writeFileSync(join(v1Root, 'files', name), b);
  wf('meridian-charter-2026.pdf', makeMultiPagePdf(pdfPages));
  wf('scanned-receipt-2026.pdf', makeScanPdf());
  wf('q4-studio-budget.xlsx', makeXlsx(xlsxRows));
  wf(
    'ana-sofia-notes.docx',
    makeDocx([
      `Workshop Notes for ${PEOPLE[4]!.name}`,
      'Ana coordinated the kiln ventilation retrofit and timber order.',
    ]),
  );
  wf(
    'atelier-roadmap.pages',
    makeZip({
      'QuickLook/Preview.pdf': makeMultiPagePdf([[PLANTED_FACTS.iworkFact]]),
      'Index/Document.iwa': `\x00\x01${PLANTED_FACTS.iworkFact}`,
    }),
  );
  wf(
    'launch-deck.key',
    makeZip({ 'Index/Document.iwa': `\x00\x02Keynote deck: ${PLANTED_FACTS.iworkFact}` }),
  );
  wf('corrupted-ledger-99.bin', Buffer.from([0x00, 0xff, 0x13, 0x37, 0xde, 0xad, 0xbe, 0xef])); // number-ok: bin
  wf('order-nordic-2024.html', Buffer.from(expandFacts(docs.e1Html), 'utf8'));
  wf('invoice-rv220-2025.pdf', e2PdfBytes);
  wf('proposal-studio-b-electrical.pdf', e4PdfBytes);
  return {
    photos,
    pdfText: pdfPages.map((p) => p.join('\n')).join('\n\n'),
    xlsxRows,
    emailAssets: {
      e2PdfText: e2Lines.join('\n'),
      e2PdfSize: e2PdfBytes.length,
      e4PdfText: e4Lines.join('\n'),
      e4PdfSize: e4PdfBytes.length,
    },
  };
}

export function migCasesFor(rng: SeededRng, provider: string): ItemInput[] {
  return (FIXTURE_CFG.migCases as RawMig[]).map((c) => {
    const { dom, tier, longTag, longLen, ownerRule, overrideLow, text, ...rest } = c;
    return {
      ...rest,
      domain: V1_DOMAINS[dom],
      tier: V1_TIERS[tier],
      text: longTag ? makeLongBody(rng, `${provider}-${longTag}`, longLen!) : (text ?? ''),
      ...(ownerRule
        ? {
            locator:
              provider === 'dropbox' ? '/published/workshop-guide.md' : `/${provider}/rule-item`,
            senderLabel: provider === 'gmail' ? 'digest@newsletter.synthetic.example' : undefined,
          }
        : {}),
      ...(overrideLow ? { overrideTier: T_LOW, reasons: [`override:item:${T_LOW}`] } : {}),
    };
  });
}

function hydrateXPost(raw: XLongPostFixture): XLongPostFixture {
  return {
    ...raw,
    url: expandFacts(raw.url),
    shortText: expandFacts(raw.shortText),
    fullText: expandFacts(raw.fullText),
    ...(raw.quotedText ? { quotedText: expandFacts(raw.quotedText) } : {}),
  };
}

export function plantXBookmarks(rng: SeededRng, writeOne: (it: ItemInput) => void) {
  const [, jose, zoe, lukasz, ana, mayaC, mayaP] = PEOPLE;
  const xAuthors = [jose!, zoe!, lukasz!, ana!];
  const low = (it: LowInput) => writeOne({ domain: D_INT, tier: T_LOW, ...it });
  const emitX = (
    id: string,
    au: (typeof PEOPLE)[number],
    fIdx: number,
    text: string,
    aMin: number,
    fMin: number,
  ) => {
    const f = X_FOLDERS[fIdx]!;
    low({
      id,
      conv: 'x-bookmarks',
      title: `@${au.xHandle} on X`,
      text,
      locator: `${FIXTURE_CFG.postBaseUrl}/${id}`,
      senderId: `xu-${au.id}`,
      senderLabel: `@${au.xHandle}`,
      senderIsOwner: 0,
      folderKeys: [`x-folder:${f.id}`],
      searchText: `X bookmark @${au.xHandle} ${au.name} ${f.name} x-folder:${f.id}`,
      authoredMin: aMin,
      fetchedMin: fMin,
    });
  };
  const { xLongPosts } = FIXTURE_CFG;
  const fresh = hydrateXPost(xLongPosts.fresh);
  const recent = hydrateXPost(xLongPosts.recent);
  const mayaChen = hydrateXPost(xLongPosts.mayaChen);
  const mayaPatel = hydrateXPost(xLongPosts.mayaPatel);
  emitX(fresh.id, jose!, 2, fresh.fullText, -3, -1); // number-ok: offsets
  emitX(recent.id, zoe!, 0, recent.fullText, -45, -2); // number-ok: offsets

  const subjectCount = 22 + rng.int(15); // number-ok: 22..36 set
  const subjectAllIds: string[] = [];
  for (let i = 0; i < subjectCount; i++) {
    const id = `9100000000000010${String(i).padStart(2, '0')}`;
    const au = xAuthors[(i + rng.int(xAuthors.length)) % xAuthors.length]!;
    const fMin = i < 8 ? -(3 + i * 2) : i < 20 ? -(21 + (i - 8) * 2) : -(65 + (i - 20) * 3); // number-ok: offsets
    const facet = FIXTURE_CFG.ferroFacets[i % FIXTURE_CFG.ferroFacets.length]!;
    const url = `https://seals-lab.synthetic.example/ferrofluid/note-${i + 1}`;
    const body =
      i % 3 === 0 // number-ok: every 3rd
        ? `Long field note #${i + 1} on ferrofluid rotary shaft seals focusing on ${facet}. ` +
          `Log: ${url} | Quoted from @${lukasz!.xHandle}: Zero mist migration past stage four.`
        : `Ferrofluid rotary shaft seals note #${i + 1}: bench observations on ${facet} (${url}).`;
    emitX(id, au, i % 3, body, fMin - 200, fMin); // number-ok: folder & offset
    subjectAllIds.push(`x.bookmarks:${id}`);
  }
  for (let i = 0; i < 12; i++) {
    // number-ok: 12 near-misses
    const nm = FIXTURE_CFG.nearMisses[i % FIXTURE_CFG.nearMisses.length]!;
    const id = `9100000000000020${String(i).padStart(2, '0')}`;
    emitX(
      id,
      xAuthors[i % xAuthors.length]!,
      i % 3,
      `${nm} Ref ${i + 1}.`,
      -(300 + i * 15),
      -(150 + i * 4),
    ); // number-ok: offsets
  }
  const mayaSubjectIds: string[] = [];
  const mayaMins = [-4, -14, -34, -44]; // number-ok: offsets
  const patelMins = [-6, -16, -36, -46, -56]; // number-ok: offsets
  for (let i = 0; i < 4; i++) {
    // number-ok: 4 posts
    const id = `91000000000000300${i}`;
    const txt =
      i === 0
        ? mayaChen.fullText
        : `Brazed titanium bicycle frame lugs note ${i + 1} by Maya Chen (${PLANTED_FACTS.xMayaLugUrl}#part-${i + 1}).`;
    emitX(id, mayaC!, i % 3, txt, mayaMins[i]! - 70, mayaMins[i]!); // number-ok: offsets
    mayaSubjectIds.push(`x.bookmarks:${id}`);
  }
  for (let i = 0; i < 5; i++) {
    // number-ok: 5 posts
    const txt =
      i === 0
        ? mayaPatel.fullText
        : i === 4 // number-ok: 5th post
          ? 'Coastal cycling route elevation map for weekend gravel rides.'
          : `Port gantry crane wind interlocks note ${i + 1} by Maya Patel.`;
    emitX(`91000000000000310${i}`, mayaP!, i % 3, txt, patelMins[i]! - 75, patelMins[i]!); // number-ok: offsets
  }
  for (let i = 0; i < 2; i++) {
    const txt = `Brazed titanium bicycle frame lugs coupon test ${i + 1} from Krakow Lab.`;
    emitX(`91000000000000320${i}`, lukasz!, i, txt, -(120 + i * 20), -(28 + i * 20)); // number-ok: offsets
  }
  const followupCount = 15 + rng.int(6); // number-ok: 15..20 posts
  const followupSubjectAllIds: string[] = [];
  const fTopMins = [-8, -10, -12, -18, -19, -20]; // number-ok: offsets
  for (let i = 0; i < followupCount; i++) {
    const id = `9100000000000040${String(i).padStart(2, '0')}`;
    const fMin = i < fTopMins.length ? fTopMins[i]! : -(50 + (i - fTopMins.length) * 3); // number-ok: offsets
    const facet = FIXTURE_CFG.stonewareFacets[i % FIXTURE_CFG.stonewareFacets.length]!;
    const txt =
      i === 2
        ? `Long kiln firing log on salt-glazed stoneware kiln reduction covering cone 10 soda ` +
          `vapor schedules. Chart: ${PLANTED_FACTS.xStonewareFocalUrl} | ` +
          `Quoted from @${zoe!.xHandle}: Holding a 20-minute soak deepens orange peel.`
        : `Salt-glazed stoneware kiln reduction note #${i + 1}: ${facet} ` +
          `(https://ceramic-kilns.synthetic.example/notes/stoneware-${i + 1}).`;
    emitX(id, xAuthors[i % xAuthors.length]!, i % 3, txt, fMin - 180, fMin); // number-ok: offsets
    followupSubjectAllIds.push(`x.bookmarks:${id}`);
  }
  for (let a = 0; a < 3; a++) {
    // number-ok: 3 archive items
    low({
      id: `80000000000000000${a}`,
      conv: 'x-bookmarks',
      title: `@${jose!.xHandle} on X`,
      text: `Archive-migrated bookmark ${a} preserving early woodworking notes.`,
      locator: `${FIXTURE_CFG.postBaseUrl}/80000000000000000${a}`,
      senderId: `xu-${jose!.id}`,
      senderLabel: `@${jose!.xHandle}`,
      syncRunId: 'run-x-archive',
      authoredMin: -(50000 + a * 100), // number-ok: offsets
    });
  }
  for (let d = 0; d < 2; d++) {
    low({
      id: `70000000000000000${d}`,
      conv: 'x-bookmarks',
      title: `X bookmark 70000000000000000${d}`,
      text: '',
      locator: `${FIXTURE_CFG.postBaseUrl}/70000000000000000${d}`,
      tombstoned: 1,
    });
  }
  return {
    fresh1MinId: `x.bookmarks:${fresh.id}`,
    recentSubjectId: `x.bookmarks:${recent.id}`,
    subjectAllIds,
    subjectNewest20Ids: subjectAllIds.slice(0, 20), // number-ok: top 20
    mayaSubjectIds,
    followupSubjectAllIds,
    followupFocalId: followupSubjectAllIds[2]!,
    apiSamples: { fresh, recent, mayaChen, mayaPatel },
  };
}

export interface PhotoAsset {
  id: string;
  title: string;
  ocr: string;
  verdict: string;
  sha256: string;
  relPath: string;
}

export function plantSourceItems(
  spec: V1SourceSpec,
  writeOne: (it: ItemInput, fastIdx?: number) => void,
  photos: readonly PhotoAsset[],
  pdfText: string,
  xlsxRows: (string | number)[][],
  emailAssets: { e2PdfText: string; e2PdfSize: number; e4PdfText: string; e4PdfSize: number },
): { chat?: ChatAskSummary; email?: EmailAskSummary } {
  const [owner, jose, zoe, lukasz, ana] = PEOPLE;
  const low = (it: LowInput, fastIdx?: number) =>
    writeOne({ domain: D_INT, tier: T_LOW, ...it }, fastIdx);

  if (spec.sourceId === V1_WA_SOURCE) {
    const dm = zoe!.waJid!;
    for (let m = 0; m < 25; m++) {
      // number-ok: 25 DM msgs
      const me = (m % 2 === 0 ? 1 : 0) as 0 | 1;
      low({
        id: `wa-dm-${String(m).padStart(2, '0')}`,
        conv: dm,
        title: zoe!.name,
        text: `DM message ${m} coordinating studio fabrication milestones.`,
        senderId: me ? owner!.waJid : zoe!.waLid,
        senderLabel: me ? owner!.name : zoe!.name,
        senderIsOwner: me,
        authoredMin: -(300 - m * 5), // number-ok: offsets
      });
    }
    const convs: Record<string, string> = {
      zoe: dm,
      ana: ana!.waJid!,
      lukasz: lukasz!.waJid!,
      jose: jose!.waJid!,
      owner: owner!.waJid!,
      studio: GROUPS.studioJid,
    };
    const titles: Record<string, string> = {
      zoe: zoe!.name,
      'zoe-vn': `${zoe!.name} voice note`,
      'ana-vn': `${ana!.name} voice note`,
      'out-vn': 'Outgoing voice note',
      lukasz: lukasz!.name,
      jose: jose!.name,
      self: 'Note to self',
      studio: GROUPS.studioName,
    };
    for (const r of FIXTURE_CFG.waPlanted) {
      const s = PEOPLE[Number(r[4])]!;
      low({
        id: String(r[0]),
        conv: convs[String(r[1])]!,
        title: titles[String(r[2])]!,
        text: expandFacts(String(r[3])),
        senderId: r[5] === 'lid' ? s.waLid : s.waJid,
        senderLabel: s.name,
        senderIsOwner: Number(r[6]) as 0 | 1,
        authoredMin: Number(r[7]),
        mime: typeof r[8] === 'string' ? r[8] : undefined,
        reactions: r[9] === 'thumb' ? [{ key: '👍', sender: zoe!.waJid }] : undefined,
      });
    }
    const emitPt = (id: string, pIdx: number, text: string, authoredMin: number) => {
      const p = PEOPLE[pIdx]!;
      low({
        id,
        conv: GROUPS.ptJid,
        title: GROUPS.ptName,
        text,
        senderId: p.waJid,
        senderLabel: p.name,
        senderIsOwner: p.isOwner ? 1 : 0,
        authoredMin,
      });
      return p;
    };
    FIXTURE_CFG.ptOlderMsgs.forEach(
      (row, i) => emitPt(`wa-pt-old-${i}`, Number(row[0]), String(row[1]), -(12000 - i * 1440)), // number-ok: offsets
    );
    const ptRangeIds: string[] = [];
    const ptRangeSenders: ExpectedMessageSender[] = [];
    FIXTURE_CFG.ptRecentMsgs.forEach((row, i) => {
      const id = `wa-pt-rec-${String(i).padStart(2, '0')}`;
      const p = emitPt(id, Number(row[0]), String(row[2]), Number(row[1]));
      const fullId = `${V1_WA_SOURCE}:${id}`;
      ptRangeIds.push(fullId);
      ptRangeSenders.push({
        item_id: fullId,
        display_name: p.name,
        is_from_me: Boolean(p.isOwner),
      });
    });
    const guildSubjectIds: string[] = [];
    const guildStudyUrls: string[] = [];
    const guildStudyUrlByItem: Record<string, string> = {};
    const guildJoseIds: string[] = [];
    const guildOthers = [zoe!, lukasz!, ana!, owner!];
    const twoYearsMin = 730 * 1440; // number-ok: 2y in min
    const totalGuild = 280; // number-ok: 280 msgs
    for (let i = 0; i < totalGuild; i++) {
      const isJose = i < 240; // number-ok: 240 Jose msgs
      const sender = isJose ? jose! : guildOthers[i % guildOthers.length]!;
      const authoredMin = -Math.round(twoYearsMin - ((i + 1) * (twoYearsMin - 1440)) / totalGuild); // number-ok: 1d
      const id = `wa-guild-${String(i).padStart(3, '0')}`; // number-ok: 3-digit pad
      const subjIdx = i % 15 === 0 && guildSubjectIds.length < 18 ? guildSubjectIds.length + 1 : 0; // number-ok: 18 posts
      const studyUrl = `https://materials-guild.synthetic.example/studies/biochar-brick-k${String(subjIdx).padStart(2, '0')}`;
      const text =
        subjIdx > 0
          ? `Biochar kiln insulation bricks trial #${subjIdx}: porous carbon matrix cut heat loss 18%. Study: ${studyUrl}`
          : `Guild workshop update #${i + 1}: shared kiln shelf inventory and firing calendar notes.`;
      low(
        {
          id,
          conv: GROUPS.guildJid,
          title: GROUPS.guildName,
          text,
          senderId: sender.waJid,
          senderLabel: sender.name,
          senderIsOwner: sender.isOwner ? 1 : 0,
          authoredMin,
        },
        i,
      );
      const fullId = `${V1_WA_SOURCE}:${id}`;
      if (subjIdx > 0) {
        guildSubjectIds.push(fullId);
        guildStudyUrls.push(studyUrl);
        guildStudyUrlByItem[fullId] = studyUrl;
      }
      if (isJose) guildJoseIds.push(fullId);
    }
    return {
      chat: {
        ptGroupJid: GROUPS.ptJid,
        ptGroupName: GROUPS.ptName,
        ptHalfName: GROUPS.ptHalfName,
        ptRangeAfterMs: Date.parse(isoOffset(-4320)), // number-ok: 3d
        ptRangeBeforeMs: Date.parse(isoOffset(0)),
        ptRangeIds,
        ptRangeSenders,
        voiceEnId: `${V1_WA_SOURCE}:wa-dm-voice`,
        voicePtLongId: `${V1_WA_SOURCE}:wa-dm-voice-pt-long`,
        voiceSelfId: `${V1_WA_SOURCE}:wa-dm-voice-self`,
        arrangementEarlyId: `${V1_WA_SOURCE}:wa-dm-arr-early`,
        arrangementLaterId: 'gmail.email:gm-arr-later',
        guildGroupJid: GROUPS.guildJid,
        guildAfterMs: Date.parse(isoOffset(-twoYearsMin)),
        guildBeforeMs: Date.parse(isoOffset(0)),
        guildSubjectIds,
        guildStudyUrls,
        guildStudyUrlByItem,
        guildJoseIds,
      },
    };
  }
  if (spec.sourceId === 'telegram.messages') {
    for (const r of FIXTURE_CFG.staticDocs.tgPlanted) {
      const s = PEOPLE[r.senderIdx]!;
      low({
        id: r.id,
        conv: r.conv,
        title: 'titleIdx' in r && r.titleIdx !== undefined ? PEOPLE[r.titleIdx]!.name : r.title!,
        mime: 'mime' in r ? r.mime : undefined,
        text: r.text,
        senderId: s.tgId,
        senderLabel: s.name,
        senderIsOwner: 0,
        authoredMin: r.authoredMin,
      });
    }
    return {};
  }
  if (spec.sourceId === 'gmail.email') {
    const minOf = (iso: string) => Math.round((Date.parse(iso) - V1_FORMAT.anchorEpochMs) / 60000); // number-ok: ms/min
    const gmLow = (
      id: string,
      conv: string,
      title: string,
      text: string,
      senderId: string | undefined,
      senderLabel: string | undefined,
      authoredMin: number,
      extra: Partial<LowInput> = {},
    ) =>
      low({ id, conv, threadId: conv, title, text, senderId, senderLabel, authoredMin, ...extra });
    for (let i = 0; i < 4; i++) {
      // number-ok: 4 emails
      gmLow(
        `gm-zoe-2026-${i}`,
        `gm-th-zoe-${i}`,
        `Atelier update ${i + 1}`,
        `Email ${i + 1} from Zoë Laurent regarding ceramics exhibition logistics.`,
        zoe!.email,
        zoe!.name,
        -(1440 * (i + 2)), // number-ok: offset
        { labels: ['INBOX', 'Atelier'] },
      );
    }
    for (let d = 0; d < 5; d++) {
      // number-ok: 5 copies
      gmLow(
        `gm-dup-copy-${d}`,
        'gm-th-dup',
        'Re: Freight carrier selection',
        `Final decision: ${PLANTED_FACTS.carrierName} will handle the Antwerp crate.`,
        jose!.email,
        jose!.name,
        -(5000 - d * 10), // number-ok: offset
      );
    }
    for (const g of FIXTURE_CFG.gmPlanted as RawGm[]) {
      const { asset, senderIdx, authoredIso, text, ...rest } = g;
      const s = senderIdx !== undefined ? PEOPLE[senderIdx]! : null;
      const a =
        asset === 'e2'
          ? { sizeBytes: emailAssets.e2PdfSize, text: emailAssets.e2PdfText }
          : asset === 'e4'
            ? { sizeBytes: emailAssets.e4PdfSize, text: emailAssets.e4PdfText }
            : { text: expandFacts(text ?? '') };
      low({
        ...rest,
        ...a,
        ...(s ? { senderId: s.email, senderLabel: s.name } : {}),
        ...(authoredIso ? { authoredMin: minOf(authoredIso) } : {}),
      });
    }
    let quoted = '';
    for (let i = 0; i < 42; i++) {
      // number-ok: 42-msg thread
      const fromMe = (i % 2 === 1 && i < 39 ? 1 : 0) as 0 | 1; // number-ok: turns
      const body =
        i === 39 // number-ok: open q
          ? 'Open question: should the rooftop damper tie into fire-alarm relay panel B2?'
          : i === 40 // number-ok: waiting
            ? `Before we can file permit packet PERM-8824, we are waiting for signed structural ` +
              `load endorsement form ${PLANTED_FACTS.e3WaitingCode} from you.`
            : i === 41 // number-ok: last msg
              ? 'Thanks, send that over as soon as it is signed.'
              : `Studio B roof duct permit round ${i + 1}: bracket gauge and flashing check OK.`;
      const full = quoted ? `${body}\n\n> On thread message ${i} wrote:\n${quoted}` : body;
      const qLines = quoted ? quoted.split('\n').slice(0, 3).join('\n> ') : ''; // number-ok: 3ln
      quoted = `> ${body}${qLines ? `\n> ${qLines}` : ''}`;
      gmLow(
        `gm-e3-msg-${String(i).padStart(2, '0')}`,
        'gm-th-e3-permit',
        i === 0 ? 'Studio B roof exhaust duct permit' : 'Re: Studio B roof exhaust duct permit',
        full,
        fromMe ? owner!.email : 'henrik@nordstruct.synthetic.example',
        fromMe ? owner!.name : 'Henrik Lindholm',
        -(24000 - i * 480), // number-ok: cadence
        { senderIsOwner: fromMe, labels: ['INBOX', 'Permits'] },
      );
    }
    const e5ReceiptIds: string[] = [];
    const e5LookalikeIds: string[] = [];
    for (let i = 0; i < 28; i++) {
      // number-ok: 28 receipts
      const [vName, vEmail] = FIXTURE_CFG.e5Vendors[i % FIXTURE_CFG.e5Vendors.length]!;
      const id = `gm-e5-rcpt-${String(i).padStart(2, '0')}`;
      const num = String(i + 1).padStart(2, '0');
      const whenIso = new Date(
        Date.parse('2025-01-10T10:00:00Z') + i * 12 * 86_400_000, // number-ok: 12d
      ).toISOString();
      gmLow(
        id,
        `gm-th-e5-${i}`,
        `Receipt #KS-2025-${num} - ${vName}`,
        `Payment receipt #KS-2025-${num} from ${vName} for kiln supplies batch ${i + 1}. ` +
          `Paid ${120 + i * 15}.00 EUR.`, // number-ok: price
        vEmail,
        vName,
        minOf(whenIso),
        { labels: ['INBOX', 'Receipts'] },
      );
      e5ReceiptIds.push(`gmail.email:${id}`);
    }
    FIXTURE_CFG.e5Lookalikes.forEach(([subj, body], i) => {
      const [vName, vEmail] = FIXTURE_CFG.e5Vendors[i % FIXTURE_CFG.e5Vendors.length]!;
      const id = `gm-e5-lookalike-${i}`;
      gmLow(
        id,
        `gm-th-e5-la-${i}`,
        subj!,
        body!,
        vEmail,
        vName,
        minOf(`2025-0${i + 3}-15T11:00:00Z`), // number-ok: month
        { labels: ['INBOX'] },
      );
      e5LookalikeIds.push(`gmail.email:${id}`);
    });
    return {
      email: {
        e1OrderId: 'gmail.email:gm-e1-order',
        e1AfterMs: Date.parse('2024-01-01T00:00:00Z'),
        e1BeforeMs: Date.parse('2025-06-01T00:00:00Z'),
        e2ParentId: 'gmail.email:gm-e2-parent',
        e2AttachmentId: 'gmail.email:gm-e2-parent#part:1',
        e3ThreadId: 'gm-th-e3-permit',
        e3OpenMsgId: 'gmail.email:gm-e3-msg-40',
        e4ProposalEmailId: 'gmail.email:gm-e4-prop-email',
        e4ProposalAttId: 'gmail.email:gm-e4-prop-email#part:1',
        e4BillId: 'gmail.email:gm-e4-bill-email',
        e5AfterMs: Date.parse('2025-01-01T00:00:00Z'),
        e5BeforeMs: Date.parse('2025-12-31T23:59:59Z'),
        e5ReceiptIds,
        e5LookalikeIds,
      },
    };
  }
  if (spec.sourceId === 'google_drive.docs') {
    const sub = (s: string) => expandFacts(s.replaceAll('{{anaName}}', ana!.name));
    for (const r of FIXTURE_CFG.staticDocs.gdPlanted) {
      const s = 'senderIdx' in r && r.senderIdx !== undefined ? PEOPLE[r.senderIdx]! : null;
      writeOne({
        id: r.id,
        domain: V1_DOMAINS[r.dom as keyof typeof V1_DOMAINS],
        tier: V1_TIERS[r.tier as keyof typeof V1_TIERS],
        conv: 'conv' in r ? r.conv : undefined,
        title: r.title,
        locator: 'locator' in r && r.locator ? sub(r.locator) : undefined,
        folderKeys: 'folder' in r && r.folder ? [sub(r.folder)] : undefined,
        text: sub(r.text),
        senderId: s?.email,
        senderLabel: s?.name,
      });
    }
  } else if (spec.sourceId === 'dropbox.files') {
    for (const ph of photos) {
      const sens = ph.verdict === 'sensitive';
      writeOne({
        id: ph.id,
        domain: sens ? D_SEC : D_INT,
        tier: sens ? T_MID : T_LOW,
        title: ph.title,
        locator: `/Photos/${ph.title}`,
        mime: 'image/jpeg',
        text: ph.ocr,
        mediaPath: ph.relPath,
        mediaSha256: ph.sha256,
      });
    }
  } else if (spec.sourceId === 'local.files') {
    const xlsxText = xlsxRows.map((r) => r.join('\t')).join('\n');
    for (const [id, dom, tier, title, mime, raw] of FIXTURE_CFG.staticDocs.lfRows) {
      const text = raw === '$pdf' ? pdfText : raw === '$xlsx' ? xlsxText : expandFacts(raw!);
      writeOne({
        id: id!,
        domain: V1_DOMAINS[dom as keyof typeof V1_DOMAINS],
        tier: V1_TIERS[tier as keyof typeof V1_TIERS],
        title: title!,
        locator: `files/${title}`,
        mime: mime!,
        text,
      });
    }
  }
  return {};
}
