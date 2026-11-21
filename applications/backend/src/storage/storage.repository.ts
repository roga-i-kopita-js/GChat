import { createHash, randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type { SQL } from 'drizzle-orm';
import { and, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';

import type { DatabaseTransaction } from '../database/database.service.js';
import { DatabaseService } from '../database/database.service.js';
import { ErrorService } from '../error/error.service.js';
import type { EnabledStorageConfig } from './storage.config.js';
import type { StorageFileRow } from './storage.schema.js';
import { storageEncryptionKeys, storageFiles } from './storage.schema.js';
import type { StorageContext, StoredFile } from './storage.types.js';
import { STORAGE_KEY_BUDGET } from './storage.types.js';

function scope(context: Pick<StorageContext, 'namespace' | 'featureKey' | 'id'>): SQL | undefined {
  return and(
    eq(storageFiles.namespace, context.namespace),
    eq(storageFiles.featureKey, context.featureKey),
    eq(storageFiles.id, context.id),
  );
}

const availableLease = or(
  isNull(storageFiles.leaseUntil),
  lte(storageFiles.leaseUntil, sql`clock_timestamp()`),
);
const liveFile = sql<boolean>`(${storageFiles.expiresAt} is null or ${storageFiles.expiresAt} > clock_timestamp())`;

@Injectable()
export class StorageRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly error: ErrorService,
  ) {}

  async initialize(config: EnabledStorageConfig): Promise<void> {
    await this.database.db.transaction(async (tx): Promise<void> => {
      for (const [id, key] of [...config.keys].sort(([a], [b]): number => a.localeCompare(b))) {
        const fingerprint = createHash('sha256').update(key).digest();

        await tx
          .insert(storageEncryptionKeys)
          .values({ id, namespace: config.namespace, fingerprint })
          .onConflictDoNothing();
        const [row] = await tx
          .select()
          .from(storageEncryptionKeys)
          .where(eq(storageEncryptionKeys.id, id));

        if (!row || row.namespace !== config.namespace || !row.fingerprint.equals(fingerprint)) {
          throw new Error('Storage key registry mismatch');
        }
      }

      const [...referenced] = await tx
        .selectDistinct({ id: storageFiles.encryptionKeyId })
        .from(storageFiles)
        .where(
          and(
            eq(storageFiles.namespace, config.namespace),
            inArray(storageFiles.state, ['active', 'staged']),
          ),
        );

      if (referenced.some((row): boolean => !row.id || !config.keys.has(row.id))) {
        throw new Error('Storage historical key missing');
      }
    });
  }

  async reserveKey(id: string, namespace: string): Promise<number> {
    // A standalone committed reservation must precede the encryption operation.
    const [row] = await this.database.db
      .update(storageEncryptionKeys)
      .set({ attempts: sql`${storageEncryptionKeys.attempts} + 1` })
      .where(
        and(
          eq(storageEncryptionKeys.id, id),
          eq(storageEncryptionKeys.namespace, namespace),
          sql`${storageEncryptionKeys.attempts} < ${STORAGE_KEY_BUDGET}`,
        ),
      )
      .returning({ attempts: storageEncryptionKeys.attempts });

    if (!row) {
      throw this.error.serviceUnavailable();
    }

    return row.attempts;
  }

  async find(
    context: Pick<StorageContext, 'namespace' | 'featureKey' | 'id'>,
  ): Promise<StorageFileRow | undefined> {
    const [row] = await this.database.db.select().from(storageFiles).where(scope(context));

    return row;
  }

  async claim(context: StorageContext): Promise<StorageFileRow> {
    await this.database.db
      .insert(storageFiles)
      .values({
        ...context,
        state: 'uploading',
        expiresAt: sql`clock_timestamp() + interval '24 hours'`,
      })
      .onConflictDoNothing();
    const [row] = await this.database.db
      .update(storageFiles)
      .set({
        leaseToken: randomUUID(),
        leaseUntil: sql`clock_timestamp() + interval '120 seconds'`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          scope(context),
          inArray(storageFiles.state, ['uploading', 'staged', 'active']),
          liveFile,
          availableLease,
        ),
      )
      .returning();

    if (!row) {
      throw this.error.serviceUnavailable();
    }

    return row;
  }

  async finish(row: StorageFileRow, keyId: string): Promise<void> {
    if (!row.leaseToken) {
      throw this.error.serviceUnavailable();
    }

    const [result] = await this.database.db
      .update(storageFiles)
      .set({
        state: row.state === 'active' ? 'active' : 'staged',
        encryptionKeyId: keyId,
        leaseToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          scope(row),
          eq(storageFiles.state, row.state),
          eq(storageFiles.leaseToken, row.leaseToken ?? ''),
          sql`${storageFiles.leaseUntil} > clock_timestamp()`,
          liveFile,
        ),
      )
      .returning({ id: storageFiles.id });

    if (!result) {
      throw this.error.serviceUnavailable();
    }
  }

  async release(row: StorageFileRow): Promise<void> {
    if (!row.leaseToken) {
      return;
    }

    await this.database.db
      .update(storageFiles)
      .set({ leaseToken: null, leaseUntil: null })
      .where(and(scope(row), eq(storageFiles.leaseToken, row.leaseToken)));
  }

  async confirm(
    tx: DatabaseTransaction,
    context: Pick<StorageContext, 'namespace' | 'featureKey' | 'id'>,
  ): Promise<StoredFile> {
    const [row] = await tx.select().from(storageFiles).where(scope(context)).for('update');

    if (row?.state === 'active') {
      return { id: row.id, size: row.size };
    }

    const [result] = await tx
      .update(storageFiles)
      .set({ state: 'active', expiresAt: null, updatedAt: sql`clock_timestamp()` })
      .where(and(scope(context), eq(storageFiles.state, 'staged'), liveFile, availableLease))
      .returning({ id: storageFiles.id, size: storageFiles.size });

    if (!result) {
      const [status] = await tx
        .select({
          busy: sql<boolean>`${storageFiles.leaseUntil} > clock_timestamp()`,
          live: liveFile,
        })
        .from(storageFiles)
        .where(and(scope(context), eq(storageFiles.state, 'staged')));

      if (status?.busy && status.live) {
        throw this.error.serviceUnavailable();
      }

      throw this.error.notFound();
    }

    return result;
  }

  async markDelete(
    context: Pick<StorageContext, 'namespace' | 'featureKey' | 'id'>,
  ): Promise<void> {
    await this.database.db
      .insert(storageFiles)
      .values({ ...context, state: 'deleted', size: 0 })
      .onConflictDoUpdate({
        target: [storageFiles.namespace, storageFiles.featureKey, storageFiles.id],
        set: {
          state: sql`case when ${storageFiles.state} = 'deleted' then 'deleted' else 'deleting' end`,
          expiresAt: null,
          leaseToken: null,
          leaseUntil: null,
          updatedAt: sql`clock_timestamp()`,
        },
      });
  }

  async expire(namespace: string): Promise<void> {
    await this.database.db
      .update(storageFiles)
      .set({
        state: 'deleting',
        expiresAt: null,
        leaseToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(storageFiles.namespace, namespace),
          inArray(storageFiles.state, ['uploading', 'staged']),
          lte(storageFiles.expiresAt, sql`clock_timestamp()`),
        ),
      );
  }

  async pendingDeletes(namespace: string): Promise<StorageFileRow[]> {
    return this.database.db
      .select()
      .from(storageFiles)
      .where(
        and(
          eq(storageFiles.namespace, namespace),
          eq(storageFiles.state, 'deleting'),
          availableLease,
        ),
      )
      .orderBy(storageFiles.updatedAt, storageFiles.id)
      .limit(100);
  }

  async claimDelete(
    context: Pick<StorageContext, 'namespace' | 'featureKey' | 'id'>,
  ): Promise<StorageFileRow | undefined> {
    const [row] = await this.database.db
      .update(storageFiles)
      .set({
        leaseToken: randomUUID(),
        leaseUntil: sql`clock_timestamp() + interval '120 seconds'`,
      })
      .where(
        and(scope(context), inArray(storageFiles.state, ['deleting', 'deleted']), availableLease),
      )
      .returning();

    return row;
  }

  async finishDelete(row: StorageFileRow): Promise<void> {
    await this.database.db
      .update(storageFiles)
      .set({
        state: 'deleted',
        leaseToken: null,
        leaseUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          scope(row),
          inArray(storageFiles.state, ['deleting', 'deleted']),
          eq(storageFiles.leaseToken, row.leaseToken ?? ''),
        ),
      );
  }
}
