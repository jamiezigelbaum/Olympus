/**
 * Plants synthetic v1 assets, migration cases, X bookmarks, chat/email/file items.
 * Zero SQL here; called by archive/v1-writer.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FIXTURE_CFG,
  V1_FORMAT,
  isoOffset,
  makeDocx,
  makeJpeg,
  makeMultiPagePdf,
  makeScanPdf,
  makeXlsx,
  makeZip,
  sha256Hex,
} from './formats.ts';
import type { SeededRng } from './util.ts';
import { V1_DOMAINS, V1_TIERS, V1_WA_SOURCE, type V1Domain, type V1Tier } from './v1-names.ts';
import {
  GROUPS,
  PEOPLE,
  PLANTED_FACTS,
  X_FOLDERS,
  makeLongBody,
  type ChatAskSummary,
  type EmailAskSummary,
  type ExpectedMessageSender,
  type V1SourceSpec,
  type XLongPostFixture,
} from './world.ts';

const T_LOW = V1_TIERS.low;
const T_MID = V1_TIERS.mid;
const D_INT = V1_DOMAINS.internal;
const D_SEC = V1_DOMAINS.secureLocal;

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
  const rules = {
    schemaVersion: 1,
    rules: FIXTURE_CFG.staticDocs.tierRules.map(({ tierKey, ...rest }) => ({
      ...rest,
      tier: V1_TIERS[tierKey as keyof typeof V1_TIERS],
    })),
  };
  writeFileSync(
    join(v1Root, 'olympus-config', 'tier-rules.json'),
    JSON.stringify(rules, null, 2) + '\n',
  );
  const privacy = {
    schemaVersion: 1,
    description: 'Keep medical, legal, financial, and family matters protected.',
    rules: [
      {
        kind: 'chat',
        source_id: 'telegram.messages',
        key: 'tg-health',
        display: 'Health Notes',
      },
    ],
    updatedAt: ts,
  };
  writeFileSync(
    join(v1Root, 'olympus-config', 'privacy.json'),
    JSON.stringify(privacy, null, 2) + '\n',
  );
  const photos = FIXTURE_CFG.photos.map(([id, title, ocr, verdict]) => {
    const bytes = makeJpeg(`${id}-v1`);
    const sha256 = sha256Hex(bytes);
    writeFileSync(join(v1Root, 'media-cache', `${sha256}.jpg`), bytes);
    return {
      id: id!,
      title: title!,
      ocr: ocr!,
      verdict: verdict!,
      sha256,
      relPath: `media-cache/${sha256}.jpg`,
    };
  });
  const pdfPages = Array.from({ length: 12 }, (_, i) => [
    // number-ok: 12-page PDF
    `Meridian Workshop Charter 2026 - Page ${i + 1} of 12`,
    `Section ${i + 1}: Operations and studio design governance.`,
    ...(i === 6 ? [PLANTED_FACTS.pdfClause] : []), // number-ok: page 7
    ...(i === 8 ? [PLANTED_FACTS.pdfPage9Fact] : []), // number-ok: page 9
    ...Array.from(
      { length: 6 },
      (
        __,
        k, // number-ok: clauses/page
      ) => `Clause ${i + 1}.${k + 1}: Standard materials, safety logs, and archive retention.`,
    ),
  ]);
  const pdfText = pdfPages.map((p) => p.join('\n')).join('\n\n');
  const xlsxRows = FIXTURE_CFG.staticDocs.xlsxRows as (string | number)[][];
  const e2Lines = FIXTURE_CFG.staticDocs.e2PdfLines.map(expandFacts);
  const e4Lines = FIXTURE_CFG.staticDocs.e4PdfLines.map(expandFacts);
  const e1Html = expandFacts(FIXTURE_CFG.staticDocs.e1Html);
  const e2PdfBytes = makeMultiPagePdf([e2Lines]);
  const e4PdfBytes = makeMultiPagePdf([e4Lines]);
  const files: ReadonlyArray<readonly [string, Uint8Array]> = [
    ['meridian-charter-2026.pdf', makeMultiPagePdf(pdfPages)],
    ['scanned-receipt-2026.pdf', makeScanPdf()],
    ['q4-studio-budget.xlsx', makeXlsx(xlsxRows)],
    [
      'ana-sofia-notes.docx',
      makeDocx([
        `Workshop Notes for ${PEOPLE[4]!.name}`,
        'Ana coordinated the kiln ventilation retrofit and timber order.',
      ]),
    ],
    [
      'atelier-roadmap.pages',
      makeZip({
        'QuickLook/Preview.pdf': makeMultiPagePdf([[PLANTED_FACTS.iworkFact]]),
        'Index/Document.iwa': `\x00\x01${PLANTED_FACTS.iworkFact}`,
      }),
    ],
    [
      'launch-deck.key',
      makeZip({ 'Index/Document.iwa': `\x00\x02Keynote deck: ${PLANTED_FACTS.iworkFact}` }),
    ],
    [
      'corrupted-ledger-99.bin',
      Buffer.from([0x00, 0xff, 0x13, 0x37, 0xde, 0xad, 0xbe, 0xef]), // number-ok: bin
    ],
    ['order-nordic-2024.html', Buffer.from(e1Html, 'utf8')],
    ['invoice-rv220-2025.pdf', e2PdfBytes],
    ['proposal-studio-b-electrical.pdf', e4PdfBytes],
  ];
  for (const [f, b] of files) {
    writeFileSync(join(v1Root, 'files', f), b);
  }
  return {
    photos,
    pdfText,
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
  return FIXTURE_CFG.migCases.map((c) => {
    const text =
      'longTag' in c && c.longTag
        ? makeLongBody(rng, `${provider}-${c.longTag}`, c.longLen!)
        : 'text' in c
          ? c.text!
          : '';
    const isRule = 'ownerRule' in c && c.ownerRule;
    const isOver = 'overrideLow' in c && c.overrideLow;
    return {
      id: c.id,
      domain: V1_DOMAINS[c.dom as keyof typeof V1_DOMAINS],
      tier: V1_TIERS[c.tier as keyof typeof V1_TIERS],
      title: c.title,
      text,
      ...(isRule
        ? {
            locator:
              provider === 'dropbox' ? '/published/workshop-guide.md' : `/${provider}/rule-item`,
            senderLabel: provider === 'gmail' ? 'digest@newsletter.synthetic.example' : undefined,
          }
        : {}),
      ...('decidedBy' in c ? { decidedBy: c.decidedBy } : {}),
      ...('reasons' in c ? { reasons: c.reasons } : {}),
      ...(isOver ? { overrideTier: T_LOW, reasons: [`override:item:${T_LOW}`] } : {}),
      ...('windows' in c ? { windows: c.windows as 'all' | 'partial' | 'none' } : {}),
      ...('contentPending' in c ? { contentPending: c.contentPending as 0 | 1 } : {}),
      ...('alsoInSecure' in c ? { alsoInSecure: c.alsoInSecure } : {}),
      ...('supersededInSecure' in c ? { supersededInSecure: c.supersededInSecure } : {}),
    };
  });
}

function hydrateXPost(raw: typeof FIXTURE_CFG.xLongPosts.recent): XLongPostFixture {
  return {
    ...raw,
    url: expandFacts(raw.url),
    shortText: expandFacts(raw.shortText),
    fullText: expandFacts(raw.fullText),
    ...('quotedText' in raw && raw.quotedText ? { quotedText: expandFacts(raw.quotedText) } : {}),
  };
}

export function plantXBookmarks(rng: SeededRng, writeOne: (it: ItemInput) => void) {
  const [, jose, zoe, lukasz, ana, mayaC, mayaP] = PEOPLE;
  const xAuthors = [jose!, zoe!, lukasz!, ana!];
  const emitX = (
    id: string,
    au: (typeof PEOPLE)[number],
    fIdx: number,
    text: string,
    aMin: number,
    fMin: number,
  ) => {
    const f = X_FOLDERS[fIdx]!;
    writeOne({
      id,
      domain: D_INT,
      tier: T_LOW,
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
  type RawXPost = typeof FIXTURE_CFG.xLongPosts.recent;
  const fresh = hydrateXPost(FIXTURE_CFG.xLongPosts.fresh as RawXPost);
  const recent = hydrateXPost(FIXTURE_CFG.xLongPosts.recent);
  const mayaChen = hydrateXPost(FIXTURE_CFG.xLongPosts.mayaChen as RawXPost);
  const mayaPatel = hydrateXPost(FIXTURE_CFG.xLongPosts.mayaPatel as RawXPost);
  emitX(fresh.id, jose!, 2, fresh.fullText, -3, -1); // number-ok: offsets
  emitX(recent.id, zoe!, 0, recent.fullText, -45, -2); // number-ok: offsets

  const subjectCount = 22 + rng.int(15); // number-ok: 22..36 set
  const subjectAllIds: string[] = [];
  for (let i = 0; i < subjectCount; i++) {
    const id = `9100000000000010${String(i).padStart(2, '0')}`;
    const au = xAuthors[(i + rng.int(xAuthors.length)) % xAuthors.length]!;
    const fMin =
      i < 8 // number-ok: first 8
        ? -(3 + i * 2) // number-ok: offsets
        : i < 20 // number-ok: next 12
          ? -(21 + (i - 8) * 2) // number-ok: offsets
          : -(65 + (i - 20) * 3); // number-ok: offsets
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
    emitX(
      `9100000000000020${String(i).padStart(2, '0')}`,
      xAuthors[i % xAuthors.length]!,
      i % 3, // number-ok: folder mod
      `${nm} Ref ${i + 1}.`,
      -(300 + i * 15), // number-ok: authored offset
      -(150 + i * 4), // number-ok: fetched offset
    );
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
        : `Brazed titanium bicycle frame lugs note ${i + 1} by Maya Chen ` +
          `(${PLANTED_FACTS.xMayaLugUrl}#part-${i + 1}).`;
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
    emitX(
      `91000000000000310${i}`,
      mayaP!,
      i % 3, // number-ok: folder mod
      txt,
      patelMins[i]! - 75, // number-ok: authored offset
      patelMins[i]!,
    );
  }
  for (let i = 0; i < 2; i++) {
    emitX(
      `91000000000000320${i}`,
      lukasz!,
      i,
      `Brazed titanium bicycle frame lugs coupon test ${i + 1} from Krakow Lab.`,
      -(120 + i * 20), // number-ok: authored offset
      -(28 + i * 20), // number-ok: fetched offset
    );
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
    writeOne({
      id: `80000000000000000${a}`,
      domain: D_INT,
      tier: T_LOW,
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
    writeOne({
      id: `70000000000000000${d}`,
      domain: D_INT,
      tier: T_LOW,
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
  if (spec.sourceId === V1_WA_SOURCE) {
    const dm = zoe!.waJid!;
    for (let m = 0; m < 25; m++) {
      // number-ok: 25 DM msgs
      const me = (m % 2 === 0 ? 1 : 0) as 0 | 1;
      writeOne({
        id: `wa-dm-${String(m).padStart(2, '0')}`,
        domain: D_INT,
        tier: T_LOW,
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
      writeOne({
        id: String(r[0]),
        domain: D_INT,
        tier: T_LOW,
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
    FIXTURE_CFG.ptOlderMsgs.forEach((row, i) => {
      const p = PEOPLE[Number(row[0])]!;
      writeOne({
        id: `wa-pt-old-${i}`,
        domain: D_INT,
        tier: T_LOW,
        conv: GROUPS.ptJid,
        title: GROUPS.ptName,
        text: String(row[1]),
        senderId: p.waJid,
        senderLabel: p.name,
        senderIsOwner: p.isOwner ? 1 : 0,
        authoredMin: -(12000 - i * 1440), // number-ok: offsets
      });
    });
    const ptRangeIds: string[] = [];
    const ptRangeSenders: ExpectedMessageSender[] = [];
    FIXTURE_CFG.ptRecentMsgs.forEach((row, i) => {
      const p = PEOPLE[Number(row[0])]!;
      const id = `wa-pt-rec-${String(i).padStart(2, '0')}`;
      writeOne({
        id,
        domain: D_INT,
        tier: T_LOW,
        conv: GROUPS.ptJid,
        title: GROUPS.ptName,
        text: String(row[2]),
        senderId: p.waJid,
        senderLabel: p.name,
        senderIsOwner: p.isOwner ? 1 : 0,
        authoredMin: Number(row[1]),
      });
      ptRangeIds.push(`${V1_WA_SOURCE}:${id}`);
      ptRangeSenders.push({
        item_id: `${V1_WA_SOURCE}:${id}`,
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
      const span = twoYearsMin - 1440; // number-ok: 1d
      const authoredMin = -Math.round(twoYearsMin - ((i + 1) * span) / totalGuild);
      const id = `wa-guild-${String(i).padStart(3, '0')}`; // number-ok: 3-digit pad
      const subjIdx =
        i % 15 === 0 && guildSubjectIds.length < 18 // number-ok: 18 posts
          ? guildSubjectIds.length + 1
          : 0;
      const studyNum = String(subjIdx).padStart(2, '0');
      const studyUrl = `https://materials-guild.synthetic.example/studies/biochar-brick-k${studyNum}`;
      const text =
        subjIdx > 0
          ? `Biochar kiln insulation bricks trial #${subjIdx}: porous carbon matrix cut heat ` +
            `loss 18%. Study: ${studyUrl}`
          : `Guild workshop update #${i + 1}: shared kiln shelf inventory and firing calendar notes.`;
      writeOne(
        {
          id,
          domain: D_INT,
          tier: T_LOW,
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
      if (subjIdx > 0) {
        const fullId = `${V1_WA_SOURCE}:${id}`;
        guildSubjectIds.push(fullId);
        guildStudyUrls.push(studyUrl);
        guildStudyUrlByItem[fullId] = studyUrl;
      }
      if (isJose) {
        guildJoseIds.push(`${V1_WA_SOURCE}:${id}`);
      }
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
    writeOne({
      id: 'tg-zoe-latest',
      domain: D_INT,
      tier: T_LOW,
      conv: 'tg-chat-zoe',
      title: zoe!.name,
      text: 'Uploaded the final Marseille gallery floorplan to shared folder.',
      senderId: zoe!.tgId,
      senderLabel: zoe!.name,
      senderIsOwner: 0,
      authoredMin: -15, // number-ok: offset
    });
    writeOne({
      id: 'tg-voice-1',
      domain: D_INT,
      tier: T_LOW,
      conv: 'tg-topic-kiln',
      title: 'Kiln topic voice note',
      mime: 'audio/ogg',
      text: 'Quick update from Łukasz: thermocouple test held steady at 1180 degrees.',
      senderId: lukasz!.tgId,
      senderLabel: lukasz!.name,
      senderIsOwner: 0,
      authoredMin: -120, // number-ok: offset
    });
    return {};
  }
  if (spec.sourceId === 'gmail.email') {
    const minOf = (iso: string) => Math.round((Date.parse(iso) - V1_FORMAT.anchorEpochMs) / 60000); // number-ok: ms/min
    for (let i = 0; i < 4; i++) {
      // number-ok: 4 emails
      writeOne({
        id: `gm-zoe-2026-${i}`,
        domain: D_INT,
        tier: T_LOW,
        conv: `gm-th-zoe-${i}`,
        threadId: `gm-th-zoe-${i}`,
        title: `Atelier update ${i + 1}`,
        text: `Email ${i + 1} from Zoë Laurent regarding ceramics exhibition logistics.`,
        senderId: zoe!.email,
        senderLabel: zoe!.name,
        labels: ['INBOX', 'Atelier'],
        authoredMin: -(1440 * (i + 2)), // number-ok: offset
      });
    }
    for (let d = 0; d < 5; d++) {
      // number-ok: 5 copies
      writeOne({
        id: `gm-dup-copy-${d}`,
        domain: D_INT,
        tier: T_LOW,
        conv: 'gm-th-dup',
        threadId: 'gm-th-dup',
        title: 'Re: Freight carrier selection',
        text: `Final decision: ${PLANTED_FACTS.carrierName} will handle the Antwerp crate.`,
        senderId: jose!.email,
        senderLabel: jose!.name,
        authoredMin: -(5000 - d * 10), // number-ok: offset
      });
    }
    for (const g of FIXTURE_CFG.gmPlanted) {
      const s = 'senderIdx' in g && g.senderIdx !== undefined ? PEOPLE[g.senderIdx]! : null;
      const asset = 'asset' in g ? g.asset : undefined;
      const sizeBytes =
        asset === 'e2' ? emailAssets.e2PdfSize : asset === 'e4' ? emailAssets.e4PdfSize : undefined;
      const text =
        asset === 'e2'
          ? emailAssets.e2PdfText
          : asset === 'e4'
            ? emailAssets.e4PdfText
            : expandFacts('text' in g && g.text ? g.text : '');
      const authoredMin =
        'authoredIso' in g && g.authoredIso
          ? minOf(g.authoredIso)
          : 'authoredMin' in g
            ? g.authoredMin
            : undefined;
      writeOne({
        id: g.id,
        domain: D_INT,
        tier: T_LOW,
        conv: 'conv' in g ? g.conv : undefined,
        threadId: 'threadId' in g ? g.threadId : undefined,
        parentId: 'parentId' in g ? g.parentId : undefined,
        title: g.title,
        mime: 'mime' in g ? g.mime : undefined,
        locator: 'locator' in g ? g.locator : undefined,
        deferredLocator: 'deferredLocator' in g ? g.deferredLocator : undefined,
        sizeBytes,
        text,
        senderId: s ? s.email : 'senderId' in g ? g.senderId : undefined,
        senderLabel: s ? s.name : 'senderLabel' in g ? g.senderLabel : undefined,
        labels: 'labels' in g ? g.labels : undefined,
        authoredMin,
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
      const qTail = qLines ? `\n> ${qLines}` : '';
      quoted = `> ${body}${qTail}`;
      writeOne({
        id: `gm-e3-msg-${String(i).padStart(2, '0')}`,
        domain: D_INT,
        tier: T_LOW,
        conv: 'gm-th-e3-permit',
        threadId: 'gm-th-e3-permit',
        title:
          i === 0 ? 'Studio B roof exhaust duct permit' : 'Re: Studio B roof exhaust duct permit',
        senderId: fromMe ? owner!.email : 'henrik@nordstruct.synthetic.example',
        senderLabel: fromMe ? owner!.name : 'Henrik Lindholm',
        senderIsOwner: fromMe,
        labels: ['INBOX', 'Permits'],
        authoredMin: -(24000 - i * 480), // number-ok: cadence
        text: full,
      });
    }
    const e5ReceiptIds: string[] = [];
    const e5LookalikeIds: string[] = [];
    for (let i = 0; i < 28; i++) {
      // number-ok: 28 receipts
      const [vName, vEmail] = FIXTURE_CFG.e5Vendors[i % FIXTURE_CFG.e5Vendors.length]!;
      const id = `gm-e5-rcpt-${String(i).padStart(2, '0')}`;
      const whenMs = Date.parse('2025-01-10T10:00:00Z') + i * 12 * 86_400_000; // number-ok: 12d
      const whenIso = new Date(whenMs).toISOString();
      const num = String(i + 1).padStart(2, '0');
      writeOne({
        id,
        domain: D_INT,
        tier: T_LOW,
        conv: `gm-th-e5-${i}`,
        threadId: `gm-th-e5-${i}`,
        title: `Receipt #KS-2025-${num} - ${vName}`,
        senderId: vEmail,
        senderLabel: vName,
        labels: ['INBOX', 'Receipts'],
        authoredMin: minOf(whenIso),
        text:
          `Payment receipt #KS-2025-${num} from ${vName} for kiln supplies batch ${i + 1}. ` +
          `Paid ${120 + i * 15}.00 EUR.`, // number-ok: price
      });
      e5ReceiptIds.push(`gmail.email:${id}`);
    }
    FIXTURE_CFG.e5Lookalikes.forEach(([subj, body], i) => {
      const [vName, vEmail] = FIXTURE_CFG.e5Vendors[i % FIXTURE_CFG.e5Vendors.length]!;
      const id = `gm-e5-lookalike-${i}`;
      writeOne({
        id,
        domain: D_INT,
        tier: T_LOW,
        conv: `gm-th-e5-la-${i}`,
        threadId: `gm-th-e5-la-${i}`,
        title: subj!,
        senderId: vEmail,
        senderLabel: vName,
        labels: ['INBOX'],
        authoredMin: minOf(`2025-0${i + 3}-15T11:00:00Z`),
        text: body!, // number-ok: month
      });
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
    writeOne({
      id: 'gd-ana-folder-doc',
      domain: D_INT,
      tier: T_LOW,
      conv: 'gd-ana',
      title: 'Studio schedule.gdoc',
      locator: `/${ana!.name}/Studio schedule.gdoc`,
      folderKeys: [ana!.name],
      text: 'Ana reviewed the glazing schedule and approved batch four.',
      senderId: ana!.email,
      senderLabel: ana!.name,
    });
    writeOne({
      id: 'gd-ana-maybe-doc',
      domain: D_INT,
      tier: T_LOW,
      conv: 'gd-misc',
      title: 'General meeting minutes.gdoc',
      locator: '/Shared/General meeting minutes.gdoc',
      folderKeys: ['Shared'],
      text: 'Ana suggested ordering extra kiln shelves before winter.',
    });
    writeOne({
      id: 'gd-clause-doc',
      domain: D_SEC,
      tier: T_MID,
      title: 'Meridian Licensing Clause',
      text: PLANTED_FACTS.pdfClause,
    });
    return {};
  }
  if (spec.sourceId === 'dropbox.files') {
    for (const ph of photos) {
      writeOne({
        id: ph.id,
        domain: ph.verdict === 'sensitive' ? D_SEC : D_INT,
        tier: ph.verdict === 'sensitive' ? T_MID : T_LOW,
        title: ph.title,
        locator: `/Photos/${ph.title}`,
        mime: 'image/jpeg',
        text: ph.ocr,
        mediaPath: ph.relPath,
        mediaSha256: ph.sha256,
      });
    }
    return {};
  }
  if (spec.sourceId === 'local.files') {
    const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const xlsxText = xlsxRows.map((r) => r.join('\t')).join('\n');
    const lfRows = [
      ['lf-long-pdf', D_SEC, T_MID, 'meridian-charter-2026.pdf', 'application/pdf', pdfText],
      [
        'lf-scan-pdf',
        D_INT,
        T_LOW,
        'scanned-receipt-2026.pdf',
        'application/pdf',
        PLANTED_FACTS.scanFact,
      ],
      ['lf-budget-xlsx', D_INT, T_LOW, 'q4-studio-budget.xlsx', xlsxMime, xlsxText],
      [
        'lf-iwork-pages',
        D_INT,
        T_LOW,
        'atelier-roadmap.pages',
        'application/vnd.apple.pages',
        PLANTED_FACTS.iworkFact,
      ],
      [
        'lf-iwork-key',
        D_INT,
        T_LOW,
        'launch-deck.key',
        'application/vnd.apple.keynote',
        `Keynote deck: ${PLANTED_FACTS.iworkFact}`,
      ],
      [
        'lf-unreadable-bin',
        D_INT,
        T_LOW,
        'corrupted-ledger-99.bin',
        'application/octet-stream',
        '',
      ],
    ] as const;
    for (const [id, domain, tier, title, mime, text] of lfRows) {
      writeOne({ id, domain, tier, title, locator: `files/${title}`, mime, text });
    }
  }
  return {};
}
