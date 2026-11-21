import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';

import type { DatabaseTransaction } from '../database/database.service.js';
import { AppError } from '../error/app.error.js';
import { ErrorService } from '../error/error.service.js';
import { LoggerService } from '../logger/logger.service.js';
import { StorageSettings } from './storage.config.js';
import { StorageCrypto } from './storage.crypto.js';
import { storageRegistrations } from './storage.registration.js';
import { StorageRepository } from './storage.repository.js';
import type { StorageFileRow } from './storage.schema.js';
import { StorageTransport } from './storage.transport.js';
import type { PutFile, PutFileOptions, StorageContext, StoredFile } from './storage.types.js';
import {
  STORAGE_MAX_FILE_SIZE,
  STORAGE_NAME_PATTERN,
  StorageIntegrityError,
  validStorageLimit,
} from './storage.types.js';

@Injectable()
export class StorageCore implements OnModuleInit, OnModuleDestroy {
  private active = 0;
  private closing = false;
  private cleaning = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly settings: StorageSettings,
    private readonly repository: StorageRepository,
    private readonly crypto: StorageCrypto,
    private readonly transport: StorageTransport,
    private readonly error: ErrorService,
    private readonly logger: LoggerService,
    private readonly modules: ModulesContainer,
  ) {}

  async onModuleInit(): Promise<void> {
    this.validateRegistrations();
    const config = this.settings.value;

    if (!config.enabled) {
      return;
    }

    try {
      await this.repository.initialize(config);
      await this.transport.probe(`gchat/${config.namespace}/`);
    } catch {
      throw new Error('Storage initialization failed; check database, keyring and S3 access');
    }

    this.timer = setInterval(
      (): void => {
        void this.cleanup();
      },
      15 * 60 * 1000,
    );
    this.timer.unref();
  }

  private validateRegistrations(): void {
    let roots = 0;
    const features = new Map<string, string>();

    for (const module of this.modules.values()) {
      const registration = storageRegistrations.get(module.metatype);

      if (!registration) {
        continue;
      }

      if (registration.kind === 'root') {
        roots++;
        continue;
      }

      const owners: string[] = [];

      for (const candidate of this.modules.values()) {
        if (candidate.imports.has(module)) {
          owners.push(candidate.metatype.name);
        }
      }

      const owner = owners.join(', ') || '(unknown module)';
      const previous = features.get(registration.featureKey);

      if (previous !== undefined) {
        throw new Error(
          `Duplicate Storage feature "${registration.featureKey}": ${previous}; ${owner}`,
        );
      }

      features.set(registration.featureKey, owner);
    }

    if (roots !== 1) {
      throw new Error('StorageModule.forRoot() must be registered exactly once');
    }
  }

  private context(featureKey: string, id: string, size = 0): StorageContext {
    const config = this.settings.value;

    if (!config.enabled || this.closing) {
      throw this.error.serviceUnavailable();
    }

    if (
      typeof id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
    ) {
      throw this.error.validation();
    }

    return { namespace: config.namespace, featureKey, id: id.toLowerCase(), size };
  }

  private key(context: Pick<StorageContext, 'namespace' | 'featureKey' | 'id'>): string {
    return `gchat/${context.namespace}/${context.featureKey}/${context.id}`;
  }

  private acquire(): () => void {
    if (this.closing) {
      throw this.error.serviceUnavailable();
    }

    if (this.active >= 2) {
      throw this.error.rateLimited({ retryAfterSeconds: 1 });
    }

    this.active++;

    return (): void => {
      this.active--;
    };
  }

  private failure(error: unknown): AppError {
    if (error instanceof AppError) {
      return error;
    }

    if (error instanceof StorageIntegrityError) {
      this.logger.error('Storage object integrity verification failed');

      return this.error.internal();
    }

    this.logger.warn('Storage operation unavailable');

    return this.error.serviceUnavailable();
  }

  async put(
    featureKey: string,
    defaultLimit: number,
    input: PutFile,
    options?: PutFileOptions,
  ): Promise<StoredFile> {
    const context = this.context(featureKey, input?.id, input?.body?.length);

    if (
      !input ||
      !Buffer.isBuffer(input.body) ||
      input.body.length > STORAGE_MAX_FILE_SIZE ||
      (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options)))
    ) {
      throw this.error.validation();
    }

    const limit: unknown =
      options?.maxFileSizeBytes === undefined ? defaultLimit : options.maxFileSizeBytes;

    if (!validStorageLimit(limit)) {
      throw this.error.validation();
    }

    const release = this.acquire();
    const body = Buffer.from(input.body);
    let row: StorageFileRow | undefined;

    try {
      const previous = await this.repository.find(context);

      if (!previous && body.length > limit) {
        throw this.error.validation();
      }

      row = await this.repository.claim(context);

      if (row.size !== body.length) {
        throw this.error.create({
          status: 409,
          code: 'STORAGE_FILE_CONFLICT',
          message: 'Файл с этим ID уже содержит другие данные.',
        });
      }

      let container = await this.transport.get(this.key(context));
      let keyId: string | undefined;

      if (container === undefined) {
        if (row.state !== 'uploading') {
          throw new StorageIntegrityError();
        }

        if (body.length > limit) {
          throw this.error.validation();
        }

        const { body: encryptedBody, keyId: encryptedKeyId } = await this.crypto.encrypt(
          body,
          context,
        );
        const written = await this.transport.put(this.key(context), encryptedBody);

        keyId = encryptedKeyId;

        if (!written) {
          container = await this.transport.get(this.key(context));

          if (!container) {
            throw this.error.serviceUnavailable();
          }
        }
      }

      if (container !== undefined) {
        const existing = this.crypto.decrypt(container, context, row.encryptionKeyId ?? undefined);

        try {
          if (!existing.body.equals(body)) {
            throw this.error.create({
              status: 409,
              code: 'STORAGE_FILE_CONFLICT',
              message: 'Файл с этим ID уже содержит другие данные.',
            });
          }
        } finally {
          existing.body.fill(0);
        }

        keyId = existing.keyId;
      }

      if (!keyId) {
        throw new StorageIntegrityError();
      }

      await this.repository.finish(row, keyId);

      return { id: context.id, size: body.length };
    } catch (error) {
      throw this.failure(error);
    } finally {
      body.fill(0);

      if (row) {
        try {
          await this.repository.release(row);
        } catch {
          this.logger.warn('Storage operation lease release deferred');
        }
      }

      release();
    }
  }

  async confirm(featureKey: string, tx: DatabaseTransaction, id: string): Promise<StoredFile> {
    const context = this.context(featureKey, id);

    try {
      return await this.repository.confirm(tx, context);
    } catch (error) {
      throw this.failure(error);
    }
  }

  async get(featureKey: string, id: string): Promise<Buffer> {
    const context = this.context(featureKey, id);
    const release = this.acquire();

    try {
      const row = await this.repository.find(context);

      if (!row) {
        throw this.error.notFound();
      }

      const { state, size, encryptionKeyId } = row;

      if (state !== 'active') {
        throw this.error.notFound();
      }

      const container = await this.transport.get(this.key(context));

      if (!container) {
        throw new StorageIntegrityError();
      }

      const decrypted = this.crypto.decrypt(
        container,
        { ...context, size },
        encryptionKeyId ?? undefined,
      );

      return decrypted.body;
    } catch (error) {
      throw this.failure(error);
    } finally {
      release();
    }
  }

  async delete(featureKey: string, id: string): Promise<void> {
    const context = this.context(featureKey, id);

    try {
      await this.repository.markDelete(context);
    } catch (error) {
      throw this.failure(error);
    }
  }

  private async remove(row: StorageFileRow): Promise<void> {
    const release = this.acquire();
    let claimed: StorageFileRow | undefined;

    try {
      claimed = await this.repository.claimDelete(row);

      if (!claimed) {
        return;
      }

      await this.transport.delete(this.key(claimed));
      await this.repository.finishDelete(claimed);
    } finally {
      if (claimed) {
        try {
          await this.repository.release(claimed);
        } catch {
          this.logger.warn('Storage deletion lease release deferred');
        }
      }

      release();
    }
  }

  async cleanup(): Promise<void> {
    const config = this.settings.value;

    if (!config.enabled || this.closing || this.cleaning) {
      return;
    }

    this.cleaning = true;

    try {
      await this.repository.expire(config.namespace);
      const pending = await this.repository.pendingDeletes(config.namespace);

      for (const row of pending) {
        if (this.closing) {
          return;
        }

        try {
          await this.remove(row);
        } catch (error) {
          if (error instanceof AppError && error.code === 'RATE_LIMITED') {
            return;
          }

          this.logger.warn('Storage object deletion deferred');
        }
      }

      const prefix = `gchat/${config.namespace}/`;
      let cursor: string | undefined;

      do {
        if (this.closing) {
          return;
        }

        const release = this.acquire();
        let page;

        try {
          page = await this.transport.list(prefix, cursor);
        } finally {
          release();
        }

        if (page.cursor !== undefined && page.cursor === cursor) {
          throw new Error('Storage listing cursor did not advance');
        }

        cursor = page.cursor;

        for (const key of page.keys) {
          if (!key.startsWith(prefix)) {
            continue;
          }

          const parts = key.slice(prefix.length).split('/');

          if (
            parts.length !== 2 ||
            !STORAGE_NAME_PATTERN.test(parts[0]) ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(parts[1])
          ) {
            this.logger.warn('Unexpected Storage object name; operator reconciliation required');
            continue;
          }

          const context = this.context(parts[0], parts[1]);
          const row = await this.repository.find(context);

          if (!row) {
            this.logger.warn('Storage object has no metadata; operator reconciliation required');
          } else {
            const { state } = row;

            if (state === 'deleted' || state === 'deleting') {
              try {
                await this.remove(row);
              } catch (error) {
                if (error instanceof AppError && error.code === 'RATE_LIMITED') {
                  return;
                }

                this.logger.warn('Storage object deletion deferred');
              }
            }
          }
        }
      } while (cursor !== undefined);
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'RATE_LIMITED') && !this.closing) {
        this.logger.warn('Storage cleanup deferred');
      }
    } finally {
      this.cleaning = false;
    }
  }

  onModuleDestroy(): void {
    this.closing = true;

    if (this.timer) {
      clearInterval(this.timer);
    }

    this.transport.close();
  }
}
