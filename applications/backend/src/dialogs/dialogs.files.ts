import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { create as contentDisposition } from 'content-disposition';
import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
import rangeParser from 'range-parser';

import { DatabaseService, type DatabaseTransaction } from '../database/database.service.js';
import { AppError } from '../error/app.error.js';
import { ErrorService } from '../error/error.service.js';
import { LoggerService } from '../logger/logger.service.js';
import { InjectStorage } from '../storage/storage.module.js';
import type { FeatureStorage } from '../storage/storage.types.js';
import {
  dialogAttachmentRefs,
  dialogUploadObjects,
  dialogUploads,
  type UploadAttempt,
} from './dialogs.files.schema.js';
import {
  FILE_BLOCK_BYTES,
  type FileManifest,
  manifestValue,
  type MessagePart,
  safeFileName,
  type StoredAttachment,
} from './dialogs.parts.js';

export interface IncomingFile {
  originalname: string;
  buffer: Buffer;
}

export interface PreparedUpload {
  attempt: UploadAttempt;
  fileCount: number;
  repeat: boolean;
  attachments: StoredAttachment[];
  objects: string[];
}

@Injectable()
export class DialogsFiles implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;
  private cleaning = false;
  private downloads = 0;

  constructor(
    private readonly database: DatabaseService,
    @InjectStorage('dialogs') private readonly storage: FeatureStorage,
    private readonly config: ConfigService,
    private readonly error: ErrorService,
    private readonly logger: LoggerService,
  ) {}

  enabled(): void {
    if (this.config.get('STORAGE_ENABLED') !== 'true') {
      throw this.error.serviceUnavailable();
    }
  }

  onModuleInit(): void {
    if (this.config.get('STORAGE_ENABLED') === 'true') {
      this.timer = setInterval((): void => {
        void this.cleanup();
      }, 15 * 60_000);
      this.timer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  private conflict(): never {
    throw this.error.create({
      status: 409,
      code: 'DIALOGS_UPLOAD_IN_PROGRESS',
      message: 'Отправка ещё выполняется.',
    });
  }

  async claim(
    tx: DatabaseTransaction,
    senderId: string,
    dialogId: string,
    clientMessageId: string,
    messageId: string | null,
  ): Promise<PreparedUpload> {
    this.enabled();
    // Account snapshots use shared locks; a short, non-waiting admission lock
    // also serializes claims from the same sender across different dialogs.
    const { rows } = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${'gchat.dialog.upload.' + senderId},0)) as acquired`,
    );

    if (rows[0]?.acquired !== true) {
      throw this.error.rateLimited({ retryAfterSeconds: 1 });
    }

    await tx
      .update(dialogUploads)
      .set({ state: sql`case when message_id is null then 'abandoned' else 'committed' end` })
      .where(
        and(
          eq(dialogUploads.senderId, senderId),
          inArray(dialogUploads.state, ['receiving', 'staging']),
          sql`${dialogUploads.leaseUntil} <= clock_timestamp()`,
        ),
      );
    const [active] = await tx
      .select()
      .from(dialogUploads)
      .where(
        and(
          eq(dialogUploads.senderId, senderId),
          inArray(dialogUploads.state, ['receiving', 'staging']),
        ),
      );

    if (active) {
      if (active.dialogId === dialogId && active.clientMessageId === clientMessageId) {
        this.conflict();
      }

      throw this.error.rateLimited({ retryAfterSeconds: 1 });
    }

    const [previous] = await tx
      .select()
      .from(dialogUploads)
      .where(
        and(
          eq(dialogUploads.senderId, senderId),
          eq(dialogUploads.dialogId, dialogId),
          eq(dialogUploads.clientMessageId, clientMessageId),
        ),
      )
      .for('update');

    if (previous && previous.attempt >= 2_147_483_647) {
      throw this.error.serviceUnavailable();
    }

    const values = {
      state: 'receiving',
      attempt: (previous?.attempt ?? 0) + 1,
      leaseUntil: sql`clock_timestamp() + interval '60 seconds'`,
      messageId,
    };
    const [row] = previous
      ? await tx
          .update(dialogUploads)
          .set(values)
          .where(eq(dialogUploads.id, previous.id))
          .returning()
      : await tx
          .insert(dialogUploads)
          .values({ id: randomUUID(), senderId, dialogId, clientMessageId, ...values })
          .returning();

    if (!row) {
      throw this.error.serviceUnavailable();
    }

    return {
      attempt: { id: row.id, attempt: row.attempt },
      fileCount: 0,
      repeat: messageId !== null,
      attachments: [],
      objects: [],
    };
  }

  private ownership(attempt: UploadAttempt): ReturnType<typeof and> {
    return and(
      eq(dialogUploads.id, attempt.id),
      eq(dialogUploads.attempt, attempt.attempt),
      inArray(dialogUploads.state, ['receiving', 'staging']),
      sql`${dialogUploads.leaseUntil} > clock_timestamp()`,
    );
  }

  async heartbeat(attempt: UploadAttempt): Promise<void> {
    const rows = await this.database.db
      .update(dialogUploads)
      .set({ leaseUntil: sql`clock_timestamp() + interval '60 seconds'` })
      .where(this.ownership(attempt))
      .returning({ id: dialogUploads.id });

    const { length: count } = rows;

    if (!count) {
      this.conflict();
    }
  }

  async abandon(attempt: UploadAttempt): Promise<void> {
    await this.database.db
      .update(dialogUploads)
      .set({ state: sql`case when message_id is null then 'abandoned' else 'committed' end` })
      .where(
        and(
          eq(dialogUploads.id, attempt.id),
          eq(dialogUploads.attempt, attempt.attempt),
          inArray(dialogUploads.state, ['receiving', 'staging']),
        ),
      );
  }

  async stage(
    upload: PreparedUpload,
    files: IncomingFile[],
    signal?: AbortSignal,
    parts?: MessagePart[],
  ): Promise<void> {
    upload.fileCount = files.length;

    if (upload.repeat) {
      return;
    }

    const manifests = files.map(
      (file, index): { attachment: StoredAttachment; manifest: FileManifest; body: Buffer } => {
        const part = parts?.find((value) => value.kind === 'attachment' && value.index === index);
        const presentation = part?.kind === 'attachment' ? part.presentation : undefined;

        if (
          presentation &&
          (file.buffer.length === 0 ||
            file.buffer.length > (presentation === 'voice' ? 16777216 : 33554432))
        ) {
          throw this.error.validation();
        }

        const file_id = randomUUID();
        const blocks: FileManifest['blocks'] = [];

        for (let offset = 0; offset < file.buffer.length; offset += FILE_BLOCK_BYTES) {
          blocks.push({
            id: randomUUID(),
            size: Math.min(FILE_BLOCK_BYTES, file.buffer.length - offset),
          });
        }

        return {
          attachment: {
            id: randomUUID(),
            name: safeFileName(file.originalname),
            size: file.buffer.length,
            file_id,
            manifest_id: randomUUID(),
          },
          manifest: {
            version: presentation ? 2 : 1,
            file_id,
            size: file.buffer.length,
            block_size: FILE_BLOCK_BYTES,
            blocks,
            ...(presentation ? { presentation } : {}),
          },
          body: file.buffer,
        };
      },
    );
    const objects = manifests.flatMap(
      ({
        attachment,
        manifest,
      }): { id: string; role: string; uploadId: string; attempt: number }[] => [
        ...manifest.blocks.map(
          ({ id }): { id: string; role: string; uploadId: string; attempt: number } => ({
            id,
            role: 'block',
            uploadId: upload.attempt.id,
            attempt: upload.attempt.attempt,
          }),
        ),
        {
          id: attachment.manifest_id,
          role: 'manifest',
          uploadId: upload.attempt.id,
          attempt: upload.attempt.attempt,
        },
      ],
    );

    await this.database.db.transaction(async (tx): Promise<void> => {
      const [row] = await tx
        .select()
        .from(dialogUploads)
        .where(this.ownership(upload.attempt))
        .for('update');

      if (!row) {
        this.conflict();
      }

      await tx.insert(dialogUploadObjects).values(objects);
      await tx.update(dialogUploads).set({ state: 'staging' }).where(eq(dialogUploads.id, row.id));
    });
    upload.objects = objects.map(({ id }): string => id);
    upload.attachments = manifests.map(({ attachment }): StoredAttachment => attachment);

    for (const { attachment, manifest, body } of manifests) {
      signal?.throwIfAborted();
      let offset = 0;

      for (const block of manifest.blocks) {
        signal?.throwIfAborted();
        await this.heartbeat(upload.attempt);
        await this.storage.put({ id: block.id, body: body.subarray(offset, offset + block.size) });
        offset += block.size;
      }

      await this.heartbeat(upload.attempt);
      signal?.throwIfAborted();
      await this.storage.put({
        id: attachment.manifest_id,
        body: Buffer.from(JSON.stringify(manifest)),
      });
    }
  }

  async confirm(tx: DatabaseTransaction, upload: PreparedUpload, messageId: string): Promise<void> {
    const [row] = await tx
      .select()
      .from(dialogUploads)
      .where(this.ownership(upload.attempt))
      .for('update');

    if (!row || upload.repeat) {
      this.conflict();
    }

    const objects = await tx
      .select()
      .from(dialogUploadObjects)
      .where(
        and(eq(dialogUploadObjects.uploadId, row.id), eq(dialogUploadObjects.attempt, row.attempt)),
      );
    const { some: someObjects, map: mapObjects } = objects;
    const expected = [...upload.objects].sort();

    if (
      someObjects.bind(objects)((object): boolean => object.cleanupRequested) ||
      JSON.stringify(
        mapObjects
          .bind(objects)(({ id }): string => id)
          .sort(),
      ) !== JSON.stringify(expected)
    ) {
      throw this.error.internal();
    }

    for (const id of expected) {
      await this.storage.confirm(tx, id);
    }

    await this.link(tx, messageId, upload.attachments);
    await tx
      .update(dialogUploads)
      .set({ state: 'committed', messageId })
      .where(eq(dialogUploads.id, row.id));
    await tx
      .delete(dialogUploadObjects)
      .where(
        and(eq(dialogUploadObjects.uploadId, row.id), eq(dialogUploadObjects.attempt, row.attempt)),
      );
  }

  async link(
    tx: DatabaseTransaction,
    messageId: string,
    attachments: StoredAttachment[],
  ): Promise<void> {
    if (attachments.length) {
      await tx.insert(dialogAttachmentRefs).values(
        attachments.map((item, ordinal): typeof dialogAttachmentRefs.$inferInsert => ({
          id: item.id,
          messageId,
          ordinal,
          fileId: item.file_id,
          manifestId: item.manifest_id,
        })),
      );
    }
  }

  async checkLink(
    tx: DatabaseTransaction,
    messageId: string,
    ordinal: number,
    item: StoredAttachment,
  ): Promise<void> {
    const [row] = await tx
      .select()
      .from(dialogAttachmentRefs)
      .where(
        and(eq(dialogAttachmentRefs.messageId, messageId), eq(dialogAttachmentRefs.id, item.id)),
      );

    if (
      !row ||
      row.ordinal !== ordinal ||
      row.fileId !== item.file_id ||
      row.manifestId !== item.manifest_id
    ) {
      throw this.error.internal();
    }
  }

  async open(
    item: StoredAttachment,
    range: string | undefined,
    ifRange: string | undefined,
    authorize: () => Promise<void>,
  ): Promise<{ status: number; headers: Record<string, string>; stream: Readable }> {
    this.enabled();

    if (this.downloads >= 4) {
      throw this.error.serviceUnavailable();
    }

    this.downloads++;
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        this.downloads--;
      }
    };

    try {
      let start = 0;
      let end = item.size - 1;
      let status = 200;

      if (range && !ifRange && /^bytes\s*=/i.test(range)) {
        // Normalize an oversized suffix before using the library parser: it
        // otherwise reports a negative start instead of the complete resource.
        const normalized = range.replace(
          /^bytes=-(\d+)$/i,
          (header: string, suffix: string): string =>
            item.size > 0 && Number(suffix) >= item.size ? `bytes=0-${item.size - 1}` : header,
        );
        const parsed = rangeParser(item.size, normalized);

        if (parsed === -2) {
          throw this.error.validation();
        }

        if (parsed === -1) {
          throw this.error.create({
            status: 416,
            code: 'DIALOGS_RANGE_NOT_SATISFIABLE',
            message: 'Диапазон недоступен.',
          });
        }

        if (parsed.length === 1 && !range.includes(',')) {
          start = parsed[0].start;
          end = parsed[0].end;
          status = 206;
        }
      } else if (range && !ifRange && /^bytes(?:\s|$)/i.test(range)) {
        throw this.error.validation();
      }

      const manifestBody = await this.storage.get(item.manifest_id);
      let manifest: FileManifest;

      try {
        manifest = manifestValue(manifestBody, item, item.presentation ?? null);
      } finally {
        const { fill } = manifestBody;

        fill.bind(manifestBody)(0);
      }

      const selected = manifest.blocks
        .map((block, index): { id: string; size: number; offset: number } => ({
          ...block,
          offset: index * FILE_BLOCK_BYTES,
        }))
        .filter((block): boolean => block.offset <= end && block.offset + block.size > start);
      const first = selected[0] ? await this.storage.get(selected[0].id) : undefined;

      if (first && first.length !== selected[0].size) {
        first.fill(0);

        throw this.error.internal();
      }

      try {
        await authorize();
      } catch (cause) {
        first?.fill(0);

        throw cause;
      }

      const storage = this.storage;
      const error = this.error;
      const chunks = async function* (): AsyncGenerator<Buffer> {
        try {
          for (let index = 0; index < selected.length; index++) {
            const block = selected[index];
            const body = index === 0 && first ? first : await storage.get(block.id);

            try {
              if (body.length !== block.size) {
                throw error.internal();
              }

              if (index > 0) {
                await authorize();
              }

              const lower = Math.max(0, start - block.offset);
              const upper = Math.min(body.length, end - block.offset + 1);

              for (let offset = lower; offset < upper; offset += 65_536) {
                yield Buffer.from(body.subarray(offset, Math.min(upper, offset + 65_536)));
              }
            } finally {
              body.fill(0);
            }
          }
        } finally {
          first?.fill(0);
          release();
        }
      };
      const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: 65_536 });

      stream.once('close', (): void => {
        first?.fill(0);
        release();
      });
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': contentDisposition(item.name, { fallback: 'file' }),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(Math.max(0, end - start + 1)),
      };

      if (status === 206) {
        headers['Content-Range'] = `bytes ${start}-${end}/${item.size}`;
      }

      return { status, headers, stream };
    } catch (cause) {
      release();

      if (cause instanceof AppError) {
        throw cause;
      }

      throw this.error.internal();
    }
  }

  async cleanup(): Promise<void> {
    if (this.cleaning || this.config.get('STORAGE_ENABLED') !== 'true') {
      return;
    }

    this.cleaning = true;

    try {
      const ids = await this.database.db.transaction(async (tx): Promise<string[]> => {
        const rows = await tx
          .select({
            row: dialogUploads,
            expired: sql<boolean>`${dialogUploads.leaseUntil} <= clock_timestamp()`,
          })
          .from(dialogUploads)
          .where(
            or(
              and(
                inArray(dialogUploads.state, ['receiving', 'staging']),
                sql`${dialogUploads.leaseUntil} <= clock_timestamp()`,
              ),
              sql`exists (select 1 from ${dialogUploadObjects} where ${dialogUploadObjects.uploadId}=${dialogUploads.id} and (${dialogUploadObjects.attempt}<${dialogUploads.attempt} or ${dialogUploads.state}='abandoned' or ${dialogUploadObjects.cleanupRequested}))`,
            ),
          )
          .limit(100)
          .for('update', { skipLocked: true });
        const ids: string[] = [];

        for (const { row, expired: leaseExpired } of rows) {
          let abandoned = row.state === 'abandoned';

          if (leaseExpired && (row.state === 'receiving' || row.state === 'staging')) {
            await tx
              .update(dialogUploads)
              .set({ state: row.messageId ? 'committed' : 'abandoned' })
              .where(eq(dialogUploads.id, row.id));
            abandoned = !row.messageId;
          }

          const expired = or(
            lt(dialogUploadObjects.attempt, row.attempt),
            eq(dialogUploadObjects.cleanupRequested, true),
            ...(abandoned ? [eq(dialogUploadObjects.attempt, row.attempt)] : []),
          );
          const objects = await tx
            .update(dialogUploadObjects)
            .set({ cleanupRequested: true })
            .where(and(eq(dialogUploadObjects.uploadId, row.id), expired))
            .returning({ id: dialogUploadObjects.id });

          const { map } = objects;

          ids.push(...map.bind(objects)(({ id }): string => id));
        }

        return ids;
      });

      for (const id of ids) {
        await this.storage.delete(id);
        await this.database.db
          .delete(dialogUploadObjects)
          .where(
            and(eq(dialogUploadObjects.id, id), eq(dialogUploadObjects.cleanupRequested, true)),
          );
      }
    } catch {
      this.logger.warn('Dialog upload cleanup deferred');
    } finally {
      this.cleaning = false;
    }
  }
}
