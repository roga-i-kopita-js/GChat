import type { DynamicModule } from '@nestjs/common';
import { Inject, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { DatabaseModule } from '../database/database.module.js';
import { StorageSettings } from './storage.config.js';
import { StorageCore } from './storage.core.js';
import { StorageCrypto } from './storage.crypto.js';
import { storageRegistrations } from './storage.registration.js';
import { StorageRepository } from './storage.repository.js';
import { StorageService } from './storage.service.js';
import { S3StorageTransport, StorageTransport } from './storage.transport.js';
import type { StorageFeatureLimits } from './storage.types.js';
import { STORAGE_NAME_PATTERN, validStorageLimit } from './storage.types.js';

export function storageToken(featureKey: string): string {
  if (typeof featureKey !== 'string' || !STORAGE_NAME_PATTERN.test(featureKey)) {
    throw new Error('Invalid Storage feature key');
  }

  return `gchat.storage.feature:${featureKey}`;
}

export function InjectStorage(featureKey: string): ReturnType<typeof Inject> {
  return Inject(storageToken(featureKey));
}

@Module({})
export class StorageModule {
  static forRoot(): DynamicModule {
    @Module({})
    class StorageRootRegistration {}
    storageRegistrations.set(StorageRootRegistration, { kind: 'root' });

    return {
      module: StorageRootRegistration,
      global: true,
      imports: [ConfigModule, DatabaseModule],
      providers: [
        StorageSettings,
        StorageRepository,
        StorageCrypto,
        StorageCore,
        { provide: StorageTransport, useClass: S3StorageTransport },
      ],
      exports: [StorageCore],
    };
  }

  static forFeature(featureKey: string, limits: StorageFeatureLimits): DynamicModule {
    const token = storageToken(featureKey);

    if (!limits || !validStorageLimit(limits.maxFileSizeBytes)) {
      throw new Error(`Invalid Storage feature "${featureKey}" maxFileSizeBytes`);
    }

    const maxFileSizeBytes = limits.maxFileSizeBytes;

    @Module({})
    class StorageFeatureRegistration {}
    storageRegistrations.set(StorageFeatureRegistration, { kind: 'feature', featureKey });

    return {
      module: StorageFeatureRegistration,
      providers: [
        {
          provide: token,
          inject: [{ token: StorageCore, optional: true }],
          useFactory: (core: StorageCore | undefined): StorageService => {
            if (!core) {
              throw new Error(`Storage feature "${featureKey}" requires StorageModule.forRoot()`);
            }

            return new StorageService(core, featureKey, maxFileSizeBytes);
          },
        },
      ],
      exports: [token],
    };
  }
}
