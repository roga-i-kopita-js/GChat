import { Transform, type TransformCallback, type Writable } from 'node:stream';

import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import type { Request, Response } from 'express';
import multer from 'multer';
import { from, lastValueFrom, type Observable } from 'rxjs';

import type { AuthIdentity } from '../auth/auth.guard.js';
import { AppError } from '../error/app.error.js';
import { ErrorService } from '../error/error.service.js';
import { LoggerService } from '../logger/logger.service.js';
import { SendMessageDto } from './dialogs.dto.js';
import { DialogsFiles, type PreparedUpload } from './dialogs.files.js';
import {
  partsValue,
  record,
  sendParts,
  UPLOAD_BODY_BYTES,
  UPLOAD_MAX_BYTES,
} from './dialogs.parts.js';
import { DialogsService } from './dialogs.service.js';

export interface UploadRequest extends Request {
  user: AuthIdentity;
  dialogUpload?: PreparedUpload;
}

@Injectable()
export class DialogsMultipart implements NestInterceptor {
  private active = 0;

  constructor(
    private readonly dialogs: DialogsService,
    private readonly files: DialogsFiles,
    private readonly error: ErrorService,
    private readonly logger: LoggerService,
  ) {}

  private large(): AppError {
    return this.error.create({
      status: 413,
      code: 'DIALOGS_UPLOAD_TOO_LARGE',
      message: 'Размер вложений превышает допустимый.',
    });
  }

  private decode(value: unknown): SendMessageDto {
    if (!record(value) || Object.keys(value).length !== 1 || typeof value.message !== 'string') {
      throw this.error.validation();
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(value.message);
    } catch {
      throw this.error.validation();
    }

    if (!record(parsed)) {
      throw this.error.validation();
    }

    const input = plainToInstance(SendMessageDto, parsed);

    if (
      validateSync(input, {
        whitelist: true,
        forbidNonWhitelisted: true,
        forbidUnknownValues: true,
      }).length
    ) {
      throw this.error.validation();
    }

    input.client_message_id = input.client_message_id.toLowerCase();

    if (input.reply_to) {
      input.reply_to.message_id = input.reply_to.message_id.toLowerCase();
    }

    if ((input.content !== undefined) === (input.parts !== undefined)) {
      throw this.error.validation();
    }

    if (input.parts !== undefined) {
      if (!Array.isArray(input.parts)) {
        throw this.error.validation();
      }

      const indexes = new Set<number>();

      for (const part of input.parts) {
        if (record(part) && part.kind === 'attachment' && typeof part.index === 'number') {
          indexes.add(part.index);
        }
      }

      partsValue(input.parts, indexes.size, this.error);
    } else {
      sendParts(input, 0, this.error);
    }

    return input;
  }

  intercept(context: ExecutionContext, next: CallHandler<unknown>): Observable<unknown> {
    const req = context.switchToHttp().getRequest<UploadRequest>();

    if (!/^multipart\/form-data(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
      return next.handle();
    }

    return from(this.receive(context, next));
  }

  private async receive(context: ExecutionContext, next: CallHandler<unknown>): Promise<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<UploadRequest>();
    const res = http.getResponse<Response>();

    const rawId = req.params.dialog_id;

    if (
      typeof rawId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawId)
    ) {
      throw this.error.validation();
    }

    if (this.active >= 2) {
      throw this.error.serviceUnavailable();
    }

    this.active++;
    let upload: PreparedUpload | undefined;
    let begin: Promise<PreparedUpload> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let counter: Transform | undefined;
    let parser: Writable | undefined;
    let failed: Error | undefined;
    const cancellation = new AbortController();
    let input: SendMessageDto | undefined;
    let received = 0;
    let fileBytes = 0;
    let fail: (cause: Error) => void = (): void => {};
    const timeout = (): void =>
      fail(
        this.error.create({
          status: 408,
          code: 'DIALOGS_UPLOAD_TIMEOUT',
          message: 'Время загрузки истекло.',
        }),
      );
    const restartIdle = (): void => {
      if (idle) {
        clearTimeout(idle);
      }

      idle = setTimeout(timeout, 30_000);
      idle.unref();
    };

    const disconnected = (): void => {
      if (res.writableFinished) {
        return;
      }

      fail(this.error.serviceUnavailable());
      void (async (): Promise<void> => {
        try {
          if (upload) {
            await this.files.abandon(upload.attempt);
          }
        } catch {
          this.logger.warn('Dialog upload cancellation deferred');
        }
      })();
    };

    res.once('close', disconnected);

    try {
      await this.dialogs.uploadAccess(req.user, rawId.toLowerCase());

      if (
        req.headers['content-encoding'] &&
        req.headers['content-encoding'].toLowerCase() !== 'identity'
      ) {
        throw this.error.validation();
      }

      if (req.destroyed) {
        throw this.error.validation();
      }

      const declared = req.headers['content-length'];

      if (declared && Number(declared) > UPLOAD_BODY_BYTES) {
        throw this.large();
      }

      await new Promise<void>((resolve, reject): void => {
        fail = (cause: Error): void => {
          if (failed) {
            return;
          }

          failed = cause;
          cancellation.abort(cause);
          req.unpipe();
          counter?.unpipe();
          counter?.destroy();
          parser?.destroy(cause);
          reject(cause);
        };
        deadline = setTimeout(timeout, 120_000);
        deadline.unref();
        restartIdle();
        const memory: multer.StorageEngine = {
          _handleFile: (
            _request: Request,
            file: Express.Multer.File,
            callback: (cause?: unknown, info?: Partial<Express.Multer.File>) => void,
          ): void => {
            void (async (): Promise<void> => {
              const chunks: Buffer[] = [];
              let size = 0;

              try {
                for await (const chunk of file.stream) {
                  if (failed) {
                    throw failed;
                  }

                  if (!Buffer.isBuffer(chunk)) {
                    throw this.error.validation();
                  }

                  fileBytes += chunk.length;

                  if (fileBytes > UPLOAD_MAX_BYTES) {
                    throw this.large();
                  }

                  chunks.push(Buffer.from(chunk));
                  size += chunk.length;
                }

                if (failed) {
                  throw failed;
                }

                callback(undefined, { buffer: Buffer.concat(chunks, size), size });
              } catch (cause) {
                const error = cause instanceof Error ? cause : this.error.internal();

                callback(error);
                fail(error);
              } finally {
                for (const chunk of chunks) {
                  chunk.fill(0);
                }
              }
            })();
          },
          _removeFile: (
            _request: Request,
            file: Express.Multer.File,
            callback: (cause: Error | null) => void,
          ): void => {
            file.buffer?.fill(0);
            callback(null);
          },
        };
        const options: multer.Options & {
          streamHandler: (request: Request, destination: Writable) => void;
        } = {
          storage: memory,
          preservePath: true,
          defParamCharset: 'utf8',
          limits: {
            fileSize: UPLOAD_MAX_BYTES,
            files: 10,
            fields: 1,
            fieldSize: 65_536,
            parts: 11,
            fieldNameSize: 16,
            fieldNestingDepth: 0,
            fieldArrayIndexLimit: 0,
          },
          streamHandler: (request: Request, destination: Writable): void => {
            parser = destination;
            counter = new Transform({
              transform: (
                chunk: Buffer,
                _encoding: BufferEncoding,
                callback: TransformCallback,
              ): void => {
                received += chunk.length;
                restartIdle();

                if (received > UPLOAD_BODY_BYTES) {
                  fail(this.large());
                  callback();

                  return;
                }

                callback(null, chunk);
              },
            });
            counter.on('error', (cause: Error): void => fail(cause));
            request.pipe(counter).pipe(destination);
          },
          fileFilter: (
            request: Request,
            file: Express.Multer.File,
            callback: multer.FileFilterCallback,
          ): void => {
            void (async (): Promise<void> => {
              try {
                if (file.fieldname !== 'files') {
                  throw this.error.validation();
                }

                if (!begin) {
                  input = this.decode(request.body);
                  begin = this.dialogs.beginUpload(
                    req.user,
                    rawId.toLowerCase(),
                    input.client_message_id,
                  );
                }

                upload = await begin;

                if (failed) {
                  throw failed;
                }

                if (!heartbeat) {
                  heartbeat = setInterval((): void => {
                    void (async (): Promise<void> => {
                      try {
                        if (upload) {
                          await this.files.heartbeat(upload.attempt);
                        }
                      } catch {
                        fail(this.error.serviceUnavailable());
                      }
                    })();
                  }, 15_000);
                  heartbeat.unref();
                }

                callback(null, true);
              } catch (cause) {
                const error = cause instanceof Error ? cause : this.error.internal();

                callback(error);
                fail(error);
              }
            })();
          },
        };
        const middleware = multer(options).array('files', 10);

        middleware(req, res, (cause?: unknown): void => {
          if (cause) {
            if (cause instanceof multer.MulterError) {
              fail(
                cause.code === 'LIMIT_FILE_SIZE' || cause.code === 'LIMIT_FIELD_VALUE'
                  ? this.large()
                  : this.error.validation(),
              );
            } else {
              fail(cause instanceof AppError ? cause : this.error.validation());
            }

            return;
          }

          resolve();
        });
      });

      if (deadline) {
        clearTimeout(deadline);
      }

      if (idle) {
        clearTimeout(idle);
      }

      const files = Array.isArray(req.files) ? req.files : [];
      const decoded = this.decode(req.body);

      if (!input || !upload || !files.length || JSON.stringify(input) !== JSON.stringify(decoded)) {
        throw this.error.validation();
      }

      const parts = sendParts(input, files.length, this.error);

      req.body = {
        client_message_id: input.client_message_id,
        parts,
        ...(input.reply_to ? { reply_to: input.reply_to } : {}),
      };
      await this.files.stage(upload, files, cancellation.signal, parts);

      if (failed) {
        throw failed;
      }

      req.dialogUpload = upload;

      for (const file of files) {
        file.buffer.fill(0);
      }

      return await lastValueFrom(next.handle());
    } catch (cause) {
      if (!req.complete && !res.headersSent) {
        res.setHeader('Connection', 'close');
        res.once('finish', (): void => {
          req.destroy();
        });
      }

      if (cause instanceof AppError) {
        throw cause;
      }

      throw this.error.serviceUnavailable();
    } finally {
      res.off('close', disconnected);

      if (deadline) {
        clearTimeout(deadline);
      }

      if (idle) {
        clearTimeout(idle);
      }

      if (heartbeat) {
        clearInterval(heartbeat);
      }

      counter?.unpipe();

      if (Array.isArray(req.files)) {
        for (const file of req.files) {
          file.buffer?.fill(0);
        }
      }

      try {
        if (!upload && begin) {
          upload = await begin;
        }

        if (upload) {
          await this.files.abandon(upload.attempt);
        }
      } catch {
        this.logger.warn('Dialog upload lease release deferred');
      }

      this.active--;
    }
  }
}
