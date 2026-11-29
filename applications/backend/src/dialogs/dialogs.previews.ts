import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, or, sql } from 'drizzle-orm';

import { DatabaseService } from '../database/database.service.js';
import { ErrorService } from '../error/error.service.js';
import { LoggerService } from '../logger/logger.service.js';
import { InjectStorage } from '../storage/storage.module.js';
import type { FeatureStorage } from '../storage/storage.types.js';
import { dialogAttachmentRefs } from './dialogs.files.schema.js';
import {
  FILE_BLOCK_BYTES,
  FILE_UUID,
  type FileManifest,
  manifestValue,
  record,
  type RecordingPresentation,
  type StoredAttachment,
} from './dialogs.parts.js';
import type { AttachmentMediaDto } from './dialogs.preview.dto.js';
import { dialogPreviews } from './dialogs.previews.schema.js';
import { recordedMedia } from './dialogs.recorded.js';
import { videoCandidate, VideoDecodeError, videoPoster } from './dialogs.video.js';

type Resource = { id: string; size: number };

export interface PreviewDescriptor {
  version: 1 | 2;
  file_id: string;
  manifest_id: string;
  kind: 'image' | 'pdf' | 'video' | 'audio';
  presentation?: RecordingPresentation;
  waveform?: number[];
  playback?: {
    file_id: string;
    manifest_id: string;
    size: number;
    type: 'audio/mpeg' | 'video/mp4';
  };
  duration?: number;
  playable?: boolean;
  width?: number;
  height?: number;
  thumbnail?: Resource;
  display?: Resource;
}

const positive = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= max;

export function previewDescriptor(
  body: Buffer,
  item: Pick<StoredAttachment, 'file_id' | 'manifest_id'>,
): PreviewDescriptor {
  if (body.length > 4096) {
    throw new Error('Invalid descriptor');
  }

  const v: unknown = JSON.parse(body.toString('utf8'));

  if (record(v) && v.version === 2) {
    const voice = v.presentation === 'voice';

    if (
      v.file_id !== item.file_id ||
      v.manifest_id !== item.manifest_id ||
      (!voice && v.presentation !== 'video_note') ||
      ('presentation' in item && item.presentation !== v.presentation) ||
      v.kind !== (voice ? 'audio' : 'video') ||
      typeof v.duration !== 'number' ||
      !Number.isFinite(v.duration) ||
      v.duration < (voice ? 0.5 : 1) ||
      v.duration > (voice ? 600 : 60) ||
      v.playable !== true ||
      !record(v.playback) ||
      typeof v.playback.file_id !== 'string' ||
      !FILE_UUID.test(v.playback.file_id) ||
      typeof v.playback.manifest_id !== 'string' ||
      !FILE_UUID.test(v.playback.manifest_id) ||
      !positive(v.playback.size, voice ? 8388608 : 16777216) ||
      v.playback.type !== (voice ? 'audio/mpeg' : 'video/mp4')
    ) {
      throw new Error('Invalid recorded descriptor');
    }

    const base: PreviewDescriptor = {
      version: 2,
      file_id: item.file_id,
      manifest_id: item.manifest_id,
      kind: voice ? 'audio' : 'video',
      presentation: voice ? 'voice' : 'video_note',
      duration: v.duration,
      playable: true,
      playback: {
        file_id: v.playback.file_id,
        manifest_id: v.playback.manifest_id,
        size: v.playback.size,
        type: voice ? 'audio/mpeg' : 'video/mp4',
      },
    };

    if (voice) {
      if (
        !Array.isArray(v.waveform) ||
        v.waveform.length !== 64 ||
        !v.waveform.every(
          (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 255,
        ) ||
        v.thumbnail !== undefined ||
        v.width !== undefined ||
        v.height !== undefined ||
        v.display !== undefined
      ) {
        throw new Error('Invalid waveform');
      }

      return { ...base, waveform: v.waveform };
    }

    if (
      !positive(v.width, 480) ||
      v.width !== v.height ||
      !record(v.thumbnail) ||
      typeof v.thumbnail.id !== 'string' ||
      !FILE_UUID.test(v.thumbnail.id) ||
      !positive(v.thumbnail.size, 4194304) ||
      v.waveform !== undefined ||
      v.display !== undefined
    ) {
      throw new Error('Invalid recorded poster');
    }

    return {
      ...base,
      width: v.width,
      height: v.width,
      thumbnail: { id: v.thumbnail.id, size: v.thumbnail.size },
    };
  }

  if (
    !record(v) ||
    v.version !== 1 ||
    v.file_id !== item.file_id ||
    v.manifest_id !== item.manifest_id ||
    !['image', 'pdf', 'video'].includes(String(v.kind))
  ) {
    throw new Error('Invalid descriptor');
  }

  const base = { version: 1, file_id: item.file_id, manifest_id: item.manifest_id } as const;

  if (v.kind === 'video') {
    if (
      !positive(v.width, 480) ||
      !positive(v.height, 480) ||
      typeof v.duration !== 'number' ||
      !Number.isFinite(v.duration) ||
      v.duration <= 0 ||
      v.duration > 86400 ||
      typeof v.playable !== 'boolean' ||
      !record(v.thumbnail) ||
      typeof v.thumbnail.id !== 'string' ||
      !FILE_UUID.test(v.thumbnail.id) ||
      !positive(v.thumbnail.size, 4194304) ||
      v.display !== undefined
    ) {
      throw new Error('Invalid video descriptor');
    }

    return {
      ...base,
      kind: 'video',
      width: v.width,
      height: v.height,
      duration: v.duration,
      playable: v.playable,
      thumbnail: { id: v.thumbnail.id, size: v.thumbnail.size },
    };
  }

  if (v.kind === 'image') {
    if (!positive(v.width, 2560) || !positive(v.height, 2560)) {
      throw new Error('Invalid dimensions');
    }

    const resource = (value: unknown): Resource => {
      if (
        !record(value) ||
        typeof value.id !== 'string' ||
        !FILE_UUID.test(value.id) ||
        !positive(value.size, 4_194_304)
      ) {
        throw new Error('Invalid resource');
      }

      return { id: value.id, size: value.size };
    };
    const thumbnail = resource(v.thumbnail);
    const display = resource(v.display);

    if (thumbnail.id === display.id) {
      throw new Error('Duplicate resource');
    }

    return { ...base, kind: 'image', width: v.width, height: v.height, thumbnail, display };
  }

  if (Object.keys(v).sort().join() !== 'file_id,kind,manifest_id,version') {
    throw new Error('Invalid PDF descriptor');
  }

  return { ...base, kind: 'pdf' };
}

@Injectable()
export class DialogsPreviews implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private reads = 0;
  private readonly lifetime = new AbortController();

  constructor(
    private readonly database: DatabaseService,
    @InjectStorage('dialogs') private readonly storage: FeatureStorage,
    private readonly config: ConfigService,
    private readonly error: ErrorService,
    private readonly logger: LoggerService,
  ) {}

  private enabled(): void {
    if (this.config.get('STORAGE_ENABLED') !== 'true') {
      throw this.error.serviceUnavailable();
    }
  }

  onModuleInit(): void {
    if (this.config.get('STORAGE_ENABLED') === 'true') {
      this.timer = setInterval(() => {
        void this.tick();
      }, 1000);
      this.timer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }

    this.lifetime.abort();
  }

  async describe(item: StoredAttachment): Promise<AttachmentMediaDto> {
    this.enabled();
    await this.database.db
      .insert(dialogPreviews)
      .values({ fileId: item.file_id, manifestId: item.manifest_id })
      .onConflictDoNothing();
    const [row] = await this.database.db
      .select()
      .from(dialogPreviews)
      .where(eq(dialogPreviews.fileId, item.file_id));

    if (!row || row.manifestId !== item.manifest_id) {
      throw this.error.internal();
    }

    if (row.state !== 'ready') {
      let kind: AttachmentMediaDto['kind'] = 'file';

      if (item.presentation) {
        kind = item.presentation === 'voice' ? 'audio' : 'video';
      }

      return {
        kind,
        state: row.state === 'failed' || row.state === 'unsupported' ? row.state : 'processing',
      };
    }

    const descriptor = await this.readDescriptor(row.descriptorId!, item);
    const {
      version: descriptorVersion,
      kind: descriptorKind2,
      duration: descriptorDuration,
      waveform: descriptorWaveform,
      width: descriptorWidth1,
      height: descriptorHeight1,
      thumbnail: descriptorThumbnail1,
      playback: descriptorPlayback,
    } = descriptor;

    if (descriptorVersion === 2) {
      return {
        kind: descriptorKind2 === 'audio' ? 'audio' : 'video',
        state: 'ready',
        duration: descriptorDuration,
        playable: true,
        waveform: descriptorWaveform,
        width: descriptorWidth1,
        height: descriptorHeight1,
        thumbnail_size: descriptorThumbnail1?.size,
        playback_size: descriptorPlayback!.size,
        playback_type: descriptorPlayback!.type,
      };
    }

    const {
      kind: descriptorKind,
      width: descriptorWidth,
      height: descriptorHeight,
      thumbnail: descriptorThumbnail,
      display: descriptorDisplay,
    } = descriptor;

    if (descriptorKind === 'video') {
      const { duration, playable } = descriptor;

      return {
        kind: 'video',
        state: 'ready',
        duration,
        playable,
        width: descriptorWidth,
        height: descriptorHeight,
        thumbnail_size: descriptorThumbnail!.size,
      };
    }

    return descriptorKind === 'pdf'
      ? { kind: 'pdf', state: 'ready' }
      : {
          kind: 'image',
          state: 'ready',
          width: descriptorWidth,
          height: descriptorHeight,
          thumbnail_size: descriptorThumbnail!.size,
          display_size: descriptorDisplay!.size,
        };
  }

  private async readDescriptor(
    id: string,
    item: Pick<StoredAttachment, 'file_id' | 'manifest_id'>,
  ): Promise<PreviewDescriptor> {
    const body = await this.storage.get(id);
    const { fill: bodyFill } = body;

    try {
      return previewDescriptor(body, item);
    } catch {
      throw this.error.internal();
    } finally {
      bodyFill.bind(body)(0);
    }
  }

  async playback(
    item: StoredAttachment,
  ): Promise<{ item: StoredAttachment; type: 'audio/mpeg' | 'video/mp4' }> {
    this.enabled();
    const [row] = await this.database.db
      .select()
      .from(dialogPreviews)
      .where(eq(dialogPreviews.fileId, item.file_id));

    if (!row || inArrayState(row.state)) {
      throw this.error.create({
        status: 409,
        code: 'DIALOGS_MEDIA_PROCESSING',
        message: 'Запись ещё подготавливается.',
      });
    }

    if (row.state === 'failed') {
      throw this.error.create({
        status: 409,
        code: 'DIALOGS_MEDIA_FAILED',
        message: 'Не удалось подготовить запись.',
      });
    }

    if (row.state !== 'ready' || !row.descriptorId || row.manifestId !== item.manifest_id) {
      throw this.error.notFound();
    }

    const { playback, presentation } = await this.readDescriptor(row.descriptorId, item);

    if (!playback || !presentation || item.presentation !== presentation) {
      throw this.error.notFound();
    }

    return {
      item: {
        id: item.id,
        file_id: playback.file_id,
        manifest_id: playback.manifest_id,
        name: presentation === 'voice' ? 'voice.mp3' : 'video-note.mp4',
        size: playback.size,
      },
      type: playback.type,
    };
  }

  admit(): () => void {
    this.enabled();

    if (this.reads >= 4) {
      throw this.error.serviceUnavailable();
    }

    this.reads++;
    let released = false;

    return () => {
      if (!released) {
        released = true;
        this.reads--;
      }
    };
  }

  async resource(item: StoredAttachment, variant: 'thumbnail' | 'display'): Promise<Buffer> {
    this.enabled();
    const [row] = await this.database.db
      .select()
      .from(dialogPreviews)
      .where(eq(dialogPreviews.fileId, item.file_id));

    if (!row || inArrayState(row.state)) {
      throw this.error.create({
        status: 409,
        code: 'DIALOGS_PREVIEW_NOT_READY',
        message: 'Превью пока не готово.',
      });
    }

    if (row.state !== 'ready' || !row.descriptorId) {
      throw this.error.notFound();
    }

    if (row.manifestId !== item.manifest_id) {
      throw this.error.internal();
    }

    const descriptor = await this.readDescriptor(row.descriptorId, item);
    const { kind: descriptorKind1, [variant]: descriptorVariant } = descriptor;

    if (descriptorKind1 !== 'image' && !(descriptorKind1 === 'video' && variant === 'thumbnail')) {
      throw this.error.notFound();
    }

    const resource = descriptorVariant!;
    const body = await this.storage.get(resource.id);
    const { length: bodyLength, fill: bodyFill1 } = body;

    if (bodyLength !== resource.size) {
      bodyFill1.bind(body)(0);

      throw this.error.internal();
    }

    return body;
  }

  async tick(): Promise<void> {
    if (this.busy || this.lifetime.signal.aborted) {
      return;
    }

    this.busy = true;

    try {
      await this.database.db.execute(
        sql`update ${dialogPreviews} set processor_version=2,state='pending',attempts=0,available_at=clock_timestamp() where processor_version<2 and state='unsupported' and file_id in (select file_id from ${dialogPreviews} where processor_version<2 and state='unsupported' limit 25)`,
      );
      await this.database.db.execute(
        sql`insert into ${dialogPreviews} (file_id,manifest_id) select distinct r.file_id,r.manifest_id from ${dialogAttachmentRefs} r where not exists (select 1 from ${dialogPreviews} p where p.file_id=r.file_id) limit 25 on conflict do nothing`,
      );
      const job = await this.database.db.transaction(async (tx) => {
        // Expired final attempts must become terminal rather than blocking the queue.
        await tx
          .update(dialogPreviews)
          .set({ state: 'failed', leaseToken: null, leaseUntil: null })
          .where(
            and(
              eq(dialogPreviews.state, 'processing'),
              eq(dialogPreviews.attempts, 3),
              sql`${dialogPreviews.leaseUntil} <= clock_timestamp()`,
            ),
          );
        const [row] = await tx
          .select()
          .from(dialogPreviews)
          .where(
            and(
              sql`${dialogPreviews.attempts} < 3`,
              or(
                and(
                  eq(dialogPreviews.state, 'pending'),
                  sql`${dialogPreviews.availableAt} <= clock_timestamp()`,
                ),
                and(
                  eq(dialogPreviews.state, 'processing'),
                  sql`${dialogPreviews.leaseUntil} <= clock_timestamp()`,
                ),
              ),
            ),
          )
          .limit(1)
          .for('update', { skipLocked: true });

        if (!row) {
          return;
        }

        const [claimed] = await tx
          .update(dialogPreviews)
          .set({
            state: 'processing',
            processorVersion: 3,
            attempts: row.attempts + 1,
            leaseToken: randomUUID(),
            leaseUntil: sql`clock_timestamp() + interval '120 seconds'`,
          })
          .where(eq(dialogPreviews.fileId, row.fileId))
          .returning();

        return claimed;
      });

      if (job) {
        await this.process(job);
      }
    } catch {
      if (!this.lifetime.signal.aborted) {
        this.logger.warn('Dialog preview processing deferred');
      }
    } finally {
      this.busy = false;
    }
  }

  private owner(job: typeof dialogPreviews.$inferSelect): ReturnType<typeof and> {
    return and(
      eq(dialogPreviews.fileId, job.fileId),
      eq(dialogPreviews.leaseToken, job.leaseToken!),
      eq(dialogPreviews.state, 'processing'),
      sql`${dialogPreviews.leaseUntil} > clock_timestamp()`,
    );
  }

  private async process(job: typeof dialogPreviews.$inferSelect): Promise<void> {
    let original: Buffer | undefined;

    try {
      const manifestBody = await this.storage.get(job.manifestId);
      const {
        length: manifestBodyLength,
        toString: manifestBodyToString,
        fill: manifestBodyFill,
      } = manifestBody;
      let item: StoredAttachment;
      let manifest;

      try {
        if (manifestBodyLength > 65_536) {
          throw new Error('Invalid manifest');
        }

        const raw: unknown = JSON.parse(manifestBodyToString.bind(manifestBody)('utf8'));

        if (
          !record(raw) ||
          typeof raw.size !== 'number' ||
          raw.size < 0 ||
          raw.size > 100_000_000
        ) {
          throw new Error('Invalid manifest');
        }

        item = {
          id: job.fileId,
          name: 'file',
          file_id: job.fileId,
          manifest_id: job.manifestId,
          size: raw.size,
        };
        manifest = manifestValue(manifestBody, item);
      } finally {
        manifestBodyFill.bind(manifestBody)(0);
      }

      const first = manifest.blocks[0]
        ? await this.storage.get(manifest.blocks[0].id)
        : Buffer.alloc(0);

      if (first.length !== (manifest.blocks[0]?.size ?? 0)) {
        first.fill(0);

        throw new Error('Invalid block');
      }

      let descriptor: PreviewDescriptor;
      const resources: { id: string; body: Buffer }[] = [];

      if (manifest.presentation) {
        item.presentation = manifest.presentation;
        original = Buffer.alloc(item.size);
        first.copy(original);
        first.fill(0);
        let offset = manifest.blocks[0]?.size ?? 0;

        for (const block of manifest.blocks.slice(1)) {
          const bytes = await this.storage.get(block.id);
          const { length, copy, fill } = bytes;

          try {
            this.lifetime.signal.throwIfAborted();

            if (length !== block.size) {
              throw new Error('Invalid block');
            }

            copy.bind(bytes)(original, offset);
            offset += length;
          } finally {
            fill.bind(bytes)(0);
          }
        }

        const result = await recordedMedia(
          original,
          manifest.presentation,
          String(this.config.get('FFPROBE_PATH') ?? 'ffprobe'),
          String(this.config.get('FFMPEG_PATH') ?? 'ffmpeg'),
          this.lifetime.signal,
        );
        const { playback, type, kind, duration, waveform, width, height, thumbnail } = result;
        const file_id = randomUUID();
        const manifest_id = randomUUID();
        const blocks: FileManifest['blocks'] = [];

        try {
          for (let position = 0; position < playback.length; position += FILE_BLOCK_BYTES) {
            const body = Buffer.from(playback.subarray(position, position + FILE_BLOCK_BYTES));
            const id = randomUUID();

            blocks.push({ id, size: body.length });
            resources.push({ id, body });
          }

          const derived: FileManifest = {
            version: 1,
            file_id,
            size: playback.length,
            block_size: FILE_BLOCK_BYTES,
            blocks,
          };

          resources.push({ id: manifest_id, body: Buffer.from(JSON.stringify(derived)) });
          let poster: Resource | undefined;

          if (thumbnail) {
            const id = randomUUID();

            poster = { id, size: thumbnail.length };
            resources.push({ id, body: thumbnail });
          }

          descriptor = {
            version: 2,
            file_id: job.fileId,
            manifest_id: job.manifestId,
            kind,
            presentation: manifest.presentation,
            duration,
            playable: true,
            ...(waveform ? { waveform } : {}),
            ...(poster ? { thumbnail: poster, width, height } : {}),
            playback: { file_id, manifest_id, size: playback.length, type },
          };
        } finally {
          playback.fill(0);
        }
      } else if (first.toString('latin1', 0, 1024).includes('%PDF-')) {
        first.fill(0);
        descriptor = { version: 1, file_id: job.fileId, manifest_id: job.manifestId, kind: 'pdf' };
      } else {
        // Only allocate the original for supported image signatures.
        const { imageCandidate } = await import('./dialogs.image-worker.js');

        const isVideo = !imageCandidate(first) && videoCandidate(first);

        if (!imageCandidate(first) && !isVideo) {
          first.fill(0);
          await this.database.db
            .update(dialogPreviews)
            .set({ state: 'unsupported', leaseToken: null, leaseUntil: null })
            .where(this.owner(job));

          return;
        }

        original = Buffer.alloc(item.size);
        first.copy(original);
        first.fill(0);
        let offset = manifest.blocks[0].size;

        for (const block of manifest.blocks.slice(1)) {
          this.lifetime.signal.throwIfAborted();
          const body = await this.storage.get(block.id);
          const { length: bodyLength1, copy: bodyCopy, fill: bodyFill2 } = body;

          try {
            if (bodyLength1 !== block.size) {
              throw new Error('Invalid block');
            }

            bodyCopy.bind(body)(original, offset);
            offset += bodyLength1;
          } finally {
            bodyFill2.bind(body)(0);
          }
        }

        if (isVideo) {
          try {
            const result = await videoPoster(
              original,
              String(this.config.get('FFPROBE_PATH') ?? 'ffprobe'),
              String(this.config.get('FFMPEG_PATH') ?? 'ffmpeg'),
              this.lifetime.signal,
            );
            const { width, height, duration, playable, thumbnail } = result;
            const id = randomUUID();

            resources.push({ id, body: thumbnail });
            descriptor = {
              version: 1,
              file_id: job.fileId,
              manifest_id: job.manifestId,
              kind: 'video',
              width,
              height,
              duration,
              playable,
              thumbnail: { id, size: thumbnail.length },
            };
          } catch (cause) {
            this.lifetime.signal.throwIfAborted();

            if (!(cause instanceof VideoDecodeError)) {
              throw cause;
            }

            await this.database.db
              .update(dialogPreviews)
              .set({ state: 'failed', leaseToken: null, leaseUntil: null })
              .where(this.owner(job));

            return;
          }
        } else {
          const result = await this.decode(original);

          this.lifetime.signal.throwIfAborted();

          if (!result) {
            await this.database.db
              .update(dialogPreviews)
              .set({ state: 'failed', leaseToken: null, leaseUntil: null })
              .where(this.owner(job));

            return;
          }

          const {
            thumbnail: resultThumbnail,
            display: resultDisplay,
            width: resultWidth,
            height: resultHeight,
          } = result;

          const thumbnail = { id: randomUUID(), body: Buffer.from(resultThumbnail, 'base64') };
          const display = { id: randomUUID(), body: Buffer.from(resultDisplay, 'base64') };

          resources.push(thumbnail, display);
          descriptor = {
            version: 1,
            file_id: job.fileId,
            manifest_id: job.manifestId,
            kind: 'image',
            width: resultWidth,
            height: resultHeight,
            thumbnail: { id: thumbnail.id, size: thumbnail.body.length },
            display: { id: display.id, size: display.body.length },
          };
        }
      }

      const descriptorId = randomUUID();
      const descriptorBody = Buffer.from(JSON.stringify(descriptor));

      previewDescriptor(descriptorBody, item);
      resources.push({ id: descriptorId, body: descriptorBody });

      try {
        for (const resource of resources) {
          this.lifetime.signal.throwIfAborted();
          await this.storage.put(resource);
        }

        this.lifetime.signal.throwIfAborted();
        await this.database.db.transaction(async (tx) => {
          const [owned] = await tx
            .select()
            .from(dialogPreviews)
            .where(this.owner(job))
            .for('update');

          if (!owned) {
            return;
          }

          for (const resource of resources) {
            await this.storage.confirm(tx, resource.id);
          }

          const published = await tx
            .update(dialogPreviews)
            .set({ state: 'ready', descriptorId, leaseToken: null, leaseUntil: null })
            .where(this.owner(job))
            .returning({ fileId: dialogPreviews.fileId });
          const { length: publishedLength } = published;

          if (!publishedLength) {
            throw this.error.serviceUnavailable();
          }
        });
      } finally {
        for (const resource of resources) {
          resource.body.fill(0);
        }
      }
    } catch (cause) {
      if (this.lifetime.signal.aborted) {
        return;
      }

      await this.database.db
        .update(dialogPreviews)
        .set({
          state: cause instanceof VideoDecodeError || job.attempts >= 3 ? 'failed' : 'pending',
          availableAt: sql`clock_timestamp() + interval '30 seconds'`,
          leaseToken: null,
          leaseUntil: null,
        })
        .where(this.owner(job));
    } finally {
      original?.fill(0);
    }
  }

  private decode(
    body: Buffer,
  ): Promise<{ width: number; height: number; thumbnail: string; display: string } | null> {
    return new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        [
          '--max-old-space-size=128',
          fileURLToPath(new URL('./dialogs.image-worker.js', import.meta.url)),
        ],
        {
          timeout: 15_000,
          killSignal: 'SIGKILL',
          maxBuffer: 12_000_000,
          env: {},
          signal: this.lifetime.signal,
        },
        (error, stdout) => {
          if (error) {
            resolve(null);

            return;
          }

          try {
            const value = JSON.parse(stdout);

            resolve(value.kind === 'image' ? value : null);
          } catch {
            resolve(null);
          }
        },
      );

      child.stdin?.on('error', () => {});
      child.stdin?.end(body);
    });
  }
}

function inArrayState(state: string): boolean {
  return ['pending', 'processing'].includes(state);
}
