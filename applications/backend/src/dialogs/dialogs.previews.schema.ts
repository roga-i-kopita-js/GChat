import { sql } from 'drizzle-orm';
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';
import { check, index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const dialogPreviews = pgTable(
  'gchat_dialog_previews',
  {
    fileId: uuid('file_id').primaryKey(),
    manifestId: uuid('manifest_id').notNull(),
    state: text('state').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    processorVersion: integer('processor_version').notNull().default(3),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    leaseToken: uuid('lease_token'),
    descriptorId: uuid('descriptor_id'),
  },
  (t): PgTableExtraConfigValue[] => [
    check(
      'gchat_dialog_preview_state',
      sql`${t.state} in ('pending','processing','ready','unsupported','failed')`,
    ),
    check('gchat_dialog_preview_attempts', sql`${t.attempts} between 0 and 3`),
    check(
      'gchat_dialog_preview_ready',
      sql`${t.state} <> 'ready' or ${t.descriptorId} is not null`,
    ),
    index('gchat_dialog_preview_queue').on(t.state, t.availableAt, t.leaseUntil),
  ],
);
