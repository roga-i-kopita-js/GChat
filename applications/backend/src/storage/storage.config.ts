import { createCipheriv, createHash, createHmac } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { STORAGE_NAME_PATTERN } from './storage.types.js';

export interface EnabledStorageConfig {
  enabled: true;
  bucket: string;
  region: string;
  namespace: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  activeKeyId: string;
  keys: ReadonlyMap<string, Buffer>;
}

export type StorageConfig = EnabledStorageConfig | { enabled: false };

function required(config: ConfigService, name: string): string {
  const value: unknown = config.get(name);

  if (typeof value !== 'string' || !value || value.trim() !== value) {
    throw new Error(`Invalid ${name}`);
  }

  return value;
}

export function parseStorageConfig(config: ConfigService): StorageConfig {
  const enabled: unknown = config.get('STORAGE_ENABLED') ?? 'false';

  if (enabled !== 'true' && enabled !== 'false') {
    throw new Error('STORAGE_ENABLED must be true or false');
  }

  if (enabled === 'false') {
    return { enabled: false };
  }

  const bucket = required(config, 'STORAGE_S3_BUCKET');
  const region = required(config, 'STORAGE_S3_REGION');
  const namespace = required(config, 'STORAGE_NAMESPACE');
  const activeKeyId = required(config, 'STORAGE_ACTIVE_KEY_ID');

  if (
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    bucket.endsWith('--x-s3') ||
    !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region) ||
    !STORAGE_NAME_PATTERN.test(namespace)
  ) {
    throw new Error('Invalid Storage bucket, region or namespace');
  }

  const keys = new Map<string, Buffer>();
  const fingerprints = new Set<string>();

  try {
    const raw: unknown = JSON.parse(required(config, 'STORAGE_ENCRYPTION_KEYS'));

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error();
    }

    for (const [id, value] of Object.entries(raw)) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || typeof value !== 'string') {
        throw new Error();
      }

      const key = Buffer.from(value, 'base64');
      const fingerprint = createHash('sha256').update(key).digest('hex');

      if (key.length !== 32 || key.toString('base64') !== value || fingerprints.has(fingerprint)) {
        throw new Error();
      }

      fingerprints.add(fingerprint);
      keys.set(id, key);
    }

    if (!keys.has(activeKeyId)) {
      throw new Error();
    }

    createHash('sha256').update('').digest();
    createHmac('sha256', Buffer.alloc(32)).update('').digest();
    createCipheriv('aes-256-gcm', Buffer.alloc(32), Buffer.alloc(12), {
      authTagLength: 16,
    }).final();
  } catch {
    throw new Error('Invalid Storage keyring or unavailable native cryptography');
  }

  const sessionToken: unknown = config.get('STORAGE_AWS_SESSION_TOKEN');

  if (sessionToken !== undefined && (typeof sessionToken !== 'string' || !sessionToken.trim())) {
    throw new Error('Invalid STORAGE_AWS_SESSION_TOKEN');
  }

  return {
    enabled: true,
    bucket,
    region,
    namespace,
    activeKeyId,
    keys,
    accessKeyId: required(config, 'STORAGE_AWS_ACCESS_KEY_ID'),
    secretAccessKey: required(config, 'STORAGE_AWS_SECRET_ACCESS_KEY'),
    ...(typeof sessionToken === 'string' ? { sessionToken } : {}),
  };
}

@Injectable()
export class StorageSettings {
  readonly value: StorageConfig;

  constructor(config: ConfigService) {
    this.value = parseStorageConfig(config);
  }
}
