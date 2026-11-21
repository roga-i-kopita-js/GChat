import { jest } from '@jest/globals';
import type { ModuleMetadata } from '@nestjs/common';
import { Global, Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';

import { MemoryStorageTransport, storageSettings } from '../../test/storage.fixture.js';
import { DatabaseService } from '../database/database.service.js';
import { ErrorService } from '../error/error.service.js';
import { LoggerModule } from '../logger/logger.module.js';
import { StorageSettings } from './storage.config.js';
import { InjectStorage, StorageModule, storageToken } from './storage.module.js';
import { StorageRepository } from './storage.repository.js';
import { StorageService } from './storage.service.js';
import { StorageTransport } from './storage.transport.js';
import { STORAGE_MAX_FILE_SIZE } from './storage.types.js';

async function build(imports: NonNullable<ModuleMetadata['imports']>): Promise<TestingModule> {
  return Test.createTestingModule({ imports: [LoggerModule.forRoot(), Errors, ...imports] })
    .overrideProvider(ConfigService)
    .useValue(new ConfigService({ STORAGE_ENABLED: 'false' }))
    .overrideProvider(DatabaseService)
    .useValue({})
    .compile();
}

@Global()
@Module({ providers: [ErrorService], exports: [ErrorService] })
class Errors {}

async function withApp(
  imports: NonNullable<ModuleMetadata['imports']>,
  action: (app: TestingModule) => Promise<void>,
): Promise<void> {
  const app = await build(imports);
  const { close } = app;

  try {
    await action(app);
  } finally {
    await close.call(app);
  }
}

describe('Storage module registration', (): void => {
  it('injects scoped services and works in independent applications', async (): Promise<void> => {
    @Injectable()
    class Consumer {
      constructor(
        @InjectStorage('dialogs') readonly dialogs: StorageService,
        @InjectStorage('avatars') readonly avatars: StorageService,
      ) {}
    }
    @Module({
      imports: [
        StorageModule.forFeature('dialogs', { maxFileSizeBytes: 100 }),
        StorageModule.forFeature('avatars', { maxFileSizeBytes: 10 }),
      ],
      providers: [Consumer],
    })
    class Business {}

    for (let i = 0; i < 2; i++) {
      await withApp([StorageModule.forRoot(), Business], async (app): Promise<void> => {
        await app.init();
        const service = app.get<StorageService>(storageToken('dialogs'));

        expect(service).toBeInstanceOf(StorageService);
        expect(service).not.toBe(app.get(storageToken('avatars')));
        expect(app.get(Consumer).dialogs).toBe(service);
        expect(app.get(Consumer).avatars).toBe(app.get(storageToken('avatars')));
        await expect(service.get('unused')).rejects.toMatchObject({ status: 503 });
      });
    }
  });

  it('detects equal registrations in two modules with both owner names', async (): Promise<void> => {
    @Module({ imports: [StorageModule.forFeature('same', { maxFileSizeBytes: 1 })] })
    class First {}
    @Module({ imports: [StorageModule.forFeature('same', { maxFileSizeBytes: 1 })] })
    class Second {}
    await withApp([StorageModule.forRoot(), First, Second], async (app): Promise<void> => {
      await expect(app.init()).rejects.toThrow(/same.*First.*Second/);
    });
  });

  it('detects equal registrations inside one module with identical options', async (): Promise<void> => {
    @Module({
      imports: [
        StorageModule.forFeature('same', { maxFileSizeBytes: 1 }),
        StorageModule.forFeature('same', { maxFileSizeBytes: 1 }),
      ],
    })
    class Twice {}
    await withApp([StorageModule.forRoot(), Twice], async (app): Promise<void> => {
      await expect(app.init()).rejects.toThrow(/same.*Twice.*Twice/);
    });
  });

  it('allows repeated imports of one business module', async (): Promise<void> => {
    @Module({ imports: [StorageModule.forFeature('once', { maxFileSizeBytes: 1 })] })
    class Shared {}
    @Module({ imports: [Shared] })
    class Left {}
    @Module({ imports: [Shared] })
    class Right {}
    await withApp([StorageModule.forRoot(), Left, Right], async (app): Promise<void> => {
      await app.init();
    });
  });

  it('rejects missing and duplicate roots', async (): Promise<void> => {
    await expect(
      build([StorageModule.forFeature('orphan', { maxFileSizeBytes: 1 })]),
    ).rejects.toThrow('requires StorageModule.forRoot');
    await withApp(
      [StorageModule.forRoot(), StorageModule.forRoot()],
      async (app): Promise<void> => {
        await expect(app.init()).rejects.toThrow('exactly once');
      },
    );
  });

  it('does not initialize bare imports and rejects invalid feature limits', async (): Promise<void> => {
    await withApp([StorageModule], async (app): Promise<void> => {
      await app.init();
      expect((): unknown => app.get(storageToken('missing'))).toThrow();
    });

    for (const value of [0, -1, NaN, Infinity, 1.5, STORAGE_MAX_FILE_SIZE + 1]) {
      expect((): unknown => StorageModule.forFeature('bad', { maxFileSizeBytes: value })).toThrow(
        'maxFileSizeBytes',
      );
    }

    expect((): unknown => StorageModule.forFeature('../bad', { maxFileSizeBytes: 1 })).toThrow(
      'feature key',
    );
  });

  it.each([false, true])(
    'checks enabled storage before startup; S3 failure=%p',
    async (fail): Promise<void> => {
      const transport = new MemoryStorageTransport();
      const initialize = jest.fn(async (): Promise<void> => {});

      if (fail) {
        transport.probe = async (): Promise<void> => {
          throw new Error('Credential details must not escape');
        };
      }

      const app = await Test.createTestingModule({
        imports: [LoggerModule.forRoot(), Errors, StorageModule.forRoot()],
      })
        .overrideProvider(StorageSettings)
        .useValue(storageSettings())
        .overrideProvider(StorageRepository)
        .useValue({ initialize })
        .overrideProvider(StorageTransport)
        .useValue(transport)
        .overrideProvider(DatabaseService)
        .useValue({})
        .compile();
      const { init, close } = app;

      try {
        if (fail) {
          await expect(init.call(app)).rejects.toThrow('Storage initialization failed');
        } else {
          await init.call(app);
          expect(transport.probes).toBe(1);
        }

        expect(initialize).toHaveBeenCalledTimes(1);
      } finally {
        await close.call(app);
      }
    },
  );
});
