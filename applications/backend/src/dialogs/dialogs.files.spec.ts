import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

import { ConfigService } from '@nestjs/config';

import type { DatabaseService } from '../database/database.service.js';
import { ErrorService } from '../error/error.service.js';
import { LoggerService } from '../logger/logger.service.js';
import type { FeatureStorage } from '../storage/storage.types.js';
import { DialogsFiles } from './dialogs.files.js';
import { FILE_BLOCK_BYTES, type StoredAttachment } from './dialogs.parts.js';

function setup(): {
  files: DialogsFiles;
  item: StoredAttachment;
  reads: string[];
  blocks: string[];
} {
  const blocks = [randomUUID(), randomUUID()];
  const item = {
    id: randomUUID(),
    name: 'file.bin',
    size: FILE_BLOCK_BYTES + 2,
    file_id: randomUUID(),
    manifest_id: randomUUID(),
  };
  const manifest = {
    version: 1,
    file_id: item.file_id,
    size: item.size,
    block_size: FILE_BLOCK_BYTES,
    blocks: [
      { id: blocks[0], size: FILE_BLOCK_BYTES },
      { id: blocks[1], size: 2 },
    ],
  };
  const objects = new Map<string, Buffer>([
    [item.manifest_id, Buffer.from(JSON.stringify(manifest))],
    [blocks[0], Buffer.alloc(FILE_BLOCK_BYTES, 1)],
    [blocks[1], Buffer.from([2, 3])],
  ]);
  const reads: string[] = [];
  const storage = {
    get: async (id: string): Promise<Buffer> => {
      reads.push(id);

      return Buffer.from(objects.get(id)!);
    },
  } as FeatureStorage;
  const files = new DialogsFiles(
    {} as DatabaseService,
    storage,
    new ConfigService({ STORAGE_ENABLED: 'true' }),
    new ErrorService(),
    new LoggerService(),
  );

  return { files, item, reads, blocks };
}

describe('Bounded attachment download', (): void => {
  it('does not read later blocks after a slow reader disconnects', async (): Promise<void> => {
    const { files, item, reads, blocks } = setup();
    const { stream } = await files.open(item, undefined, undefined, async (): Promise<void> => {});

    expect(reads).toEqual([item.manifest_id, blocks[0]]);
    const iterator = stream[Symbol.asyncIterator]();
    const { value } = await iterator.next();

    expect(value.length).toBeLessThanOrEqual(65_536);
    const closed = once(stream, 'close');

    stream.destroy();
    await closed;
    expect(reads).toEqual([item.manifest_id, blocks[0]]);
  });

  it('stops before delivering the next block when current authorization is revoked', async (): Promise<void> => {
    const { files, item } = setup();
    let checks = 0;
    const { stream } = await files.open(item, undefined, undefined, async (): Promise<void> => {
      checks++;

      if (checks > 1) {
        throw new ErrorService().forbidden();
      }
    });
    let bytes = 0;

    await expect(
      (async (): Promise<void> => {
        for await (const chunk of stream) {
          bytes += chunk.length;
        }
      })(),
    ).rejects.toMatchObject({ status: 403 });
    expect(bytes).toBe(FILE_BLOCK_BYTES);
    expect(checks).toBe(2);
  });

  it('releases bounded download admission after abandoned streams and failed preflight', async (): Promise<void> => {
    const { files, item } = setup();
    const opened = [];

    for (let index = 0; index < 4; index++) {
      opened.push(await files.open(item, undefined, undefined, async (): Promise<void> => {}));
    }

    await expect(
      files.open(item, undefined, undefined, async (): Promise<void> => {}),
    ).rejects.toMatchObject({ status: 503 });

    for (const { stream } of opened) {
      const closed = once(stream, 'close');

      stream.destroy();
      await closed;
    }

    await expect(
      files.open(item, undefined, undefined, async (): Promise<void> => {
        throw new ErrorService().forbidden();
      }),
    ).rejects.toMatchObject({ status: 403 });
    const { stream } = await files.open(item, undefined, undefined, async (): Promise<void> => {});
    const closed = once(stream, 'close');

    stream.destroy();
    await closed;
  });
});
