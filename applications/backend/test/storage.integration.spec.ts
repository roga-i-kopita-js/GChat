import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { jest } from '@jest/globals';
import { ModulesContainer } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import pg from 'pg';

import { DatabaseService } from '../src/database/database.service.js';
import { runMigrations } from '../src/database/migrations.js';
import { ErrorService } from '../src/error/error.service.js';
import { LoggerService } from '../src/logger/logger.service.js';
import { StorageCore } from '../src/storage/storage.core.js';
import { StorageCrypto } from '../src/storage/storage.crypto.js';
import { StorageRepository } from '../src/storage/storage.repository.js';
import { STORAGE_KEY_BUDGET } from '../src/storage/storage.types.js';
import { MemoryStorageTransport, storageSettings } from './storage.fixture.js';

const integration = process.env.STORAGE_INTEGRATION_DATABASE_URL ? describe : describe.skip;

integration('Storage PostgreSQL lifecycle with isolated fake S3', (): void => {
  const name = `gchat_storage_${randomUUID().replaceAll('-', '')}`;
  const settings = storageSettings();
  const logger = new LoggerService();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let database: DatabaseService;
  let repository: StorageRepository;
  let core: StorageCore;
  let transport: MemoryStorageTransport;

  beforeAll(async (): Promise<void> => {
    admin = new pg.Pool({ connectionString: process.env.STORAGE_INTEGRATION_DATABASE_URL });
    await admin.query(`CREATE DATABASE "${name}"`);
    const target = new URL(process.env.STORAGE_INTEGRATION_DATABASE_URL!);

    target.pathname = `/${name}`;
    await runMigrations(target.href, fileURLToPath(new URL('../drizzle/', import.meta.url)));
    await runMigrations(target.href, fileURLToPath(new URL('../drizzle/', import.meta.url)));
    pool = new pg.Pool({ connectionString: target.href, max: 5 });
    database = new DatabaseService(pool);
    repository = new StorageRepository(database, new ErrorService());

    if (!settings.value.enabled) {
      throw new Error('Test settings disabled');
    }

    await repository.initialize(settings.value);
    await pool.query('CREATE TABLE storage_test_links (id uuid PRIMARY KEY)');
  }, 30000);

  afterAll(async (): Promise<void> => {
    // Graceful DROP waits for closing clients; FORCE can race pool.end() termination.
    await pool?.end();

    if (admin) {
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
      } finally {
        await admin.end();
      }
    }
  });

  beforeEach((): void => {
    transport = new MemoryStorageTransport();
    const crypto = new StorageCrypto(settings, repository, logger);

    core = new StorageCore(
      settings,
      repository,
      crypto,
      transport,
      new ErrorService(),
      logger,
      new ModulesContainer(),
    );
  });

  afterEach((): void => {
    core.onModuleDestroy();
    jest.restoreAllMocks();
  });

  async function confirm(id: string, featureKey = 'dialogs'): Promise<void> {
    await database.db.transaction(async (tx): Promise<void> => {
      await core.confirm(featureKey, tx, id);
    });
  }

  it('stages encrypted bytes and atomically confirms the business link', async (): Promise<void> => {
    const id = randomUUID();

    await core.put('dialogs', 10, { id, body: Buffer.from('secret') });
    await expect(core.get('dialogs', id)).rejects.toMatchObject({ status: 404 });
    await expect(
      database.db.transaction(async (tx): Promise<void> => {
        await core.confirm('dialogs', tx, id);
        await tx.execute(sql`insert into storage_test_links (id) values (${id})`);

        throw new Error('Rollback business operation');
      }),
    ).rejects.toThrow('Rollback business');
    await expect(core.get('dialogs', id)).rejects.toMatchObject({ status: 404 });
    const { rows } = await pool.query('SELECT * FROM storage_test_links WHERE id = $1', [id]);

    expect(rows).toHaveLength(0);
    await database.db.transaction(async (tx): Promise<void> => {
      await core.confirm('dialogs', tx, id);
      await tx.execute(sql`insert into storage_test_links (id) values (${id})`);
    });
    expect(await core.get('dialogs', id)).toEqual(Buffer.from('secret'));
    const stored = transport.objects.get(`gchat/test/dialogs/${id}`)!;

    expect(stored.includes(Buffer.from('secret'))).toBe(false);
    await confirm(id);
    await expect(core.get('avatars', id)).rejects.toMatchObject({ status: 404 });
    await core.delete('avatars', id);
    expect(await core.get('dialogs', id)).toEqual(Buffer.from('secret'));
  });

  it('recovers an unknown PUT and rejects conflicting bytes without consuming another key use', async (): Promise<void> => {
    const id = randomUUID();

    transport.failAfterWrite = true;
    await expect(
      core.put('dialogs', 10, { id, body: Buffer.from('secret') }),
    ).rejects.toMatchObject({ status: 503 });
    transport.failAfterWrite = false;
    await core.put('dialogs', 1, { id, body: Buffer.from('secret') });
    expect(transport.writes).toBe(1);
    await expect(
      core.put('dialogs', 10, { id, body: Buffer.from('change') }),
    ).rejects.toMatchObject({ code: 'STORAGE_FILE_CONFLICT' });
    await confirm(id);
    expect(await core.get('dialogs', id)).toEqual(Buffer.from('secret'));
    await core.put('dialogs', 1, { id, body: Buffer.from('secret') });
    expect(transport.writes).toBe(1);
  });

  it('recovers an unknown metadata commit without overwriting S3', async (): Promise<void> => {
    const id = randomUUID();
    const finish = repository.finish.bind(repository);

    jest.spyOn(repository, 'finish').mockImplementationOnce(async (row, keyId): Promise<void> => {
      await finish(row, keyId);

      throw new Error('Unknown commit');
    });
    await expect(core.put('dialogs', 10, { id, body: Buffer.from('data') })).rejects.toMatchObject({
      status: 503,
    });
    await core.put('dialogs', 10, { id, body: Buffer.from('data') });
    expect(transport.writes).toBe(1);
    await confirm(id);
  });

  it('keeps the winner of a conditional S3 write', async (): Promise<void> => {
    const id = randomUUID();
    const crypto = new StorageCrypto(settings, repository, logger);

    transport.beforePut = async (key): Promise<void> => {
      const { body } = await crypto.encrypt(Buffer.from('same'), {
        namespace: 'test',
        featureKey: 'dialogs',
        id,
        size: 4,
      });

      transport.objects.set(key, body);
    };
    await core.put('dialogs', 4, { id, body: Buffer.from('same') });
    await confirm(id);
    expect(await core.get('dialogs', id)).toEqual(Buffer.from('same'));
    expect(transport.writes).toBe(1);
  });

  it('invalidates a stale writer and removes its late object', async (): Promise<void> => {
    const id = randomUUID();
    let enter = (): void => {};
    let resume = (): void => {};
    const entered = new Promise<void>((resolve): void => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve): void => {
      resume = resolve;
    });

    transport.beforePut = async (): Promise<void> => {
      enter();
      await gate;
    };
    const operation = core.put('dialogs', 4, { id, body: Buffer.from('same') });

    await entered;
    await expect(core.put('dialogs', 4, { id, body: Buffer.from('same') })).rejects.toMatchObject({
      status: 503,
    });
    await core.delete('dialogs', id);
    resume();
    await expect(operation).rejects.toMatchObject({ status: 503 });
    expect(transport.objects.has(`gchat/test/dialogs/${id}`)).toBe(true);
    await core.cleanup();
    expect(transport.objects.has(`gchat/test/dialogs/${id}`)).toBe(false);
    await expect(core.get('dialogs', id)).rejects.toMatchObject({ status: 404 });
    await expect(core.put('dialogs', 4, { id, body: Buffer.from('same') })).rejects.toMatchObject({
      status: 503,
    });
  });

  it('expires unconfirmed files and retries deletion after S3 failures and late PUT', async (): Promise<void> => {
    const id = randomUUID();
    const key = `gchat/test/dialogs/${id}`;

    await core.put('dialogs', 4, { id, body: Buffer.from('same') });
    const saved = Buffer.from(transport.objects.get(key)!);

    await pool.query(
      "UPDATE gchat_storage_files SET expires_at = now() - interval '1 second' WHERE id = $1",
      [id],
    );
    await expect(
      database.db.transaction(async (tx): Promise<void> => {
        await core.confirm('dialogs', tx, id);
      }),
    ).rejects.toMatchObject({ status: 404 });
    transport.failDelete = true;
    await core.cleanup();
    expect(transport.objects.has(key)).toBe(true);
    transport.failDelete = false;
    await core.cleanup();
    expect(transport.objects.has(key)).toBe(false);
    transport.objects.set(key, saved);
    await core.cleanup();
    expect(transport.objects.has(key)).toBe(false);
  });

  it('does not remove active or unknown objects during paginated reconciliation', async (): Promise<void> => {
    const ids = [randomUUID(), randomUUID(), randomUUID()];

    for (const id of ids) {
      await core.put('dialogs', 4, { id, body: Buffer.from('same') });
      await confirm(id);
    }

    const unknown = `gchat/test/dialogs/${randomUUID()}`;

    transport.objects.set(unknown, Buffer.from('operator data'));
    transport.objects.set('gchat/test/dialogs/not-a-uuid', Buffer.from('operator data'));
    await core.delete('dialogs', ids[0]);
    await core.cleanup();
    expect(transport.objects.has(`gchat/test/dialogs/${ids[0]}`)).toBe(false);
    expect(transport.objects.has(unknown)).toBe(true);

    for (const id of ids.slice(1)) {
      expect(await core.get('dialogs', id)).toEqual(Buffer.from('same'));
    }
  });

  it('allocates distinct wrapping nonces concurrently and rejects key rebindings', async (): Promise<void> => {
    const uses = await Promise.all(
      Array.from({ length: 20 }, (): Promise<number> => repository.reserveKey('first', 'test')),
    );

    expect(new Set(uses).size).toBe(20);
    const mismatched = storageSettings();

    if (!mismatched.value.enabled) {
      throw new Error();
    }

    await expect(repository.initialize(mismatched.value)).rejects.toThrow('mismatch');
    const lost = storageSettings({
      STORAGE_ACTIVE_KEY_ID: 'other',
      STORAGE_ENCRYPTION_KEYS: JSON.stringify({ other: randomBytes(32).toString('base64') }),
    });

    if (!lost.value.enabled) {
      throw new Error();
    }

    await expect(repository.initialize(lost.value)).rejects.toThrow('historical key missing');
  });

  it('detects corruption and keeps historical reads and repeats working after key exhaustion', async (): Promise<void> => {
    const id = randomUUID();

    await core.put('dialogs', 4, { id, body: Buffer.from('same') });
    await confirm(id);
    const key = `gchat/test/dialogs/${id}`;
    const intact = Buffer.from(transport.objects.get(key)!);
    const corrupt = Buffer.from(intact);

    corrupt[corrupt.length - 1] ^= 1;
    transport.objects.set(key, corrupt);
    await expect(core.get('dialogs', id)).rejects.toMatchObject({ status: 500 });
    transport.objects.set(key, intact);

    if (!settings.value.enabled) {
      throw new Error();
    }

    const rotated = storageSettings({
      STORAGE_ACTIVE_KEY_ID: 'exhausted',
      STORAGE_ENCRYPTION_KEYS: JSON.stringify({
        first: settings.value.keys.get('first')!.toString('base64'),
        exhausted: randomBytes(32).toString('base64'),
      }),
    });

    if (!rotated.value.enabled) {
      throw new Error();
    }

    await repository.initialize(rotated.value);
    await pool.query('UPDATE gchat_storage_encryption_keys SET attempts = $1 WHERE id = $2', [
      STORAGE_KEY_BUDGET,
      'exhausted',
    ]);
    const restarted = new StorageCore(
      rotated,
      repository,
      new StorageCrypto(rotated, repository, logger),
      transport,
      new ErrorService(),
      logger,
      new ModulesContainer(),
    );

    try {
      await expect(
        restarted.put('dialogs', 4, { id: randomUUID(), body: Buffer.from('next') }),
      ).rejects.toMatchObject({ status: 503 });
      expect(await restarted.get('dialogs', id)).toEqual(Buffer.from('same'));
      await restarted.put('dialogs', 1, { id, body: Buffer.from('same') });
    } finally {
      restarted.onModuleDestroy();
    }
  });
});
