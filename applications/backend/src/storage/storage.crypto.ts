import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { LoggerService } from '../logger/logger.service.js';
import { StorageSettings } from './storage.config.js';
import { StorageRepository } from './storage.repository.js';
import type { StorageContext } from './storage.types.js';
import {
  STORAGE_KEY_BUDGET,
  STORAGE_MAX_CONTAINER_SIZE,
  STORAGE_MAX_FILE_SIZE,
  StorageIntegrityError,
  StorageKeyUnavailableError,
} from './storage.types.js';

export interface EncryptedStorageFile {
  body: Buffer;
  keyId: string;
}

function dataAad(context: StorageContext): Buffer {
  return Buffer.from(
    JSON.stringify([
      'gchat.storage.file',
      1,
      context.namespace,
      context.featureKey,
      context.id,
      String(context.size),
    ]),
    'utf8',
  );
}

function keyAad(context: StorageContext, keyId: string, iv: Buffer, tag: Buffer): Buffer {
  return Buffer.from(
    JSON.stringify([
      'gchat.storage.dek',
      1,
      context.namespace,
      context.featureKey,
      context.id,
      String(context.size),
      keyId,
      iv.toString('base64'),
      tag.toString('base64'),
    ]),
    'utf8',
  );
}

@Injectable()
export class StorageCrypto {
  constructor(
    private readonly settings: StorageSettings,
    private readonly repository: StorageRepository,
    private readonly logger: LoggerService,
  ) {}

  async encrypt(body: Buffer, context: StorageContext): Promise<EncryptedStorageFile> {
    if (body.length !== context.size || body.length > STORAGE_MAX_FILE_SIZE) {
      throw new StorageIntegrityError();
    }

    const config = this.settings.value;

    if (!config.enabled) {
      throw new StorageKeyUnavailableError();
    }

    const master = config.keys.get(config.activeKeyId);

    if (!master) {
      throw new StorageKeyUnavailableError();
    }

    const attempt = await this.repository.reserveKey(config.activeKeyId, config.namespace);

    if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > STORAGE_KEY_BUDGET) {
      throw new StorageIntegrityError();
    }

    if (attempt > STORAGE_KEY_BUDGET * 0.9) {
      this.logger.warn('Storage encryption key budget low', {
        keyId: config.activeKeyId,
        attempts: attempt,
      });
    }

    const dek = randomBytes(32);

    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 });

      cipher.setAAD(dataAad(context));
      const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
      const tag = cipher.getAuthTag();
      const wrapIv = Buffer.alloc(12);

      wrapIv.writeBigUInt64BE(BigInt(attempt), 4);
      const wrap = createCipheriv('aes-256-gcm', master, wrapIv, { authTagLength: 16 });

      wrap.setAAD(keyAad(context, config.activeKeyId, iv, tag));
      const wrapped = Buffer.concat([wrap.update(dek), wrap.final()]);
      const keyId = Buffer.from(config.activeKeyId, 'ascii');
      const size = Buffer.alloc(4);

      size.writeUInt32BE(body.length);

      return {
        keyId: config.activeKeyId,
        body: Buffer.concat([
          Buffer.from('GCS1', 'ascii'),
          Buffer.from([keyId.length]),
          keyId,
          wrapIv,
          wrapped,
          wrap.getAuthTag(),
          iv,
          tag,
          size,
          ciphertext,
        ]),
      };
    } finally {
      dek.fill(0);
    }
  }

  decrypt(
    container: Buffer,
    context: StorageContext,
    expectedKeyId?: string,
  ): { body: Buffer; keyId: string } {
    if (
      container.length < 98 ||
      container.length > STORAGE_MAX_CONTAINER_SIZE ||
      !container.subarray(0, 4).equals(Buffer.from('GCS1', 'ascii'))
    ) {
      throw new StorageIntegrityError();
    }

    const length = container[4];
    const offset = 5 + length;
    const keyIdBytes = container.subarray(5, offset);
    const keyId = keyIdBytes.toString('ascii');

    if (
      length < 1 ||
      length > 64 ||
      container.length < 97 + length ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(keyId) ||
      !keyIdBytes.equals(Buffer.from(keyId, 'ascii')) ||
      (expectedKeyId !== undefined && keyId !== expectedKeyId)
    ) {
      throw new StorageIntegrityError();
    }

    const size = container.readUInt32BE(offset + 88);

    if (
      size > STORAGE_MAX_FILE_SIZE ||
      size !== context.size ||
      container.length !== 97 + length + size
    ) {
      throw new StorageIntegrityError();
    }

    const config = this.settings.value;
    const master = config.enabled ? config.keys.get(keyId) : undefined;

    if (!master) {
      throw new StorageKeyUnavailableError();
    }

    const wrapIv = container.subarray(offset, offset + 12);

    if (
      !wrapIv.subarray(0, 4).equals(Buffer.alloc(4)) ||
      wrapIv.readBigUInt64BE(4) < 1n ||
      wrapIv.readBigUInt64BE(4) > BigInt(STORAGE_KEY_BUDGET)
    ) {
      throw new StorageIntegrityError();
    }

    const wrapped = container.subarray(offset + 12, offset + 44);
    const wrapTag = container.subarray(offset + 44, offset + 60);
    const iv = container.subarray(offset + 60, offset + 72);
    const tag = container.subarray(offset + 72, offset + 88);
    let dek = Buffer.alloc(0);
    let unauthenticated = Buffer.alloc(0);

    try {
      const unwrap = createDecipheriv('aes-256-gcm', master, wrapIv, { authTagLength: 16 });

      unwrap.setAAD(keyAad(context, keyId, iv, tag));
      unwrap.setAuthTag(wrapTag);
      dek = unwrap.update(wrapped);
      const remainder = unwrap.final();

      if (remainder.length || dek.length !== 32) {
        throw new StorageIntegrityError();
      }

      const decipher = createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 });

      decipher.setAAD(dataAad(context));
      decipher.setAuthTag(tag);
      unauthenticated = decipher.update(container.subarray(offset + 92));
      const final = decipher.final();
      const body = Buffer.concat([unauthenticated, final]);

      return { body, keyId };
    } catch {
      throw new StorageIntegrityError();
    } finally {
      dek.fill(0);
      unauthenticated.fill(0);
    }
  }
}
