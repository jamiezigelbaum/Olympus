// Dropbox API v2 response parsing, ASCII-safe arg encoding, and entry normalization.
import type * as Core from '@olympus/memory-core';

export type Rec = Readonly<Record<string, unknown>>;
export const TEXT_INLINE_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB inline plain-text ceiling

const extSet = (s: string): ReadonlySet<string> => new Set(s.split(' '));
const TEXT_EXTS = extSet(
  '.md .txt .json .jsonl .ndjson .csv .tsv .yaml .yml .xml .html .htm ' +
    '.ts .tsx .js .jsx .mjs .cjs .py .sh .log .org .rst .tex ' +
    '.css .scss .sql .toml .ini .cfg .conf .swift .metal ' +
    '.c .h .cpp .hpp .cc .hh .go .rs .java .kt .rb .php .pl .pm .r .lua .zig',
);
const IMAGE_EXTS = extSet('.png .jpg .jpeg .webp .gif .heic .bmp .svg .tif .tiff .avif');
const AUDIO_EXTS = extSet('.mp3 .m4a .wav .ogg .opus .flac .aac .wma');
const VIDEO_EXTS = extSet('.mp4 .mov .mkv .webm .avi .m4v');
const OOXML = 'application/vnd.openxmlformats-officedocument';
const BINARY_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.pdf': 'application/pdf',
  '.docx': `${OOXML}.wordprocessingml.document`,
  '.xlsx': `${OOXML}.spreadsheetml.sheet`,
  '.pptx': `${OOXML}.presentationml.presentation`,
  '.rtf': 'application/rtf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
});
const isRec = (v: unknown): v is Rec => Boolean(v && typeof v === 'object' && !Array.isArray(v));
export const asRec = (v: unknown): Rec | null => (isRec(v) ? v : null);
export const asRecs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRec) : []);
export const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;
export const nonNegInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
const compact = (o: Rec): Rec =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
export function parseJson(body: string): Rec | null {
  try {
    return asRec(body.trim() ? JSON.parse(body) : {});
  } catch {
    return null;
  }
}
/** Encodes JSON into Dropbox's strictly ASCII (0x20-0x7e) Dropbox-API-Arg header form. */
export const encodeDropboxApiArg = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
export function normalizePath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!cleaned || cleaned === '/') return '';
  const lead = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return lead.length > 1 && lead.endsWith('/') ? lead.slice(0, -1) : lead;
}
export function parentPathOf(path: string): string | null {
  const idx = path.lastIndexOf('/');
  return idx > 0 ? path.slice(0, idx) : null;
}
export function entryPath(entry: Rec): string {
  const raw = str(entry.path_display) ?? str(entry.path_lower);
  if (raw) return normalizePath(raw);
  const name = str(entry.name);
  return name ? normalizePath(`/${name}`) : '';
}
function extOf(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}
function mediaKindForName(name: string): Core.MediaKind {
  const ext = extOf(name);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return VIDEO_EXTS.has(ext) ? 'video' : 'document';
}
export const isInlineTextFile = (name: string, size: number | undefined): boolean =>
  TEXT_EXTS.has(extOf(name)) && (size ?? 0) <= TEXT_INLINE_MAX_BYTES;
function parseTs(raw: unknown): number | null {
  const s = str(raw);
  const ms = s ? Date.parse(s) : Number.NaN;
  return Number.isFinite(ms) ? Math.trunc(ms) : null;
}
export function parseAccount(p: Rec): Core.ConnectorAccountIdentity | null {
  const id = str(p.account_id);
  if (!id) return null;
  const display_name = str(p.email) ?? str(asRec(p.name)?.display_name) ?? id;
  return { external_account_id: id, display_name };
}
export function parseListPage(p: Rec) {
  const cursor = str(p.cursor);
  return cursor ? { entries: asRecs(p.entries), cursor, hasMore: p.has_more === true } : null;
}
export function ensureFolderChain(
  folderPath: string,
  byId: Map<string, Core.NormalizedFolder>,
  metadata?: Rec,
): void {
  const norm = normalizePath(folderPath);
  if (!norm) return;
  const hasMeta = Boolean(metadata && Object.keys(metadata).length > 0);
  const segs = norm.slice(1).split('/');
  let cur = '';
  for (let i = 0; i < segs.length; i += 1) {
    const parent = cur || null;
    cur = `${cur}/${segs[i]!}`;
    const isLeaf = i === segs.length - 1;
    const prev = byId.get(cur);
    if (!prev) {
      byId.set(cur, {
        external_id: cur,
        grouping_kind: 'folder',
        name: cur,
        path: cur,
        parent_external_id: parent,
        ...(isLeaf && hasMeta ? { metadata } : {}),
      });
    } else if (isLeaf && hasMeta && !prev.metadata) {
      byId.set(cur, { ...prev, metadata });
    }
  }
}
export function normalizeFolderEntry(entry: Rec, byId: Map<string, Core.NormalizedFolder>): void {
  const norm = entryPath(entry);
  if (norm)
    ensureFolderChain(
      norm,
      byId,
      compact({ dropbox_id: str(entry.id), path_lower: str(entry.path_lower) }),
    );
}
export function buildFileItem(
  entry: Rec,
  part: string,
  contentBase: string,
  maxExtractBytes: number,
  nowMs: number,
  folders: Map<string, Core.NormalizedFolder>,
  bodyText?: string,
  options?: { readonly namesOnly?: boolean },
): Core.NormalizedItem | null {
  const [id, name] = [str(entry.id), str(entry.name)];
  if (!id || !name) return null;
  const normPath = entryPath(entry);
  const parentPath = parentPathOf(normPath);
  if (parentPath) ensureFolderChain(parentPath, folders);
  const namesOnly = options?.namesOnly === true;
  const size = nonNegInt(entry.size);
  const ext = extOf(name);
  const isTextExt = TEXT_EXTS.has(ext);
  const mime =
    entry.is_downloadable !== false
      ? (BINARY_MIME[ext] ?? (isTextExt ? 'text/plain' : undefined))
      : undefined;
  const tooLarge =
    !namesOnly &&
    bodyText === undefined &&
    size !== undefined &&
    mime !== undefined &&
    size > maxExtractBytes;
  const attachment_ref: Core.NormalizedAttachmentRef | undefined =
    !namesOnly && bodyText === undefined && mime && (size ?? 0) <= maxExtractBytes
      ? {
          url: `${contentBase}/files/download?arg=${encodeURIComponent(JSON.stringify({ path: id }))}`,
          mime_type: mime,
          filename: name,
          ...(size !== undefined ? { size_bytes: size } : {}),
        }
      : undefined;
  const contentSkipped =
    !namesOnly && bodyText === undefined && !attachment_ref && !tooLarge
      ? entry.is_downloadable === false
        ? 'not_downloadable'
        : 'unsupported'
      : undefined;
  const [clientMs, serverMs] = [parseTs(entry.client_modified), parseTs(entry.server_modified)];
  const canonical_url = normPath
    ? `https://www.dropbox.com/home/${normPath.slice(1).split('/').map(encodeURIComponent).join('/')}`
    : undefined;
  const metadata = compact({
    path: normPath || undefined,
    path_lower: str(entry.path_lower),
    rev: str(entry.rev),
    content_hash: str(entry.content_hash),
    size_bytes: size,
    is_downloadable: typeof entry.is_downloadable === 'boolean' ? entry.is_downloadable : undefined,
    too_large: tooLarge ? true : undefined,
    content_skipped: contentSkipped,
  });
  return {
    part,
    external_id: id,
    media_kind: mediaKindForName(name),
    title: name,
    canonical_url,
    authored_at: clientMs ?? serverMs,
    saved_at: serverMs ?? Math.trunc(nowMs),
    status: 'live',
    ...(parentPath ? { folder_external_ids: [parentPath] } : {}),
    ...(bodyText !== undefined ? { body_text: bodyText } : {}),
    ...(attachment_ref ? { attachment_ref } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}
export function buildDeletedItem(
  entry: Rec,
  part: string,
  nowMs: number,
): Core.NormalizedItem | null {
  const id = str(entry.id);
  if (!id) return null;
  const normPath = entryPath(entry);
  const metadata = compact({ path: normPath || undefined, path_lower: str(entry.path_lower) });
  return {
    part,
    external_id: id,
    media_kind: 'document',
    saved_at: Math.trunc(nowMs),
    status: 'deleted',
    body_text: null,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}
