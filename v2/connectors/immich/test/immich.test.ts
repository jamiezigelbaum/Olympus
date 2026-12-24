import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { validateNormalizedBatch } from '@olympus/memory-core/connectors/ingest';
import {
  IMMICH_SOURCE_DESCRIPTOR,
  buildImmichBatch,
  classifyImmichOrigin,
  createImmichConnector,
} from '../src/index.ts';
import { describe, expect, test } from '../../../testkit.ts';

describe('@olympus/connector-immich', () => {
  test('classifies camera originals, screenshots, and archive scans cleanly', () => {
    expect(
      classifyImmichOrigin({
        id: '1',
        originalFileName: 'IMG_4821.HEIC',
        exifInfo: { make: 'Apple', model: 'iPhone 16 Pro' },
      }),
    ).toBe('camera_original');
    expect(
      classifyImmichOrigin({
        id: '2',
        originalFileName: 'Screenshot 2026-10-01 at 14.22.00.png',
        originalMimeType: 'image/png',
      }),
    ).toBe('screenshot');
    expect(
      classifyImmichOrigin({
        id: '3',
        originalFileName: 'scan_004.jpg',
        originalPath: '/archive/Studio/scan_004.jpg',
      }),
    ).toBe('saved_or_scan');
  });

  test('normalizes albums, inline JPEG thumbnails, defer_media_extract, and trashed tombstones into a valid batch', () => {
    const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const batch = buildImmichBatch({
      synced_at_ms: 1_798_000_000_000,
      albums: [{ id: 'alb-1', albumName: 'Museums', assetCount: 12 }],
      assets: [
        {
          id: 'asset-live',
          originalFileName: 'IMG_1001.JPG',
          originalMimeType: 'image/jpeg',
          originalPath: '/archive/Artwork phone photos/IMG_1001.JPG',
          fileCreatedAt: '2026-06-15T12:00:00.000Z',
          updatedAt: '2026-06-15T12:05:00.000Z',
          checksum: 'abc123',
          duplicateId: 'dup-7',
          isFavorite: true,
          width: 4032,
          height: 3024,
          album_ids: ['alb-1'],
          album_names: ['Museums'],
          tags: ['Artwork'],
          exifInfo: {
            make: 'Apple',
            model: 'iPhone 15 Pro',
            city: 'Lisbon',
            country: 'Portugal',
          },
          thumbnail_base64: thumb,
          thumbnail_mime_type: 'image/jpeg',
        },
        {
          id: 'asset-trashed',
          originalFileName: 'OLD.JPG',
          isTrashed: true,
          updatedAt: '2026-06-16T00:00:00.000Z',
        },
      ],
      cursor: { updated_after: '2026-06-16T00:00:00.000Z' },
      done: true,
    });

    const validation = validateNormalizedBatch(batch, {
      limits: DEFAULT_LIMITS,
      mode: 'push',
    });
    expect(validation.ok).toBe(true);
    expect(batch.folders?.length).toBe(1);
    expect(batch.items.length).toBe(2);

    const live = batch.items[0]!;
    expect(live.external_id).toBe('immich:asset-live');
    expect(live.media_kind).toBe('image');
    expect(live.defer_media_extract).toBe(true);
    expect(live.attachment_ref?.inline_bytes_base64).toBe(thumb);
    expect(live.folder_external_ids).toEqual(['album:alb-1']);
    expect(live.body_text).toContain('Origin: Camera original');
    expect(live.body_text).toContain('Camera: Apple iPhone 15 Pro');
    expect(live.body_text).toContain('Albums: Museums');
    expect(live.metadata?.origin_kind).toBe('camera_original');
    expect(live.metadata?.duplicate_id).toBe('dup-7');

    const trashed = batch.items[1]!;
    expect(trashed.status).toBe('deleted');
    expect(trashed.body_text).toBeNull();
    expect(trashed.attachment_ref).toBeUndefined();
  });

  test('push mode connector descriptor and noop sync', async () => {
    const conn = createImmichConnector();
    expect(conn.descriptor.sourceId).toBe(IMMICH_SOURCE_DESCRIPTOR.sourceId);
    const res = await conn.sync({
      accountId: 'acct_1',
      sourceId: 'immich',
      partId: 'photos',
      limits: DEFAULT_LIMITS,
      signal: new AbortController().signal,
      nowMs: () => Date.now(),
      isKnownExternalId: async () => false,
      http: async () => {
        throw new Error('should not call http in push mode');
      },
      getCursor: async () => ({}),
      emit: async () => ({ accepted: 0 }),
    });
    expect(res.outcome).toBe('ok');
    expect(res.items_emitted).toBe(0);
  });
});
