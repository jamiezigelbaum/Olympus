// Pure normalization for Immich photo libraries into Olympus 2.0 NormalizedBatch.
// Zero ambient I/O: deterministic metadata formatting, origin classification, and album folders.

import type * as Core from '@olympus/memory-core';

const PART = 'photos';

export type PhotoOriginKind = 'camera_original' | 'screenshot' | 'saved_or_scan';

export interface ImmichExifInfo {
  readonly make?: string | null;
  readonly model?: string | null;
  readonly lensModel?: string | null;
  readonly dateTimeOriginal?: string | null;
  readonly description?: string | null;
  readonly city?: string | null;
  readonly state?: string | null;
  readonly country?: string | null;
  readonly exifImageWidth?: number | null;
  readonly exifImageHeight?: number | null;
  readonly fileSizeInByte?: number | null;
  readonly rating?: number | null;
  readonly tags?: readonly string[] | null;
}

export interface ImmichAlbumRow {
  readonly id: string;
  readonly albumName: string;
  readonly description?: string | null;
  readonly assetCount?: number | null;
}

export interface ImmichAssetRow {
  readonly id: string;
  readonly type?: string | null;
  readonly originalFileName?: string | null;
  readonly originalMimeType?: string | null;
  readonly originalPath?: string | null;
  readonly fileCreatedAt?: string | null;
  readonly fileModifiedAt?: string | null;
  readonly localDateTime?: string | null;
  readonly updatedAt?: string | null;
  readonly checksum?: string | null;
  readonly duplicateId?: string | null;
  readonly isEdited?: boolean | null;
  readonly isFavorite?: boolean | null;
  readonly isArchived?: boolean | null;
  readonly isTrashed?: boolean | null;
  readonly livePhotoVideoId?: string | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly exifInfo?: ImmichExifInfo | null;
  readonly album_ids?: readonly string[];
  readonly album_names?: readonly string[];
  readonly tags?: readonly string[];
  readonly thumbnail_base64?: string | null;
  readonly thumbnail_mime_type?: string | null;
  readonly thumbnail_url?: string | null;
}

export interface BuildImmichBatchInput {
  readonly albums?: readonly ImmichAlbumRow[];
  readonly assets: readonly ImmichAssetRow[];
  readonly synced_at_ms: number;
  readonly cursor?: Readonly<Record<string, unknown>>;
  readonly done?: boolean;
}

const SCREENSHOT_NAME_RE =
  /(?:^|[\s/_-])(?:screen\s*shot|screenshot|captura|bildschirmfoto|capture\s+d['’]ecran|rp_replay)/i;

function parseIsoMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? Math.trunc(ms) : null;
}

function cleanStr(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function classifyImmichOrigin(asset: ImmichAssetRow): PhotoOriginKind {
  const filename = cleanStr(asset.originalFileName) ?? '';
  const path = cleanStr(asset.originalPath) ?? '';
  const mime = (cleanStr(asset.originalMimeType) ?? '').toLowerCase();
  const make = cleanStr(asset.exifInfo?.make);
  const model = cleanStr(asset.exifInfo?.model);

  if (SCREENSHOT_NAME_RE.test(filename) || SCREENSHOT_NAME_RE.test(path)) {
    return 'screenshot';
  }
  if (make || model) {
    return 'camera_original';
  }
  if (mime === 'image/png' && /^img_\d+/i.test(filename)) {
    return 'screenshot';
  }
  return 'saved_or_scan';
}

function formatDimensions(asset: ImmichAssetRow): string | null {
  const w = asset.width ?? asset.exifInfo?.exifImageWidth ?? null;
  const h = asset.height ?? asset.exifInfo?.exifImageHeight ?? null;
  if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) {
    return `${w}x${h}`;
  }
  return null;
}

function buildAssetBodyText(
  asset: ImmichAssetRow,
  originKind: PhotoOriginKind,
  authoredMs: number | null,
): string {
  const lines: string[] = [];
  const filename = cleanStr(asset.originalFileName) ?? asset.id;
  const originLabel =
    originKind === 'camera_original'
      ? 'Camera original'
      : originKind === 'screenshot'
        ? 'Screenshot'
        : 'Saved image or scan';
  lines.push(`Photo: ${filename}`);
  lines.push(`Origin: ${originLabel}`);

  if (authoredMs !== null) {
    lines.push(
      `Captured: ${new Date(authoredMs).toISOString().slice(0, 19).replace('T', ' ')} UTC`,
    );
  }

  const cameraParts = [
    cleanStr(asset.exifInfo?.make),
    cleanStr(asset.exifInfo?.model),
    cleanStr(asset.exifInfo?.lensModel),
  ].filter((x): x is string => x !== null);
  if (cameraParts.length > 0) {
    lines.push(`Camera: ${cameraParts.join(' ')}`);
  }

  const dims = formatDimensions(asset);
  if (dims) lines.push(`Dimensions: ${dims}`);

  const origPath = cleanStr(asset.originalPath);
  if (origPath) lines.push(`Path: ${origPath}`);

  const albumNames = (asset.album_names ?? []).map(cleanStr).filter((x): x is string => x !== null);
  if (albumNames.length > 0) {
    lines.push(`Albums: ${albumNames.join(', ')}`);
  }

  const rawTags = [...(asset.tags ?? []), ...(asset.exifInfo?.tags ?? [])];
  const tags = [...new Set(rawTags.map(cleanStr).filter((x): x is string => x !== null))];
  if (tags.length > 0) {
    lines.push(`Tags: ${tags.join(', ')}`);
  }

  const placeParts = [
    cleanStr(asset.exifInfo?.city),
    cleanStr(asset.exifInfo?.state),
    cleanStr(asset.exifInfo?.country),
  ].filter((x): x is string => x !== null);
  if (placeParts.length > 0) {
    lines.push(`Place: ${placeParts.join(', ')}`);
  }

  const flags: string[] = [];
  if (asset.isFavorite) flags.push('favorite');
  if (asset.isEdited) flags.push('edited');
  if (asset.isArchived) flags.push('archived');
  if (asset.livePhotoVideoId) flags.push('live_photo');
  if (flags.length > 0) lines.push(`Flags: ${flags.join(', ')}`);

  const desc = cleanStr(asset.exifInfo?.description);
  if (desc) lines.push(`Description: ${desc}`);

  return lines.join('\n');
}

export function buildImmichBatch(input: BuildImmichBatchInput): Core.NormalizedBatch {
  const folders: Core.NormalizedFolder[] = (input.albums ?? []).map((album) => ({
    external_id: `album:${album.id}`,
    grouping_kind: 'folder',
    name: cleanStr(album.albumName) ?? album.id,
    metadata: {
      immich_album_id: album.id,
      ...(cleanStr(album.description) ? { description: cleanStr(album.description) } : {}),
      ...(typeof album.assetCount === 'number' ? { asset_count: album.assetCount } : {}),
    },
  }));

  const items: Core.NormalizedItem[] = [];
  for (const asset of input.assets) {
    if (!cleanStr(asset.id)) continue;
    const isTrashed = asset.isTrashed === true;
    const authoredMs =
      parseIsoMs(asset.exifInfo?.dateTimeOriginal) ??
      parseIsoMs(asset.localDateTime) ??
      parseIsoMs(asset.fileCreatedAt);
    const savedMs = parseIsoMs(asset.updatedAt) ?? authoredMs ?? input.synced_at_ms;
    const originKind = classifyImmichOrigin(asset);
    const filename = cleanStr(asset.originalFileName) ?? `${asset.id}.jpg`;

    const folderIds = (asset.album_ids ?? [])
      .map(cleanStr)
      .filter((id): id is string => id !== null)
      .map((id) => `album:${id}`);

    let attachmentRef: Core.NormalizedAttachmentRef | undefined;
    if (!isTrashed) {
      const thumbB64 = cleanStr(asset.thumbnail_base64);
      const thumbUrl = cleanStr(asset.thumbnail_url);
      if (thumbB64) {
        attachmentRef = {
          inline_bytes_base64: thumbB64,
          mime_type: cleanStr(asset.thumbnail_mime_type) ?? 'image/jpeg',
          filename: `${asset.id}.jpg`,
        };
      } else if (thumbUrl) {
        attachmentRef = {
          url: thumbUrl,
          mime_type: cleanStr(asset.thumbnail_mime_type) ?? 'image/jpeg',
          filename: `${asset.id}.jpg`,
        };
      }
    }

    const rawTags = [...(asset.tags ?? []), ...(asset.exifInfo?.tags ?? [])];
    const tags = [...new Set(rawTags.map(cleanStr).filter((x): x is string => x !== null))];

    items.push({
      part: PART,
      external_id: `immich:${asset.id}`,
      media_kind: 'image',
      title: filename,
      body_text: isTrashed ? null : buildAssetBodyText(asset, originKind, authoredMs),
      authored_at: authoredMs,
      saved_at: savedMs,
      status: isTrashed ? 'deleted' : 'live',
      defer_media_extract: true,
      ...(folderIds.length > 0 ? { folder_external_ids: folderIds } : {}),
      ...(attachmentRef ? { attachment_ref: attachmentRef } : {}),
      metadata: {
        immich_asset_id: asset.id,
        origin_kind: originKind,
        ...(cleanStr(asset.originalPath) ? { original_path: cleanStr(asset.originalPath) } : {}),
        ...(cleanStr(asset.originalMimeType)
          ? { original_mime_type: cleanStr(asset.originalMimeType) }
          : {}),
        ...(cleanStr(asset.checksum) ? { checksum: cleanStr(asset.checksum) } : {}),
        ...(cleanStr(asset.duplicateId) ? { duplicate_id: cleanStr(asset.duplicateId) } : {}),
        ...(cleanStr(asset.exifInfo?.make) ? { camera_make: cleanStr(asset.exifInfo?.make) } : {}),
        ...(cleanStr(asset.exifInfo?.model)
          ? { camera_model: cleanStr(asset.exifInfo?.model) }
          : {}),
        ...(typeof asset.width === 'number' ? { width: asset.width } : {}),
        ...(typeof asset.height === 'number' ? { height: asset.height } : {}),
        ...(asset.isEdited ? { is_edited: true } : {}),
        ...(asset.isFavorite ? { is_favorite: true } : {}),
        ...(asset.isArchived ? { is_archived: true } : {}),
        ...(asset.livePhotoVideoId ? { is_live_photo: true } : {}),
        ...(tags.length > 0 ? { tags } : {}),
      },
    });
  }

  return {
    ...(folders.length > 0 ? { folders } : {}),
    items,
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.done !== undefined ? { done: input.done } : {}),
  };
}
