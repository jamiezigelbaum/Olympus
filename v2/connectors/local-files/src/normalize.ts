// Local Files JSONL spool batch parsing, folder hierarchy synthesis, and item normalization.
import { isJunkFilePath, localRelInside } from '@olympus/memory-core';
import type * as M from '@olympus/memory-core';

export const HANDOVER = 'spool';
const utf8 = new TextDecoder('utf-8', { fatal: true });
export type Rec = Readonly<Record<string, unknown>>;

const extSet = (s: string): ReadonlySet<string> => new Set(s.split(' '));
const IMAGE_EXTS = extSet('.png .jpg .jpeg .webp .gif .heic .bmp .svg .tif .tiff .avif');
const AUDIO_EXTS = extSet('.mp3 .m4a .wav .ogg .opus .flac .aac .wma');
const VIDEO_EXTS = extSet('.mp4 .mov .mkv .webm .avi .m4v');
const OOXML = 'application/vnd.openxmlformats-officedocument';
const EXT_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.pdf': 'application/pdf',
  '.rtf': 'application/rtf',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.docx': `${OOXML}.wordprocessingml.document`,
  '.xlsx': `${OOXML}.spreadsheetml.sheet`,
  '.pptx': `${OOXML}.presentationml.presentation`,
});

export const asRec = (v: unknown): Rec | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null;
export const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
const nonNegInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
const finiteInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined;
const compact = (o: Rec): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export function parseJsonObj(raw: string): Rec | null {
  try {
    return asRec(raw.trim() ? JSON.parse(raw) : {});
  } catch {
    return null;
  }
}

export function normalizePath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!cleaned || cleaned === '/') return '';
  const lead = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return lead.length > 1 && lead.endsWith('/') ? lead.slice(0, -1) : lead;
}

const parentPathOf = (p: string): string | null =>
  p.lastIndexOf('/') > 0 ? p.slice(0, p.lastIndexOf('/')) : null;
const baseNameOf = (p: string): string | undefined => str(p.slice(p.lastIndexOf('/') + 1));
const extOf = (name: string): string => {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
};
const normalizeMime = (raw: string | undefined, name: string): string | undefined =>
  raw?.split(';')[0]?.trim().toLowerCase() || EXT_MIME[extOf(name)];

export function mediaKindFor(name: string, mime?: string): M.MediaKind {
  const m = mime?.toLowerCase() ?? '';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('video/')) return 'video';
  const ext = extOf(name);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return VIDEO_EXTS.has(ext) ? 'video' : 'document';
}

export function ensureFolderChain(
  folderPath: string,
  byId: Map<string, M.NormalizedFolder>,
): string | null {
  const norm = normalizePath(folderPath);
  if (!norm) return null;
  let cur = '';
  for (const seg of norm.slice(1).split('/')) {
    if (!seg) continue;
    const parent = cur || null;
    cur = `${cur}/${seg}`;
    if (!byId.has(cur)) {
      byId.set(cur, {
        external_id: cur,
        grouping_kind: 'folder',
        name: seg,
        path: cur,
        parent_external_id: parent,
      });
    }
  }
  return cur || null;
}

export interface NormalizedSpoolBatch {
  readonly folders: readonly M.NormalizedFolder[];
  readonly items: readonly M.NormalizedItem[];
  readonly spoolFiles: readonly string[];
  readonly skipped: number;
}

export function normalizeSpoolBatch(
  bytes: Uint8Array,
  partId: string,
  maxExtractBytes: number,
  nowMs: number,
): NormalizedSpoolBatch | null {
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return null;
  }
  const folders = new Map<string, M.NormalizedFolder>();
  const items: M.NormalizedItem[] = [];
  const spoolFiles = new Set<string>();
  let skipped = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;
    const rec = parseJsonObj(line);
    if (!rec) return null;

    const [kind, id] = [str(rec.kind), str(rec.external_id)];
    if (!id || (kind !== 'file' && kind !== 'deleted')) {
      skipped += 1;
      continue;
    }

    const normPath = str(rec.path) ? normalizePath(str(rec.path)!) : '';
    const name = str(rec.name) ?? (normPath ? baseNameOf(normPath) : undefined);
    const modifiedMs = finiteInt(rec.modified_ms);
    const mime = normalizeMime(str(rec.mime_type), name ?? '');

    if (kind === 'deleted') {
      const meta = compact({ path: normPath || undefined });
      items.push({
        part: partId,
        external_id: id,
        media_kind: mediaKindFor(name ?? '', mime),
        saved_at: modifiedMs ?? Math.trunc(nowMs),
        status: 'deleted',
        body_text: null,
        ...(name ? { title: name } : {}),
        ...(Object.keys(meta).length > 0 ? { metadata: meta } : {}),
      });
      continue;
    }
    if (!name) {
      skipped += 1;
      continue;
    }
    const localPath = str(rec.local_path);
    const validLocal = Boolean(localPath && localRelInside(localPath, HANDOVER));
    if (validLocal && localPath) spoolFiles.add(localPath);
    if (isJunkFilePath(normPath || name)) {
      skipped += 1;
      continue;
    }

    const rawFolder = str(rec.folder_path) ?? (normPath ? parentPathOf(normPath) : null);
    const folderId = rawFolder ? ensureFolderChain(rawFolder, folders) : null;
    const size = nonNegInt(rec.size_bytes);
    const bodyText = typeof rec.body_text === 'string' ? rec.body_text : undefined;

    let attachment_ref: M.NormalizedAttachmentRef | undefined;
    let skipReason: string | undefined;
    if (bodyText === undefined && localPath) {
      if (!validLocal) skipReason = 'invalid_local_path';
      else if (size !== undefined && size > maxExtractBytes) skipReason = 'exceeds_max_file_bytes';
      else {
        attachment_ref = {
          local_path: localPath,
          mime_type: mime ?? 'application/octet-stream',
          filename: name,
          ...(size !== undefined ? { size_bytes: size } : {}),
        };
      }
    }

    const meta = compact({
      path: normPath || undefined,
      size_bytes: size,
      mime_type: mime,
      attachment_skipped_reason: skipReason,
    });
    items.push({
      part: partId,
      external_id: id,
      media_kind: mediaKindFor(name, mime),
      title: name,
      authored_at: modifiedMs ?? null,
      saved_at: modifiedMs ?? Math.trunc(nowMs),
      status: 'live',
      ...(folderId ? { folder_external_ids: [folderId] } : {}),
      ...(bodyText !== undefined ? { body_text: bodyText } : {}),
      ...(attachment_ref ? { attachment_ref } : {}),
      ...(Object.keys(meta).length > 0 ? { metadata: meta } : {}),
    });
  }

  return { folders: [...folders.values()], items, spoolFiles: [...spoolFiles], skipped };
}
