import { randomBytes } from 'node:crypto';

import { ConfigService } from '@nestjs/config';

import { StorageSettings } from '../src/storage/storage.config.js';
import type { StorageObjectPage } from '../src/storage/storage.transport.js';
import { StorageTransport } from '../src/storage/storage.transport.js';

export function storageSettings(overrides: Record<string, unknown> = {}): StorageSettings {
  return new StorageSettings(
    new ConfigService({
      STORAGE_ENABLED: 'true',
      STORAGE_S3_BUCKET: 'gchat-storage-test',
      STORAGE_S3_REGION: 'eu-north-1',
      STORAGE_NAMESPACE: 'test',
      STORAGE_AWS_ACCESS_KEY_ID: 'test-only',
      STORAGE_AWS_SECRET_ACCESS_KEY: 'test-only',
      STORAGE_ACTIVE_KEY_ID: 'first',
      STORAGE_ENCRYPTION_KEYS: JSON.stringify({ first: randomBytes(32).toString('base64') }),
      ...overrides,
    }),
  );
}

export class MemoryStorageTransport extends StorageTransport {
  readonly objects = new Map<string, Buffer>();
  writes = 0;
  reads = 0;
  probes = 0;
  closed = false;
  failAfterWrite = false;
  failDelete = false;
  beforeGet?: (key: string) => Promise<void>;
  beforePut?: (key: string) => Promise<void>;

  async probe(): Promise<void> {
    this.probes++;
  }

  async get(key: string): Promise<Buffer | undefined> {
    this.reads++;
    await this.beforeGet?.(key);
    const body = this.objects.get(key);

    return body === undefined ? undefined : Buffer.from(body);
  }

  async put(key: string, body: Buffer): Promise<boolean> {
    this.writes++;
    await this.beforePut?.(key);

    if (this.objects.has(key)) {
      return false;
    }

    this.objects.set(key, Buffer.from(body));

    if (this.failAfterWrite) {
      throw new Error('Unknown PUT outcome');
    }

    return true;
  }

  async delete(key: string): Promise<void> {
    if (this.failDelete) {
      throw new Error('S3 unavailable');
    }

    this.objects.delete(key);
  }

  async list(prefix: string, cursor?: string): Promise<StorageObjectPage> {
    const keys = [...this.objects.keys()]
      .filter((key): boolean => key.startsWith(prefix) && (cursor === undefined || key > cursor))
      .sort();
    const page = keys.slice(0, 2);

    return { keys: page, cursor: keys.length > 2 ? page.at(-1) : undefined };
  }

  close(): void {
    this.closed = true;
  }
}
