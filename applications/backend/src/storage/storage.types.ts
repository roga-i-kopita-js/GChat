import type { DatabaseTransaction } from '../database/database.service.js';

export const STORAGE_MAX_FILE_SIZE = 25 * 1024 * 1024;

export const STORAGE_MAX_CONTAINER_SIZE = STORAGE_MAX_FILE_SIZE + 161;

export const STORAGE_KEY_BUDGET = 2 ** 24;

export const STORAGE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;

export interface StorageFeatureLimits {
  maxFileSizeBytes: number;
}

export interface PutFileOptions {
  maxFileSizeBytes?: number;
}

export interface PutFile {
  id: string;
  body: Buffer;
}

export interface StoredFile {
  id: string;
  size: number;
}

export interface FeatureStorage {
  put(input: PutFile, options?: PutFileOptions): Promise<StoredFile>;
  confirm(tx: DatabaseTransaction, id: string): Promise<StoredFile>;
  get(id: string): Promise<Buffer>;
  delete(id: string): Promise<void>;
}

export interface StorageContext {
  namespace: string;
  featureKey: string;
  id: string;
  size: number;
}

export function validStorageLimit(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= STORAGE_MAX_FILE_SIZE
  );
}

export class StorageIntegrityError extends Error {
  constructor() {
    super('Storage object integrity check failed');
  }
}

export class StorageKeyUnavailableError extends Error {
  constructor() {
    super('Storage encryption key unavailable');
  }
}
