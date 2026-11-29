import type {
  DialogDto,
  DialogPermissionsDto,
  MessageDto,
  SendMessageDto,
  StickerContentDto,
} from '@gchat/backend-api';
import { stickerIds } from '@gchat/dialog-assets';
import { z } from 'zod';

import { refSchema } from '../device/contract';

export const contentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string() }),
  z.strictObject({ kind: z.literal('sticker'), sticker_id: z.string() }),
]);

export function isStickerId(value: unknown): value is StickerContentDto['sticker_id'] {
  return typeof value === 'string' && stickerIds.includes(value);
}

const sendContentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string() }),
  z.strictObject({
    kind: z.literal('sticker'),
    sticker_id: z.custom<StickerContentDto['sticker_id']>(isStickerId),
  }),
]);

const attachmentSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  size: z.number().int().nonnegative().max(100_000_000),
});
const partSchema = z.union([
  contentSchema,
  z.object({
    kind: z.literal('attachment'),
    index: z.number().int().min(0).max(9),
    presentation: z.enum(['voice', 'video_note']).optional(),
  }),
  z.unknown().transform(() => ({ kind: 'unsupported' as const })),
]);

export const draftPartSchema = z.union([
  sendContentSchema,
  z.object({
    kind: z.literal('file'),
    presentation: z.enum(['voice', 'video_note']).optional(),
    ref: refSchema,
    name: z.string(),
    size: z.number().int().min(0).max(100_000_000),
  }),
]);

export type DraftPart = z.infer<typeof draftPartSchema>;

export function partLabels(message: DialogMessage): string[] {
  return (message.parts ?? [message.content]).map((part) => {
    if (part.kind === 'unsupported') {
      return 'Часть сообщения недоступна';
    }

    if (part.kind === 'attachment') {
      if (part.presentation) {
        return part.presentation === 'voice' ? 'Голосовое сообщение' : 'Видеосообщение';
      }

      return message.attachments?.[part.index]?.name ?? 'Вложение недоступно';
    }

    return part.kind === 'text' ? part.text : 'Стикер';
  });
}

export function messageText(message?: DialogMessage): string {
  if (!message) {
    return '';
  }

  return (message.parts ?? [message.content])
    .filter((p) => p.kind === 'text')
    .map((p) => p.text)
    .join('\n');
}

export function editableText(message: DialogMessage): boolean {
  const parts = message.parts ?? [message.content];

  return (
    parts.filter((p) => p.kind === 'text').length === 1 &&
    parts.every((p) => p.kind === 'text' || p.kind === 'attachment')
  );
}

export function validateComposition(parts: DraftPart[]): string | null {
  const files = parts.filter((part) => part.kind === 'file');

  if (files.length > 10) {
    return 'Можно прикрепить до 10 файлов.';
  }

  if (files.reduce((sum, file) => sum + file.size, 0) > 100_000_000) {
    return 'Общий размер файлов превышает 100 МБ.';
  }

  if (parts.length > 32) {
    return 'В сообщении может быть до 32 частей.';
  }

  const texts = parts.filter((part) => part.kind === 'text');

  for (const part of texts) {
    const issue = checkText(part.text);

    if (issue) {
      return issue;
    }
  }

  if (texts.reduce((sum, part) => sum + Array.from(part.text).length, 0) > 4000) {
    return 'Не больше 4000 символов.';
  }

  return null;
}

export type DialogMessage = Omit<MessageDto, 'content' | 'reply' | 'parts' | 'attachments'> & {
  parts?: z.infer<typeof partSchema>[];
  attachments?: z.infer<typeof attachmentSchema>[];
  reply: ReplyInfo | null;
  content: z.infer<typeof contentSchema>;
  actions_verified: boolean;
};

const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const replySchema = z.strictObject({
  message_id: z.string().uuid(),
  sequence: sequence.min(1),
  version: sequence.min(1),
  sender_id: z.string().uuid(),
  sender_display_name: z.string().min(1),
  content: contentSchema,
});

export type ReplyInfo = z.infer<typeof replySchema>;

export const recordedDraftSchema = z.object({
  mimeType: z.string().min(1).max(255),
  ref: refSchema,
  name: z.string(),
  size: z.number().int().min(1).max(33554432),
  presentation: z.enum(['voice', 'video_note']),
  duration: z.number().positive().max(600.5),
  reply: replySchema.nullable().default(null),
});

export type RecordedDraft = z.infer<typeof recordedDraftSchema>;

export const messageSchema = z
  .object({
    parts: z.array(partSchema).min(1).max(32).optional(),
    attachments: z.array(attachmentSchema).max(10).optional(),
    reply: replySchema.nullable().optional(),
    actions_verified: z.boolean().default(false),
    forward: z
      .object({ author: z.object({ id: z.string().uuid(), display_name: z.string() }).nullable() })
      .nullable()
      .default(null),
    reaction_version: sequence.default(0),
    reaction_sequence: sequence.default(0),
    reactions: z
      .array(z.object({ emoji: z.string(), user_ids: z.array(z.string().uuid()).min(1).max(2) }))
      .default([]),
    own_reaction_states: z
      .array(
        z.object({
          emoji: z.string(),
          selected: z.boolean(),
          version: sequence.min(1),
          last_operation_id: z.string().uuid(),
        }),
      )
      .default([]),
    message_id: z.string().uuid(),
    dialog_id: z.string().uuid(),
    client_message_id: z.string().uuid(),
    sender_id: z.string().uuid(),
    sequence: sequence.min(1),
    created_at: z.string(),
    content: contentSchema,
    status: z.enum(['sent', 'read']),
    version: sequence.min(1).default(1),
    edited_at: z.string().nullable().default(null),
    edit_sequence: sequence.default(0),
    last_edit_id: z.string().uuid().nullable().default(null),
  })
  .transform((message) => ({
    ...message,
    reply: message.reply ?? null,
    actions_verified: message.reply === undefined ? false : message.actions_verified,
  }));

export function networkMessage(value: unknown): DialogMessage {
  if (
    !value ||
    typeof value !== 'object' ||
    ![
      'reply',
      'forward',
      'reaction_version',
      'reaction_sequence',
      'reactions',
      'own_reaction_states',
    ].every((key) => key in value)
  ) {
    throw new StorageError('INVALID_PAGE');
  }

  return messageSchema.parse({ ...value, actions_verified: true });
}

export const dialogSchema = z.object({
  dialog_id: z.string().uuid(),
  peer_id: z.string().uuid(),
  peer_display_name: z.string(),
  has_unread_messages: z.boolean(),
  created_at: z.string(),
  last_message_at: z.string().nullable(),
  last_message: messageSchema.nullable().default(null),
  last_sequence: sequence,
  last_read_sequence: sequence,
  peer_last_read_sequence: sequence,
});

export type DialogSummary = Omit<DialogDto, 'last_message'> & {
  last_message: DialogMessage | null;
};

export const eventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('dialog.message_reactions_available'),
    payload: z.object({ dialog_id: z.string().uuid(), last_reaction_sequence: sequence }),
  }),
  z.object({
    type: z.literal('dialog.message_edits_available'),
    payload: z.object({ dialog_id: z.string().uuid(), last_edit_sequence: sequence }),
  }),
  z.object({
    type: z.literal('dialog.messages_available'),
    payload: z.object({ dialog_id: z.string().uuid(), last_sequence: sequence }),
  }),
  z.object({
    type: z.literal('dialog.read_updated'),
    payload: z.object({
      dialog_id: z.string().uuid(),
      reader_id: z.string().uuid(),
      last_read_sequence: sequence,
    }),
  }),
]);

export const outboxSchema = z.object({
  format_version: z.union([z.literal(1), z.literal(2)]).optional(),
  composition: z.array(draftPartSchema).optional(),
  reply: replySchema.nullable().default(null),
  reply_conflict: z.boolean().optional(),
  operation: z.enum(['send', 'forward']).default('send'),
  source_dialog_id: z.string().uuid().optional(),
  source_message_id: z.string().uuid().optional(),
  expected_source_version: sequence.min(1).optional(),
  client_message_id: z.string().uuid(),
  content: sendContentSchema,
  created_at: z.string(),
  state: z.enum(['prepared', 'sending', 'unknown', 'rejected']),
  error: z.string().nullable(),
});

export type PendingMessage = z.infer<typeof outboxSchema>;

export const recordSchema = z.object({
  revision: sequence,
  dialog: dialogSchema.nullable(),
  permissions: z.object({ can_read: z.boolean(), can_send: z.boolean() }).nullable(),
  initialized: z.boolean(),
  sync_sequence: sequence,
  edit_sync_sequence: sequence.default(0),
  reaction_sync_sequence: sequence.default(0),
  ranges: z.array(z.tuple([sequence, sequence])),
  before_sequence: sequence.nullable(),
  has_older: z.boolean(),
  draft: z.object({
    recording: recordedDraftSchema.optional(),
    composition: z.array(draftPartSchema).optional(),
    text: z.string(),
    revision: sequence,
    reply_to: replySchema.nullable().default(null),
  }),
  outbox: z.array(outboxSchema),
  read: sequence,
  peer_read: sequence,
});

export type DialogRecord = z.infer<typeof recordSchema>;

export interface Scope {
  serverOrigin: string;
  accountId: string;
  deviceId: string;
  sessionId: string;
}

export interface Page {
  messages: DialogMessage[];
  has_more: boolean;
}

export interface StoredDialog {
  record: DialogRecord;
  messages: DialogMessage[];
}

export function emptyRecord(): DialogRecord {
  return {
    revision: 0,
    dialog: null,
    permissions: null,
    initialized: false,
    sync_sequence: 0,
    edit_sync_sequence: 0,
    reaction_sync_sequence: 0,
    ranges: [],
    before_sequence: null,
    has_older: false,
    draft: { text: '', revision: 0, reply_to: null },
    outbox: [],
    read: 0,
    peer_read: 0,
  };
}

export class StorageError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function checkText(text: string): string | null {
  if (!text.trim()) {
    return 'Введите сообщение';
  }

  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) {
    return 'Текст содержит некорректный символ';
  }

  if (Array.from(text).length > 4000) {
    return 'Не больше 4000 символов';
  }

  if (
    new TextEncoder().encode(
      JSON.stringify({
        client_message_id: '00000000-0000-4000-8000-000000000000',
        content: { kind: 'text', text },
      }),
    ).length > 65536
  ) {
    return 'Сообщение слишком большое';
  }

  return null;
}

export function mergeMessages(
  current: DialogMessage[],
  incoming: DialogMessage[],
): DialogMessage[] {
  const messages = new Map(
    current.map((message): [string, DialogMessage] => [message.message_id, message]),
  );

  for (const message of incoming) {
    const previous = messages.get(message.message_id);

    if (
      previous &&
      previous.version === message.version &&
      JSON.stringify([
        previous.content,
        previous.edited_at,
        previous.edit_sequence,
        previous.last_edit_id,
      ]) !==
        JSON.stringify([
          message.content,
          message.edited_at,
          message.edit_sequence,
          message.last_edit_id,
        ])
    ) {
      throw new StorageError('INVALID_MESSAGE_VERSION');
    }

    if (
      previous?.actions_verified &&
      message.actions_verified &&
      JSON.stringify([previous.forward, previous.reply]) !==
        JSON.stringify([message.forward, message.reply])
    ) {
      throw new StorageError('INVALID_MESSAGE_VERSION');
    }

    if (
      previous?.actions_verified &&
      message.actions_verified &&
      previous.reaction_version === message.reaction_version &&
      JSON.stringify([
        previous.reaction_sequence,
        previous.reactions,
        previous.own_reaction_states,
      ]) !==
        JSON.stringify([message.reaction_sequence, message.reactions, message.own_reaction_states])
    ) {
      throw new StorageError('INVALID_REACTION_VERSION');
    }

    const actions =
      previous?.actions_verified &&
      (!message.actions_verified || previous.reaction_version > message.reaction_version)
        ? previous
        : message;

    messages.set(message.message_id, {
      ...(previous && previous.version > message.version ? previous : message),
      forward: previous?.actions_verified ? previous.forward : message.forward,
      reply: previous?.actions_verified ? previous.reply : message.reply,
      actions_verified: !!(previous?.actions_verified || message.actions_verified),
      reaction_version: actions.reaction_version,
      reaction_sequence: actions.reaction_sequence,
      reactions: actions.reactions,
      own_reaction_states: actions.own_reaction_states,
      status: previous?.status === 'read' ? 'read' : message.status,
    });
  }

  return [...messages.values()].sort((a, b): number => a.sequence - b.sequence);
}

export function mergeMetadata(
  record: DialogRecord,
  dialog: DialogSummary,
  permissions?: DialogPermissionsDto,
): void {
  record.read = Math.max(record.read, dialog.last_read_sequence);
  record.peer_read = Math.max(record.peer_read, dialog.peer_last_read_sequence);
  const previous = record.dialog;
  const older = previous && previous.last_sequence > dialog.last_sequence;

  record.dialog = {
    ...dialog,
    ...(older
      ? {
          last_sequence: previous.last_sequence,
          last_message_at: previous.last_message_at,
          // A null response revokes the preview even when its activity snapshot is older.
          last_message: dialog.last_message === null ? null : previous.last_message,
        }
      : {}),
    last_read_sequence: record.read,
    peer_last_read_sequence: record.peer_read,
  };

  if (
    record.dialog?.last_message &&
    previous?.last_message?.message_id === record.dialog.last_message.message_id
  ) {
    record.dialog.last_message = mergeMessages(
      [previous.last_message],
      [record.dialog.last_message],
    )[0]!;
  }

  if (permissions) {
    record.permissions = permissions;
  }
}

export function commitPage(
  record: DialogRecord,
  messages: DialogMessage[],
  page: Page,
  direction: 'initial' | 'tail' | 'before' | 'after',
  cursor?: number,
  accountId?: string,
): DialogMessage[] {
  if (page.has_more && !page.messages.length) {
    throw new StorageError('INVALID_PAGE');
  }

  if (direction === 'after' && cursor !== record.sync_sequence) {
    throw new StorageError('STORAGE_CONFLICT');
  }

  if (direction === 'before' && cursor !== record.before_sequence) {
    throw new StorageError('STORAGE_CONFLICT');
  }

  if (direction === 'initial' && record.initialized) {
    throw new StorageError('STORAGE_CONFLICT');
  }

  const positions = page.messages.map((message): number => message.sequence);

  if (positions.length) {
    const first = Math.min(...positions);
    const last = Math.max(...positions);

    record.ranges.push([direction === 'after' ? (cursor ?? first) + 1 : first, last]);
    record.ranges.sort((a, b): number => a[0] - b[0]);
    record.ranges = record.ranges.reduce<[number, number][]>(
      (ranges, range): [number, number][] => {
        const previous = ranges.at(-1);

        if (previous && previous[1] + 1 >= range[0]) {
          previous[1] = Math.max(previous[1], range[1]);
        } else {
          ranges.push([...range]);
        }

        return ranges;
      },
      [],
    );

    if (direction === 'initial' || direction === 'after') {
      record.sync_sequence = last;
    }

    if (direction === 'initial' || direction === 'before') {
      record.before_sequence = first;
    }
  }

  if (direction === 'initial') {
    record.initialized = true;
  }

  if (direction === 'initial' || direction === 'before') {
    record.has_older = page.has_more;
  }

  const next = mergeMessages(messages, page.messages);

  record.outbox = record.outbox.filter(
    (pending): boolean =>
      !next.some(
        (message): boolean =>
          message.sender_id === accountId &&
          message.client_message_id === pending.client_message_id,
      ),
  );

  return next;
}

export type MessageInput = NonNullable<SendMessageDto['content']>;

export interface EditPage extends Page {
  next_edit_sequence: number;
}

export function commitEdits(value: StoredDialog, page: EditPage, cursor?: number): void {
  if (cursor !== undefined) {
    if (value.record.edit_sync_sequence !== cursor) {
      throw new StorageError('STORAGE_CONFLICT');
    }

    if (
      !Number.isSafeInteger(page.next_edit_sequence) ||
      page.next_edit_sequence < cursor ||
      (page.has_more && (!page.messages.length || page.next_edit_sequence <= cursor)) ||
      page.messages.some(
        (message): boolean =>
          message.edit_sequence <= cursor || message.edit_sequence > page.next_edit_sequence,
      ) ||
      page.messages.some(
        (message, index): boolean =>
          index > 0 && page.messages[index - 1]!.edit_sequence >= message.edit_sequence,
      ) ||
      (page.has_more && page.messages.at(-1)?.edit_sequence !== page.next_edit_sequence)
    ) {
      throw new StorageError('INVALID_PAGE');
    }
  }

  value.messages = mergeMessages(value.messages, page.messages);
  const preview = value.record.dialog?.last_message;
  const updated =
    preview && value.messages.find((message): boolean => message.message_id === preview.message_id);

  if (preview && updated && value.record.dialog) {
    value.record.dialog.last_message = mergeMessages([preview], [updated])[0]!;
  }

  if (cursor !== undefined) {
    value.record.edit_sync_sequence = page.next_edit_sequence;
  }
}

export function visibleMessages(value: StoredDialog): DialogMessage[] {
  return value.messages.filter((message): boolean =>
    value.record.ranges.some(
      ([first, last]): boolean => message.sequence >= first && message.sequence <= last,
    ),
  );
}

export interface ReactionPage extends Page {
  next_reaction_sequence: number;
}

export function commitReactions(value: StoredDialog, page: ReactionPage, cursor?: number): void {
  if (cursor !== undefined) {
    if (value.record.reaction_sync_sequence !== cursor) {
      throw new StorageError('STORAGE_CONFLICT');
    }

    if (
      !Number.isSafeInteger(page.next_reaction_sequence) ||
      page.next_reaction_sequence < cursor ||
      (page.has_more && (!page.messages.length || page.next_reaction_sequence <= cursor)) ||
      page.messages.some(
        (message, index) =>
          message.reaction_sequence <= cursor ||
          message.reaction_sequence > page.next_reaction_sequence ||
          (index > 0 && page.messages[index - 1]!.reaction_sequence >= message.reaction_sequence),
      ) ||
      (page.has_more && page.messages.at(-1)?.reaction_sequence !== page.next_reaction_sequence)
    ) {
      throw new StorageError('INVALID_PAGE');
    }
  }

  commitEdits(value, { messages: page.messages, next_edit_sequence: 0, has_more: false });

  if (cursor !== undefined) {
    value.record.reaction_sync_sequence = page.next_reaction_sequence;
  }
}
