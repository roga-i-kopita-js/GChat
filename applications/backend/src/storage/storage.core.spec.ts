import { randomUUID } from 'node:crypto';

import { jest } from '@jest/globals';
import { ModulesContainer } from '@nestjs/core';

import { MemoryStorageTransport, storageSettings } from '../../test/storage.fixture.js';
import { ErrorService } from '../error/error.service.js';
import { LoggerService } from '../logger/logger.service.js';
import { StorageCore } from './storage.core.js';
import { StorageCrypto } from './storage.crypto.js';
import type { StorageRepository } from './storage.repository.js';
import type { StorageFileRow } from './storage.schema.js';
import { StorageService } from './storage.service.js';
import type { PutFileOptions, StorageContext } from './storage.types.js';
import { STORAGE_MAX_FILE_SIZE } from './storage.types.js';

describe('Storage write limits and resource boundaries', (): void => {
  let transport: MemoryStorageTransport;
  let core: StorageCore;
  let service: StorageService;
  let crypto: StorageCrypto;
  let counter: number;
  let find: jest.Mock<() => Promise<StorageFileRow | undefined>>;

  beforeEach((): void => {
    const settings = storageSettings();
    const logger = new LoggerService();

    counter = 0;
    find = jest.fn(async (): Promise<undefined> => undefined);
    const repository = {
      find,
      reserveKey: async (): Promise<number> => ++counter,
      claim: async (context: StorageContext): Promise<StorageFileRow> => ({
        ...context,
        state: 'uploading',
        leaseToken: randomUUID(),
        leaseUntil: new Date(Date.now() + 120000),
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(Date.now() + 86400000),
        encryptionKeyId: null,
      }),
      finish: async (): Promise<void> => {},
      release: async (): Promise<void> => {},
    } as unknown as StorageRepository;

    transport = new MemoryStorageTransport();
    crypto = new StorageCrypto(settings, repository, logger);
    core = new StorageCore(
      settings,
      repository,
      crypto,
      transport,
      new ErrorService(),
      logger,
      new ModulesContainer(),
    );
    service = new StorageService(core, 'dialogs', 4);
  });

  afterEach((): void => core.onModuleDestroy());

  it('uses the feature default and allows a per-call increase or decrease', async (): Promise<void> => {
    await service.put({ id: randomUUID(), body: Buffer.alloc(4) });
    await expect(service.put({ id: randomUUID(), body: Buffer.alloc(5) })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await service.put({ id: randomUUID(), body: Buffer.alloc(5) }, { maxFileSizeBytes: 5 });
    await expect(
      service.put({ id: randomUUID(), body: Buffer.alloc(4) }, { maxFileSizeBytes: 3 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(service.put({ id: randomUUID(), body: Buffer.alloc(5) })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(transport.writes).toBe(2);
    expect(counter).toBe(2);
  });

  it.each([undefined, {}, { maxFileSizeBytes: undefined }])(
    'uses defaults for missing options %p',
    async (options): Promise<void> => {
      await service.put({ id: randomUUID(), body: Buffer.alloc(4) }, options);
      await expect(
        service.put({ id: randomUUID(), body: Buffer.alloc(5) }, options),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it.each([
    null,
    [],
    5,
    { maxFileSizeBytes: null },
    { maxFileSizeBytes: NaN },
    { maxFileSizeBytes: Infinity },
    { maxFileSizeBytes: 1.1 },
    { maxFileSizeBytes: 0 },
    { maxFileSizeBytes: -1 },
    { maxFileSizeBytes: '5' },
    { maxFileSizeBytes: STORAGE_MAX_FILE_SIZE + 1 },
  ])('rejects invalid options before encryption or S3 %p', async (options): Promise<void> => {
    await expect(
      service.put({ id: randomUUID(), body: Buffer.from('a') }, options as PutFileOptions),
    ).rejects.toMatchObject({ status: 400 });
    expect(counter).toBe(0);
    expect(transport.reads).toBe(0);
    expect(transport.writes).toBe(0);
  });

  it('enforces the hard maximum and accepts zero-byte files', async (): Promise<void> => {
    await expect(
      service.put(
        { id: randomUUID(), body: Buffer.alloc(STORAGE_MAX_FILE_SIZE + 1) },
        { maxFileSizeBytes: STORAGE_MAX_FILE_SIZE },
      ),
    ).rejects.toMatchObject({ status: 400 });
    await service.put({ id: randomUUID(), body: Buffer.alloc(0) });
    expect(transport.writes).toBe(1);
  });

  it('snapshots bytes before awaiting, without retaining caller buffer references', async (): Promise<void> => {
    const id = randomUUID();
    const body = Buffer.from('abcd');
    const operation = service.put({ id, body });

    body.fill(0);
    await operation;
    const container = transport.objects.get(`gchat/test/dialogs/${id}`)!;

    expect(
      crypto
        .decrypt(container, { namespace: 'test', featureKey: 'dialogs', id, size: 4 })
        .body.toString(),
    ).toBe('abcd');
  });

  it('shares two slots across features without changing their per-call policy', async (): Promise<void> => {
    let releaseGate = (): void => {};
    const gate = new Promise<void>((resolve): void => {
      releaseGate = resolve;
    });

    transport.beforeGet = async (): Promise<void> => gate;
    const other = new StorageService(core, 'avatars', 1);
    const first = service.put({ id: randomUUID(), body: Buffer.alloc(5) }, { maxFileSizeBytes: 5 });
    const second = other.put({ id: randomUUID(), body: Buffer.alloc(2) }, { maxFileSizeBytes: 2 });

    try {
      await expect(service.put({ id: randomUUID(), body: Buffer.alloc(1) })).rejects.toMatchObject({
        status: 429,
      });
    } finally {
      releaseGate();
      await Promise.all([first, second]);
    }

    await expect(other.put({ id: randomUUID(), body: Buffer.alloc(2) })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('rejects requests after shutdown', async (): Promise<void> => {
    core.onModuleDestroy();
    await expect(service.put({ id: randomUUID(), body: Buffer.alloc(1) })).rejects.toMatchObject({
      status: 503,
    });
    expect(transport.closed).toBe(true);
  });
});
