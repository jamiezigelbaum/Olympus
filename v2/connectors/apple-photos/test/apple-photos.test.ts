import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { validateNormalizedBatch } from '@olympus/memory-core/connectors/ingest';
import {
  APPLE_PHOTOS_SOURCE_DESCRIPTOR,
  buildApplePhotosBatch,
  classifyApplePhotoOrigin,
  createApplePhotosConnector,
} from '../src/index.ts';
import { describe, expect, test } from '../../../testkit.ts';

describe('@olympus/connector-apple-photos', () => {
  test('classifies screenshots, camera originals, and saved images', () => {
    expect(
      classifyApplePhotoOrigin({ id: '1', is_screenshot: true, filename: 'IMG_001.PNG' }),
    ).toBe('screenshot');
    expect(
      classifyApplePhotoOrigin({
        id: '2',
        filename: 'IMG_002.HEIC',
        uti: 'public.heic',
        is_live_photo: true,
      }),
    ).toBe('camera_original');
    expect(
      classifyApplePhotoOrigin({ id: '3', filename: 'download.jpg', uti: 'public.jpeg' }),
    ).toBe('saved_image');
  });

  test('normalizes albums, thumbnails, burst/flags, and tombstones into a valid batch', () => {
    const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const batch = buildApplePhotosBatch({
      synced_at_ms: 1_798_000_000_000,
      albums: [{ id: 'alb-art', title: 'Exhibitions', asset_count: 42 }],
      assets: [
        {
          id: 'UUID-1/L0/001',
          filename: 'IMG_5520.HEIC',
          uti: 'public.heic',
          created_at_ms: 1_780_000_000_000,
          modified_at_ms: 1_780_000_050_000,
          width: 4032,
          height: 3024,
          is_favorite: true,
          is_live_photo: true,
          burst_id: 'burst-99',
          album_ids: ['alb-art'],
          album_names: ['Exhibitions'],
          thumbnail_base64: thumb,
          thumbnail_mime_type: 'image/jpeg',
          thumbnail_size_bytes: 4,
        },
        {
          id: 'UUID-2/L0/001',
          filename: 'GONE.JPG',
          is_deleted: true,
        },
      ],
      cursor: { last_mod_ms: 1_780_000_050_000 },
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
    expect(live.external_id).toBe('apple-photos:UUID-1/L0/001');
    expect(live.defer_media_extract).toBe(true);
    expect(live.attachment_ref?.inline_bytes_base64).toBe(thumb);
    expect(live.body_text).toContain('Origin: Camera original');
    expect(live.body_text).toContain('Albums: Exhibitions');
    expect(live.body_text).toContain('Flags: favorite, live_photo, burst');
    expect(batch.items[1]?.status).toBe('deleted');
    expect(batch.items[1]?.body_text).toBeNull();
  });

  test('push mode connector descriptor and noop sync', async () => {
    const conn = createApplePhotosConnector();
    expect(conn.descriptor.sourceId).toBe(APPLE_PHOTOS_SOURCE_DESCRIPTOR.sourceId);
    const res = await conn.sync({
      accountId: 'acct_photos',
      sourceId: 'apple-photos',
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
