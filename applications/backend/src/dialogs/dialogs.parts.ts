import type { ErrorService } from '../error/error.service.js';
import { contentValue, type MessageContent } from './dialogs.validation.js';

export const UPLOAD_MAX_BYTES = 100_000_000;

export const UPLOAD_BODY_BYTES = UPLOAD_MAX_BYTES + 131_072;

export const FILE_BLOCK_BYTES = 4_194_304;

export const FILE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type RecordingPresentation = 'voice' | 'video_note';

export type MessagePart =
  MessageContent | { kind: 'attachment'; index: number; presentation?: RecordingPresentation };

export interface StoredAttachment {
  id: string;
  name: string;
  size: number;
  file_id: string;
  manifest_id: string;
  /** Derived from the authenticated part, never serialized into attachments. */
  presentation?: RecordingPresentation;
}

export interface FileManifest {
  version: 1 | 2;
  file_id: string;
  size: number;
  block_size: number;
  blocks: { id: string; size: number }[];
  presentation?: RecordingPresentation;
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).sort().join() === [...keys].sort().join();
}

export function safeFileName(value: string): string {
  const base = (value.normalize('NFC').split(/[/\\]/).pop() ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim();
  let name = '';

  for (const point of base) {
    if (Buffer.byteLength(name + point) > 255) {
      break;
    }

    name += point;
  }

  return !name || name === '.' || name === '..' ? 'file' : name;
}

export function partsValue(
  value: unknown,
  fileCount: number,
  error: ErrorService,
  allowPresentation = true,
): MessagePart[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32 || fileCount > 10) {
    throw error.validation();
  }

  const indexes = new Set<number>();
  let textSize = 0;
  const parts = value.map((item: unknown): MessagePart => {
    if (record(item) && item.kind === 'attachment') {
      if (
        !exact(
          item,
          item.presentation !== undefined && allowPresentation
            ? ['kind', 'index', 'presentation']
            : ['kind', 'index'],
        ) ||
        (item.presentation !== undefined &&
          item.presentation !== 'voice' &&
          item.presentation !== 'video_note') ||
        typeof item.index !== 'number' ||
        !Number.isSafeInteger(item.index) ||
        item.index < 0 ||
        item.index >= fileCount ||
        indexes.has(item.index)
      ) {
        throw error.validation();
      }

      indexes.add(item.index);

      return {
        kind: 'attachment',
        index: item.index,
        ...(item.presentation ? { presentation: item.presentation } : {}),
      };
    }

    const content = contentValue(item, error);

    if (content.kind === 'text') {
      textSize += [...content.text].length;
    }

    return content;
  });

  if (indexes.size !== fileCount || textSize > 4000) {
    throw error.validation();
  }

  if (
    parts.some((part) => part.kind === 'attachment' && part.presentation) &&
    (parts.length !== 1 || fileCount !== 1)
  ) {
    throw error.validation();
  }

  return parts;
}

export function sendParts(
  input: { content?: unknown; parts?: unknown },
  fileCount: number,
  error: ErrorService,
): MessagePart[] {
  if ((input.content !== undefined) === (input.parts !== undefined)) {
    throw error.validation();
  }

  if (input.parts !== undefined) {
    return partsValue(input.parts, fileCount, error);
  }

  const parts: MessagePart[] = [contentValue(input.content, error)];

  for (let index = 0; index < fileCount; index++) {
    parts.push({ kind: 'attachment', index });
  }

  return partsValue(parts, fileCount, error);
}

export function projectContent(parts: MessagePart[]): MessageContent {
  const recording = parts.find((part) => part.kind === 'attachment' && part.presentation);

  if (recording?.kind === 'attachment' && recording.presentation) {
    return {
      kind: 'text',
      text: recording.presentation === 'voice' ? 'Голосовое сообщение' : 'Видеосообщение',
    };
  }

  const text = parts
    .flatMap((part): string[] => (part.kind === 'text' ? [part.text] : []))
    .join('\n');

  if (text) {
    return { kind: 'text', text: [...text].slice(0, 4000).join('') };
  }

  const sticker = parts.find(
    (part): part is Extract<MessagePart, { kind: 'sticker' }> => part.kind === 'sticker',
  );

  if (sticker) {
    return { kind: 'sticker', sticker_id: sticker.sticker_id };
  }

  const files = parts.filter((part): boolean => part.kind === 'attachment').length;

  return { kind: 'text', text: files === 1 ? 'Файл' : `Вложения: ${files}` };
}

export function attachmentsValue(value: unknown): StoredAttachment[] {
  if (!Array.isArray(value) || value.length > 10) {
    throw new Error('Invalid attachments');
  }

  const ids = new Set<string>();

  return value.map((item: unknown): StoredAttachment => {
    if (
      !exact(item, ['id', 'name', 'size', 'file_id', 'manifest_id']) ||
      typeof item.id !== 'string' ||
      !FILE_UUID.test(item.id) ||
      ids.has(item.id) ||
      typeof item.file_id !== 'string' ||
      !FILE_UUID.test(item.file_id) ||
      typeof item.manifest_id !== 'string' ||
      !FILE_UUID.test(item.manifest_id) ||
      typeof item.name !== 'string' ||
      item.name !== safeFileName(item.name) ||
      typeof item.size !== 'number' ||
      !Number.isSafeInteger(item.size) ||
      item.size < 0 ||
      item.size > UPLOAD_MAX_BYTES
    ) {
      throw new Error('Invalid attachment');
    }

    ids.add(item.id);

    return {
      id: item.id,
      name: item.name,
      size: item.size,
      file_id: item.file_id,
      manifest_id: item.manifest_id,
    };
  });
}

export function manifestValue(
  body: Buffer,
  attachment: StoredAttachment,
  expectedPresentation?: RecordingPresentation | null,
): FileManifest {
  if (body.length > 65_536) {
    throw new Error('Invalid manifest');
  }

  const value: unknown = JSON.parse(body.toString('utf8'));

  if (
    !record(value) ||
    !exact(
      value,
      value.version === 2
        ? ['version', 'file_id', 'size', 'block_size', 'blocks', 'presentation']
        : ['version', 'file_id', 'size', 'block_size', 'blocks'],
    ) ||
    (value.version !== 1 && value.version !== 2) ||
    (value.version === 2 &&
      value.presentation !== 'voice' &&
      value.presentation !== 'video_note') ||
    (expectedPresentation !== undefined && (value.presentation ?? null) !== expectedPresentation) ||
    value.file_id !== attachment.file_id ||
    value.size !== attachment.size ||
    value.block_size !== FILE_BLOCK_BYTES ||
    !Array.isArray(value.blocks) ||
    value.blocks.length > 24
  ) {
    throw new Error('Invalid manifest');
  }

  const ids = new Set<string>([attachment.manifest_id]);
  const blocks = value.blocks.map((block: unknown, index: number): { id: string; size: number } => {
    if (
      !exact(block, ['id', 'size']) ||
      typeof block.id !== 'string' ||
      !FILE_UUID.test(block.id) ||
      ids.has(block.id) ||
      typeof block.size !== 'number' ||
      !Number.isSafeInteger(block.size) ||
      block.size < 1 ||
      block.size > FILE_BLOCK_BYTES ||
      (index < (Array.isArray(value.blocks) ? value.blocks.length : 0) - 1 &&
        block.size !== FILE_BLOCK_BYTES)
    ) {
      throw new Error('Invalid block');
    }

    ids.add(block.id);

    return { id: block.id, size: block.size };
  });
  const manifest: FileManifest = {
    version: value.version,
    file_id: attachment.file_id,
    size: attachment.size,
    block_size: FILE_BLOCK_BYTES,
    blocks,
    ...(value.presentation === 'voice' || value.presentation === 'video_note'
      ? { presentation: value.presentation }
      : {}),
  };

  if (
    blocks.reduce((sum, block): number => sum + block.size, 0) !== attachment.size ||
    !Buffer.from(JSON.stringify(manifest)).equals(body)
  ) {
    throw new Error('Invalid manifest');
  }

  return manifest;
}
