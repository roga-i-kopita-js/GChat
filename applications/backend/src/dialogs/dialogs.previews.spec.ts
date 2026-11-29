import { randomUUID } from 'node:crypto';

import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';

import type { DatabaseService } from '../database/database.service.js';
import { ErrorService } from '../error/error.service.js';
import type { LoggerService } from '../logger/logger.service.js';
import type { FeatureStorage } from '../storage/storage.types.js';
import type { DialogsFiles } from './dialogs.files.js';
import { renderImage } from './dialogs.image-worker.js';
import type { UploadRequest } from './dialogs.multipart.js';
import { DialogsPreviews, type PreviewDescriptor, previewDescriptor } from './dialogs.previews.js';
import type { DialogsService } from './dialogs.service.js';
import { DialogsAttachmentController } from './dialogs-attachment.controller.js';

const item = {
  id: randomUUID(),
  file_id: randomUUID(),
  manifest_id: randomUUID(),
  name: 'photo.jpg',
  size: 42,
};
const descriptor = (): Required<
  Omit<PreviewDescriptor, 'duration' | 'playable' | 'playback' | 'waveform' | 'presentation'>
> => ({
  version: 1,
  file_id: item.file_id,
  manifest_id: item.manifest_id,
  kind: 'image',
  width: 480,
  height: 320,
  thumbnail: { id: randomUUID(), size: 10 },
  display: { id: randomUUID(), size: 20 },
});

describe('encrypted preview descriptor', () => {
  it('binds resources to original file and manifest and enforces output bounds', () => {
    const value = descriptor();

    expect(previewDescriptor(Buffer.from(JSON.stringify(value)), item)).toEqual(value);

    for (const change of [
      { file_id: randomUUID() },
      { manifest_id: randomUUID() },
      { width: 2561 },
      { thumbnail: { id: randomUUID(), size: 4_194_305 } },
      { display: value.thumbnail },
    ]) {
      expect(() =>
        previewDescriptor(Buffer.from(JSON.stringify({ ...value, ...change })), item),
      ).toThrow();
    }

    expect(() => previewDescriptor(Buffer.alloc(4097), item)).toThrow();
  });
});

describe('video descriptors', () => {
  it('validates duration, dimensions, playback and original binding', () => {
    const value = {
      version: 1,
      file_id: item.file_id,
      manifest_id: item.manifest_id,
      kind: 'video',
      width: 480,
      height: 270,
      duration: 12.5,
      playable: true,
      thumbnail: { id: randomUUID(), size: 100 },
    };

    expect(previewDescriptor(Buffer.from(JSON.stringify(value)), item)).toEqual(value);

    for (const change of [
      { duration: 0 },
      { duration: 86401 },
      { width: 481 },
      { playable: 'yes' },
      { manifest_id: randomUUID() },
      { display: { id: randomUUID(), size: 1 } },
    ]) {
      expect(() =>
        previewDescriptor(Buffer.from(JSON.stringify({ ...value, ...change })), item),
      ).toThrow();
    }
  });
});

describe('image processing', () => {
  it('generates bounded WebP with normalized orientation and no EXIF', async () => {
    const original = await sharp({
      create: { width: 800, height: 400, channels: 3, background: 'red' },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const result = await renderImage(original);
    const { kind: resultKind } = result;

    expect(resultKind).toBe('image');

    if (resultKind !== 'image') {
      throw new Error('Missing image');
    }

    const { thumbnail: resultThumbnail, display: resultDisplay } = result;
    const thumb = await sharp(Buffer.from(resultThumbnail, 'base64')).metadata();
    const full = await sharp(Buffer.from(resultDisplay, 'base64')).metadata();
    const { exif: fullExif, orientation: fullOrientation } = full;

    expect(thumb).toMatchObject({ format: 'webp', width: 240, height: 480 });
    expect(full).toMatchObject({ format: 'webp', width: 400, height: 800 });
    expect(fullExif).toBeUndefined();
    expect(fullOrientation).toBeUndefined();
  });
  it('preserves alpha and accepts AVIF/WebP by content', async () => {
    for (const format of ['png', 'webp', 'avif'] as const) {
      const original = await sharp({
        create: {
          width: 20,
          height: 10,
          channels: 4,
          background: { r: 255, g: 0, b: 0, alpha: 0.5 },
        },
      })
        .toFormat(format)
        .toBuffer();
      const result = await renderImage(original);
      const { kind: resultKind1 } = result;

      expect(resultKind1).toBe('image');

      if (resultKind1 !== 'image') {
        throw new Error('Missing image');
      }

      const { display: resultDisplay1 } = result;

      expect(await sharp(Buffer.from(resultDisplay1, 'base64')).metadata()).toMatchObject({
        hasAlpha: true,
        width: 20,
        height: 10,
      });
    }
  });
  it('does not decode SVG or unknown content and rejects truncated PNG', async () => {
    expect(await renderImage(Buffer.from('<svg><script>alert(1)</script></svg>'))).toEqual({
      kind: 'file',
    });
    await expect(renderImage(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).rejects.toThrow();
  });
  it('rejects pixel bombs before generating outputs', async () => {
    const body = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } })
      .png()
      .toBuffer();
    const { writeUInt32BE: bodyWriteUInt32BE } = body;

    bodyWriteUInt32BE.bind(body)(40_000_001, 16);
    await expect(renderImage(body)).rejects.toThrow();
  });
});

describe('preview access and publication', () => {
  it('does not queue metadata for a denied message and rechecks access after IO', async () => {
    const authorize = jest.fn<DialogsService['attachment']>();
    const describe = jest
      .fn<DialogsPreviews['describe']>()
      .mockResolvedValue({ kind: 'pdf', state: 'ready' });
    const controller = new DialogsAttachmentController(
      { attachment: authorize } as unknown as DialogsService,
      {} as DialogsFiles,
      { describe } as unknown as DialogsPreviews,
    );
    const request = { user: {} } as UploadRequest;

    authorize.mockRejectedValueOnce(new Error('denied'));
    await expect(
      controller.media(request, randomUUID(), randomUUID(), randomUUID()),
    ).rejects.toThrow('denied');
    expect(describe).not.toHaveBeenCalled();
    authorize.mockResolvedValueOnce(item).mockRejectedValueOnce(new Error('revoked'));
    await expect(
      controller.media(request, randomUUID(), randomUUID(), randomUUID()),
    ).rejects.toThrow('revoked');
    expect(describe).toHaveBeenCalledTimes(1);
  });
  it('does not expose a descriptor attached to a different manifest', async () => {
    const get = jest
      .fn<FeatureStorage['get']>()
      .mockResolvedValue(
        Buffer.from(JSON.stringify({ ...descriptor(), manifest_id: randomUUID() })),
      );
    const where = jest
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValue([
        { state: 'ready', descriptorId: randomUUID(), manifestId: item.manifest_id },
      ]);
    const db = { select: () => ({ from: () => ({ where }) }) };
    const service = new DialogsPreviews(
      { db } as unknown as DatabaseService,
      { get } as unknown as FeatureStorage,
      new ConfigService({ STORAGE_ENABLED: 'true' }),
      new ErrorService(),
      {} as LoggerService,
    );

    await expect(service.resource(item, 'thumbnail')).rejects.toMatchObject({ status: 500 });
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('preview job publication and fencing', () => {
  function fixture(
    owned = true,
    attempt = 1,
  ): {
    service: DialogsPreviews;
    run(): Promise<void>;
    updates: Record<string, unknown>[];
    put: ReturnType<typeof jest.fn<FeatureStorage['put']>>;
    confirm: ReturnType<typeof jest.fn<FeatureStorage['confirm']>>;
  } {
    const job = {
      fileId: item.file_id,
      manifestId: item.manifest_id,
      state: 'processing',
      attempts: attempt,
      availableAt: new Date(),
      leaseUntil: new Date(Date.now() + 120_000),
      leaseToken: randomUUID(),
      descriptorId: null,
    };
    const block = randomUUID();
    const original = Buffer.from('%PDF-1.7\nfixture');
    const manifest = Buffer.from(
      JSON.stringify({
        version: 1,
        file_id: item.file_id,
        size: original.length,
        block_size: 4_194_304,
        blocks: [{ id: block, size: original.length }],
      }),
    );
    const updates: Record<string, unknown>[] = [];
    const tx = {
      select: () => ({
        from: () => ({ where: () => ({ for: async () => (owned ? [job] : []) }) }),
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => {
          updates.push(values);

          return {
            where: () =>
              Object.assign(Promise.resolve([]), {
                returning: async () => (owned ? [{ fileId: job.fileId }] : []),
              }),
          };
        },
      }),
    };
    const db = {
      ...tx,
      transaction: async (task: (transaction: typeof tx) => Promise<void>) => task(tx),
    };
    const put = jest.fn<FeatureStorage['put']>().mockResolvedValue({ id: randomUUID(), size: 1 });
    const confirm = jest
      .fn<FeatureStorage['confirm']>()
      .mockResolvedValue({ id: randomUUID(), size: 1 });
    const get = jest.fn<FeatureStorage['get']>().mockImplementation(async (id) => {
      if (id === item.manifest_id) {
        return Buffer.from(manifest);
      }

      if (id === block) {
        return Buffer.from(original);
      }

      throw new Error('Unexpected storage read');
    });
    const service = new DialogsPreviews(
      { db } as unknown as DatabaseService,
      { get, put, confirm } as unknown as FeatureStorage,
      new ConfigService({ STORAGE_ENABLED: 'true' }),
      new ErrorService(),
      {} as LoggerService,
    );

    return {
      service,
      updates,
      put,
      confirm,
      run: () => Reflect.get(service, 'process').call(service, job),
    };
  }

  it('confirms a PDF descriptor only while it owns the lease', async () => {
    const { run, updates, put, confirm } = fixture();

    await run();
    expect(put).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(updates).toEqual([
      expect.objectContaining({
        state: 'ready',
        descriptorId: expect.any(String),
        leaseToken: null,
      }),
    ]);
  });
  it('keeps a late result staged when another worker owns the lease', async () => {
    const { run, updates, put, confirm } = fixture(false);

    await run();
    expect(put).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });
  it.each([1, 3])('does not publish when confirmation fails on attempt %s', async (attempt) => {
    const { run, updates, confirm } = fixture(true, attempt);

    confirm.mockRejectedValueOnce(new Error('Storage unavailable'));
    await run();
    expect(updates).toEqual([
      expect.objectContaining({ state: attempt === 3 ? 'failed' : 'pending', leaseToken: null }),
    ]);
  });
  it('holds at most four response slots and releases each slot once', () => {
    const { service } = fixture();
    const slots = Array.from({ length: 4 }, () => service.admit());

    expect(() => service.admit()).toThrow();
    slots[0]();
    slots[0]();
    const fifth = service.admit();

    expect(() => service.admit()).toThrow();
    fifth();

    for (const release of slots) {
      release();
    }
  });
});
