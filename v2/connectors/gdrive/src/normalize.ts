// Google Drive API v3 payload parsing and item/folder normalization.
import type * as Core from '@olympus/memory-core';

export type Rec = Readonly<Record<string, unknown>>;

export const PART = 'docs';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
export const WORKSPACE_MIME_PREFIX = 'application/vnd.google-apps.';
export const PLAIN_TEXT_MAX_BYTES = 2 * 1024 * 1024;

export const WORKSPACE_EXPORT_MIME: Readonly<Record<string, string>> = Object.freeze({
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
});

const BINARY_DOC_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/rtf',
  'application/epub+zip',
]);

const isRec = (v: unknown): v is Rec => Boolean(v && typeof v === 'object' && !Array.isArray(v));
export const asRec = (v: unknown): Rec | null => (isRec(v) ? v : null);
export const asRecs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRec) : []);
export const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
export const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;
export const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? (v.map(str).filter(Boolean) as string[]) : [];
export const compact = (o: Rec): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export function parseJson(body: string): Rec | null {
  try {
    return asRec(body.trim() ? JSON.parse(body) : {});
  } catch {
    return null;
  }
}

export function parseSize(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

export function parseIsoMs(v: unknown): number | null {
  const s = str(v);
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Math.trunc(ms) : null;
}

export const normalizeMime = (mime: string | undefined): string =>
  (mime ?? '').split(';')[0]!.trim().toLowerCase();

export const exportMimeFor = (mime: string): string | undefined => WORKSPACE_EXPORT_MIME[mime];

export const isPlainTextMime = (mime: string): boolean =>
  mime.startsWith('text/') || mime === 'application/json';

export const isBinaryExtractableMime = (mime: string): boolean =>
  BINARY_DOC_MIMES.has(mime) || mime.startsWith('image/') || mime.startsWith('audio/');

export function mediaKindFor(mime: string): Core.MediaKind {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return 'document';
}

export function parseAboutUser(payload: Rec): Core.ConnectorAccountIdentity | null {
  const user = asRec(payload.user);
  const email = str(user?.emailAddress);
  const extId = (email ?? str(user?.permissionId))?.toLowerCase();
  if (!user || !extId) return null;
  return { external_account_id: extId, display_name: email ?? str(user.displayName) ?? extId };
}

export function normalizeFolder(file: Rec): Core.NormalizedFolder | null {
  const id = str(file.id);
  if (!id) return null;
  return {
    external_id: id,
    grouping_kind: 'folder',
    name: str(file.name) ?? id,
    parent_external_id: asStrings(file.parents)[0] ?? null,
  };
}

export const makeTombstone = (fileId: string, nowMs: number): Core.NormalizedItem => ({
  part: PART,
  external_id: fileId,
  media_kind: 'document',
  saved_at: Math.trunc(nowMs),
  status: 'deleted',
});

export function normalizeOwner(
  file: Rec,
  ownerEmail?: string,
): Core.NormalizedSenderFact | undefined {
  const owner = asRecs(file.owners)[0];
  if (!owner) return undefined;
  const email = str(owner.emailAddress)?.toLowerCase();
  const dn = str(owner.displayName) ?? null;
  const identities: Core.NormalizedSenderIdentity[] = email
    ? [{ kind: 'email', value_norm: email, display_name: dn, name_source: dn ? 'profile' : 'raw' }]
    : dn
      ? [
          {
            kind: 'provider_id',
            value_norm: dn.toLowerCase(),
            display_name: dn,
            name_source: 'profile',
          },
        ]
      : [];
  if (!identities.length) return undefined;
  return {
    identities,
    is_from_me: owner.me === true || Boolean(ownerEmail && email && email === ownerEmail),
  };
}

export function buildFileItem(params: {
  readonly file: Rec;
  readonly apiBase: string;
  readonly nowMs: number;
  readonly extractMaxBytes: number;
  readonly bodyText?: string | null;
  readonly ownerEmail?: string;
  readonly skipNote?: string;
  readonly namesOnly?: boolean;
}): Core.NormalizedItem {
  const { file, apiBase, nowMs, extractMaxBytes, bodyText, ownerEmail, skipNote, namesOnly } =
    params;
  const id = str(file.id)!;
  const name = str(file.name) ?? null;
  const rawMime = str(file.mimeType) ?? 'application/octet-stream';
  const mime = normalizeMime(rawMime);
  const sizeBytes = parseSize(file.size);
  const modifiedMs = parseIsoMs(file.modifiedTime);
  const createdMs = parseIsoMs(file.createdTime);
  const sender = normalizeOwner(file, ownerEmail);

  let attachmentRef: Core.NormalizedAttachmentRef | undefined;
  let tooLarge: boolean | undefined;
  const eligible =
    namesOnly !== true &&
    bodyText === undefined &&
    !mime.startsWith(WORKSPACE_MIME_PREFIX) &&
    (isBinaryExtractableMime(mime) || isPlainTextMime(mime));
  if (eligible) {
    if (sizeBytes === undefined || sizeBytes <= extractMaxBytes) {
      attachmentRef = {
        url: `${apiBase}/files/${encodeURIComponent(id)}?alt=media`,
        mime_type: rawMime,
        ...(name ? { filename: name } : {}),
        ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
      };
    } else {
      tooLarge = true;
    }
  }

  const metadata = compact({
    mime_type: rawMime,
    size_bytes: sizeBytes,
    content_hash: str(file.md5Checksum),
    rev: str(file.version),
    content_skipped: skipNote,
    too_large: tooLarge,
  });

  return {
    part: PART,
    external_id: id,
    media_kind: mediaKindFor(mime),
    title: name,
    canonical_url: str(file.webViewLink) ?? null,
    body_text: bodyText ?? null,
    authored_at: modifiedMs ?? createdMs ?? null,
    saved_at: createdMs ?? modifiedMs ?? Math.trunc(nowMs),
    folder_external_ids: asStrings(file.parents),
    status: 'live',
    ...(sender ? { sender } : {}),
    ...(attachmentRef ? { attachment_ref: attachmentRef } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {}),
  };
}
