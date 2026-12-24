// Pure normalization for Apple Photos libraries into Olympus 2.0 NormalizedBatch.
// Zero ambient I/O: deterministic metadata formatting, origin classification, and album folders.

import type * as Core from '@olympus/memory-core';

const PART = 'photos';

export type ApplePhotoOriginKind = 'camera_original' | 'screenshot' | 'saved_image';

export interface ApplePhotosAlbumRow {
  readonly id: string;
  readonly title: string;
  readonly asset_count?: number | null;
}

export interface ApplePhotosAssetRow {
  readonly id: string;
  readonly filename?: string | null;
  readonly uti?: string | null;
  readonly created_at_ms?: number | null;
  readonly modified_at_ms?: number | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly is_screenshot?: boolean;
  readonly is_favorite?: boolean;
  readonly is_hidden?: boolean;
  readonly is_live_photo?: boolean;
  readonly is_hdr?: boolean;
  readonly is_panorama?: boolean;
  readonly is_depth_effect?: boolean;
  readonly is_edited?: boolean;
  readonly is_deleted?: boolean;
  readonly burst_id?: string | null;
  readonly source_type?: string | null;
  readonly camera_make?: string | null;
  readonly camera_model?: string | null;
  readonly lens_model?: string | null;
  readonly album_ids?: readonly string[];
  readonly album_names?: readonly string[];
  readonly place?: string | null;
  readonly thumbnail_base64?: string | null;
  readonly thumbnail_mime_type?: string | null;
  readonly thumbnail_size_bytes?: number | null;
}

export interface BuildApplePhotosBatchInput {
  readonly albums?: readonly ApplePhotosAlbumRow[];
  readonly assets: readonly ApplePhotosAssetRow[];
  readonly synced_at_ms: number;
  readonly cursor?: Readonly<Record<string, unknown>>;
  readonly done?: boolean;
}

const SCREENSHOT_NAME_RE =
  /(?:^|[\s/_-])(?:screen\s*shot|screenshot|captura|bildschirmfoto|rp_replay)/i;

function cleanStr(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function classifyApplePhotoOrigin(asset: ApplePhotosAssetRow): ApplePhotoOriginKind {
  if (asset.is_screenshot === true) return 'screenshot';
  const filename = cleanStr(asset.filename) ?? '';
  if (SCREENSHOT_NAME_RE.test(filename)) return 'screenshot';
  if (
    cleanStr(asset.camera_make) ||
    cleanStr(asset.camera_model) ||
    asset.is_live_photo ||
    asset.is_hdr ||
    asset.is_panorama ||
    asset.is_depth_effect ||
    cleanStr(asset.burst_id)
  ) {
    return 'camera_original';
  }
  const uti = (cleanStr(asset.uti) ?? '').toLowerCase();
  if (uti === 'public.heic' || uti === 'public.heif' || uti.includes('raw')) {
    return 'camera_original';
  }
  return 'saved_image';
}

function buildAssetBodyText(
  asset: ApplePhotosAssetRow,
  originKind: ApplePhotoOriginKind,
  authoredMs: number | null,
): string {
  const lines: string[] = [];
  const filename = cleanStr(asset.filename) ?? asset.id;
  const originLabel =
    originKind === 'camera_original'
      ? 'Camera original'
      : originKind === 'screenshot'
        ? 'Screenshot'
        : 'Saved image';
  lines.push(`Photo: ${filename}`);
  lines.push(`Origin: ${originLabel}`);

  if (authoredMs !== null) {
    lines.push(
      `Captured: ${new Date(authoredMs).toISOString().slice(0, 19).replace('T', ' ')} UTC`,
    );
  }

  const cameraParts = [
    cleanStr(asset.camera_make),
    cleanStr(asset.camera_model),
    cleanStr(asset.lens_model),
  ].filter((x): x is string => x !== null);
  if (cameraParts.length > 0) {
    lines.push(`Camera: ${cameraParts.join(' ')}`);
  }

  if (
    typeof asset.width === 'number' &&
    typeof asset.height === 'number' &&
    asset.width > 0 &&
    asset.height > 0
  ) {
    lines.push(`Dimensions: ${asset.width}x${asset.height}`);
  }

  const albumNames = (asset.album_names ?? []).map(cleanStr).filter((x): x is string => x !== null);
  if (albumNames.length > 0) {
    lines.push(`Albums: ${albumNames.join(', ')}`);
  }

  const place = cleanStr(asset.place);
  if (place) lines.push(`Place: ${place}`);

  const flags: string[] = [];
  if (asset.is_favorite) flags.push('favorite');
  if (asset.is_hidden) flags.push('hidden');
  if (asset.is_edited) flags.push('edited');
  if (asset.is_live_photo) flags.push('live_photo');
  if (asset.is_hdr) flags.push('hdr');
  if (asset.is_panorama) flags.push('panorama');
  if (asset.is_depth_effect) flags.push('portrait');
  if (cleanStr(asset.burst_id)) flags.push('burst');
  if (flags.length > 0) lines.push(`Flags: ${flags.join(', ')}`);

  return lines.join('\n');
}

export function buildApplePhotosBatch(input: BuildApplePhotosBatchInput): Core.NormalizedBatch {
  const folders: Core.NormalizedFolder[] = (input.albums ?? []).map((album) => ({
    external_id: `album:${album.id}`,
    grouping_kind: 'folder',
    name: cleanStr(album.title) ?? album.id,
    metadata: {
      apple_photos_album_id: album.id,
      ...(typeof album.asset_count === 'number' ? { asset_count: album.asset_count } : {}),
    },
  }));

  const items: Core.NormalizedItem[] = [];
  for (const asset of input.assets) {
    if (!cleanStr(asset.id)) continue;
    const isDeleted = asset.is_deleted === true;
    const authoredMs =
      typeof asset.created_at_ms === 'number' && Number.isFinite(asset.created_at_ms)
        ? Math.trunc(asset.created_at_ms)
        : null;
    const savedMs =
      typeof asset.modified_at_ms === 'number' && Number.isFinite(asset.modified_at_ms)
        ? Math.trunc(asset.modified_at_ms)
        : (authoredMs ?? input.synced_at_ms);
    const originKind = classifyApplePhotoOrigin(asset);
    const filename = cleanStr(asset.filename) ?? `${asset.id}.jpg`;

    const folderIds = (asset.album_ids ?? [])
      .map(cleanStr)
      .filter((id): id is string => id !== null)
      .map((id) => `album:${id}`);

    const thumbB64 = !isDeleted ? cleanStr(asset.thumbnail_base64) : null;
    const attachmentRef: Core.NormalizedAttachmentRef | undefined = thumbB64
      ? {
          inline_bytes_base64: thumbB64,
          mime_type: cleanStr(asset.thumbnail_mime_type) ?? 'image/jpeg',
          filename: `${asset.id.replace(/[^A-Za-z0-9_-]/g, '_')}.jpg`,
          ...(typeof asset.thumbnail_size_bytes === 'number'
            ? { size_bytes: asset.thumbnail_size_bytes }
            : {}),
        }
      : undefined;

    items.push({
      part: PART,
      external_id: `apple-photos:${asset.id}`,
      media_kind: 'image',
      title: filename,
      body_text: isDeleted ? null : buildAssetBodyText(asset, originKind, authoredMs),
      authored_at: authoredMs,
      saved_at: savedMs,
      status: isDeleted ? 'deleted' : 'live',
      defer_media_extract: true,
      ...(folderIds.length > 0 ? { folder_external_ids: folderIds } : {}),
      ...(attachmentRef ? { attachment_ref: attachmentRef } : {}),
      metadata: {
        apple_photos_id: asset.id,
        origin_kind: originKind,
        ...(cleanStr(asset.uti) ? { uti: cleanStr(asset.uti) } : {}),
        ...(cleanStr(asset.source_type) ? { source_type: cleanStr(asset.source_type) } : {}),
        ...(cleanStr(asset.burst_id) ? { burst_id: cleanStr(asset.burst_id) } : {}),
        ...(cleanStr(asset.camera_make) ? { camera_make: cleanStr(asset.camera_make) } : {}),
        ...(cleanStr(asset.camera_model) ? { camera_model: cleanStr(asset.camera_model) } : {}),
        ...(typeof asset.width === 'number' ? { width: asset.width } : {}),
        ...(typeof asset.height === 'number' ? { height: asset.height } : {}),
        ...(asset.is_screenshot ? { is_screenshot: true } : {}),
        ...(asset.is_favorite ? { is_favorite: true } : {}),
        ...(asset.is_hidden ? { is_hidden: true } : {}),
        ...(asset.is_edited ? { is_edited: true } : {}),
        ...(asset.is_live_photo ? { is_live_photo: true } : {}),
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
