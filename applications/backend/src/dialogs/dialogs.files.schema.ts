import { sql } from 'drizzle-orm';
import type { AnyPgColumn, PgTableExtraConfigValue } from 'drizzle-orm/pg-core';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { users } from '../auth/auth.schema.js';
import { dialogMessages, dialogs } from './dialogs.schema.js';

export const dialogUploads = pgTable(
  'gchat_dialog_uploads',
  {
    id: uuid('id').primaryKey(),
    dialogId: uuid('dialog_id')
      .notNull()
      .references((): AnyPgColumn => dialogs.id, { onDelete: 'restrict' }),
    senderId: uuid('sender_id')
      .notNull()
      .references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
    clientMessageId: uuid('client_message_id').notNull(),
    attempt: integer('attempt').notNull(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }).notNull(),
    state: text('state').notNull(),
    messageId: uuid('message_id').references((): AnyPgColumn => dialogMessages.id, {
      onDelete: 'restrict',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('gchat_dialog_upload_client').on(t.dialogId, t.senderId, t.clientMessageId),
    uniqueIndex('gchat_dialog_upload_sender_active')
      .on(t.senderId)
      .where(sql`${t.state} in ('receiving','staging')`),
    check(
      'gchat_dialog_upload_state',
      sql`${t.state} in ('receiving','staging','committed','abandoned')`,
    ),
    check('gchat_dialog_upload_attempt', sql`${t.attempt} > 0`),
    check(
      'gchat_dialog_upload_committed',
      sql`${t.state} <> 'committed' or ${t.messageId} is not null`,
    ),
    index('gchat_dialog_upload_expiry').on(t.state, t.leaseUntil),
  ],
);

export const dialogUploadObjects = pgTable(
  'gchat_dialog_upload_objects',
  {
    id: uuid('id').primaryKey(),
    uploadId: uuid('upload_id')
      .notNull()
      .references((): AnyPgColumn => dialogUploads.id, { onDelete: 'restrict' }),
    attempt: integer('attempt').notNull(),
    role: text('role').notNull(),
    cleanupRequested: boolean('cleanup_requested').notNull().default(false),
  },
  (t): PgTableExtraConfigValue[] => [
    check('gchat_dialog_upload_object_attempt', sql`${t.attempt} > 0`),
    check('gchat_dialog_upload_object_role', sql`${t.role} in ('block','manifest')`),
    index('gchat_dialog_upload_object_owner').on(t.uploadId, t.attempt),
  ],
);

export const dialogAttachmentRefs = pgTable(
  'gchat_dialog_attachment_refs',
  {
    id: uuid('id').primaryKey(),
    messageId: uuid('message_id')
      .notNull()
      .references((): AnyPgColumn => dialogMessages.id, { onDelete: 'restrict' }),
    ordinal: integer('ordinal').notNull(),
    fileId: uuid('file_id').notNull(),
    manifestId: uuid('manifest_id').notNull(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('gchat_dialog_attachment_position').on(t.messageId, t.ordinal),
    check('gchat_dialog_attachment_ordinal', sql`${t.ordinal} between 0 and 9`),
  ],
);

export type UploadAttempt = Pick<typeof dialogUploads.$inferSelect, 'id' | 'attempt'>;
