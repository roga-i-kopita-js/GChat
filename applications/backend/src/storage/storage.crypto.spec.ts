import { randomBytes, randomUUID } from 'node:crypto';

import { jest } from '@jest/globals';

import { storageSettings } from '../../test/storage.fixture.js';
import { LoggerService } from '../logger/logger.service.js';
import { StorageCrypto } from './storage.crypto.js';
import type { StorageRepository } from './storage.repository.js';
import type { StorageContext } from './storage.types.js';
import { StorageIntegrityError, StorageKeyUnavailableError } from './storage.types.js';

describe('Storage authenticated container', (): void => {
  let attempts: number;
  let reserve: jest.Mock<() => Promise<number>>;
  let crypto: StorageCrypto;
  let context: StorageContext;

  beforeEach((): void => {
    attempts = 0;
    reserve = jest.fn(async (): Promise<number> => ++attempts);
    crypto = new StorageCrypto(
      storageSettings(),
      { reserveKey: reserve } as unknown as StorageRepository,
      new LoggerService(),
    );
    context = { namespace: 'test', featureKey: 'dialogs', id: randomUUID(), size: 7 };
  });

  it('round trips with independent file keys and monotonically unique wrapping IVs', async (): Promise<void> => {
    const { body: first } = await crypto.encrypt(Buffer.from('private'), context);
    const { body: second } = await crypto.encrypt(Buffer.from('private'), context);

    expect(first).not.toEqual(second);
    expect(first.includes(Buffer.from('private'))).toBe(false);
    expect(crypto.decrypt(first, context).body.toString()).toBe('private');
    const offset = 5 + first[4];

    expect(first.readBigUInt64BE(offset + 4)).toBe(1n);
    expect(second.readBigUInt64BE(offset + 4)).toBe(2n);
    expect(reserve).toHaveBeenCalledTimes(2);
  });

  it('authenticates every byte of the container and refuses wrong context', async (): Promise<void> => {
    const { body } = await crypto.encrypt(Buffer.from('private'), context);

    for (let i = 0; i < body.length; i++) {
      const damaged = Buffer.from(body);

      damaged[i] ^= 1;
      expect((): unknown => crypto.decrypt(damaged, context)).toThrow();
    }

    for (const changed of [
      { namespace: 'prod' },
      { featureKey: 'avatars' },
      { id: randomUUID() },
      { size: 6 },
    ]) {
      expect((): unknown => crypto.decrypt(body, { ...context, ...changed })).toThrow(
        StorageIntegrityError,
      );
    }

    expect((): unknown => crypto.decrypt(Buffer.concat([body, Buffer.from([0])]), context)).toThrow(
      StorageIntegrityError,
    );
    expect((): unknown => crypto.decrypt(body.subarray(0, -1), context)).toThrow(
      StorageIntegrityError,
    );
  });

  it('supports empty payloads and keeps old keys readable after rotation', async (): Promise<void> => {
    const first = randomBytes(32).toString('base64');
    const second = randomBytes(32).toString('base64');
    const repository = { reserveKey: reserve } as unknown as StorageRepository;
    const original = new StorageCrypto(
      storageSettings({ STORAGE_ENCRYPTION_KEYS: JSON.stringify({ first }) }),
      repository,
      new LoggerService(),
    );
    const empty = { ...context, size: 0 };
    const { body } = await original.encrypt(Buffer.alloc(0), empty);
    const rotated = new StorageCrypto(
      storageSettings({
        STORAGE_ACTIVE_KEY_ID: 'second',
        STORAGE_ENCRYPTION_KEYS: JSON.stringify({ first, second }),
      }),
      repository,
      new LoggerService(),
    );

    expect(rotated.decrypt(body, empty).body).toEqual(Buffer.alloc(0));
    const missing = new StorageCrypto(
      storageSettings({
        STORAGE_ACTIVE_KEY_ID: 'second',
        STORAGE_ENCRYPTION_KEYS: JSON.stringify({ second }),
      }),
      repository,
      new LoggerService(),
    );

    expect((): unknown => missing.decrypt(body, empty)).toThrow(StorageKeyUnavailableError);
  });

  it('never encrypts after an unconfirmed key-use reservation', async (): Promise<void> => {
    reserve.mockRejectedValueOnce(new Error('Unknown commit'));
    await expect(crypto.encrypt(Buffer.from('private'), context)).rejects.toThrow('Unknown commit');
  });
});
