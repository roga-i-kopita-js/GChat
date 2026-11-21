import type { DatabaseTransaction } from '../database/database.service.js';
import { StorageCore } from './storage.core.js';
import type { FeatureStorage, PutFile, PutFileOptions, StoredFile } from './storage.types.js';

export class StorageService implements FeatureStorage {
  constructor(
    private readonly core: StorageCore,
    private readonly featureKey: string,
    private readonly maxFileSizeBytes: number,
  ) {}

  put(input: PutFile, options?: PutFileOptions): Promise<StoredFile> {
    return this.core.put(this.featureKey, this.maxFileSizeBytes, input, options);
  }

  confirm(tx: DatabaseTransaction, id: string): Promise<StoredFile> {
    return this.core.confirm(this.featureKey, tx, id);
  }

  get(id: string): Promise<Buffer> {
    return this.core.get(this.featureKey, id);
  }

  delete(id: string): Promise<void> {
    return this.core.delete(this.featureKey, id);
  }
}
