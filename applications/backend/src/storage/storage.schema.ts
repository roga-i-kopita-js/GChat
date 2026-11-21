import { sql } from 'drizzle-orm';
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';
import {
  check,
  customType,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: (): string => 'bytea' });

export const storageEncryptionKeys = pgTable(
  'gchat_storage_encryption_keys',
  {
    id: text('id').primaryKey(),
    namespace: text('namespace').notNull(),
    fingerprint: bytea('fingerprint').notNull(),
    attempts: integer('attempts').notNull().default(0),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('gchat_storage_key_fingerprint').on(t.fingerprint),
    check('gchat_storage_key_id', sql`${t.id} ~ '^[a-zA-Z0-9_-]{1,64}$'`),
    check('gchat_storage_key_namespace', sql`${t.namespace} ~ '^[a-z][a-z0-9-]{0,47}$'`),
    check('gchat_storage_key_fingerprint_size', sql`octet_length(${t.fingerprint}) = 32`),
    check('gchat_storage_key_attempts', sql`${t.attempts} between 0 and 16777216`),
  ],
);

export const storageFiles = pgTable(
  'gchat_storage_files',
  {
    namespace: text('namespace').notNull(),
    featureKey: text('feature_key').notNull(),
    id: uuid('id').notNull(),
    state: text('state', {
      enum: ['uploading', 'staged', 'active', 'deleting', 'deleted'],
    }).notNull(),
    size: integer('size').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    encryptionKeyId: text('encryption_key_id').references(() => storageEncryptionKeys.id, {
      onDelete: 'restrict',
    }),
  },
  (t): PgTableExtraConfigValue[] => [
    primaryKey({ columns: [t.namespace, t.featureKey, t.id] }),
    check('gchat_storage_file_namespace', sql`${t.namespace} ~ '^[a-z][a-z0-9-]{0,47}$'`),
    check('gchat_storage_file_feature', sql`${t.featureKey} ~ '^[a-z][a-z0-9-]{0,47}$'`),
    check(
      'gchat_storage_file_state',
      sql`${t.state} in ('uploading', 'staged', 'active', 'deleting', 'deleted')`,
    ),
    check('gchat_storage_file_size', sql`${t.size} between 0 and 26214400`),
    check('gchat_storage_file_lease', sql`(${t.leaseToken} is null) = (${t.leaseUntil} is null)`),
    check(
      'gchat_storage_file_expiry',
      sql`(${t.state} in ('uploading', 'staged') and ${t.expiresAt} is not null) or (${t.state} in ('active', 'deleting', 'deleted') and ${t.expiresAt} is null)`,
    ),
    check(
      'gchat_storage_file_key',
      sql`${t.state} not in ('staged', 'active') or ${t.encryptionKeyId} is not null`,
    ),
    index('gchat_storage_file_cleanup').on(t.namespace, t.state, t.expiresAt),
  ],
);

export type StorageFileRow = typeof storageFiles.$inferSelect;
