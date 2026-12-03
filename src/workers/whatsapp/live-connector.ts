// Contract 1 (SourceConnector) adapter for the LIVE WhatsApp capture path.
// The Go daemon in tools/whatsapp-bridge (whatsmeow linked device, strictly
// read-only) appends one JSON line per message to a spool directory of
// YYYY-MM-DD.jsonl files; this connector reads that spool. It never talks to
// WhatsApp itself — the daemon is the only process that does.
//
// Spool line shape (field names are a contract with the daemon):
//   {"id","chat_jid","chat_name","sender_jid","sender_name","from_me",
//    "timestamp","text","mentions"?,"preview_title"?,
//    "preview_description"?,"preview_url"?,"media_type"?,
//    "reaction_target_id"?,"reaction_target_chat_jid"?,"reaction_key"?,
//    "reaction_removed"?}
//
// Documented reading choices:
// - Listing is by file name then line order. The daemon names files by
//   receive date (UTC), so only the lexicographically last file ever grows —
//   that append-only ordering is what makes the cursor resumable.
// - The cursor is "<fileName>:<lineCount>": the number of terminated lines
//   already consumed in that file. Resuming re-reads the directory, so lines
//   appended after a cursor was taken (the live file growing) and entirely
//   new files are both picked up.
// - Recovery: a cursor's file only ever grows, so a file holding fewer lines
//   than its cursor was replaced (the spool folder deleted and capture
//   started again the same day). It is read again from its start, since the
//   store collapses what it already holds, and counted as a recovered cursor
//   instead of silently skipping the new file's first lines. A cursor whose
//   file has vanished resumes at the next file by name, and is counted too:
//   whatever that file held past the cursor is gone.
// - Reads are streamed (spool-reader.ts): a file is read in chunks from the
//   resume point, never whole; a record over WHATSAPP_SPOOL_MAX_RECORD_BYTES
//   is skipped and counted, and one listing reads at most passByteBudget
//   bytes before it ends with a cursor for the next pass.
// - Only lines terminated by '\n' are consumed. A final unterminated
//   fragment is treated as a write in progress and left for a later page.
// - Malformed lines (broken JSON, missing/mistyped required fields) are
//   SKIPPED — they still advance the cursor so capture never wedges — and
//   counted in the listing's findings, which the pull reports as a gap.
//   They are not silently invisible.
// - A media line's text is its caption (bridges before captions wrote none).
// - WhatsApp Status posts (status@broadcast) are their own record kind: an
//   item with `recordKind: 'status'` in the "Status updates" conversation,
//   judged like any message (docs/design/archive-live-one-dataset.md, section
//   9). An export's status chat joins the same conversation.
// - The sender is labelled by the name saved in the phone's contacts when the
//   bridge read one (`sender_contact_name`), else by the push name; that is
//   what a chat export shows, so an export of the same chat matches.
// - Lines with a media_type note carry no text by daemon design; they map to
//   metadata_only RawItems with their real media MIME and local locator. The
//   shared extraction factory owns any derived text.
// - Reaction lines are the exception: they are a fact ABOUT another message,
//   not a message, so they yield no item of their own. Instead the target they
//   name is re-emitted with its full original text plus metadata.reactions,
//   the aggregate as of the whole spool. Re-emitting the text byte-identically
//   is deliberate: an empty-text emit would delete the stored chunks, and a
//   metadata_only emit would drive the store into fetchItem. A target that
//   cannot be resolved (no spool line, or a line from another chat) is skipped
//   and counted, never emitted content-less.
// - Duplicate ids can occur (the daemon re-spools offline re-deliveries).
//   Each occurrence lists normally; downstream upserts collapse them, and
//   fetchItem returns the LAST occurrence (the newest version).
// - A line whose message was judged Secrets is rewritten in place without its
//   text, preview, mentions, media path, re-download keys or saved audio, and carries
//   "secret_redacted": true (connector-store/capture-spool-secrets.ts). It
//   reads back as a metadata_only item with a Secrets floor, so a replay or a
//   reaction re-emit judges it Secrets again.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeSync, type Dirent } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { compactClassificationSignals, signalText } from '../../core/classification-signals.ts';
import type {
  RawItem,
  SourceClassificationSignals,
  SourceConnector,
  SourceConnectorInput,
  SourceConnectorListOptions,
  SourceRecordPage,
} from '../../core/contracts.ts';
import { inputConnector, type SourceRecordBuilder } from '../../core/source-inputs.ts';
import type { SourceReaction } from '../../core/source-index/reactions.ts';
import {
  redactCaptureSpoolLines,
  type CaptureSpoolRedactionResult,
  type SpoolSecretJudge,
} from '../connector-store/capture-spool-secrets.ts';
import {
  buildSourceSensitivity,
  type SourceItemIdentity,
  type SourceSensitivity,
} from '../../core/source-index/types.ts';
import {
  boundedReactionsForTarget,
  createWhatsAppReactionIndexBuilder,
  isWhatsAppReactionLine,
  normalizeWhatsAppJid,
  whatsAppReactionEntryOf,
  type WhatsAppReactionIndex,
} from './reaction-index.ts';
import { WhatsAppSpoolIndex, comparePlaces, type SpoolPlace } from './spool-index.ts';
import { WhatsAppSpoolResets } from './spool-resets.ts';
import { CHILD_ITEM_ID_SEPARATOR, childProviderItemId } from '../../core/child-item-id.ts';
import { whatsAppMediaFileLocator, type WhatsAppChildReader } from './child-media.ts';
import { OWNER_SENDER, liveMatchKeys, nameKey } from './match-keys.ts';
import {
  WHATSAPP_SPOOL_MAX_RECORD_BYTES,
  isRecordBoundary,
  newestSpoolRecord,
  offsetAfterLines,
  readWhatsAppCaptureStatus,
  spoolFileIdentity,
  spoolFileLines,
  spoolRecords,
  terminatedLinesEnd,
  type SpoolReadBudget,
  type WhatsAppCaptureStatusReceipt,
} from './spool-reader.ts';

export const WHATSAPP_LIVE_CONNECTOR_ID = 'whatsapp-live';
const CONNECTOR_ID = WHATSAPP_LIVE_CONNECTOR_ID;
const PROVIDER = 'whatsapp';
const TEXT_MIME_TYPE = 'text/plain';
const DEFAULT_ACCOUNT = 'personal';
const DEFAULT_PAGE_LIMIT = 500;
const MAX_PAGE_LIMIT = 2_000;
export const WHATSAPP_TRANSCRIPT_EXTRACTOR_KIND = 'whisper_transcription';
export const WHATSAPP_TRANSCRIPT_EXTRACTOR_VERSION = '2026-07-05-whatsapp-local-asr';
export const WHATSAPP_SECRET_REDACTED_FLOOR_BASIS = 'capture:secret_redacted';

export interface WhatsAppLiveSourceConnectorOptions {
  spoolDir: string;
  /** Account scope for identities; defaults to "personal". */
  account?: string;
  /** Where each listing counts what it skipped or recovered; the pull reports it. */
  findings?: WhatsAppSpoolPassFindings;
  /** Bytes one listing reads before it stops with a cursor (default 64 MiB). */
  passByteBudget?: number;
  /** A record longer than this is skipped and counted (default 1 MiB). */
  maxRecordBytes?: number;
  /** Reads a child's bytes by its locator (child-media.ts); absent: children cannot be read here. */
  readChild?: WhatsAppChildReader;
}

/** What one or more listings skipped or recovered, as counts only. */
export interface WhatsAppSpoolPassFindings {
  /** Non-blank lines that could not be parsed, skipped. */
  malformedLines: number;
  /** Records over the per-record bound, skipped unread. */
  oversizedRecords: number;
  /** Reacted-to messages a page could not attach reactions to. */
  unresolvedReactionTargets: number;
  /** A cursor whose file was replaced since; the file was read again from its start. */
  cursorsRecovered: number;
  /** A cursor whose file has gone; listing went on at the next file. */
  cursorFilesMissing: number;
  /** A listing that stopped at its byte budget, to go on next pass. */
  passBudgetReached: number;
  /** Media the bridge spooled as waiting for disk space, with what a later download needs (media-fetch.ts). */
  waitingMedia: WhatsAppWaitingMedia[];
  /**
   * Told of each waiting line as it is read, before the pull commits past it, so what waits is recorded even
   * when a crash follows the commit (media-fetch.ts).
   */
  onWaitingMedia?: (media: WhatsAppWaitingMedia) => void;
  /** Messages whose media the bridge has saved itself: nothing is waiting for them any more. */
  savedMedia: Array<{ chatJid: string; id: string; version: string }>;
}

/** One message's media waiting for disk space: where it is and the keys to open it, from its spool line. */
export interface WhatsAppWaitingMedia {
  chatJid: string;
  id: string;
  /** The message's version (its time), which the stored item must still be at. */
  version: string;
  /** Where the line is in the spool: the fill is built from this line, the version's own. */
  spoolFile: string;
  spoolOffset: number;
  mediaType: string;
  mediaMime?: string;
  mediaKey?: string;
  mediaDirectPath: string;
  mediaFileSha256?: string;
  mediaFileEncSha256?: string;
}

export function emptyWhatsAppSpoolPassFindings(): WhatsAppSpoolPassFindings {
  return {
    malformedLines: 0,
    oversizedRecords: 0,
    unresolvedReactionTargets: 0,
    cursorsRecovered: 0,
    cursorFilesMissing: 0,
    passBudgetReached: 0,
    waitingMedia: [],
    savedMedia: [],
  };
}

const DEFAULT_PASS_BYTE_BUDGET = 64 * 1024 * 1024;
/** A reacted-to message is read from its one line in steps this size: most lines are far smaller. */
const TARGET_READ_CHUNK_BYTES = 4 * 1024;

export interface WhatsAppLiveSpoolStatus {
  files: number;
  /** Terminated lines across all spool files (blank and malformed included). */
  lines: number;
  /** Lines that parsed into valid spool messages. */
  messages: number;
  /** Gap count: non-blank lines that could not be parsed and were skipped. */
  malformedLines: number;
  /**
   * Reaction lines seen. These produce no items of their own; each one instead
   * re-emits the message it reacted to. Lines spooled before the daemon
   * captured reaction targets are counted here but name no target.
   */
  reactionLines: number;
  /**
   * Gap count: distinct reacted-to messages whose reactions could not be
   * attached, because no spool line carries that id or the only ones that do
   * belong to a different chat. Counts only — never the ids themselves.
   */
  unresolvedReactionTargets: number;
  /** Timestamp carried by the last valid terminated message in spool order. */
  newestMessageTimestamp?: string;
}

interface SpoolMessage {
  id: string;
  chatJid: string;
  chatName: string;
  senderJid: string;
  senderName: string;
  /** The name saved in the phone's contacts, when the bridge read one. */
  senderContactName?: string;
  /** Absent only when an export does not identify which sender is the owner. */
  fromMe?: boolean;
  timestamp: string;
  text: string;
  mentions?: Record<string, string>;
  previewTitle?: string;
  previewDescription?: string;
  previewUrl?: string;
  mediaType?: string;
  mediaPath?: string;
  mediaMime?: string;
  mediaDurationSeconds?: number;
  mediaSizeBytes?: number;
  downloadStatus?: string;
  mediaKey?: string;
  mediaDirectPath?: string;
  mediaFileSha256?: string;
  mediaFileEncSha256?: string;
  mediaKeyTimestamp?: number;
  reactionTargetId?: string;
  reactionTargetChatJid?: string;
  reactionKey?: string;
  reactionRemoved?: boolean;
  secretRedacted?: boolean;
}

interface SpoolPosition {
  file: string;
  /** Terminated lines of `file` consumed. */
  line: number;
  /** The byte offset of that place in `file`; absent only on a cursor written before offsets. */
  offset?: number;
  /** The place is inside an over-long record whose rest is still to be skipped (it was counted). */
  skipping?: true;
  /** The spool's reset count this cursor was handed out at (spool-resets.ts); absent on a cursor that carries none. */
  reset?: number;
}

/**
 * A WhatsApp record: the bridge's spool line, the one shape every input of the
 * WhatsApp connector emits, with the reactions a listing attached to it.
 */
export interface WhatsAppRecord extends SpoolMessage {
  /** Present: the record restates the message's reactions (an empty list clears them). Absent: it says nothing of them. */
  reactions?: readonly SourceReaction[];
  /** Archive input only: the media the export carries for this message, each a child item. */
  children?: readonly WhatsAppChildRecord[];
  /**
   * Media fetched for a message whose media waited for disk space (media-fetch.ts): the record brings only that
   * media, at the stored version. A picture or video fills its child alone; a voice note is its message.
   */
  mediaFill?: true;
}

/**
 * A piece of media an export carries for a message: a child item keyed by its
 * file's name in the export (docs/design/child-items.md), read later through
 * its locator (archive-import/input-media.ts).
 */
export interface WhatsAppChildRecord {
  key: string;
  name: string;
  mimeType: string;
  /** Absent with `available: false`: the export left the media out. */
  locator?: string;
  available: boolean;
  sizeBytes?: number;
  /** The bridge holds it until this computer has disk space to download it; a later line fills it. */
  waitingForDiskSpace?: true;
}

/** The download status the bridge spools for media waiting for disk space (tools/whatsapp-bridge/media_waiting.go). */
export const WHATSAPP_MEDIA_WAITING_STATUS = 'waiting_for_disk';

export function createWhatsAppLiveSourceConnector(
  options: WhatsAppLiveSourceConnectorOptions,
): SourceConnector {
  const spoolDir = requireNonEmpty(options.spoolDir, 'WhatsApp live connector spoolDir');
  const account = options.account === undefined ? DEFAULT_ACCOUNT : requireNonEmpty(options.account, 'WhatsApp live connector account');
  const findings = options.findings ?? emptyWhatsAppSpoolPassFindings();
  const passByteBudget = normalizePositiveInteger(options.passByteBudget, DEFAULT_PASS_BYTE_BUDGET, Number.MAX_SAFE_INTEGER);
  const maxRecordBytes = normalizePositiveInteger(options.maxRecordBytes, WHATSAPP_SPOOL_MAX_RECORD_BYTES, Number.MAX_SAFE_INTEGER);

  const authenticate = async (): Promise<void> => {
    if (!existsSync(spoolDir) || !statSync(spoolDir).isDirectory()) {
      throw new Error(
        `WhatsApp live spool directory ${spoolDir} does not exist. `
        + 'Start the olympus-whatsapp-bridge daemon (tools/whatsapp-bridge) first.',
      );
    }
  };

  const fetchItem = async (localItemId: string): Promise<RawItem> => {
    const { chatJid, providerItemId } = localItemIdParts(localItemId, account);
    // A re-fetch is a full restatement of the item, so it carries the
    // reactions too: the store overwrites everything an emit repeats. Both
    // come from the spool index (the message's newest line and its
    // reactions); a spool the index does not hold yet is scanned.
    const index = WhatsAppSpoolIndex.open(spoolDir);
    const groupNames = readWhatsAppGroupNames(spoolDir)?.names;
    try {
      const located = index?.newestMessage(providerItemId, chatJid);
      const indexed = withResolvedGroupChatName(
        located ? readMessageAt(spoolDir, located.file, located.offset) : undefined,
        groupNames,
      );
      if (index && indexed && indexed.id === providerItemId && (chatJid === undefined || sameWhatsAppChat(indexed.chatJid, chatJid))) {
        return rawItemFromSpoolMessage(indexed, account, nowIso(), boundedReactionsForTarget(index.reactionsFor(providerItemId), indexed.chatJid));
      }
    } finally {
      index?.close();
    }
    let match: SpoolMessage | undefined;
    const reactionIndex = createWhatsAppReactionIndexBuilder();
    for (const file of listSpoolFiles(spoolDir)) {
      for (const line of spoolFileLines(join(spoolDir, file))) {
        const message = withResolvedGroupChatName(parseSpoolLine(line), groupNames);
        if (message === undefined) continue;
        if (message.reactionTargetId === providerItemId) reactionIndex.add(message);
        if (isWhatsAppReactionLine(message)) continue;
        // Last occurrence wins: re-deliveries append the newest version —
        // within the named chat, since an id is unique only there.
        if (
          message.id === providerItemId
          && (chatJid === undefined || sameWhatsAppChat(message.chatJid, chatJid))
        ) match = message;
      }
    }
    if (!match) {
      throw new Error(`WhatsApp live spool message ${localItemId} was not found under ${spoolDir}.`);
    }
    const reactions = boundedReactionsForTarget(
      reactionIndex.build().entriesFor(providerItemId),
      match.chatJid,
    );
    return rawItemFromSpoolMessage(match, account, nowIso(), reactions);
  };

  const builder = createRecordBuilder(account, fetchItem, authenticate, options.readChild);
  // The spool is the connector's live input: its records, turned into items
  // by the connector's one builder under the intake rule (core/source-inputs.ts),
  // so a record read again (a recovered cursor, a redelivery) never replaces
  // a newer version the stores hold.
  const input: SourceConnectorInput<WhatsAppRecord> = {
    inputId: CONNECTOR_ID,
    kind: 'live',
    records: (listOptions = {}) => liveRecords(spoolDir, {
      limit: normalizePositiveInteger(listOptions.limit, DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT),
      ...(listOptions.cursor !== undefined ? { cursor: listOptions.cursor } : {}),
      passByteBudget,
      maxRecordBytes,
      findings,
    }),
  };
  const connector = inputConnector(builder, input);
  return {
    id: CONNECTOR_ID,
    family: 'chat',
    authenticate,
    listItems: (listOptions?: SourceConnectorListOptions) => connector.listItems(listOptions),
    // A child is read by its locator; a message from the spool.
    fetchItem: (localItemId, fetchOptions) => builder.fetchItem(localItemId, fetchOptions),
    classificationSignals: whatsAppClassificationSignals,
  };
}

/**
 * The classification signals of a WhatsApp item, whichever input built it:
 * a record whose text was cleared as a Secret floored Secrets, and the chat,
 * sender and chat id the owner's rules match. No source-level prior: each
 * message's tier comes from its own content.
 */
export function whatsAppClassificationSignals(item: RawItem): SourceClassificationSignals {
  return compactClassificationSignals({
    ...(item.metadata['secretRedacted'] === true
      ? { floor: { tier: 'secrets' as const, basis: WHATSAPP_SECRET_REDACTED_FLOOR_BASIS } }
      : {}),
    title: signalText(item.metadata, 'chat'),
    sender: signalText(item.metadata, 'sender'),
    folderKeys: item.identity.providerConversationId ? [item.identity.providerConversationId] : [],
  });
}

/**
 * The WhatsApp order of two versions of one message: the message's time. A
 * record read again carries the same time, so it is never newer than what it
 * stored.
 */
export function compareWhatsAppVersions(a: string, b: string): number {
  const left = Date.parse(a);
  const right = Date.parse(b);
  if (Number.isFinite(left) && Number.isFinite(right)) return Math.sign(left - right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The one way from a WhatsApp record to its item, whichever input it came from. */
function createRecordBuilder(
  account: string,
  fetchItem: (localItemId: string) => Promise<RawItem>,
  authenticate: () => Promise<void>,
  readChild?: (locator: string, options: { maxBytes?: number }) => Uint8Array,
): SourceRecordBuilder<WhatsAppRecord> {
  return {
    family: 'chat',
    entriesOf: (record) => {
      const own = recordIdentity(record, account);
      if (record.mediaFill) {
        // Fetched media fills what waited for it and restates nothing else: no caption goes out this way.
        if (record.mediaType !== undefined && CHILD_MEDIA_TYPES.has(record.mediaType)) {
          return childrenOf(record).map((child) => ({ identity: childIdentity(own, child), bringsContent: child.available && child.locator !== undefined }));
        }
        return [{ identity: own, bringsContent: true, authoredAt: record.timestamp }];
      }
      return [
        {
          identity: own,
          // A restatement of the reactions is something to apply, as live's word at the same version.
          bringsContent: recordBringsContent(record) || record.reactions !== undefined,
          authoredAt: record.timestamp,
        },
        // A child whose bytes can be read brings content: a later record that has them fills one that had not.
        ...childrenOf(record).map((child) => ({ identity: childIdentity(own, child), bringsContent: child.available && child.locator !== undefined })),
      ];
    },
    compareVersions: compareWhatsAppVersions,
    build: (record, wanted) => {
      const fetchedAt = nowIso();
      const items: RawItem[] = [];
      const own = rawItemFromSpoolMessage(record, account, fetchedAt, record.reactions);
      if (wanted.has(own.identity.localItemId)) items.push(own);
      for (const child of childrenOf(record)) {
        const item = rawItemFromChild(record, child, account, fetchedAt);
        if (wanted.has(item.identity.localItemId)) items.push(item);
      }
      return items;
    },
    async fetchItem(localItemId, fetchOptions) {
      const locator = fetchOptions?.deferredBytes?.locator;
      if (locator === undefined || !localItemId.includes(CHILD_ITEM_ID_SEPARATOR)) return fetchItem(localItemId);
      // A child an export brought is read by its locator.
      if (!readChild) throw new Error('This WhatsApp account cannot read its media here.');
      const bytes = readChild(locator, {});
      const mimeType = 'application/octet-stream';
      return {
        identity: childIdentityFromLocalId(localItemId, account),
        mimeType,
        content: { kind: 'bytes', mimeType, bytes },
        metadata: Object.freeze({}),
        fetchedAt: nowIso(),
      };
    },
    classificationSignals: whatsAppClassificationSignals,
    authenticate,
  };
}

/** What the WhatsApp record builder needs that only the account has. */
export interface WhatsAppRecordBuilderOptions {
  spoolDir: string;
  account?: string;
  /** Reads a child's bytes by its locator (archive-import/input-media.ts); absent: children cannot be read yet. */
  readChild?: (locator: string, options: { maxBytes?: number }) => Uint8Array;
}

/**
 * The WhatsApp connector's one record builder, for an input other than the
 * spool (an imported export): the same code the spool's own listing builds
 * with. A record's own item is its message; the media an export carries are
 * its children.
 */
export function createWhatsAppRecordBuilder(options: WhatsAppRecordBuilderOptions): SourceRecordBuilder<WhatsAppRecord> {
  const account = options.account === undefined ? DEFAULT_ACCOUNT : requireNonEmpty(options.account, 'WhatsApp account');
  const live = createWhatsAppLiveSourceConnector({ spoolDir: options.spoolDir, account });
  // An export is read from its own files, so it asks nothing of the bridge's spool: a computer that never paired
  // WhatsApp, or unpaired it and deleted its data, has no spool folder, and the import must still run.
  return createRecordBuilder(account, (localItemId) => live.fetchItem(localItemId), async () => undefined, options.readChild);
}

/** The media kinds whose bytes are their message's child: a picture or a video is not what was said. */
const CHILD_MEDIA_TYPES: ReadonlySet<string> = new Set(['image', 'video', 'video_note']);

/** The media kinds the bridge saves, so whose waiting media is fetched later: the children, and voice notes. */
export const WHATSAPP_FETCHED_MEDIA_TYPES: ReadonlySet<string> = new Set([...CHILD_MEDIA_TYPES, 'audio']);

/** Whether a media type is its message's child (a picture or a video) rather than the message itself. */
export function isWhatsAppChildMediaType(mediaType: string): boolean {
  return CHILD_MEDIA_TYPES.has(mediaType);
}

/** What a listed line says of its media: waiting for disk space (with what a download needs), or saved. */
function noteMedia(findings: WhatsAppSpoolPassFindings, message: SpoolMessage, place: SpoolPlace): void {
  if (message.mediaType === undefined || !WHATSAPP_FETCHED_MEDIA_TYPES.has(message.mediaType) || message.secretRedacted === true) return;
  if (message.downloadStatus === WHATSAPP_MEDIA_WAITING_STATUS && message.mediaDirectPath) {
    const media: WhatsAppWaitingMedia = {
      chatJid: message.chatJid,
      id: message.id,
      version: message.timestamp,
      spoolFile: place.file,
      spoolOffset: place.offset,
      mediaType: message.mediaType,
      mediaDirectPath: message.mediaDirectPath,
      ...(message.mediaMime !== undefined ? { mediaMime: message.mediaMime } : {}),
      ...(message.mediaKey !== undefined ? { mediaKey: message.mediaKey } : {}),
      ...(message.mediaFileSha256 !== undefined ? { mediaFileSha256: message.mediaFileSha256 } : {}),
      ...(message.mediaFileEncSha256 !== undefined ? { mediaFileEncSha256: message.mediaFileEncSha256 } : {}),
    };
    findings.waitingMedia.push(media);
    findings.onWaitingMedia?.(media);
  } else if (message.mediaPath !== undefined && message.downloadStatus === 'ok') {
    findings.savedMedia.push({ chatJid: message.chatJid, id: message.id, version: message.timestamp });
  }
}

/**
 * The file name fetched media is kept under in Olympus's own folder: the
 * message's stem and its version's digest (media-fetch.ts). `~` is in no name
 * the bridge gives a file.
 */
export function whatsAppFetchedMediaName(stem: string, versionDigest: string, ext: string): string {
  return `${whatsAppFetchedMediaPrefix(stem)}${versionDigest}${ext}`;
}

/** What every fetched copy of a message's media is named with first, whatever its version. */
export function whatsAppFetchedMediaPrefix(stem: string): string {
  return `${stem}~`;
}

/**
 * A record's children: the export's media an import listed, or the picture or
 * video the bridge saved for a live message (keyed `media`, as an import keys
 * its own, so one piece of media both inputs bring is one child). A Secret
 * line has none. A picture the bridge tried and could not save is a child
 * that cannot be read, so a later record with the bytes fills it.
 */
function childrenOf(record: WhatsAppRecord): readonly WhatsAppChildRecord[] {
  if (record.children) return record.children;
  // A Secret caption keeps its picture: the picture is judged on its own (and loses its file when it is Secrets).
  if (record.mediaType === undefined || !CHILD_MEDIA_TYPES.has(record.mediaType)) return [];
  const mimeType = record.mediaMime ?? 'application/octet-stream';
  if (record.mediaPath !== undefined) {
    return [{
      key: 'media',
      name: basename(record.mediaPath),
      mimeType,
      locator: whatsAppMediaFileLocator(record.mediaPath),
      available: record.downloadStatus === undefined || record.downloadStatus === 'ok',
      ...(record.mediaSizeBytes !== undefined ? { sizeBytes: record.mediaSizeBytes } : {}),
    }];
  }
  if (record.downloadStatus === WHATSAPP_MEDIA_WAITING_STATUS) {
    return [{ key: 'media', name: 'media', mimeType, available: false, waitingForDiskSpace: true }];
  }
  return record.downloadStatus !== undefined ? [{ key: 'media', name: 'media', mimeType, available: false }] : [];
}

/** A child's identity: `<parent providerItemId>#child:<key>`, in the parent's conversation and version (2.1.0). */
function childIdentity(parent: SourceItemIdentity, child: WhatsAppChildRecord): SourceItemIdentity {
  return {
    ...parent,
    providerItemId: childProviderItemId(parent.providerItemId, child.key),
    // The local id is built the same way, from the parent's local id.
    localItemId: childProviderItemId(parent.localItemId, child.key),
    parent: { providerItemId: parent.providerItemId, localItemId: parent.localItemId },
  };
}

function childIdentityFromLocalId(localItemId: string, account: string): SourceItemIdentity {
  const { chatJid, providerItemId } = localItemIdParts(localItemId, account);
  const parentId = providerItemId.slice(0, providerItemId.indexOf(CHILD_ITEM_ID_SEPARATOR));
  const parentLocal = localItemId.slice(0, localItemId.indexOf(CHILD_ITEM_ID_SEPARATOR));
  return {
    family: 'chat',
    provider: PROVIDER,
    accountScope: account,
    providerItemId,
    ...(chatJid ? { providerConversationId: chatJid } : {}),
    localItemId,
    parent: { providerItemId: parentId, localItemId: parentLocal },
  };
}

/** A spool line as a record, for an input that reads the live spool (the archive input's matching). */
export function parseWhatsAppSpoolRecord(line: string): WhatsAppRecord | undefined {
  return parseSpoolLine(line);
}

export { isWhatsAppReactionLine as isWhatsAppReactionRecord };

/** The conversation label of the status updates chat, as the status posts are found under it. */
export const WHATSAPP_STATUS_CHAT_LABEL = 'Status updates';

/** The message line at a place in the spool, or undefined when there is none there now. */
function readMessageAt(spoolDir: string, file: string, offset: number, budget?: SpoolReadBudget): SpoolMessage | undefined {
  // One line is wanted: read in small steps, and never past one record's bound (an over-long line pauses
  // the read, unread). What was read is spent from the pass's budget when there is one.
  const own: SpoolReadBudget = { bytesLeft: WHATSAPP_SPOOL_MAX_RECORD_BYTES + TARGET_READ_CHUNK_BYTES };
  const before = own.bytesLeft;
  try {
    for (const record of spoolRecords(join(spoolDir, file), offset, WHATSAPP_SPOOL_MAX_RECORD_BYTES, own, false, TARGET_READ_CHUNK_BYTES)) {
      return record.kind === 'line' ? parseSpoolLine(record.text) : undefined;
    }
    return undefined;
  } finally {
    if (budget) budget.bytesLeft -= before - own.bytesLeft;
  }
}

/**
 * Spool diagnostics for ingest wiring: how many lines were unreadable (and
 * skipped by listItems) so syncs can report an honest gap count instead of
 * silently dropping capture.
 */
export function readWhatsAppLiveSpoolStatus(spoolDir: string): WhatsAppLiveSpoolStatus {
  let lines = 0;
  let messages = 0;
  let malformedLines = 0;
  let newestMessageTimestamp: string | undefined;
  const files = listSpoolFiles(spoolDir);
  // The reaction index rides the scan the status already does; resolving the
  // targets costs a second pass, and only when reactions actually exist.
  const reactionIndex = createWhatsAppReactionIndexBuilder();
  for (const file of files) {
    for (const line of spoolFileLines(join(spoolDir, file))) {
      lines += 1;
      if (line.trim() === '') continue;
      const message = parseSpoolLine(line);
      if (message === undefined) {
        malformedLines += 1;
      } else {
        messages += 1;
        newestMessageTimestamp = message.timestamp;
        reactionIndex.add(message);
      }
    }
  }
  const index = reactionIndex.build();
  return {
    files: files.length,
    lines,
    messages,
    malformedLines,
    reactionLines: index.reactionLines,
    unresolvedReactionTargets: countUnresolvedReactionTargets(spoolDir, index),
    ...(newestMessageTimestamp === undefined ? {} : { newestMessageTimestamp }),
  };
}

/**
 * What the pull reads about capture on every run, bounded: the newest valid
 * message time, read back from the end of the spool (a few megabytes at
 * most, never the whole spool), and the bridge's capture status receipt.
 */
export const WHATSAPP_GROUP_NAMES_FILE = 'group-names.json';

export interface WhatsAppGroupNamesReceipt {
  digest: string;
  names: ReadonlyMap<string, string>;
}

/**
 * Reads the bridge's cached group-JID -> group-name map (`spool/group-names.json`).
 * Returns undefined when the file is absent or has no usable entries.
 */
export function readWhatsAppGroupNames(spoolDir: string): WhatsAppGroupNamesReceipt | undefined {
  const path = join(spoolDir, WHATSAPP_GROUP_NAMES_FILE);
  if (!existsSync(path)) return undefined;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    console.warn(`[olympus:whatsapp] group_names_read_failed reason=${error instanceof Error ? error.name : 'unknown'}`);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn('[olympus:whatsapp] group_names_parse_failed');
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const groups = (parsed as Record<string, unknown>)['groups'];
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) return undefined;
  const names = new Map<string, string>();
  for (const [jid, value] of Object.entries(groups as Record<string, unknown>)) {
    const key = jid.trim();
    const name = typeof value === 'string' ? value.trim() : '';
    if (key && name) names.set(key, name);
  }
  if (names.size === 0) return undefined;
  return {
    digest: createHash('sha256').update(raw).digest('hex'),
    names,
  };
}

function withResolvedGroupChatName(
  message: SpoolMessage | undefined,
  groupNames: ReadonlyMap<string, string> | undefined,
): SpoolMessage | undefined {
  if (!message || message.chatName || !groupNames) return message;
  const resolved = groupNames.get(message.chatJid);
  return resolved ? { ...message, chatName: resolved } : message;
}

export function readWhatsAppLiveCaptureState(spoolDir: string): {
  newestMessageTimestamp?: string;
  status?: WhatsAppCaptureStatusReceipt;
} {
  const newestMessageTimestamp = newestSpoolRecord(
    spoolDir,
    listSpoolFiles(spoolDir),
    (line) => parseSpoolLine(line)?.timestamp,
  );
  const status = readWhatsAppCaptureStatus(spoolDir);
  return {
    ...(newestMessageTimestamp === undefined ? {} : { newestMessageTimestamp }),
    ...(status === undefined ? {} : { status }),
  };
}

function countUnresolvedReactionTargets(spoolDir: string, index: WhatsAppReactionIndex): number {
  if (index.targetIds.length === 0) return 0;
  const targets = resolveReactionTargets(spoolDir, new Set(index.targetIds));
  let unresolved = 0;
  for (const targetId of index.targetIds) {
    const target = targets.get(targetId);
    if (target === undefined) {
      unresolved += 1;
      continue;
    }
    if (boundedReactionsForTarget(index.entriesFor(targetId), target.chatJid) === undefined) unresolved += 1;
  }
  return unresolved;
}

// --- Spool paging -------------------------------------------------------------

interface SpoolPageReadResult {
  messages: SpoolMessage[];
  /** Reaction lines consumed by this page; they emit no items of their own. */
  reactions: SpoolMessage[];
  /** Position after the last consumed line; undefined when no spool files exist. */
  position: SpoolPosition | undefined;
  /** True when every terminated line currently on disk has been consumed. */
  exhausted: boolean;
  /** True when the page stopped because the listing's byte budget ran out. */
  budgetReached?: boolean;
  /** The reacted-to messages read for this page's reactions, by id (null: not found). */
  targets?: Map<string, SpoolMessage | null>;
}

interface SpoolPassState {
  budget: SpoolReadBudget;
  maxRecordBytes: number;
  findings: WhatsAppSpoolPassFindings;
  index: WhatsAppSpoolIndex | undefined;
  /** The spool's durable reset counter; a listing never reads without it. */
  resets: WhatsAppSpoolResets;
  /** The reset count the cursors this listing hands out carry. */
  reset: number;
}

/**
 * The live input's records: pages of the spool from a cursor, each page its
 * messages and a restatement of every message reacted to in it, until the
 * spool or the pass's byte budget is spent.
 */
async function* liveRecords(
  spoolDir: string,
  options: { cursor?: string; limit: number; passByteBudget: number; maxRecordBytes: number; findings: WhatsAppSpoolPassFindings },
): AsyncGenerator<SourceRecordPage<WhatsAppRecord>> {
  let position = positionFromCursor(options.cursor);
  // No spool folder: nothing captured, nothing to read or reset.
  if (!existsSync(spoolDir)) return;
  // Fails closed: a counter that cannot be opened ends the listing here, before the index forgets anything.
  const resets = WhatsAppSpoolResets.open(spoolDir);
  // So does an index that cannot be opened: without it no breach can be found, so no cursor is handed out.
  const index = WhatsAppSpoolIndex.open(spoolDir);
  if (!index) {
    resets.close();
    throw new Error('The WhatsApp spool index cannot be opened.');
  }
  const pass: SpoolPassState = {
    budget: { bytesLeft: options.passByteBudget },
    maxRecordBytes: options.maxRecordBytes,
    findings: options.findings,
    index,
    resets,
    reset: resets.current(),
  };
  try {
    // The index is trusted only for the files that are there, as they are. A file that broke the spool contract
    // (replaced, cut and written again), or a rebuilt index (it no longer knows what the files held), counts one
    // reset of the whole spool, written durably before the index forgets anything (spool-resets.ts).
    pass.reset = resets.noteIndexBuild(index.generation());
    index.reconcile(spoolDir, () => { pass.reset = resets.bump(); });
    // A cursor of another reset count, or of none, reads the whole spool again from its start: intake is
    // idempotent by identity and version, so nothing is stored twice.
    if (position !== undefined && position.reset !== pass.reset) {
      pass.findings.cursorsRecovered += 1;
      position = undefined;
    }
    position = resolveStart(spoolDir, position, pass);
    // The index catches up to where this listing starts before any page is aggregated from it.
    if (!catchUpIndex(spoolDir, index, position, pass)) {
      options.findings.passBudgetReached += 1;
      yield { records: [], ...(position ? { nextCursor: cursorFromPosition(position, pass.reset) } : {}), done: false };
      return;
    }
    for (;;) {
      const page = readSpoolPage(spoolDir, position, options.limit, pass);
      position = page.position;
      yield {
        records: pageRecords(spoolDir, page, pass),
        ...(position === undefined ? {} : { nextCursor: cursorFromPosition(position, pass.reset) }),
        done: page.exhausted,
      };
      if (page.exhausted) return;
      // The pass has read its share of the spool: it ends here, with a
      // cursor the next pass resumes from.
      if (page.budgetReached) {
        options.findings.passBudgetReached += 1;
        return;
      }
    }
  } finally {
    index.close();
    resets.close();
  }
}

/**
 * Where the cursor's place is in its file now. A cursor's file only grows, so
 * a file shorter than the cursor, or one where the cursor's offset is not the
 * start of a line, was replaced: that counts one reset, and the whole spool is
 * read again from its start (the intake rule keeps what the stores hold
 * newer), counted. A cursor whose file has gone goes on at the next file,
 * counted too.
 */
function resolveStart(spoolDir: string, start: SpoolPosition | undefined, pass: SpoolPassState): SpoolPosition | undefined {
  if (start === undefined) return undefined;
  const path = join(spoolDir, start.file);
  const identity = spoolFileIdentity(path);
  if (identity === undefined) {
    pass.findings.cursorFilesMissing += 1;
    return start;
  }
  const recovered = (): undefined => {
    pass.findings.cursorsRecovered += 1;
    // One reset of the whole spool, counted durably before the index forgets, as reconcile counts it: a pass that
    // fails before its cursor commits reads the spool again next time, whatever the file has grown to by then.
    pass.reset = pass.resets.bump();
    pass.index?.forgetFile(start.file);
    return undefined;
  };
  if (start.offset === undefined) {
    const offset = offsetAfterLines(path, start.line);
    return offset === undefined ? recovered() : { file: start.file, line: start.line, offset };
  }
  if (start.offset > identity.size) return recovered();
  if (start.skipping !== true && !isRecordBoundary(path, start.offset)) return recovered();
  return start;
}

/**
 * Indexes the spool from the index's high-water mark up to `until`, within
 * the pass's budget. True when the index reaches it.
 */
/**
 * Brings the spool index up to the end of the spool, within `budgetBytes`:
 * what an export input matches against (its match keys, digests only) without
 * reading the spool itself. True when the index reached the end. The listing
 * of the live input catches up the same way; whichever runs first indexes.
 */
export function catchUpWhatsAppSpoolIndex(spoolDir: string, budgetBytes: number): boolean {
  const index = WhatsAppSpoolIndex.open(spoolDir);
  if (!index) return false;
  let resets: WhatsAppSpoolResets;
  try {
    resets = WhatsAppSpoolResets.open(spoolDir);
  } catch (error) {
    index.close();
    throw error;
  }
  try {
    // A file that broke the spool contract, or a rebuilt index, counts one reset before the index forgets, as a
    // listing counts it.
    resets.noteIndexBuild(index.generation());
    index.reconcile(spoolDir, () => { resets.bump(); });
    const files = listSpoolFiles(spoolDir);
    const last = files.at(-1);
    if (last === undefined) return true;
    const end = spoolFileIdentity(join(spoolDir, last));
    if (!end) return false;
    const pass: SpoolPassState = {
      budget: { bytesLeft: budgetBytes },
      maxRecordBytes: WHATSAPP_SPOOL_MAX_RECORD_BYTES,
      findings: emptyWhatsAppSpoolPassFindings(),
      index,
      resets,
      reset: resets.current(),
    };
    // Up to the file's end as it is now (a stat, no read): a fragment being written is not a record, so indexing
    // stops at the last whole line and the high-water mark says where (never past it); the next catch-up goes on
    // from there.
    return catchUpIndex(spoolDir, index, { file: last, line: 0, offset: end.size }, pass, false);
  } finally {
    index.close();
    resets.close();
  }
}

/**
 * `atBoundary`: `until` is a record boundary (a cursor's place), so files the
 * index passes on the way (gone ones) count as indexed up to it. Otherwise
 * (a file's size) the index stops at the last whole line it read: a fragment
 * being written is never passed.
 */
function catchUpIndex(spoolDir: string, index: WhatsAppSpoolIndex, until: SpoolPosition | undefined, pass: SpoolPassState, atBoundary = true): boolean {
  if (until === undefined) return true;
  const mark = index.highWater() ?? { file: '', offset: 0 };
  const target = { file: until.file, offset: until.offset ?? 0 };
  if (comparePlaces(mark, target) >= 0) return true;
  for (const file of listSpoolFiles(spoolDir)) {
    if (file < mark.file || file > target.file) continue;
    let offset = file === mark.file ? mark.offset : 0;
    const end = file === target.file ? target.offset : Number.POSITIVE_INFINITY;
    let paused = false;
    if (!spoolFileIdentity(join(spoolDir, file))) continue;
    index.transaction(() => {
      for (const record of spoolRecords(join(spoolDir, file), offset, pass.maxRecordBytes, pass.budget)) {
        if (record.kind === 'paused') {
          // Inside an over-long record the rest of it reads as one unparsable line next time: nothing is indexed from it.
          offset = record.offset;
          paused = true;
          break;
        }
        if (offset >= end) break;
        if (record.kind === 'line') noteLine(index, record.text, { file, offset });
        offset = record.endOffset;
        if (offset >= end) break;
      }
      index.advance({ file, offset: Math.min(offset, end) });
      index.noteFile(spoolDir, file, Math.min(offset, end));
    });
    if (paused || pass.budget.bytesLeft <= 0) return comparePlaces(index.highWater() ?? mark, target) >= 0;
  }
  if (atBoundary) index.advance(target);
  return true;
}

/** Records one consumed line in the index: a message's newest line, or an actor's reaction. */
function noteLine(index: WhatsAppSpoolIndex, line: string, place: SpoolPlace): void {
  if (line.trim() === '') return;
  const message = parseSpoolLine(line);
  if (message === undefined) return;
  if (isWhatsAppReactionLine(message)) {
    const reaction = whatsAppReactionEntryOf(message);
    if (reaction) index.noteReaction(reaction.targetId, reaction.entry, place);
    return;
  }
  index.noteMessage(message.chatJid, message.id, place);
  // A Secret's line has no text left to match by.
  if (message.secretRedacted === true) return;
  const keys = liveMatchKeys({
    chatJid: message.chatJid,
    timestamp: message.timestamp,
    sender: message.fromMe ? OWNER_SENDER : nameKey(message.senderContactName || message.senderName || ''),
    text: message.text,
  });
  if (!keys) return;
  index.noteMatchKeys({
    chatJid: message.chatJid,
    id: message.id,
    fromMe: message.fromMe === true,
    ...(message.mediaType !== undefined ? { mediaType: message.mediaType } : {}),
    mediaSaved: message.mediaPath !== undefined,
    keys,
    ...(isWhatsAppStatusBroadcast(message.chatJid)
      ? { chatNameKey: 'status@broadcast' }
      : message.chatName ? { chatNameKey: nameKey(message.chatName) } : {}),
  }, place);
}

function readSpoolPage(
  spoolDir: string,
  start: SpoolPosition | undefined,
  limit: number,
  pass: SpoolPassState,
): SpoolPageReadResult {
  const files = listSpoolFiles(spoolDir);
  if (files.length === 0) {
    return { messages: [], reactions: [], position: start, exhausted: true };
  }
  const messages: SpoolMessage[] = [];
  const reactions: SpoolMessage[] = [];
  const targets = new Map<string, SpoolMessage | null>();
  const groupNames = readWhatsAppGroupNames(spoolDir)?.names;
  // A reaction re-emits its target, so the page's item count is its messages
  // plus the targets not already among them. Budgeting against that total is
  // what keeps a page from overshooting the caller's limit. Both sets are
  // keyed by chat as well as id, because a page message only cancels a
  // re-emit when it is the message from the chat the reaction happened in;
  // over-projecting only makes a page shorter.
  const reEmitTargets = new Set<string>();
  const pageMessages = new Set<string>();
  const projectedItems = (): number => messages.length + reEmitTargets.size;
  let position = start;
  const index = pass.index;
  // Where this page's reading reached in each file it read: recorded with the digest that ends there.
  const reached = new Map<string, number>();
  const finish = (result: SpoolPageReadResult): SpoolPageReadResult => {
    if (index && result.position?.offset !== undefined) {
      index.advance({ file: result.position.file, offset: result.position.offset });
      if (result.position.skipping !== true) reached.set(result.position.file, result.position.offset);
      for (const [file, offset] of reached) index.noteFile(spoolDir, file, offset);
    }
    return result;
  };
  const run = (): SpoolPageReadResult => {
    for (const file of files) {
      if (start !== undefined && file < start.file) continue;
      const fromStart = start !== undefined && file === start.file;
      let lineIndex = fromStart ? start.line : 0;
      let offset = fromStart ? start.offset ?? 0 : 0;
      const skipping = fromStart && start.skipping === true;
      position = { file, line: lineIndex, offset, ...(skipping ? { skipping: true as const } : {}) };
      for (const record of spoolRecords(join(spoolDir, file), offset, pass.maxRecordBytes, pass.budget, skipping)) {
        if (record.kind === 'paused') {
          if (record.firstSeen) pass.findings.oversizedRecords += 1;
          position = { file, line: lineIndex, offset: record.offset, ...(record.skipping ? { skipping: true as const } : {}) };
          return { messages, reactions, position, exhausted: false, budgetReached: true, targets };
        }
        if (projectedItems() >= limit) {
          return { messages, reactions, position, exhausted: false, targets };
        }
        const place = { file, offset };
        offset = record.endOffset;
        lineIndex += 1;
        position = { file, line: lineIndex, offset };
        reached.set(file, offset);
        if (record.kind === 'oversized') {
          if (!record.continued) pass.findings.oversizedRecords += 1;
          continue;
        }
        const line = record.text;
        if (line.trim() === '') continue;
        const rawMessage = parseSpoolLine(line);
        const message = withResolvedGroupChatName(rawMessage, groupNames);
        // Malformed line: skipped, cursor still advances (documented gap,
        // counted in the listing's findings).
        if (message === undefined) {
          pass.findings.malformedLines += 1;
          continue;
        }
        if (index && !index.covers(place)) noteLine(index, line, place);
        if (isWhatsAppReactionLine(message)) {
          reactions.push(message);
          const targetId = message.reactionTargetId;
          if (targetId !== undefined) {
            const target = chatScopedKey(message.chatJid, targetId);
            if (!pageMessages.has(target)) reEmitTargets.add(target);
            // The reacted-to message is read now, from its one line, out of the same budget; a pass that spends
            // the budget here ends after this reaction, with nothing left to resolve.
            if (index && !pageMessages.has(target) && !targets.has(targetId)) {
              const located = index.newestMessage(targetId);
              const read = withResolvedGroupChatName(
                located ? readMessageAt(spoolDir, located.file, located.offset, pass.budget) : undefined,
                groupNames,
              );
              targets.set(targetId, read && read.id === targetId ? read : null);
              if (pass.budget.bytesLeft <= 0) return { messages, reactions, position, exhausted: false, budgetReached: true, targets };
            }
          }
          continue;
        }
        messages.push(message);
        noteMedia(pass.findings, message, place);
        pageMessages.add(chatScopedKey(message.chatJid, message.id));
        reEmitTargets.delete(chatScopedKey(message.chatJid, message.id));
      }
    }
    return { messages, reactions, position, exhausted: true, targets };
  };
  // The page's rows, the files' records and the high-water mark commit together, or none of them do.
  return index ? index.transaction(() => finish(run())) : run();
}

/**
 * The records one page yields: its own messages, plus a restatement of every
 * message reacted to in this page that is not already among them, each with
 * its reactions as the spool index holds them (bounded per target, read from
 * a few rows). Attaching the aggregate to a message the page already carries
 * keeps one record per message per page.
 */
function pageRecords(spoolDir: string, page: SpoolPageReadResult, pass: SpoolPassState): WhatsAppRecord[] {
  const targetIds = distinctReactionTargetIds(page.reactions);
  if (targetIds.length === 0 || !pass.index) return page.messages;
  const index = pass.index;
  const aggregates = new Map<string, { message: SpoolMessage; reactions: readonly SourceReaction[] }>();
  for (const targetId of targetIds) {
    // The newest line of the reacted-to message: this page's own, else the index's.
    const inPage = [...page.messages].reverse().find((message) => message.id === targetId);
    // Read while the page was read, out of its budget.
    const target = inPage ?? page.targets?.get(targetId) ?? undefined;
    const reactions = target && target.id === targetId
      ? boundedReactionsForTarget(index.reactionsFor(targetId), target.chatJid)
      : undefined;
    // Unresolvable target: no message with that id is in the spool, or the
    // only one that is belongs to another chat. Skipped and counted as a gap
    // in the listing's findings — never emitted content-less.
    if (!target || reactions === undefined) {
      pass.findings.unresolvedReactionTargets += 1;
      continue;
    }
    aggregates.set(targetId, { message: target, reactions });
  }
  const records: WhatsAppRecord[] = page.messages.map((message) => {
    const aggregate = aggregates.get(message.id);
    if (aggregate === undefined || !sameWhatsAppChat(aggregate.message.chatJid, message.chatJid)) return message;
    aggregates.delete(message.id);
    return { ...message, reactions: aggregate.reactions };
  });
  for (const aggregate of aggregates.values()) records.push({ ...aggregate.message, reactions: aggregate.reactions });
  return records;
}

function distinctReactionTargetIds(reactions: readonly SpoolMessage[]): string[] {
  const targetIds = new Set<string>();
  for (const reaction of reactions) {
    if (reaction.reactionTargetId !== undefined) targetIds.add(reaction.reactionTargetId);
  }
  return [...targetIds];
}

/**
 * The last spool occurrence of each requested message id, which is the same
 * "newest version wins" rule fetchItem uses. Reaction lines are never targets
 * of their own. The diagnostic status reads it; a listing uses the index.
 */
function resolveReactionTargets(spoolDir: string, targetIds: ReadonlySet<string>): Map<string, SpoolMessage> {
  const targets = new Map<string, SpoolMessage>();
  if (targetIds.size === 0) return targets;
  for (const file of listSpoolFiles(spoolDir)) {
    for (const line of spoolFileLines(join(spoolDir, file))) {
      const message = parseSpoolLine(line);
      if (message === undefined) continue;
      if (!targetIds.has(message.id)) continue;
      if (isWhatsAppReactionLine(message)) continue;
      targets.set(message.id, message);
    }
  }
  return targets;
}

function sameWhatsAppChat(left: string, right: string): boolean {
  return normalizeWhatsAppJid(left) === normalizeWhatsAppJid(right);
}

/** A message id scoped to its chat, which is the only scope it is unique in. */
function chatScopedKey(chatJid: string, id: string): string {
  return `${normalizeWhatsAppJid(chatJid)}\u0000${id}`;
}

function listSpoolFiles(spoolDir: string): string[] {
  let entries;
  try {
    entries = readdirSync(spoolDir, { withFileTypes: true });
  } catch {
    throw new Error(`WhatsApp live spool directory ${spoolDir} is not readable.`);
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl'))
    .map((entry) => entry.name)
    .sort();
}

function parseSpoolLine(line: string): SpoolMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const id = nonEmptyString(record['id']);
  const chatJid = nonEmptyString(record['chat_jid']);
  const timestamp = nonEmptyString(record['timestamp']);
  const fromMe = record['from_me'];
  const text = record['text'];
  if (id === undefined || chatJid === undefined || timestamp === undefined) return undefined;
  if (typeof fromMe !== 'boolean' || typeof text !== 'string') return undefined;
  const mediaType = nonEmptyString(record['media_type']);
  const mediaPath = nonEmptyString(record['media_path']);
  const mediaMime = nonEmptyString(record['media_mime']);
  const downloadStatus = nonEmptyString(record['download_status']);
  const mediaKey = nonEmptyString(record['media_key']);
  const mediaDirectPath = nonEmptyString(record['media_direct_path']);
  const mediaFileSha256 = nonEmptyString(record['media_file_sha256']);
  const mediaFileEncSha256 = nonEmptyString(record['media_file_enc_sha256']);
  const mediaDurationSeconds = optionalNumber(record['media_duration_seconds']);
  const mediaSizeBytes = optionalNumber(record['media_size_bytes']);
  const mediaKeyTimestamp = optionalNumber(record['media_key_timestamp']);
  const mentions = optionalStringRecord(record['mentions']);
  const previewTitle = nonEmptyString(record['preview_title']);
  const previewDescription = nonEmptyString(record['preview_description']);
  const previewUrl = nonEmptyString(record['preview_url']);
  // Reaction fields, all optional: lines spooled by an older daemon carry
  // media_type "reaction" and nothing else, and stay readable.
  // reaction_sender_timestamp_ms is deliberately not read — aggregation is
  // resolved by spool order, so a provider clock must not be able to reorder
  // what the spool already recorded.
  const reactionTargetId = nonEmptyString(record['reaction_target_id']);
  const reactionTargetChatJid = nonEmptyString(record['reaction_target_chat_jid']);
  const reactionKey = nonEmptyString(record['reaction_key']);
  const reactionRemoved = record['reaction_removed'];
  const secretRedacted = record['secret_redacted'] === true;
  return {
    id,
    chatJid,
    chatName: optionalString(record['chat_name']),
    senderJid: optionalString(record['sender_jid']),
    senderName: optionalString(record['sender_name']),
    ...(nonEmptyString(record['sender_contact_name']) === undefined
      ? {}
      : { senderContactName: nonEmptyString(record['sender_contact_name'])! }),
    fromMe,
    timestamp,
    text,
    ...(mentions === undefined ? {} : { mentions }),
    ...(previewTitle === undefined ? {} : { previewTitle }),
    ...(previewDescription === undefined ? {} : { previewDescription }),
    ...(previewUrl === undefined ? {} : { previewUrl }),
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(mediaPath === undefined ? {} : { mediaPath }),
    ...(mediaMime === undefined ? {} : { mediaMime }),
    ...(mediaDurationSeconds === undefined ? {} : { mediaDurationSeconds }),
    ...(mediaSizeBytes === undefined ? {} : { mediaSizeBytes }),
    ...(downloadStatus === undefined ? {} : { downloadStatus }),
    ...(mediaKey === undefined ? {} : { mediaKey }),
    ...(mediaDirectPath === undefined ? {} : { mediaDirectPath }),
    ...(mediaFileSha256 === undefined ? {} : { mediaFileSha256 }),
    ...(mediaFileEncSha256 === undefined ? {} : { mediaFileEncSha256 }),
    ...(mediaKeyTimestamp === undefined ? {} : { mediaKeyTimestamp }),
    ...(reactionTargetId === undefined ? {} : { reactionTargetId }),
    ...(reactionTargetChatJid === undefined ? {} : { reactionTargetChatJid }),
    ...(reactionKey === undefined ? {} : { reactionKey }),
    ...(typeof reactionRemoved !== 'boolean' ? {} : { reactionRemoved }),
    ...(secretRedacted ? { secretRedacted } : {}),
  };
}

// --- Cursors -------------------------------------------------------------------

/**
 * A spool cursor: `<file>:<lines>@<offset>`, with `s` after the offset when
 * the place is inside an over-long record being skipped. The byte offset is
 * where reading resumes; the line count is what the spool's other readers
 * (clearing Secrets) count by. `<file>:<lines>` alone is a cursor written
 * before offsets, still read.
 */
// `~r<count>`: the spool's reset count (spool-resets.ts). Any other suffix (an earlier form) carries no count.
const CURSOR = /^(.+):(\d+)@(\d+)(s?)(?:~r([0-9a-f.]+))?$/u;
const LEGACY_CURSOR = /^(.+):(\d+)$/u;

function cursorFromPosition(position: SpoolPosition, reset = position.reset): string {
  if (position.offset === undefined) return `${position.file}:${position.line}`;
  return `${position.file}:${position.line}@${position.offset}${position.skipping ? 's' : ''}${reset !== undefined ? `~r${reset}` : ''}`;
}

function positionFromCursor(cursor: string | undefined): SpoolPosition | undefined {
  const text = cursor?.trim();
  if (text === undefined || text === '') return undefined;
  const found = CURSOR.exec(text);
  if (found) {
    return {
      file: found[1]!,
      line: Number(found[2]),
      offset: Number(found[3]),
      ...(found[4] === 's' ? { skipping: true as const } : {}),
      ...(found[5] !== undefined && /^\d+$/u.test(found[5]) ? { reset: Number(found[5]) } : {}),
    };
  }
  const legacy = LEGACY_CURSOR.exec(text);
  if (legacy) return { file: legacy[1]!, line: Number(legacy[2]) };
  throw new Error('WhatsApp live spool cursors look like <fileName>:<lineCount>.');
}

/** Whether a cursor is one this spool's listing hands out (either form). */
export function isWhatsAppSpoolCursor(cursor: string): boolean {
  return CURSOR.test(cursor) || LEGACY_CURSOR.test(cursor);
}

/** The cursor as `<file>:<lines>`, the form the spool's Secrets clearing counts by. */
export function whatsAppSpoolLineCursor(cursor: string): string | undefined {
  const found = CURSOR.exec(cursor) ?? LEGACY_CURSOR.exec(cursor);
  return found ? `${found[1]}:${found[2]}` : undefined;
}

// --- RawItem mapping ------------------------------------------------------------

/** The item a record is, before anything is read or built: what the intake rule is asked about. */
function recordIdentity(message: SpoolMessage, account: string): SourceItemIdentity {
  return {
    family: 'chat',
    provider: PROVIDER,
    accountScope: account,
    providerItemId: message.id,
    providerConversationId: message.chatJid,
    localItemId: `${account}:${normalizeWhatsAppJid(message.chatJid)}:${message.id}`,
    sourceVersion: message.timestamp,
  };
}

/** The local id of a message, as the listing builds it (`recordIdentity`). */
export function whatsAppMessageLocalItemId(account: string, chatJid: string, id: string): string {
  return `${account}:${normalizeWhatsAppJid(chatJid)}:${id}`;
}

/** The local id of a message's media child, as the listing builds it (`childIdentity`). */
export function whatsAppMediaChildLocalItemId(account: string, chatJid: string, id: string): string {
  return childProviderItemId(whatsAppMessageLocalItemId(account, chatJid, id), 'media');
}

/** Whether a record carries its item's content, not only its names. */
function recordBringsContent(message: SpoolMessage): boolean {
  if (message.secretRedacted === true) return false;
  return !(message.mediaType !== undefined && message.text === '');
}

/**
 * Judge-queue order hint only (#958): a person chat is direct. Group member
 * counts are absent from these records, so a group's size stays unknown. Not
 * a classification signal: what the judge sees is unchanged.
 */
function whatsAppConversationSignals(jid: string): Readonly<Record<string, unknown>> {
  if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) return { conversationSize: 'direct' };
  return {};
}

/**
 * A person shown by their address when WhatsApp gave no saved or profile name
 * (#1073): a phone-number id as the number, a hidden (LID) id as an unsaved
 * contact. Never the raw internal id, which an answer cannot name anyone by.
 * Groups and other ids have no person address and are left to the caller.
 */
export function whatsAppAddressLabel(jid: string | undefined): string | undefined {
  const match = /^(\d{5,20})(?::\d+)?@(s\.whatsapp\.net|lid)$/.exec(jid?.trim().toLowerCase() ?? '');
  if (!match) return undefined;
  // A hidden (lid) id has no number to show. Its last four digits keep two
  // unsaved members of one group apart, in citations and for the people
  // index, which links same-named senders who share a conversation.
  return match[2] === 'lid' ? `Unsaved WhatsApp contact ·${match[1]!.slice(-4)}` : `+${match[1]}`;
}

function whatsAppSenderMetadata(message: SpoolMessage): Readonly<Record<string, unknown>> {
  const senderId = message.senderJid.trim() || (
    message.fromMe === false && whatsAppAddressLabel(message.chatJid) ? message.chatJid : undefined
  );
  // The bridge or an export can put an address in the name field too.
  const names = [message.senderContactName?.trim(), message.senderName.trim()];
  const name = names.find(value => value && !/@(?:s\.whatsapp\.net|lid)$/i.test(value));
  const addresses = [senderId, ...names].map(whatsAppAddressLabel);
  const senderLabel = name ?? addresses.find(label => label?.startsWith('+')) ?? addresses.find(Boolean);
  return {
    // The raw id stays the sender of last resort, as before 1.5, so an
    // unchanged message keeps its names hash and is not judged again.
    sender: senderLabel ?? senderId,
    senderId,
    senderLabel,
    senderIsOwner: message.fromMe,
    fromMe: message.fromMe,
  };
}

function rawItemFromSpoolMessage(
  message: SpoolMessage,
  account: string,
  fetchedAt: string,
  reactions?: readonly SourceReaction[],
): RawItem {
  const identity = recordIdentity(message, account);
  // A captioned photo, video or document is read by its caption: that is
  // what was said. The media itself stays described by its metadata.
  // A picture or a video is its message's child: the message is the caption (or its names alone).
  const mediaIsChild = message.mediaType !== undefined && CHILD_MEDIA_TYPES.has(message.mediaType);
  const isMedia = message.mediaType !== undefined && message.text === '' && !mediaIsChild;
  const redacted = message.secretRedacted === true;
  const text = spoolMessageText(message);
  const hasPreviewEnrichment = text !== resolveMentionText(message.text, message.mentions);
  const status = isWhatsAppStatusBroadcast(message.chatJid);
  return {
    identity,
    mimeType: isMedia ? (message.mediaMime ?? 'application/octet-stream') : TEXT_MIME_TYPE,
    content: isMedia || redacted || (mediaIsChild && message.text === '') ? { kind: 'metadata_only' } : { kind: 'text', text },
    metadata: Object.freeze({
      titleIsConversation: true,
      ...(message.mediaType === undefined && !redacted ? { textComplete: true } : {}),
      ...whatsAppConversationSignals(message.chatJid),
      chat: status ? WHATSAPP_STATUS_CHAT_LABEL : message.chatName || whatsAppAddressLabel(message.chatJid) || message.chatJid,
      ...whatsAppSenderMetadata(message),
      sentAt: message.timestamp,
      ...(status ? { recordKind: 'status' } : {}),
      // Absent means "this emit says nothing about reactions" and preserves
      // what is stored; an empty array is how a message whose reactions were
      // all taken back clears them.
      ...(reactions === undefined ? {} : { reactions }),
      ...(hasPreviewEnrichment && !redacted ? { searchText: text } : {}),
      ...(redacted ? { secretRedacted: true } : {}),
      ...(message.mentions === undefined ? {} : { mentions: message.mentions }),
      ...(message.mediaType === undefined ? {} : { mediaType: message.mediaType }),
      // The saved file is the child's to read, never the message's.
      ...(mediaIsChild ? {} : mediaMetadata(message)),
    }),
    fetchedAt,
  };
}

function rawItemFromChild(message: SpoolMessage, child: WhatsAppChildRecord, account: string, fetchedAt: string): RawItem {
  const parent = recordIdentity(message, account);
  const status = isWhatsAppStatusBroadcast(message.chatJid);
  return {
    identity: childIdentity(parent, child),
    mimeType: child.mimeType,
    content: { kind: 'metadata_only' },
    metadata: Object.freeze({
      name: child.name,
      title: child.name,
      ...whatsAppConversationSignals(message.chatJid),
      chat: status ? WHATSAPP_STATUS_CHAT_LABEL : message.chatName || whatsAppAddressLabel(message.chatJid) || message.chatJid,
      ...whatsAppSenderMetadata(message),
      sentAt: message.timestamp,
      ...(message.mediaType === undefined ? {} : { mediaType: message.mediaType }),
      ...(child.waitingForDiskSpace ? { mediaState: 'waiting_for_disk_space' } : {}),
    }),
    fetchedAt,
    // A picture, video or file is held Private until its own judgment, live or imported (child-items.md,
    // "WhatsApp media"): what it shows is never Personal, or sent to a cloud model, before then.
    holdContentUntilJudged: true,
    deferredBytes: {
      locator: child.locator ?? '',
      available: child.available && child.locator !== undefined,
      ...(child.sizeBytes !== undefined ? { sizeBytes: child.sizeBytes } : {}),
    },
  };
}

/**
 * A message's readable text: its body with mentions resolved, plus its link
 * preview. What a text item is indexed by, and what a spool line is judged by.
 */
function spoolMessageText(message: SpoolMessage): string {
  return enrichWithLinkPreview(resolveMentionText(message.text, message.mentions), message);
}

/**
 * Rewrite, in place, every message line in `[from, through)` whose item the
 * judge says is Secrets: its text, link preview and mentions go (and the chat
 * and sender names when the names themselves were judged Secrets, also from a
 * line whose text went earlier), and it is flagged so a replay judges it
 * Secrets again. Its id, chat, time and media type stay.
 *
 * Saved media follows the judgment of what it is part of. A picture or video
 * is its message's child (`<id>#child:media`), judged on its own: when the
 * child is Secrets, the file the bridge saved, any temp of it, its path and
 * its re-download keys go, whatever the caption's judgment; when only the
 * caption is, the picture stays. A voice note or document is the message
 * itself, so its media goes with the message's judgment. A file is deleted
 * only under `mediaDir` or `mediaDirs`, and only when no other line names it.
 * Reaction lines name another message and are left alone. Cursors are this
 * spool's `<file>:<lines>`.
 */
export async function redactWhatsAppLiveSpoolSecrets(options: {
  spoolDir: string;
  account?: string;
  from?: string;
  through?: string;
  judge: SpoolSecretJudge;
  /** Where the bridge saves audio; a media path outside it (and `mediaDirs`) is never deleted. */
  mediaDir?: string;
  /** The other folders the bridge saves media in (pictures, videos). */
  mediaDirs?: readonly string[];
  /**
   * Maps a media path a line names at the account's old state folder to the
   * same file in its account folder, for an account the boot migration moved
   * (core/source-placement.ts, `whatsappMovedPathMapper`). The line keeps its path.
   */
  relocateMediaPath?: (path: string) => string;
}): Promise<CaptureSpoolRedactionResult> {
  const account = options.account === undefined ? DEFAULT_ACCOUNT : requireNonEmpty(options.account, 'WhatsApp account');
  const from = positionFromCursor(options.from);
  const through = positionFromCursor(options.through);
  const mediaRoots = [...(options.mediaDir ? [options.mediaDir] : []), ...(options.mediaDirs ?? [])]
    .map((dir) => existingRealPath(dir))
    .filter((dir): dir is string => dir !== undefined);
  const relocate = options.relocateMediaPath ?? ((path: string): string => path);
  // A download a killed bridge never finished leaves a temp: those go first (tools/whatsapp-bridge/media_files.go).
  sweepOrphanMediaTemps(mediaRoots);
  let owners: Map<string, Set<string>> | undefined;
  // Saved audio is deleted only when this message is the only one that names
  // it: the bridge names a file by message id alone, and an id is unique only
  // within its chat.
  const deleteOwnedMedia = (message: SpoolMessage): void => {
    if (!message.mediaPath || mediaRoots.length === 0) return;
    owners ??= mediaPathOwners(options.spoolDir, relocate);
    // Keyed by the file itself, so a symlink and its target are one file. A path that cannot be resolved for any
    // reason but its being gone fails the cleanup: the keys are kept and the next pull tries again.
    const real = realPathUnlessGone(relocate(message.mediaPath));
    if (!real) return;
    const self = chatScopedKey(message.chatJid, message.id);
    if ([...(owners.get(real) ?? [])].some((owner) => owner !== self)) return;
    deleteSavedMedia(real, mediaRoots);
  };
  // A line that gives up its path no longer holds the file, so the last
  // Secret line to name a shared file is the one that deletes it.
  const releaseMedia = (message: SpoolMessage): void => {
    if (!message.mediaPath || !owners) return;
    const real = existingRealPath(relocate(message.mediaPath));
    if (real) owners.get(real)?.delete(chatScopedKey(message.chatJid, message.id));
  };
  return redactCaptureSpoolLines({
    dir: options.spoolDir,
    files: listSpoolFiles(options.spoolDir),
    ...(from ? { from } : {}),
    ...(through ? { through } : {}),
    redact: (line) => {
      const message = parseSpoolLine(line);
      if (message === undefined) return undefined;
      if (isWhatsAppReactionLine(message)) return undefined;
      const identity = {
        provider: PROVIDER,
        accountScope: account,
        providerItemId: message.id,
        providerConversationId: message.chatJid,
      };
      const alreadyRedacted = message.secretRedacted === true;
      const text = alreadyRedacted || (message.mediaType !== undefined && message.text === '')
        ? undefined
        : spoolMessageText(message);
      const redaction = options.judge(identity, text);
      // A picture or video is judged as its own item; any other media is the message's.
      const childMedia = message.mediaType !== undefined && CHILD_MEDIA_TYPES.has(message.mediaType);
      const mediaSecret = childMedia
        ? options.judge({ ...identity, providerItemId: childProviderItemId(message.id, 'media') }, undefined) !== undefined
        : redaction !== undefined;
      if (!redaction && !mediaSecret) return undefined;
      const record = JSON.parse(line) as Record<string, unknown>;
      // The media hashes and key time only serve a re-download, which Secret media must never get. The path goes
      // too: the file is deleted below, or is kept only for the other messages that name it, and a replay of this
      // line must never read it again. Together they make room for the flag on a voice note whose audio was its
      // only content.
      const mediaKeys = mediaSecret
        ? ['media_path', 'media_key', 'media_direct_path', 'media_file_sha256', 'media_file_enc_sha256', 'media_key_timestamp'].filter((key) => key in record)
        : [];
      if (mediaSecret) {
        // Deleted before the line loses its path; a failure here fails the window, which the next pull clears again.
        deleteOwnedMedia(message);
        deleteMediaTemps(message, mediaRoots);
        // Media fetched for it after it waited for disk space (media-fetch.ts), which no line names.
        deleteFetchedMedia(message, mediaRoots);
      }
      const namesLeft = message.chatName !== '' || message.senderName !== '' || (message.senderContactName ?? '') !== '';
      // Mentions are display names copied into the text, so they go with it.
      const textKeys = redaction ? ['preview_title', 'preview_description', 'preview_url', 'mentions'].filter((key) => key in record) : [];
      // A picture kept under a Secret caption keeps its path, so the room for the flag comes from what a replay
      // does not need: a saved file's "ok" status (its path says so), its size and duration (the file has them).
      const keptMediaRoom = redaction && childMedia && !mediaSecret
        ? ['media_size_bytes', 'media_duration_seconds', ...(record['download_status'] === 'ok' && 'media_path' in record ? ['download_status'] : [])]
          .filter((key) => key in record)
        : [];
      const textLeft = redaction !== undefined && !alreadyRedacted && message.text !== '';
      const namesToClear = redaction === 'names' && namesLeft;
      // A line with nothing at all to remove is not rewritten: the flag alone would not fit, and blanking it would
      // lose the record for nothing.
      if (!textLeft && textKeys.length === 0 && mediaKeys.length === 0 && !namesToClear) return undefined;
      for (const key of [...textKeys, ...mediaKeys, ...keptMediaRoom]) delete record[key];
      if (redaction) {
        record['text'] = '';
        if (redaction === 'names') {
          record['chat_name'] = '';
          record['sender_name'] = '';
          if ('sender_contact_name' in record) record['sender_contact_name'] = '';
        }
        record['secret_redacted'] = true;
      }
      if (mediaSecret) releaseMedia(message);
      return JSON.stringify(record);
    },
  });
}

/**
 * Every saved media file the spool names (by its real path), and the
 * messages (chat-scoped) that name it.
 */
function mediaPathOwners(spoolDir: string, relocate: (path: string) => string): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>();
  for (const file of listSpoolFiles(spoolDir)) {
    for (const line of spoolFileLines(join(spoolDir, file))) {
      const message = parseSpoolLine(line);
      if (message?.mediaPath === undefined) continue;
      const path = existingRealPath(relocate(message.mediaPath));
      if (path === undefined) continue;
      const named = owners.get(path) ?? new Set<string>();
      named.add(chatScopedKey(message.chatJid, message.id));
      owners.set(path, named);
    }
  }
  return owners;
}

/**
 * What a media temp's name is: `.olympus-media-<pid>-<boot>-<stem>-<random>.tmp`
 * (tools/whatsapp-bridge/media_files.go), boot being the nonce of the boot the
 * writer ran in.
 */
const MEDIA_TEMP = /^\.olympus-media-(\d+)-([0-9a-f]{8})-(.+)-[^-]+\.tmp$/u;
/** A temp named another way: an older build's, which names no writer we can trust. */
const OLDER_MEDIA_TEMP = /^\.(?:audio-|olympus-media-).*\.tmp$/u;
/** An older build's temp older than this is a leftover. */
const MEDIA_TEMP_MAX_AGE_MS = 30 * 60 * 1000;
/** How deep a media root is walked for temps: the root, and the kind folders in it (images, video, audio). */
const MEDIA_TEMP_DEPTH = 2;

/**
 * The file stem the bridge saves a message's media under: the readable id and
 * a hash of the normalized chat and the id (main.go, `mediaFileStem`).
 */
export function whatsAppMediaFileStem(chatJid: string, id: string): string {
  const jid = chatJid.trim().toLowerCase();
  const at = jid.lastIndexOf('@');
  let normalized = jid;
  if (at > 0) {
    const user = jid.slice(0, at);
    const device = user.indexOf(':');
    normalized = `${device === -1 ? user : user.slice(0, device)}@${jid.slice(at + 1)}`;
  }
  const digest = createHash('sha256').update(`${normalized}\u0000${id}`).digest('hex').slice(0, 16);
  let readable = [...id].map((char) => (/^[A-Za-z0-9._-]$/u.test(char) ? char : '_')).join('');
  if (readable === '') readable = 'message';
  return `${readable.slice(0, 64)}-${digest}`;
}

let currentBootNonce: string | undefined;

/** This boot's nonce, as the bridge writes it (boot_linux.go, boot_darwin.go): a pid is unique only within a boot. */
export function whatsAppBootNonce(): string {
  if (currentBootNonce !== undefined) return currentBootNonce;
  let id = '';
  try {
    if (process.platform === 'linux') id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    else if (process.platform === 'darwin') id = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim();
  } catch {
    id = '';
  }
  currentBootNonce = id === '' ? '00000000' : createHash('sha256').update(id).digest('hex').slice(0, 8);
  return currentBootNonce;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Every media temp under the roots, walked to MEDIA_TEMP_DEPTH (a folder
 * account's media root holds the images and video folders), each folder once.
 * The one list both the sweep and a message's cleanup read, so they never
 * look in different places. `strict` (a Secret message's cleanup): a folder
 * that cannot be read for any reason but its being gone fails the walk, so
 * the cleanup is never certified past a folder it could not look in; the
 * routine sweep passes over it.
 */
function mediaTempFiles(roots: readonly string[], strict: boolean): Array<{ path: string; name: string }> {
  const seen = new Set<string>();
  const found: Array<{ path: string; name: string }> = [];
  const walk = (dir: string, depth: number): void => {
    let real: string | undefined;
    let entries: Dirent[];
    try {
      real = realPathUnlessGone(dir);
      if (real === undefined || seen.has(real)) return;
      seen.add(real);
      entries = readdirSync(real, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || !strict) return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && depth < MEDIA_TEMP_DEPTH) walk(join(real, entry.name), depth + 1);
      else if (entry.isFile() && OLDER_MEDIA_TEMP.test(entry.name)) found.push({ path: join(real, entry.name), name: entry.name });
    }
  };
  for (const root of roots) walk(root, 0);
  return found;
}

/**
 * Removes the media fetched for a message (`<stem>~<version digest><ext>`)
 * from the media roots and the folders in them. A folder that cannot be read
 * fails the cleanup, as a temp sweep does.
 */
function deleteFetchedMedia(message: SpoolMessage, roots: readonly string[]): void {
  const prefix = whatsAppFetchedMediaPrefix(whatsAppMediaFileStem(message.chatJid, message.id));
  const walk = (dir: string, depth: number): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && depth < MEDIA_TEMP_DEPTH) walk(join(dir, entry.name), depth + 1);
      else if (entry.isFile() && entry.name.startsWith(prefix)) removeTemp(join(dir, entry.name));
    }
  };
  for (const root of roots) walk(root, 0);
}

/** Removes a file, failing on anything but its being gone already. */
function removeTemp(path: string): void {
  try {
    rmSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return;
  }
  fsyncFolderOf(path);
}

/** Makes a removal durable before it is recorded: the folder that held the file is fsynced. */
function fsyncFolderOf(path: string): void {
  const fd = openSync(dirname(path), 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Removes the media temps a killed bridge left: one whose writer is gone (its
 * pid dead, or of another boot), or an older build's past the age. A temp
 * whose writer is alive in this boot stays, however long its download stalls.
 */
function sweepOrphanMediaTemps(roots: readonly string[], nowMs = Date.now()): void {
  const boot = whatsAppBootNonce();
  for (const { path, name } of mediaTempFiles(roots, false)) {
    const named = MEDIA_TEMP.exec(name);
    if (named) {
      if (named[2] === boot && processAlive(Number(named[1]))) continue;
    } else {
      try {
        if (nowMs - lstatSync(path).mtimeMs < MEDIA_TEMP_MAX_AGE_MS) continue;
      } catch {
        continue;
      }
    }
    try {
      removeTemp(path);
    } catch {
      // Another message's leftover: tried again before the next clearing. A Secret message's own temps are
      // removed by its own cleanup, which fails rather than certify a temp it could not remove.
    }
  }
}

/** Removes every temp of one message's media, whoever was writing it; a temp that cannot be removed fails the cleanup. */
function deleteMediaTemps(message: SpoolMessage, roots: readonly string[]): void {
  const stem = whatsAppMediaFileStem(message.chatJid, message.id);
  for (const { path, name } of mediaTempFiles(roots, true)) {
    if (MEDIA_TEMP.exec(name)?.[3] === stem) removeTemp(path);
  }
}

/** The real path, or undefined when the file is gone; any other failure is thrown. */
function realPathUnlessGone(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function existingRealPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Delete a saved media file, only when it really lives under the bridge's
 * media directory: a spool line is data, and must never be able to name some
 * other file for deletion.
 */
function deleteSavedMedia(mediaPath: string | undefined, mediaRoots: readonly string[]): void {
  if (!mediaPath || mediaRoots.length === 0) return;
  const real = realPathUnlessGone(mediaPath);
  if (!real) return;
  const inside = mediaRoots.some((root) => {
    const from = relative(root, real);
    return from !== '' && !from.startsWith('..') && !isAbsolute(from);
  });
  if (!inside) return;
  if (!statSync(real).isFile()) return;
  rmSync(real, { force: true });
  fsyncFolderOf(real);
}

function enrichWithLinkPreview(text: string, message: SpoolMessage): string {
  const lines: string[] = [];
  if (message.previewTitle !== undefined) {
    lines.push(`Link preview: ${message.previewTitle}`);
  }
  if (message.previewDescription !== undefined) {
    lines.push(`Description: ${message.previewDescription}`);
  }
  if (message.previewUrl !== undefined && !text.includes(message.previewUrl)) {
    lines.push(`Preview URL: ${message.previewUrl}`);
  }
  return lines.length === 0 ? text : `${text}\n${lines.join('\n')}`;
}

function resolveMentionText(text: string, mentions: Record<string, string> | undefined): string {
  if (mentions === undefined || text === '') return text;
  let resolved = text;
  for (const [rawToken, displayName] of Object.entries(mentions)) {
    resolved = resolved.replaceAll(`@${rawToken}`, `@${displayName}`);
  }
  return resolved;
}

function mediaMetadata(message: SpoolMessage): Record<string, unknown> {
  return {
    ...(message.mediaPath === undefined ? {} : { mediaPath: message.mediaPath }),
    ...(message.mediaPath === undefined ? {} : { locatorUri: message.mediaPath }),
    ...(message.mediaMime === undefined ? {} : { mediaMime: message.mediaMime }),
    ...(message.mediaDurationSeconds === undefined ? {} : { mediaDurationSeconds: message.mediaDurationSeconds }),
    ...(message.mediaSizeBytes === undefined ? {} : { mediaSizeBytes: message.mediaSizeBytes }),
    ...(message.downloadStatus === undefined ? {} : { downloadStatus: message.downloadStatus }),
    ...(message.mediaKey === undefined ? {} : { mediaKey: message.mediaKey }),
    ...(message.mediaDirectPath === undefined ? {} : { mediaDirectPath: message.mediaDirectPath }),
    ...(message.mediaFileSha256 === undefined ? {} : { mediaFileSha256: message.mediaFileSha256 }),
    ...(message.mediaFileEncSha256 === undefined ? {} : { mediaFileEncSha256: message.mediaFileEncSha256 }),
    ...(message.mediaKeyTimestamp === undefined ? {} : { mediaKeyTimestamp: message.mediaKeyTimestamp }),
  };
}

/**
 * Splits "<account>:<chat jid>:<provider item id>" into its parts. Ids written
 * before the chat was part of the identity have no chat segment and resolve
 * across chats, exactly as they did when they were stored.
 */
function localItemIdParts(
  localItemId: string,
  account: string,
): { chatJid?: string; providerItemId: string } {
  const prefix = `${account}:`;
  if (!localItemId.startsWith(prefix) || localItemId.length <= prefix.length) {
    throw new Error(`WhatsApp live connector local item ids look like ${prefix}<chat jid>:<provider item id>.`);
  }
  const rest = localItemId.slice(prefix.length);
  // Message ids may contain ':', so the chat is the FIRST segment and only
  // when it looks like a JID; a bare legacy id never does.
  const separator = rest.indexOf(':');
  const head = separator === -1 ? '' : rest.slice(0, separator);
  if (separator > 0 && head.includes('@') && rest.length > separator + 1) {
    return { chatJid: head, providerItemId: rest.slice(separator + 1) };
  }
  return { providerItemId: rest };
}

export function readWhatsAppSpoolSenderRepairRecords(
  spoolDir: string,
  account: string,
  targetProviderItemIds: ReadonlySet<string>,
): Array<{
  sourceItem: SourceItemIdentity;
  senderId?: string;
  senderLabel?: string;
  senderIsOwner?: boolean;
}> {
  if (targetProviderItemIds.size === 0) return [];
  const files = listSpoolFiles(spoolDir);
  const byKey = new Map<string, {
    sourceItem: SourceItemIdentity;
    senderId?: string;
    senderLabel?: string;
    senderIsOwner?: boolean;
  }>();
  for (const fileName of files) {
    const filePath = join(spoolDir, fileName);
    const lines = spoolFileLines(filePath);
    for (const line of lines) {
      const message = parseSpoolLine(line);
      if (!message || message.secretRedacted || isWhatsAppReactionLine(message)) continue;
      if (!targetProviderItemIds.has(message.id)) continue;
      const sourceItem = recordIdentity(message, account);
      const sender = whatsAppSenderMetadata(message);
      const senderId = typeof sender['senderId'] === 'string' && sender['senderId'].trim() ? sender['senderId'].trim() : undefined;
      const senderLabel = typeof sender['senderLabel'] === 'string' && sender['senderLabel'].trim() ? sender['senderLabel'].trim() : undefined;
      const senderIsOwner = typeof sender['senderIsOwner'] === 'boolean' ? sender['senderIsOwner'] : undefined;
      if (!senderId && !senderLabel && senderIsOwner === undefined) continue;
      byKey.set(`${sourceItem.providerConversationId ?? ''}\0${sourceItem.providerItemId}`, {
        sourceItem,
        ...(senderId ? { senderId } : {}),
        ...(senderLabel ? { senderLabel } : {}),
        ...(senderIsOwner !== undefined ? { senderIsOwner } : {}),
      });
    }
  }
  return [...byKey.values()];
}

export function readWhatsAppSpoolConversationTitles(
  spoolDir: string,
  targetConversationIds: ReadonlySet<string>,
): Map<string, string> {
  const titles = new Map<string, string>();
  if (targetConversationIds.size === 0) return titles;
  const files = listSpoolFiles(spoolDir);
  for (const fileName of files) {
    const filePath = join(spoolDir, fileName);
    const lines = spoolFileLines(filePath);
    for (const line of lines) {
      const message = parseSpoolLine(line);
      if (!message || message.secretRedacted || isWhatsAppReactionLine(message)) continue;
      if (!targetConversationIds.has(message.chatJid)) continue;
      const status = isWhatsAppStatusBroadcast(message.chatJid);
      const title = status
        ? WHATSAPP_STATUS_CHAT_LABEL
        : message.chatName || whatsAppAddressLabel(message.chatJid) || message.chatJid;
      if (title.trim()) titles.set(message.chatJid, title.trim());
    }
  }
  return titles;
}

// --- Small shared helpers ---------------------------------------------------------

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isWhatsAppStatusBroadcast(chatJid: string): boolean {
  return chatJid.trim().toLowerCase() === 'status@broadcast';
}

function normalizePositiveInteger(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(1, Math.floor(value)), maximum);
}

function requireNonEmpty(value: string, label: string): string {
  const text = value.trim();
  if (!text) throw new Error(`${label} is required.`);
  return text;
}

function optionalStringRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries: Array<[string, string]> = [];
  for (const [key, entryValue] of Object.entries(value)) {
    if (key.trim() === '' || typeof entryValue !== 'string' || entryValue.trim() === '') continue;
    entries.push([key, entryValue]);
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function nowIso(): string {
  return new Date().toISOString();
}
