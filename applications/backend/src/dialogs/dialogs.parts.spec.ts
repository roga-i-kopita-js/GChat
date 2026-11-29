import { randomUUID } from 'node:crypto';

import { ErrorService } from '../error/error.service.js';
import {
  FILE_BLOCK_BYTES,
  manifestValue,
  partsValue,
  projectContent,
  safeFileName,
  sendParts,
  type StoredAttachment,
} from './dialogs.parts.js';

const error = new ErrorService();

describe('Attachment message boundaries', (): void => {
  it('keeps recorded presentation canonical and isolated from ordinary composition', (): void => {
    for (const presentation of ['voice', 'video_note'] as const) {
      const parts = [{ kind: 'attachment', index: 0, presentation }];

      expect(partsValue(parts, 1, error)).toEqual(parts);
      expect(projectContent(partsValue(parts, 1, error))).toEqual({
        kind: 'text',
        text: presentation === 'voice' ? 'Голосовое сообщение' : 'Видеосообщение',
      });
      expect(() => partsValue(parts, 1, error, false)).toThrow();
      expect(() => partsValue([...parts, { kind: 'text', text: 'Caption' }], 1, error)).toThrow();
      expect(() => partsValue(parts, 2, error)).toThrow();
    }

    expect(() =>
      partsValue([{ kind: 'attachment', index: 0, presentation: 'music' }], 1, error),
    ).toThrow();
  });

  it('authenticates the recorded manifest presentation without altering v1', (): void => {
    const item = {
      id: randomUUID(),
      file_id: randomUUID(),
      manifest_id: randomUUID(),
      name: 'recording.webm',
      size: 3,
    };
    const manifest = {
      version: 2,
      file_id: item.file_id,
      size: 3,
      block_size: FILE_BLOCK_BYTES,
      blocks: [{ id: randomUUID(), size: 3 }],
      presentation: 'voice',
    };
    const bytes = Buffer.from(JSON.stringify(manifest));

    expect(manifestValue(bytes, item, 'voice')).toEqual(manifest);
    expect(() => manifestValue(bytes, item, 'video_note')).toThrow();
    expect(() => manifestValue(bytes, item, null)).toThrow();
  });

  it('preserves legacy content and arbitrary part order with exactly one reference per file', (): void => {
    const text = { kind: 'text', text: 'Привет' };

    expect(sendParts({ content: text }, 2, error)).toEqual([
      text,
      { kind: 'attachment', index: 0 },
      { kind: 'attachment', index: 1 },
    ]);
    const parts = [
      { kind: 'attachment', index: 1 },
      text,
      { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' },
      { kind: 'attachment', index: 0 },
    ];

    expect(sendParts({ parts }, 2, error)).toEqual(parts);
    expect(projectContent(partsValue(parts, 2, error))).toEqual(text);
    expect(projectContent([{ kind: 'attachment', index: 0 }])).toEqual({
      kind: 'text',
      text: 'Файл',
    });
  });

  it.each([
    { parts: [] },
    { content: { kind: 'text', text: 'x' }, parts: [] },
    {},
    {
      parts: [
        { kind: 'attachment', index: 0 },
        { kind: 'attachment', index: 0 },
      ],
    },
    { parts: [{ kind: 'attachment', index: 1 }] },
    { parts: [{ kind: 'attachment', index: 0, manifest_id: randomUUID() }] },
    {
      parts: [
        { kind: 'text', text: 'x'.repeat(3000) },
        { kind: 'text', text: 'x'.repeat(1001) },
        { kind: 'attachment', index: 0 },
      ],
    },
  ])('rejects invalid composition %#', (input): void => {
    expect((): unknown => sendParts(input, 1, error)).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });

  it('does not accept client storage IDs or attachment references in fileless JSON', (): void => {
    expect((): unknown =>
      sendParts({ parts: [{ kind: 'attachment', index: 0 }] }, 0, error),
    ).toThrow();
    expect((): unknown =>
      partsValue(
        Array.from({ length: 33 }, (): object => ({ kind: 'text', text: 'x' })),
        0,
        error,
      ),
    ).toThrow();
    expect((): unknown =>
      sendParts({ content: { kind: 'text', text: '\ud800' } }, 0, error),
    ).toThrow();
  });

  it('normalizes untrusted names without header controls, paths or split UTF-8 code points', (): void => {
    expect(safeFileName('../folder\\  e\u0301\r\n\u202efile.txt  ')).toBe('éfile.txt');
    expect(safeFileName('../..')).toBe('file');
    expect(safeFileName('')).toBe('file');
    const name = safeFileName('😀'.repeat(100));

    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
    expect(name.endsWith('😀')).toBe(true);
  });
});

describe('Authenticated logical file manifest', (): void => {
  const attachment: StoredAttachment = {
    id: randomUUID(),
    name: 'file',
    size: FILE_BLOCK_BYTES + 1,
    file_id: randomUUID(),
    manifest_id: randomUUID(),
  };
  const original = {
    version: 1,
    file_id: attachment.file_id,
    size: attachment.size,
    block_size: FILE_BLOCK_BYTES,
    blocks: [
      { id: randomUUID(), size: FILE_BLOCK_BYTES },
      { id: randomUUID(), size: 1 },
    ],
  };

  it('accepts canonical ordered blocks and a zero-byte original without blocks', (): void => {
    expect(manifestValue(Buffer.from(JSON.stringify(original)), attachment)).toEqual(original);
    const empty = { ...original, size: 0, blocks: [] };

    expect(manifestValue(Buffer.from(JSON.stringify(empty)), { ...attachment, size: 0 })).toEqual(
      empty,
    );
  });

  it.each([
    { ...original, blocks: [...original.blocks].reverse() },
    { ...original, blocks: [original.blocks[0], original.blocks[0]] },
    { ...original, file_id: randomUUID() },
    { ...original, size: original.size - 1 },
    {
      ...original,
      blocks: [{ id: attachment.manifest_id, size: FILE_BLOCK_BYTES }, original.blocks[1]],
    },
    { ...original, block_size: 1024 },
    { ...original, extra: true },
  ])('rejects tampered manifest %#', (value): void => {
    expect((): unknown => manifestValue(Buffer.from(JSON.stringify(value)), attachment)).toThrow();
  });

  it('rejects noncanonical JSON and oversized metadata', (): void => {
    expect((): unknown =>
      manifestValue(Buffer.from(JSON.stringify(original, null, 2)), attachment),
    ).toThrow();
    expect((): unknown => manifestValue(Buffer.alloc(65537), attachment)).toThrow();
  });
});
