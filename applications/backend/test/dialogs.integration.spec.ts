import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { ModulesContainer } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import { createClient } from 'redis';
import sharp from 'sharp';
import request from 'supertest';

import { AuthCrypto } from '../src/auth/auth.crypto.js';
import { AuthGuard, type AuthIdentity } from '../src/auth/auth.guard.js';
import { AuthLimits } from '../src/auth/auth.limits.js';
import { AuthRepository } from '../src/auth/auth.repository.js';
import { AuthService } from '../src/auth/auth.service.js';
import { AuthSessions } from '../src/auth/auth.sessions.js';
import { validateEnvironment } from '../src/config/environment.js';
import { DatabaseService } from '../src/database/database.service.js';
import { runMigrations } from '../src/database/migrations.js';
import { DevicesService } from '../src/devices/devices.service.js';
import { setupDialogBodyLimit } from '../src/dialogs/dialogs.body.js';
import { DialogsController } from '../src/dialogs/dialogs.controller.js';
import { DialogsCrypto } from '../src/dialogs/dialogs.crypto.js';
import { type DialogNotice, DialogsEvents } from '../src/dialogs/dialogs.events.js';
import { DialogsFiles } from '../src/dialogs/dialogs.files.js';
import { renderImage } from '../src/dialogs/dialogs.image-worker.js';
import { dialogRateScript, DialogsLimits } from '../src/dialogs/dialogs.limits.js';
import { DialogsMultipart } from '../src/dialogs/dialogs.multipart.js';
import { DialogsPreviews } from '../src/dialogs/dialogs.previews.js';
import { DialogsService } from '../src/dialogs/dialogs.service.js';
import { DialogsAttachmentController } from '../src/dialogs/dialogs-attachment.controller.js';
import { ErrorModule } from '../src/error/error.module.js';
import { ErrorService } from '../src/error/error.service.js';
import { GroupsRepository } from '../src/groups/groups.repository.js';
import { GroupsService } from '../src/groups/groups.service.js';
import { LoggerModule } from '../src/logger/logger.module.js';
import { LoggerService } from '../src/logger/logger.service.js';
import { RedisService } from '../src/redis/redis.service.js';
import { StorageCore } from '../src/storage/storage.core.js';
import { StorageCrypto } from '../src/storage/storage.crypto.js';
import { StorageRepository } from '../src/storage/storage.repository.js';
import { StorageService } from '../src/storage/storage.service.js';
import { MemoryStorageTransport, storageSettings } from './storage.fixture.js';

const integration =
  process.env.DIALOGS_INTEGRATION_DATABASE_URL && process.env.DIALOGS_INTEGRATION_REDIS_URL
    ? describe
    : describe.skip;

integration('Dialogs with isolated PostgreSQL, Redis and real HTTP guard', (): void => {
  const name = 'gchat_dialogs_' + randomUUID().replaceAll('-', '');
  const prefix = 'gchat:dialogs-test:' + randomUUID() + ':';
  const error = new ErrorService();
  let admin: pg.Pool;
  let pool: pg.Pool;
  let redis: ReturnType<typeof createClient>;
  let database: DatabaseService;
  let auth: AuthService;
  let devices: DevicesService;
  let service: DialogsService;
  let crypto: DialogsCrypto;
  let authCrypto: AuthCrypto;
  let events: DialogsEvents;
  let config: ConfigService;
  let limits: DialogsLimits;
  let files: DialogsFiles;
  let previews: DialogsPreviews;
  let fileCore: StorageCore;
  let fileTransport: MemoryStorageTransport;
  let app: NestExpressApplication;
  let actors: (AuthIdentity & { deviceId: string; token: string })[];
  let group: string;
  let notices: DialogNotice[];

  beforeAll(async (): Promise<void> => {
    admin = new pg.Pool({
      connectionString: process.env.DIALOGS_INTEGRATION_DATABASE_URL,
      connectionTimeoutMillis: 2000,
    });
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(process.env.DIALOGS_INTEGRATION_DATABASE_URL!);

    url.pathname = '/' + name;
    await runMigrations(url.href, resolve('drizzle'));
    await runMigrations(url.href, resolve('drizzle'));
    pool = new pg.Pool({ connectionString: url.href, max: 12, statement_timeout: 4000 });
    database = new DatabaseService(pool);
    redis = createClient({ url: process.env.DIALOGS_INTEGRATION_REDIS_URL });
    redis.on('error', (): void => {});
    await redis.connect();
    config = new ConfigService(
      validateEnvironment({
        ...process.env,
        APNS_ENABLED: 'false',
        DATABASE_URL: url.href,
        REDIS_URL: process.env.DIALOGS_INTEGRATION_REDIS_URL,
        REDIS_KEY_PREFIX: prefix,
      }),
    );
    authCrypto = new AuthCrypto(config, error);
    auth = new AuthService(
      new AuthRepository(database, error),
      authCrypto,
      new AuthSessions(database, error),
      new AuthLimits(error, config),
      error,
    );
    devices = new DevicesService(database, auth, error, config);
    crypto = new DialogsCrypto(config, database, error, new LoggerService());
    await crypto.onModuleInit();
    limits = new DialogsLimits(new RedisService(redis, config), error);
    events = new DialogsEvents();
    events.subscribe(async (notice): Promise<void> => {
      notices.push(notice);
    });
    const settings = storageSettings();
    const repository = new StorageRepository(database, error);

    if (!settings.value.enabled) {
      throw new Error('Test storage disabled');
    }

    await repository.initialize(settings.value);
    fileTransport = new MemoryStorageTransport();
    fileCore = new StorageCore(
      settings,
      repository,
      new StorageCrypto(settings, repository, new LoggerService()),
      fileTransport,
      error,
      new LoggerService(),
      new ModulesContainer(),
    );
    files = new DialogsFiles(
      database,
      new StorageService(fileCore, 'dialogs', 4194304),
      new ConfigService({ STORAGE_ENABLED: 'true' }),
      error,
      new LoggerService(),
    );
    previews = new DialogsPreviews(
      database,
      new StorageService(fileCore, 'dialogs', 4194304),
      new ConfigService({ STORAGE_ENABLED: 'true' }),
      error,
      new LoggerService(),
    );
    // ts-jest runs source modules; the compiled process boundary is tested separately.
    Object.defineProperty(previews, 'decode', {
      value: async (body: Buffer) => {
        try {
          const result = await renderImage(body);
          const { kind } = result;

          if (kind !== 'image') {
            return null;
          }

          return result;
        } catch {
          return null;
        }
      },
    });
    service = new DialogsService(
      database,
      auth,
      devices,
      new GroupsService(new GroupsRepository(database, error)),
      crypto,
      limits,
      error,
      events,
      files,
    );

    const module = await Test.createTestingModule({
      imports: [LoggerModule.forRoot(), ErrorModule],
      controllers: [DialogsController, DialogsAttachmentController],
      providers: [
        AuthGuard,
        DialogsMultipart,
        { provide: DialogsFiles, useValue: files },
        {
          provide: DialogsPreviews,
          useValue: {
            describe: previews.describe.bind(previews),
            admit: previews.admit.bind(previews),
            resource: previews.resource.bind(previews),
            playback: previews.playback.bind(previews),
          },
        },
        { provide: AuthService, useValue: auth },
        { provide: DialogsService, useValue: service },
      ],
    }).compile();

    const { createNestApplication: moduleCreateNestApplication } = module;

    app = moduleCreateNestApplication.bind(module)<NestExpressApplication>({
      bodyParser: false,
      logger: false,
    });
    setupDialogBodyLimit(app);
    await app.init();
  }, 20000);
  beforeEach(async (): Promise<void> => {
    await pool.query('TRUNCATE gchat_users,gchat_groups,gchat_devices,gchat_dialogs CASCADE');
    await pool.query('UPDATE gchat_dialog_encryption_keys SET encryption_attempts=0');
    await pool.query('TRUNCATE gchat_storage_files,gchat_dialog_previews');
    fileTransport.objects.clear();

    for await (const keys of redis.scanIterator({ MATCH: prefix + '*' })) {
      if (keys.length) {
        await redis.del(keys);
      }
    }

    actors = [];
    notices = [];

    for (let i = 0; i < 3; i++) {
      const userId = randomUUID();
      const sessionId = randomUUID();

      await pool.query(
        'INSERT INTO gchat_users(id,login,display_name,password_hash) VALUES($1,$2,$2,$3)',
        [userId, 'user' + i, 'unused'],
      );
      await pool.query(
        'INSERT INTO gchat_auth_sessions(id,user_id,refresh_token_hash) VALUES($1,$2,$3)',
        [sessionId, userId, 'unused'],
      );
      const account = await new AuthRepository(database, error).byId(userId);
      const { access_token: issueResultAccessToken } = await authCrypto.issue(account!, sessionId);
      const token = issueResultAccessToken;

      const deviceIdValue = await devices.bind(userId, sessionId, null);

      actors.push({
        userId,
        sessionId,
        deviceId: deviceIdValue,
        token,
        role: 'user',
        login: 'user' + i,
        displayName: 'user' + i,
      });
    }

    const { rows: queryResultRows } = await pool.query(
      "INSERT INTO gchat_groups(name) VALUES('dialogs') RETURNING id",
    );

    group = queryResultRows[0].id;

    for (const actor of actors) {
      await pool.query('INSERT INTO gchat_group_members VALUES($1,$2)', [group, actor.userId]);
    }
  });
  afterAll(async (): Promise<void> => {
    await app?.close();
    fileCore?.onModuleDestroy();

    if (redis?.isOpen) {
      for await (const keys of redis.scanIterator({ MATCH: prefix + '*' })) {
        if (keys.length) {
          await redis.del(keys);
        }
      }

      await redis.close();
    }

    await pool?.end();

    try {
      await admin?.query(`DROP DATABASE IF EXISTS "${name}"`);
    } finally {
      await admin?.end();
    }
  });
  const input = (
    text = 'secret',
  ): { client_message_id: string; content: { kind: 'text'; text: string } } => ({
    client_message_id: randomUUID(),
    content: { kind: 'text', text },
  });

  async function dialog(): Promise<string> {
    const { dialog: createResultDialog } = await service.create(actors[0], actors[1].userId);

    return createResultDialog.dialog_id;
  }
  async function resetRates(): Promise<void> {
    for await (const keys of redis.scanIterator({ MATCH: prefix + 'dialogs:rate:*' })) {
      if (keys.length) {
        await redis.del(keys);
      }
    }
  }

  function multipart(
    actor: AuthIdentity & { token: string },
    id: string,
    message: object,
    bodies: Buffer[],
    names: string[] = [],
  ): request.Test {
    const operation = request(app.getHttpServer())
      .post(`/dialogs/${id}/messages`)
      .set('Authorization', 'Bearer ' + actor.token)
      .field('message', JSON.stringify(message));

    for (let index = 0; index < bodies.length; index++) {
      operation.attach('files', bodies[index], {
        filename: names[index] ?? `file-${index}.bin`,
        contentType: 'application/octet-stream',
      });
    }

    return operation;
  }

  const videoTest = process.env.GCHAT_VIDEO_TESTS === 'true' ? it : it.skip;

  videoTest(
    'recorded messages preserve presentation across encryption, authorized playback and forwarding',
    async (): Promise<void> => {
      const id = await dialog();

      for (const presentation of ['voice', 'video_note'] as const) {
        const args =
          presentation === 'voice'
            ? [
                '-f',
                'lavfi',
                '-i',
                'sine=frequency=440:sample_rate=48000',
                '-t',
                '3',
                '-c:a',
                'libopus',
              ]
            : [
                '-f',
                'lavfi',
                '-i',
                'testsrc2=size=640x480:rate=15',
                '-f',
                'lavfi',
                '-i',
                'sine=frequency=440:sample_rate=48000',
                '-t',
                '3',
                '-c:v',
                'libvpx',
                '-deadline',
                'realtime',
                '-c:a',
                'libopus',
              ];
        const bytes = execFileSync(process.env.FFMPEG_PATH ?? 'ffmpeg', [
          '-v',
          'error',
          ...args,
          '-f',
          'webm',
          'pipe:1',
        ]);
        const submitted = {
          client_message_id: randomUUID(),
          parts: [{ kind: 'attachment', index: 0, presentation }],
        };
        const { status, body } = await multipart(
          actors[0],
          id,
          submitted,
          [bytes],
          ['recording.webm'],
        );

        expect(status).toBe(201);
        const { message } = body;

        expect(message.parts).toEqual(submitted.parts);
        expect(message.content.text).toBe(
          presentation === 'voice' ? 'Голосовое сообщение' : 'Видеосообщение',
        );
        const item = await service.attachment(
          actors[1],
          id,
          message.message_id,
          message.attachments[0].id,
        );
        const { presentation: itemPresentation, file_id: itemFile_id } = item;

        expect(itemPresentation).toBe(presentation);
        await previews.describe(item);
        await previews.tick();
        const meta = await previews.describe(item);

        expect(meta).toMatchObject({
          kind: presentation === 'voice' ? 'audio' : 'video',
          state: 'ready',
          playable: true,
          playback_type: presentation === 'voice' ? 'audio/mpeg' : 'video/mp4',
        });
        const { playback_size, waveform, width, height } = meta;

        expect(playback_size).toBeGreaterThan(0);

        if (presentation === 'voice') {
          expect(waveform).toHaveLength(64);
        } else {
          expect(width).toBe(480);
          expect(height).toBe(480);
        }

        const path = `/dialogs/${id}/messages/${message.message_id}/attachments/${message.attachments[0].id}`;
        const original = await request(app.getHttpServer())
          .get(path)
          .set('Authorization', 'Bearer ' + actors[1].token);
        const { body: originalBody } = original;

        expect(originalBody).toEqual(bytes);
        const ranged = await request(app.getHttpServer())
          .get(path + '/playback')
          .set('Authorization', 'Bearer ' + actors[1].token)
          .set('Range', 'bytes=0-16')
          .buffer(true)
          .parse((response, done) => {
            const chunks: Buffer[] = [];

            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => done(null, Buffer.concat(chunks)));
          });
        const { status: rangedStatus, body: rangedBody, headers: rangedHeaders } = ranged;

        expect(rangedStatus).toBe(206);
        expect(rangedBody.length).toBe(17);
        expect(rangedHeaders['content-range']).toBe(`bytes 0-16/${playback_size}`);
        expect(rangedHeaders['cache-control']).toBe('no-store');
        const outsider = await request(app.getHttpServer())
          .get(path + '/playback')
          .set('Authorization', 'Bearer ' + actors[2].token);
        const { status: outsiderStatus } = outsider;

        expect([403, 404]).toContain(outsiderStatus);
        const forwarded = await service.forward(actors[1], id, {
          source_dialog_id: id,
          source_message_id: message.message_id,
          expected_source_version: message.version,
          client_message_id: randomUUID(),
        });
        const { message: forwardedMessage } = forwarded;

        expect(forwardedMessage.parts).toEqual(submitted.parts);
        expect(forwardedMessage.attachments[0].id).not.toBe(message.attachments[0].id);
        const forwardedItem = await service.attachment(
          actors[0],
          id,
          forwardedMessage.message_id,
          forwardedMessage.attachments[0].id,
        );
        const { file_id: forwardedItemFile_id } = forwardedItem;

        expect(forwardedItemFile_id).toBe(itemFile_id);
        const { type: forwardedType } = await previews.playback(forwardedItem);

        expect(forwardedType).toBe(presentation === 'voice' ? 'audio/mpeg' : 'video/mp4');
        await resetRates();
      }
    },
  );

  videoTest(
    'reclassifies old MP4 and publishes an authorized encrypted poster',
    async (): Promise<void> => {
      const id = await dialog();
      const bytes = await readFile(new URL('../../web/tests/attachment-seek.mp4', import.meta.url));
      const sent = await multipart(actors[0], id, input(), [bytes], ['movie.mp4']);
      const { body: sentBody, status: sentStatus } = sent;

      expect(sentStatus).toBe(201);
      const message = sentBody.message;
      const item = await service.attachment(
        actors[1],
        id,
        message.message_id,
        message.attachments[0].id,
      );

      await previews.describe(item);
      await pool.query(
        "update gchat_dialog_previews set state='unsupported',processor_version=1,attempts=1",
      );
      await previews.tick();
      expect(await previews.describe(item)).toMatchObject({
        kind: 'video',
        state: 'ready',
        playable: true,
        duration: 3,
      });
      const { rows } = await pool.query(
        'select state,processor_version from gchat_dialog_previews',
      );

      expect(rows).toEqual([{ state: 'ready', processor_version: 3 }]);
      const path = `/dialogs/${id}/messages/${message.message_id}/attachments/${message.attachments[0].id}`;
      const response = await request(app.getHttpServer())
        .get(path + '/preview')
        .set('Authorization', 'Bearer ' + actors[1].token);
      const { status, headers, body } = response;

      expect(status).toBe(200);
      expect(headers['content-type']).toContain('image/webp');
      expect(await sharp(body).metadata()).toMatchObject({ format: 'webp' });
      const downloaded = await request(app.getHttpServer())
        .get(path)
        .set('Authorization', 'Bearer ' + actors[1].token);
      const { body: original } = downloaded;

      expect(original).toEqual(bytes);
      const foreign = await request(app.getHttpServer())
        .get(path + '/preview')
        .set('Authorization', 'Bearer ' + actors[2].token);
      const { status: denied } = foreign;

      expect([403, 404]).toContain(denied);
    },
  );

  it('backfills originals, publishes encrypted previews and authorizes forwarded resources', async (): Promise<void> => {
    const [author, forwarder, recipient] = actors;
    const id = await dialog();
    const body = await sharp({
      create: {
        width: 800,
        height: 400,
        channels: 4,
        background: { r: 10, g: 60, b: 100, alpha: 0.5 },
      },
    })
      .png()
      .toBuffer();
    const sent = await multipart(author, id, input(), [body], ['not-a-picture.txt']);
    const { body: sentBody, status: sentStatus } = sent;

    expect(sentStatus).toBe(201);
    const message = sentBody.message;
    const item = await service.attachment(
      forwarder,
      id,
      message.message_id,
      message.attachments[0].id,
    );
    const path = `/dialogs/${id}/messages/${message.message_id}/attachments/${message.attachments[0].id}`;
    const pending = await request(app.getHttpServer())
      .get(path + '/preview')
      .set('Authorization', 'Bearer ' + forwarder.token);
    const { status: pendingStatus } = pending;

    expect(pendingStatus).toBe(409);
    // No GET media was needed to register this old/original-only attachment.
    await Promise.all([previews.tick(), previews.tick()]);
    expect(await previews.describe(item)).toMatchObject({
      kind: 'image',
      state: 'ready',
      width: 800,
      height: 400,
    });
    const image = await request(app.getHttpServer())
      .get(path + '/preview')
      .set('Authorization', 'Bearer ' + forwarder.token);
    const { status: imageStatus, headers: imageHeaders, body: imageBody } = image;

    expect(imageStatus).toBe(200);
    expect(imageHeaders['content-type']).toContain('image/webp');
    expect(imageHeaders['cache-control']).toBe('no-store');
    expect(await sharp(imageBody).metadata()).toMatchObject({
      width: 480,
      height: 240,
      hasAlpha: true,
    });
    const { rows } = await pool.query('select * from gchat_dialog_previews');

    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('ready');
    expect(Object.keys(rows[0])).not.toContain('width');
    const { dialog: target } = await service.create(forwarder, recipient.userId);
    const { message: forwarded } = await service.forward(forwarder, target.dialog_id, {
      client_message_id: randomUUID(),
      source_dialog_id: id,
      source_message_id: message.message_id,
      expected_source_version: 1,
    });

    await pool.query('DELETE FROM gchat_group_members WHERE user_id=$1', [author.userId]);
    const targetPath = `/dialogs/${target.dialog_id}/messages/${forwarded.message_id}/attachments/${forwarded.attachments[0].id}/preview`;
    const forwardedPreview = await request(app.getHttpServer())
      .get(targetPath)
      .set('Authorization', 'Bearer ' + recipient.token);
    const { status: forwardedStatus, body: forwardedBody } = forwardedPreview;

    expect(forwardedStatus).toBe(200);
    expect(forwardedBody).toEqual(imageBody);
    await pool.query('DELETE FROM gchat_group_members WHERE user_id=$1', [recipient.userId]);
    const denied = await request(app.getHttpServer())
      .get(targetPath)
      .set('Authorization', 'Bearer ' + recipient.token);
    const { status: deniedStatus } = denied;

    expect(deniedStatus).toBe(403);
  });

  it('recovers an expired preview lease and limits failed storage attempts', async (): Promise<void> => {
    const id = await dialog();
    const sent = await multipart(actors[0], id, input(), [Buffer.from('%PDF-1.7\nfixture')]);
    const { body: sentBody } = sent;
    const message = sentBody.message;
    const item = await service.attachment(
      actors[1],
      id,
      message.message_id,
      message.attachments[0].id,
    );

    await previews.describe(item);
    await pool.query(
      "update gchat_dialog_previews set state='processing', attempts=1, lease_token=$1, lease_until=clock_timestamp()-interval '1 second'",
      [randomUUID()],
    );
    fileTransport.failAfterWrite = true;

    try {
      await previews.tick();
      const { rows: retried } = await pool.query(
        'select state,attempts from gchat_dialog_previews',
      );

      expect(retried).toEqual([{ state: 'pending', attempts: 2 }]);
      await pool.query(
        "update gchat_dialog_previews set available_at=clock_timestamp()-interval '1 second'",
      );
      await previews.tick();
      const { rows: terminal } = await pool.query(
        'select state,attempts,descriptor_id from gchat_dialog_previews',
      );

      expect(terminal).toEqual([{ state: 'failed', attempts: 3, descriptor_id: null }]);
      const writes = fileTransport.writes;

      await previews.tick();
      expect(fileTransport.writes).toBe(writes);
    } finally {
      fileTransport.failAfterWrite = false;
    }
  });

  it('aborts an unfinished send when the client disconnects after uploading the body', async (): Promise<void> => {
    const id = await dialog();
    let enter: () => void = (): void => {};
    let release: () => void = (): void => {};
    let abandoned: () => void = (): void => {};
    let finish: () => void = (): void => {};
    let releases = 0;
    const finished = new Promise<void>((resolve): void => {
      finish = resolve;
    });
    const entered = new Promise<void>((resolve): void => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve): void => {
      release = resolve;
    });
    const closed = new Promise<void>((resolve): void => {
      abandoned = resolve;
    });
    const stage = files.stage.bind(files);
    const abandon = files.abandon.bind(files);
    const staging = jest
      .spyOn(files, 'stage')
      .mockImplementationOnce(async (upload, bodies, signal): Promise<void> => {
        await stage(upload, bodies, signal);
        enter();
        await gate;
      });
    const cancelling = jest
      .spyOn(files, 'abandon')
      .mockImplementation(async (attempt): Promise<void> => {
        await abandon(attempt);
        abandoned();
        releases++;

        if (releases >= 2) {
          finish();
        }
      });
    const operation = multipart(actors[0], id, input(), [Buffer.from('not committed')]);
    const pending = (async (): Promise<void> => {
      try {
        await operation;
      } catch {}
    })();

    try {
      await entered;
      operation.abort();
      await closed;
      release();
      await finished;
      await pending;
      const { rows } = await pool.query('select count(*)::int as count from gchat_dialog_messages');

      expect(rows[0].count).toBe(0);
    } finally {
      release();
      staging.mockRestore();
      cancelling.mockRestore();
    }
  });

  it('serves complete, suffix and multiple ranges and rejects corrupted manifests before response bytes', async (): Promise<void> => {
    const id = await dialog();
    const { body: result } = await multipart(actors[0], id, input(), [Buffer.from('0123456789')]);
    const message = result.message;
    const path = `/dialogs/${id}/messages/${message.message_id}/attachments/${message.attachments[0].id}`;
    const auth = 'Bearer ' + actors[1].token;

    for (const [range, status, expected] of [
      ['bytes=-3', 206, '789'],
      ['bytes=-999', 206, '0123456789'],
      ['bytes=2-', 206, '23456789'],
      ['bytes=0-1,4-5', 200, '0123456789'],
    ]) {
      const { status: actual, body } = await request(app.getHttpServer())
        .get(path)
        .set('Authorization', auth)
        .set('Range', String(range));

      expect(actual).toBe(status);
      expect(body).toEqual(Buffer.from(String(expected)));
    }

    const { status: malformed } = await request(app.getHttpServer())
      .get(path)
      .set('Authorization', auth)
      .set('Range', 'bytes=abc-def');

    expect(malformed).toBe(400);
    const item = await service.attachment(
      actors[1],
      id,
      message.message_id,
      message.attachments[0].id,
    );
    const { manifest_id } = item;
    const key = 'gchat/test/dialogs/' + manifest_id;
    const container = fileTransport.objects.get(key)!;

    container[container.length - 1] ^= 1;
    const { status: damaged, body } = await request(app.getHttpServer())
      .get(path)
      .set('Authorization', auth);

    expect(damaged).toBe(500);
    expect(body.error.code).toBe('INTERNAL_ERROR');
  });

  it('uploads ordered mixed parts atomically and downloads authenticated block ranges', async (): Promise<void> => {
    const id = await dialog();
    const bytes = Buffer.alloc(4_194_304 + 19, 7);
    const submitted = {
      client_message_id: randomUUID(),
      parts: [
        { kind: 'attachment', index: 1 },
        { kind: 'text', text: 'caption' },
        { kind: 'attachment', index: 0 },
      ],
    };
    const sent = await multipart(
      actors[0],
      id,
      submitted,
      [bytes, Buffer.alloc(0)],
      ['../секрет.txt', 'empty.bin'],
    );
    const { status: sentResult1, body: sentResult2 } = sent;

    expect(sentResult1).toBe(201);
    const message = sentResult2.message;

    expect(message.parts).toEqual(submitted.parts);
    expect(message.attachments.map((item: any): number => item.size)).toEqual([bytes.length, 0]);
    expect(message.attachments[0].name).toBe('секрет.txt');
    expect(JSON.stringify(message)).not.toContain('manifest_id');
    const path = `/dialogs/${id}/messages/${message.message_id}/attachments/${message.attachments[0].id}`;
    const auth = 'Bearer ' + actors[1].token;
    const previousReads = fileTransport.reads;
    const ranged = await request(app.getHttpServer())
      .get(path)
      .set('Authorization', auth)
      .set('Range', 'bytes=4194300-4194310');
    const { status: rangedResult3, headers: rangedResult4, body: rangedResult5 } = ranged;

    expect(rangedResult3).toBe(206);
    expect(rangedResult4['content-range']).toBe(`bytes 4194300-4194310/${bytes.length}`);
    expect(rangedResult4['content-type']).toBe('application/octet-stream');
    expect(rangedResult4['content-disposition']).toContain('attachment;');
    expect(rangedResult4['x-content-type-options']).toBe('nosniff');
    expect(rangedResult4['cache-control']).toBe('no-store');
    expect(rangedResult5).toEqual(bytes.subarray(4_194_300, 4_194_311));
    expect(fileTransport.reads - previousReads).toBe(3); // manifest and two intersecting blocks
    const empty = await request(app.getHttpServer())
      .get(`/dialogs/${id}/messages/${message.message_id}/attachments/${message.attachments[1].id}`)
      .set('Authorization', auth);
    const { status: emptyResult6, headers: emptyResult7 } = empty;

    expect(emptyResult6).toBe(200);
    expect(emptyResult7['content-length']).toBe('0');
    const invalid = await request(app.getHttpServer())
      .get(path)
      .set('Authorization', auth)
      .set('Range', 'bytes=999999999-');
    const { status: invalidResult8, headers: invalidResult9 } = invalid;

    expect(invalidResult8).toBe(416);
    expect(invalidResult9['content-range']).toBe(`bytes */${bytes.length}`);
    const retry = await multipart(
      actors[0],
      id,
      { ...submitted, parts: [{ kind: 'attachment', index: 0 }] },
      [Buffer.from('different')],
    );
    const { status: retryResult10, body: retryResult11 } = retry;

    expect(retryResult10).toBe(200);
    expect(retryResult11.message).toEqual(message);
    const { rows: queryResultRows1 } = await pool.query(
      'select count(*)::int as count from gchat_dialog_messages',
    );

    expect(queryResultRows1[0].count).toBe(1);
    const { rows: queryResultRows2 } = await pool.query(
      'select ciphertext,encryption_version from gchat_dialog_messages',
    );
    const encrypted = queryResultRows2[0];

    expect(encrypted.encryption_version).toBe(6);
    expect(encrypted.ciphertext.includes(Buffer.from('секрет'))).toBe(false);
  });

  it('keeps files on caption edits and reactions and forwards them without source access or copies', async (): Promise<void> => {
    const [author, forwarder, recipient] = actors;
    const id = await dialog();
    const sent = await multipart(author, id, input('caption'), [Buffer.from('original bytes')]);
    const { status: sentResult12, body: sentResult13 } = sent;

    expect(sentResult12).toBe(201);
    const original = sentResult13.message;
    const edited = await service.edit(author, id, original.message_id, {
      client_edit_id: randomUUID(),
      expected_version: 1,
      content: { kind: 'text', text: 'new caption' },
    });
    const { message: editedResult14 } = edited;

    expect(editedResult14.parts).toEqual([
      { kind: 'text', text: 'new caption' },
      { kind: 'attachment', index: 0 },
    ]);
    expect(editedResult14.attachments).toEqual(original.attachments);
    const { message: reacted } = await service.setReaction(forwarder, id, original.message_id, {
      client_reaction_id: randomUUID(),
      emoji: '👍',
      selected: true,
      expected_version: 0,
    });

    expect(reacted.attachments).toEqual(original.attachments);
    const target = await service.create(forwarder, recipient.userId);
    const { dialog: targetResult15 } = target;

    const writes = fileTransport.writes;
    const { message: forwarded } = await service.forward(forwarder, targetResult15.dialog_id, {
      client_message_id: randomUUID(),
      source_dialog_id: id,
      source_message_id: original.message_id,
      expected_source_version: 2,
    });

    expect(forwarded.attachments[0].id).not.toBe(original.attachments[0].id);
    expect(fileTransport.writes).toBe(writes);
    await pool.query('DELETE FROM gchat_group_members WHERE user_id=$1', [author.userId]);
    const response = await request(app.getHttpServer())
      .get(
        `/dialogs/${targetResult15.dialog_id}/messages/${forwarded.message_id}/attachments/${forwarded.attachments[0].id}`,
      )
      .set('Authorization', 'Bearer ' + recipient.token);
    const { status: responseResult16, body: responseResult17 } = response;

    expect(responseResult16).toBe(200);
    expect(responseResult17).toEqual(Buffer.from('original bytes'));
    const foreign = await request(app.getHttpServer())
      .get(
        `/dialogs/${targetResult15.dialog_id}/messages/${forwarded.message_id}/attachments/${original.attachments[0].id}`,
      )
      .set('Authorization', 'Bearer ' + recipient.token);
    const { status: foreignResult18 } = foreign;

    expect(foreignResult18).toBe(404);
    await pool.query('DELETE FROM gchat_group_members WHERE user_id=$1', [recipient.userId]);
    const denied = await request(app.getHttpServer())
      .get(
        `/dialogs/${targetResult15.dialog_id}/messages/${forwarded.message_id}/attachments/${forwarded.attachments[0].id}`,
      )
      .set('Authorization', 'Bearer ' + recipient.token);
    const { status: deniedResult19 } = denied;

    expect(deniedResult19).toBe(403);
  });

  it('rolls back all confirmations and message state after a final transaction failure', async (): Promise<void> => {
    const id = await dialog();
    const confirm = files.confirm.bind(files);
    const spy = jest
      .spyOn(files, 'confirm')
      .mockImplementationOnce(async (tx, upload, messageId): Promise<void> => {
        await confirm(tx, upload, messageId);

        throw new Error('Rollback after all confirmations');
      });

    try {
      const response = await multipart(actors[0], id, input(), [
        Buffer.from('one'),
        Buffer.from('two'),
      ]);
      const { status: responseResult20 } = response;

      expect(responseResult20).toBe(500);
      const { rows: queryResultRows3 } = await pool.query(
        'select count(*)::int as count from gchat_dialog_messages',
      );

      expect(queryResultRows3[0].count).toBe(0);
      const { rows: queryResultRows4 } = await pool.query(
        "select count(*)::int as count from gchat_storage_files where state='active'",
      );

      expect(queryResultRows4[0].count).toBe(0);
      const { rows: queryResultRows5 } = await pool.query(
        'select count(*)::int as count from gchat_dialog_attachment_refs',
      );

      expect(queryResultRows5[0].count).toBe(0);
      await files.cleanup();
      await fileCore.cleanup();
      expect(fileTransport.objects.size).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('fences expired owners, cleans failed storage attempts and retries with fresh object IDs', async (): Promise<void> => {
    const id = await dialog();
    const message = input();

    fileTransport.failAfterWrite = true;
    const failed = await multipart(actors[0], id, message, [Buffer.from('bytes')]);
    const { status: failedResult21 } = failed;

    expect(failedResult21).toBe(503);
    fileTransport.failAfterWrite = false;
    const staleKeys = [...fileTransport.objects.keys()];

    await files.cleanup();
    await fileCore.cleanup();
    expect(fileTransport.objects.size).toBe(0);
    await resetRates();
    const stage = files.stage.bind(files);
    const spy = jest
      .spyOn(files, 'stage')
      .mockImplementationOnce(async (upload, bodies): Promise<void> => {
        await stage(upload, bodies);
        await pool.query(
          "update gchat_dialog_uploads set lease_until=clock_timestamp()-interval '1 second' where id=$1",
          [upload.attempt.id],
        );
      });

    try {
      const expired = await multipart(actors[0], id, message, [Buffer.from('bytes')]);
      const { status: expiredResult22 } = expired;

      expect(expiredResult22).toBe(409);
      const { rows: queryResultRows6 } = await pool.query(
        'select count(*)::int as count from gchat_dialog_messages',
      );

      expect(queryResultRows6[0].count).toBe(0);
      await resetRates();
      const retry = await multipart(actors[0], id, message, [Buffer.from('bytes')]);
      const { status: retryResult23 } = retry;

      expect(retryResult23).toBe(201);
      await files.cleanup();
      await fileCore.cleanup();
      expect(
        [...fileTransport.objects.keys()].every((key): boolean => !staleKeys.includes(key)),
      ).toBe(true);
      const { rows: queryResultRows7 } = await pool.query(
        "select count(*)::int as count from gchat_storage_files where state='active'",
      );

      expect(queryResultRows7[0].count).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('serializes user admission across dialogs and does not clean a current live generation', async (): Promise<void> => {
    const id = await dialog();
    const { dialog: other } = await service.create(actors[0], actors[2].userId);
    const key = randomUUID();
    const admitted = await service.beginUpload(actors[0], id, key);
    const { attempt: admittedResult24 } = admitted;

    await expect(service.beginUpload(actors[0], id, key)).rejects.toMatchObject({
      code: 'DIALOGS_UPLOAD_IN_PROGRESS',
    });
    await expect(
      service.beginUpload(actors[0], other.dialog_id, randomUUID()),
    ).rejects.toMatchObject({ status: 429 });
    await files.stage(admitted, [{ originalname: 'one', buffer: Buffer.from('old') }]);
    await pool.query(
      "update gchat_dialog_uploads set lease_until=clock_timestamp()-interval '1 second' where id=$1",
      [admittedResult24.id],
    );
    const next = await service.beginUpload(actors[0], id, key);
    const { attempt: nextResult25 } = next;

    await files.stage(next, [{ originalname: 'two', buffer: Buffer.from('new') }]);
    await files.cleanup();
    const { rows: queryResultRows8 } = await pool.query(
      'select state,attempt from gchat_dialog_uploads where id=$1',
      [nextResult25.id],
    );
    const current = queryResultRows8[0];

    expect(current).toEqual({ state: 'staging', attempt: 2 });
    await expect(files.heartbeat(admittedResult24)).rejects.toMatchObject({ status: 409 });
    await files.heartbeat(nextResult25);
    const sent = await service.send(
      actors[0],
      id,
      { client_message_id: key, parts: [{ kind: 'attachment', index: 0 }] },
      next,
    );
    const { created: sentResult26, message: sentResult27 } = sent;

    expect(sentResult26).toBe(true);
    expect(sentResult27.attachments[0].name).toBe('two');
  });

  it('rejects malformed multipart, unattached references and lost permissions without publishing', async (): Promise<void> => {
    const id = await dialog();

    for (const parts of [
      null,
      [],
      [{ kind: 'attachment', index: 1 }],
      [
        { kind: 'attachment', index: 0 },
        { kind: 'attachment', index: 0 },
      ],
    ]) {
      await resetRates();
      const response = await multipart(actors[0], id, { client_message_id: randomUUID(), parts }, [
        Buffer.from('x'),
      ]);
      const { status: responseResult28 } = response;

      expect(responseResult28).toBe(400);
    }

    await resetRates();
    const reversed = await request(app.getHttpServer())
      .post(`/dialogs/${id}/messages`)
      .set('Authorization', 'Bearer ' + actors[0].token)
      .attach('files', Buffer.from('x'), 'one.txt')
      .field('message', JSON.stringify(input()));
    const { status: reversedResult29 } = reversed;

    expect(reversedResult29).toBe(400);
    await resetRates();
    const tooMany = await multipart(
      actors[0],
      id,
      input(),
      Array.from({ length: 11 }, (): Buffer => Buffer.alloc(0)),
    );
    const { status: tooManyResult30 } = tooMany;

    expect(tooManyResult30).toBe(400);
    await resetRates();
    const stage = files.stage.bind(files);
    const spy = jest
      .spyOn(files, 'stage')
      .mockImplementationOnce(async (upload, bodies): Promise<void> => {
        await stage(upload, bodies);
        await pool.query('delete from gchat_group_members where user_id=$1', [actors[0].userId]);
      });

    try {
      const denied = await multipart(actors[0], id, input(), [Buffer.from('x')]);
      const { status: deniedResult31 } = denied;

      expect(deniedResult31).toBe(403);
      const { rows: queryResultRows9 } = await pool.query(
        'select count(*)::int as count from gchat_dialog_messages',
      );

      expect(queryResultRows9[0].count).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('accepts a 100 MB original and rejects one extra byte or a cumulative excess', async (): Promise<void> => {
    const id = await dialog();
    const body = Buffer.alloc(100_000_000, 3);
    const response = await multipart(
      actors[0],
      id,
      { client_message_id: randomUUID(), parts: [{ kind: 'attachment', index: 0 }] },
      [body],
    );
    const { status: responseResult32, body: responseResult33 } = response;

    expect(responseResult32).toBe(201);
    expect(responseResult33.message.attachments[0].size).toBe(100_000_000);
    await resetRates();
    const oversized = await multipart(actors[0], id, input(), [Buffer.alloc(100_000_001, 3)]);
    const { status: oversizedResult34, body: oversizedResult35 } = oversized;

    expect(oversizedResult34).toBe(413);
    expect(oversizedResult35.error.code).toBe('DIALOGS_UPLOAD_TOO_LARGE');
    await resetRates();
    const cumulative = await multipart(actors[0], id, input(), [body, Buffer.from('x')]);
    const { status: cumulativeResult36 } = cumulative;

    expect(cumulativeResult36).toBe(413);
    const { rows: queryResultRows10 } = await pool.query(
      'select count(*)::int as count from gchat_dialog_messages',
    );

    expect(queryResultRows10[0].count).toBe(1);
  }, 30_000);
  it('returns peer names and incoming-only unread state consistently across create/list/get', async (): Promise<void> => {
    const [a, b, outsider] = actors;
    const { dialog } = await service.create(a!, b!.userId);

    expect(dialog.peer_display_name).toBe('user1');
    expect(dialog.has_unread_messages).toBe(false);
    const { dialog: createResultDialog2 } = await service.create(a!, b!.userId);

    expect(createResultDialog2).toMatchObject({
      peer_display_name: 'user1',
      has_unread_messages: false,
    });
    await service.send(a!, dialog.dialog_id, input('own'));
    const { dialog: getResultDialog } = await service.get(a!, dialog.dialog_id);

    expect(getResultDialog.has_unread_messages).toBe(false);
    const { dialog: getResultDialog2 } = await service.get(b!, dialog.dialog_id);

    expect(getResultDialog2.has_unread_messages).toBe(true);
    const first = await service.send(b!, dialog.dialog_id, input('incoming'));
    const second = await service.send(b!, dialog.dialog_id, input('also incoming'));

    const { message: firstMessage } = first;

    await service.read(a!, dialog.dialog_id, firstMessage.sequence);
    const { dialog: getResultDialog3 } = await service.get(a!, dialog.dialog_id);

    expect(getResultDialog3.has_unread_messages).toBe(true);
    const { message: secondMessage } = second;

    await service.read(a!, dialog.dialog_id, secondMessage.sequence);
    await service.send(a!, dialog.dialog_id, input('own after read'));
    const { dialog: getResultDialog4 } = await service.get(a!, dialog.dialog_id);

    expect(getResultDialog4.has_unread_messages).toBe(false);
    await pool.query('UPDATE gchat_users SET display_name=$1,disabled_at=now() WHERE id=$2', [
      'Renamed',
      b!.userId,
    ]);
    await pool.query('DELETE FROM gchat_group_members WHERE user_id=$1', [a!.userId]);
    const { dialogs: listResultDialogs } = await service.list(a!, 30, 0);

    expect(listResultDialogs[0]).toMatchObject({
      peer_display_name: 'Renamed',
      has_unread_messages: false,
    });
    const { dialog: getResultDialog5 } = await service.get(a!, dialog.dialog_id);

    expect(getResultDialog5.peer_display_name).toBe('Renamed');

    await expect(service.get(outsider!, dialog.dialog_id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('returns the exact last message across list/get/repeated create without marking it read', async (): Promise<void> => {
    const [a, b] = actors;
    const { dialog: empty } = await service.create(a!, b!.userId);

    expect(empty.last_message).toBeNull();
    const text = 'Начало\n😀 ' + 'д'.repeat(3900);
    const { message: own } = await service.send(a!, empty.dialog_id, input(text));

    const { dialog: ownMetadata } = await service.get(a!, empty.dialog_id);
    const { dialog: repeatedMetadata } = await service.create(b!, a!.userId);

    expect(ownMetadata.last_message).toEqual(own);
    expect(repeatedMetadata.last_message).toEqual(own);
    const { dialogs: previewList } = await service.list(b!, 30, 0);

    expect(previewList[0]).toMatchObject({
      last_message: own,
      last_read_sequence: 0,
      has_unread_messages: true,
    });
    const { message: sticker } = await service.send(b!, empty.dialog_id, {
      client_message_id: randomUUID(),
      content: { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' },
    });

    const { dialogs: stickerList } = await service.list(a!, 30, 0);

    expect(stickerList[0]?.last_message).toEqual(sticker);
    const [, snapshot] = await Promise.all([
      service.send(a!, empty.dialog_id, input('concurrent')),
      service.get(b!, empty.dialog_id),
    ]);

    expect(snapshot.dialog.last_message?.sequence).toBe(snapshot.dialog.last_sequence);
  });

  it('creates a single permanent pair under concurrent requests with 201/200 semantics', async (): Promise<void> => {
    const results = await Promise.all([
      service.create(actors[0], actors[1].userId),
      service.create(actors[1], actors[0].userId),
    ]);

    const { map: resultsMap } = results;

    expect(new Set(resultsMap.bind(results)((r): string => r.dialog.dialog_id)).size).toBe(1);
    const { filter: resultsFilter } = results;

    expect(resultsFilter.bind(results)((r): boolean => r.created)).toHaveLength(1);
    const { [0]: resultsFirst } = results;

    expect(resultsFirst.dialog).toEqual(
      expect.objectContaining({
        last_sequence: 0,
        last_read_sequence: 0,
        peer_last_read_sequence: 0,
        last_message_at: null,
      }),
    );

    expect(Object.keys(resultsFirst.dialog)).not.toContain('can_send');
  });
  it('serializes sends, deduplicates across devices, preserves original content and emits after commit only once', async (): Promise<void> => {
    const id = await dialog();
    const body = input('first');
    const result = await Promise.all([
      service.send(actors[0], id, body),
      service.send(actors[0], id, { ...body, content: { kind: 'text', text: 'changed' } }),
    ]);

    const { [0]: resultFirst, [1]: result1 } = result;

    expect(resultFirst.message).toEqual(result1.message);
    const { filter: resultFilter } = result;

    expect(resultFilter.bind(result)((r): boolean => r.created)).toHaveLength(1);
    const second = await service.send(actors[0], id, input('same'));
    const third = await service.send(actors[0], id, input('same'));

    const { message: secondMessage2 } = second;
    const { message: thirdMessage } = third;

    expect([secondMessage2.sequence, thirdMessage.sequence]).toEqual([2, 3]);
    await Promise.resolve();
    expect(notices).toHaveLength(3);
    const { rows: queryResultRows2 } = await pool.query(
      'SELECT * FROM gchat_dialog_messages WHERE dialog_id=$1 ORDER BY sequence',
      [id],
    );
    const stored = queryResultRows2;

    expect(stored[0].sender_device_id).toBe(actors[0].deviceId);
    expect(stored[0].ciphertext).toBeInstanceOf(Buffer);
    expect(stored[0].content).toBeUndefined();
    const anotherSid = randomUUID();

    await pool.query(
      'INSERT INTO gchat_auth_sessions(id,user_id,refresh_token_hash) VALUES($1,$2,$3)',
      [anotherSid, actors[0].userId, 'unused'],
    );
    await devices.bind(actors[0].userId, anotherSid, null);
    const { created: sendResultCreated } = await service.send(
      { ...actors[0], sessionId: anotherSid },
      id,
      body,
    );

    expect(sendResultCreated).toBe(false);
    const { [0]: resultFirst2 } = result;
    const { rows: queryResultRows5 } = await pool.query(
      'SELECT sender_device_id FROM gchat_dialog_messages WHERE id=$1',
      [resultFirst2.message.message_id],
    );

    expect(queryResultRows5[0].sender_device_id).toBe(actors[0].deviceId);
  });
  it('returns both directions with exclusive boundaries and monotone shared read positions', async (): Promise<void> => {
    const id = await dialog();

    for (let i = 1; i <= 4; i++) {
      await service.send(actors[0], id, input('message ' + i));
    }

    const page = await service.history(actors[1], id, 2, 0);

    const { messages: pageMessages } = page;

    expect(pageMessages.map((m): number => m.sequence)).toEqual([1, 2]);
    const { has_more: pageHasMore } = page;

    expect(pageHasMore).toBe(true);
    const { messages: historyResultMessages } = await service.history(actors[1], id, 2, 2);

    expect(historyResultMessages.map((m): number => m.sequence)).toEqual([3, 4]);
    const { messages: historyResultMessages2 } = await service.history(
      actors[1],
      id,
      2,
      undefined,
      4,
    );

    expect(historyResultMessages2.map((m): number => m.sequence)).toEqual([3, 2]);
    const { messages: historyResultMessages3 } = await service.history(actors[1], id, 30);

    expect(historyResultMessages3.map((m): number => m.sequence)).toEqual([4, 3, 2, 1]);
    await Promise.all([service.read(actors[1], id, 4), service.read(actors[1], id, 2)]);
    expect(await service.read(actors[1], id, 1)).toEqual({ last_read_sequence: 4 });
    const { dialog: getResultDialog6 } = await service.get(actors[0], id);

    expect(getResultDialog6).toEqual(
      expect.objectContaining({
        last_sequence: 4,
        last_read_sequence: 0,
        peer_last_read_sequence: 4,
      }),
    );
    const { messages: historyResultMessages4 } = await service.history(actors[0], id, 30);

    expect(historyResultMessages4.every((m): boolean => m.status === 'read')).toBe(true);

    await expect(service.read(actors[1], id, 5)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      fields: [{ field: 'sequence', code: 'INVALID' }],
    });
    const emitted = notices.filter((n): boolean => n.event.type === 'dialog.read_updated');

    expect(emitted).toHaveLength(1);
    expect(JSON.stringify(emitted[0].event)).not.toContain('content');
  });
  it('keeps inaccessible metadata but denies history, sends and foreign administrators', async (): Promise<void> => {
    const id = await dialog();

    await service.send(actors[0], id, input());
    await pool.query('DELETE FROM gchat_group_members WHERE user_id=$1', [actors[1].userId]);
    const { dialogs: listResultDialogs2 } = await service.list(actors[1], 30, 0);

    expect(listResultDialogs2).toHaveLength(1);
    expect(listResultDialogs2[0]?.last_message).toBeNull();
    const { dialog: getResultDialog7 } = await service.get(actors[1], id);

    expect(getResultDialog7.last_sequence).toBe(1);
    expect(getResultDialog7.last_message).toBeNull();
    expect(await service.permissions(actors[1], id)).toEqual({
      dialogs: { can_read: false, can_send: false },
    });

    await expect(service.history(actors[1], id, 30)).rejects.toMatchObject({
      code: 'DIALOG_NOT_ALLOWED',
    });

    await expect(service.send(actors[1], id, input())).rejects.toMatchObject({
      code: 'DIALOG_NOT_ALLOWED',
    });
    await pool.query("UPDATE gchat_users SET role='admin' WHERE id=$1", [actors[2].userId]);

    await expect(service.get(actors[2], id)).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(service.get(actors[2], randomUUID())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await pool.query("UPDATE gchat_users SET role='admin' WHERE id=$1", [actors[0].userId]);
    expect(await service.permissions(actors[1], id)).toEqual({
      dialogs: { can_read: true, can_send: false },
    });
    const { dialog: readableMetadata } = await service.get(actors[1], id);

    expect(readableMetadata.last_message?.content).toEqual({
      kind: 'text',
      text: 'secret',
    });
    await service.read(actors[1], id, 1);
    const { messages: historyResultMessages5 } = await service.history(actors[1], id, 30);

    expect(historyResultMessages5).toHaveLength(1);
    await pool.query('UPDATE gchat_users SET disabled_at=now() WHERE id=$1', [actors[0].userId]);

    await expect(service.history(actors[1], id, 30)).rejects.toMatchObject({
      code: 'DIALOG_NOT_ALLOWED',
    });
    await pool.query('INSERT INTO gchat_group_members VALUES($1,$2)', [group, actors[1].userId]);
    const { messages: historyResultMessages6 } = await service.history(actors[1], id, 30);

    expect(historyResultMessages6).toHaveLength(1);

    await expect(service.send(actors[1], id, input())).rejects.toMatchObject({
      code: 'DIALOG_NOT_ALLOWED',
    });
  });
  it('rechecks session and binding after the HTTP guard and allows cleanup without destroying history', async (): Promise<void> => {
    const id = await dialog();
    const body = input();

    await service.send(actors[0], id, body);
    await pool.query('DELETE FROM gchat_device_sessions WHERE session_id=$1', [
      actors[0].sessionId,
    ]);
    await pool.query('DELETE FROM gchat_devices WHERE id=$1', [actors[0].deviceId]);

    await expect(service.get(actors[0], id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await devices.bind(actors[0].userId, actors[0].sessionId, null);
    const { created: sendResultCreated2 } = await service.send(actors[0], id, body);

    expect(sendResultCreated2).toBe(false);
    const { messages: historyResultMessages7 } = await service.history(actors[0], id, 30);

    expect(historyResultMessages7).toHaveLength(1);
    await pool.query('DELETE FROM gchat_auth_sessions WHERE id=$1', [actors[0].sessionId]);

    await expect(service.get(actors[0], id)).rejects.toMatchObject({ code: 'SESSION_INVALID' });
  });
  it('rolls back sequence and activity on encryption failure but consumes its separately committed budget', async (): Promise<void> => {
    const id = await dialog();
    const encrypt = jest.spyOn(crypto, 'encrypt').mockImplementationOnce((): never => {
      throw new Error('test secret');
    });

    await expect(service.send(actors[0], id, input())).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    encrypt.mockRestore();
    const { dialog: getResultDialog8 } = await service.get(actors[0], id);

    expect(getResultDialog8.last_sequence).toBe(0);
    const { rows: queryResultRows3 } = await pool.query(
      'SELECT encryption_attempts FROM gchat_dialog_encryption_keys',
    );

    expect(queryResultRows3[0].encryption_attempts).toBe('1');
    const { message: sendResultMessage } = await service.send(actors[0], id, input());

    expect(sendResultMessage.sequence).toBe(1);
  });
  it('does not create new records at exhausted key budget but can still return an authorized retry or read', async (): Promise<void> => {
    const id = await dialog();
    const body = input();
    const first = await service.send(actors[0], id, body);

    await pool.query('UPDATE gchat_dialog_encryption_keys SET encryption_attempts=16777216');
    const { message: sendResultMessage2 } = await service.send(actors[0], id, body);
    const { message: firstMessage2 } = first;

    expect(sendResultMessage2).toEqual(firstMessage2);

    await expect(service.send(actors[0], id, input())).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    const { messages: historyResultMessages8 } = await service.history(actors[1], id, 30);

    expect(historyResultMessages8).toHaveLength(1);
  });
  it('does not issue a partial history page when any authentication tag is damaged', async (): Promise<void> => {
    const id = await dialog();

    await service.send(actors[0], id, input('one'));
    const { message: secondMessage3 } = await service.send(actors[0], id, input('two'));

    await pool.query(
      "UPDATE gchat_dialog_messages SET auth_tag=decode(repeat('00',16),'hex') WHERE id=$1",
      [secondMessage3.message_id],
    );

    await expect(service.history(actors[0], id, 30, 0)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });

    await expect(service.get(actors[0], id)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

    await expect(service.list(actors[0], 30, 0)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await pool.query('DELETE FROM gchat_group_members WHERE user_id=$1', [actors[0].userId]);
    const { dialog: deniedMetadata } = await service.get(actors[0], id);

    expect(deniedMetadata.last_message).toBeNull();
  });
  it('protects an admitted real Dialogs transaction until commit while logout waits', async (): Promise<void> => {
    const id = await dialog();
    let signalLocked!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve): void => {
      signalLocked = resolve;
    });
    const gate = new Promise<void>((resolve): void => {
      release = resolve;
    });
    const original = auth.lockSession.bind(auth);
    const check = jest
      .spyOn(auth, 'lockSession')
      .mockImplementationOnce(async (tx, userId, sid): Promise<void> => {
        await original(tx, userId, sid);
        signalLocked();
        await gate;
      });
    const operation = service.get(actors[0], id);

    await locked;
    let deleted = false;
    const deletion = (async () => {
      await pool.query('DELETE FROM gchat_auth_sessions WHERE id=$1', [actors[0].sessionId]);

      deleted = true;
    })();

    try {
      await pool.query('SELECT 1');
      expect(deleted).toBe(false);
      release();
      const { dialog: resultDialog } = await operation;

      expect(resultDialog.dialog_id).toBe(id);
      await deletion;

      await expect(service.get(actors[0], id)).rejects.toMatchObject({ code: 'SESSION_INVALID' });
    } finally {
      release();
      check.mockRestore();
      await deletion;
    }
  });

  it('bounds whole JSON history pages without truncating message content', async (): Promise<void> => {
    const id = await dialog();

    for (let i = 0; i < 28; i++) {
      await resetRates();
      await service.send(actors[0], id, input('😀'.repeat(4000)));
    }

    const page = await service.history(actors[1], id, 100, 0);

    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(524288);
    const { messages: pageMessages2 } = page;

    expect(pageMessages2.length).toBeGreaterThan(0);
    expect(pageMessages2.length).toBeLessThan(28);
    expect(
      pageMessages2.every(
        (message): boolean =>
          message.content.kind === 'text' && message.content.text === '😀'.repeat(4000),
      ),
    ).toBe(true);
    const { has_more: pageHasMore2 } = page;

    expect(pageHasMore2).toBe(true);

    // JSON escaping creates the worst valid content expansion (control characters).
    for (let i = 0; i < 10; i++) {
      await resetRates();
      await service.send(actors[0], id, input('x' + '\u0001'.repeat(3999)));
    }

    const bounded = await service.history(actors[1], id, 100, 0);

    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(524288);
    const { has_more: boundedHasMore } = bounded;

    expect(boundedHasMore).toBe(true);
    const { messages: boundedMessages } = bounded;

    const all = [...boundedMessages];
    let more = true;

    while (more) {
      const next = await service.history(actors[1], id, 100, all.at(-1)!.sequence);
      const { messages: nextResult37, has_more: nextResult38 } = next;

      expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(524288);
      all.push(...nextResult37);
      more = nextResult38;
    }

    expect(all.map((message): number => message.sequence)).toEqual(
      Array.from({ length: 38 }, (_, index): number => index + 1),
    );
  });
  it('enforces shared atomic Redis buckets and closed failure behavior', async (): Promise<void> => {
    const results = await Promise.allSettled(
      Array.from({ length: 11 }, (): Promise<void> => limits.check(actors[0].userId, 'send')),
    );

    const { filter: resultsFilter2 } = results;

    expect(resultsFilter2.bind(results)((r): boolean => r.status === 'fulfilled')).toHaveLength(10);
    const { find: resultsFind } = results;
    const rejected = resultsFind.bind(results)((r): boolean => r.status === 'rejected');

    expect(rejected).toMatchObject({ reason: { code: 'RATE_LIMITED', retryAfterSeconds: 1 } });

    await expect(limits.check(actors[0].userId, 'read')).resolves.toBeUndefined();
    const ttl = await redis.ttl(prefix + 'dialogs:rate:' + actors[0].userId + ':send');

    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    await redis.set(prefix + 'dialogs:rate:' + actors[1].userId + ':get', 'corrupt');

    await expect(service.list(actors[1], 30, 0)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });
  it('verifies the entire restored history without emitting content and fails closed on a damaged record', async (): Promise<void> => {
    const id = await dialog();

    await service.send(actors[0], id, input('never-print-this-secret'));
    const env = {
      DATABASE_URL: config.getOrThrow<string>('DATABASE_URL'),
      DIALOGS_ACTIVE_KEY_ID: config.getOrThrow<string>('DIALOGS_ACTIVE_KEY_ID'),
      DIALOGS_ENCRYPTION_KEYS: config.getOrThrow<string>('DIALOGS_ENCRYPTION_KEYS'),
    };
    const output = execFileSync(process.execPath, ['dist/dialogs/dialogs.verify.js'], {
      env,
      encoding: 'utf8',
    });

    expect(JSON.parse(output)).toEqual({
      result: 'verified',
      verified_messages: 1,
      key_ids: ['test'],
    });
    expect(output).not.toContain('never-print');
    await pool.query("UPDATE gchat_dialog_messages SET auth_tag=decode(repeat('00',16),'hex')");
    const failure = spawnSync(process.execPath, ['dist/dialogs/dialogs.verify.js'], {
      env,
      encoding: 'utf8',
    });

    expect(failure.status).toBe(1);
    expect(failure.stdout).toBe('');
    expect(failure.stderr).not.toContain('never-print');
  });

  it('retains key fingerprints and budgets across restarts and refuses changed material or aliases', async (): Promise<void> => {
    await crypto.reserve();
    await crypto.onModuleInit();
    const { rows: queryResultRows4 } = await pool.query(
      'SELECT encryption_attempts FROM gchat_dialog_encryption_keys',
    );

    expect(queryResultRows4[0].encryption_attempts).toBe('1');
    const changed = new DialogsCrypto(
      new ConfigService({
        DIALOGS_ACTIVE_KEY_ID: 'test',
        DIALOGS_ENCRYPTION_KEYS: JSON.stringify({ test: randomBytes(32).toString('base64') }),
      }),
      database,
      error,
      new LoggerService(),
    );

    await expect(changed.onModuleInit()).rejects.toThrow(
      'Dialogs key registry initialization failed',
    );
    const old = JSON.parse(config.getOrThrow<string>('DIALOGS_ENCRYPTION_KEYS')).test;
    const alias = new DialogsCrypto(
      new ConfigService({
        DIALOGS_ACTIVE_KEY_ID: 'alias',
        DIALOGS_ENCRYPTION_KEYS: JSON.stringify({ alias: old }),
      }),
      database,
      error,
      new LoggerService(),
    );

    await expect(alias.onModuleInit()).rejects.toThrow(
      'Dialogs key registry initialization failed',
    );
  });

  it.each([
    [5, 10],
    [1, 5],
    [10, 20],
    [0.1, 2],
  ])(
    'refills %i/s with capacity %i on deterministic Redis time without rollback-clock credit',
    async (rate, capacity): Promise<void> => {
      const script = dialogRateScript.replace("redis.call('TIME')", '{ARGV[3],ARGV[4]}');
      const key = prefix + 'virtual:' + rate;
      const run = (ms: number): Promise<unknown> =>
        redis.eval(script, {
          keys: [key],
          arguments: [
            String(rate),
            String(capacity),
            String(Math.floor(ms / 1000)),
            String((ms % 1000) * 1000),
          ],
        });

      for (let i = 0; i < capacity; i++) {
        expect(await run(100000)).toBe(0);
      }

      expect(await run(100000)).toBe(Math.ceil(1000 / rate));
      expect(await run(99000)).toBe(Math.ceil(1000 / rate));
      expect(await run(100000 + Math.ceil(1000 / rate))).toBe(0);
      expect(await run(1000000000000)).toBe(0);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(60);
      await redis.del(key);
      expect(await run(1000000000000)).toBe(0);
    },
  );

  it('allocates the last safe sequence, then refuses new writes but still returns that idempotent message', async (): Promise<void> => {
    const id = await dialog();

    await pool.query(
      'UPDATE gchat_dialogs SET last_sequence=9007199254740990,last_message_at=now() WHERE id=$1',
      [id],
    );
    const body = input();
    const last = await service.send(actors[0], id, body);

    const { message: lastMessage } = last;

    expect(lastMessage.sequence).toBe(Number.MAX_SAFE_INTEGER);

    await expect(service.send(actors[0], id, input())).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    const { message: sendResultMessage3 } = await service.send(actors[0], id, body);

    expect(sendResultMessage3).toEqual(lastMessage);
  });

  it('stores ordinary APNs separately and leaves its version intact on an identical registration', async (): Promise<void> => {
    const actor = actors[0];

    await devices.setApnsToken(actor.userId, actor.sessionId, actor.deviceId, 'AABB', 'sandbox');
    const first = await devices.resolveApnsTarget(actor.deviceId, actor.sessionId);

    await devices.setApnsToken(actor.userId, actor.sessionId, actor.deviceId, 'aabb', 'sandbox');
    const { version: resolveApnsTargetResultVersion } =
      (await devices.resolveApnsTarget(actor.deviceId, actor.sessionId)) ?? {};
    const { version: firstVersion } = first ?? {};

    expect(resolveApnsTargetResultVersion).toBe(firstVersion);
    expect(await devices.listVoipTargets(actor.userId)).toHaveLength(0);
    await devices.setApnsToken(actor.userId, actor.sessionId, actor.deviceId, 'ccdd', 'sandbox');
    const { version: firstVersion2 } = first!;

    await devices.invalidateApnsTarget(actor.deviceId, firstVersion2);
    const { token: resolveApnsTargetResultToken } =
      (await devices.resolveApnsTarget(actor.deviceId, actor.sessionId)) ?? {};

    expect(resolveApnsTargetResultToken).toBe('ccdd');
  });

  it('serves HTTP status, strict DTO/query errors, 413, no-store and Retry-After through the shared filter', async (): Promise<void> => {
    const agent = request(app.getHttpServer());
    const authorization = 'Bearer ' + actors[0].token;

    const created = await agent
      .post('/dialogs')
      .set('Authorization', authorization)
      .send({ peer_id: actors[1].userId });

    const { status: createdStatus } = created;

    expect(createdStatus).toBe(201);
    const { body: createdBody } = created;
    const id = createdBody.dialog.dialog_id;

    const { status: sendResultStatus } = await agent
      .post('/dialogs')
      .set('Authorization', authorization)
      .send({
        peer_id: actors[1].userId,
      });

    expect(sendResultStatus).toBe(200);

    for (const query of ['limit=01', 'limit=0', 'offset=1e2', 'limit=1&limit=2']) {
      const { status: setResultStatus } = await agent
        .get('/dialogs?' + query)
        .set('Authorization', authorization);

      expect(setResultStatus).toBe(400);
    }

    for (const body of [{ sequence: '0' }, { sequence: 0, extra: true }]) {
      const { status: sendResultStatus2 } = await agent
        .post('/dialogs/' + id + '/read')
        .set('Authorization', authorization)
        .send(body);

      expect(sendResultStatus2).toBe(400);
    }

    const { body: invalidBody } = await agent
      .post('/dialogs/' + id + '/messages')
      .set('Authorization', authorization)
      .send({
        ...input(),
        content: { kind: 'text', text: 'valid', extra: true },
      });

    expect(invalidBody.error.code).toBe('VALIDATION_ERROR');
    const huge = JSON.stringify(input('secret'.repeat(12000)));

    const tooLarge = await agent
      .post('/dialogs/' + id + '/messages')
      .set('Authorization', authorization)
      .set('Content-Type', 'application/json')
      .send(huge);

    const { status: tooLargeStatus } = tooLarge;

    expect(tooLargeStatus).toBe(413);
    const { body: tooLargeBody } = tooLarge;

    expect(tooLargeBody).toEqual({
      error: { code: 'PAYLOAD_TOO_LARGE', message: expect.any(String) },
    });

    const { status: compressedStatus } = await agent
      .post('/dialogs/' + id + '/messages')
      .set('Authorization', authorization)
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .serialize((body: any): any => body)
      .send(gzipSync(huge));

    expect(compressedStatus).toBe(413);

    const sent = await agent
      .post('/dialogs/' + id + '/messages')
      .set('Authorization', authorization)
      .send(input());

    const { status: sentStatus } = sent;

    expect(sentStatus).toBe(201);
    const { headers: sentHeaders } = sent;

    expect(sentHeaders['cache-control']).toBe('no-store');
    await resetRates();
    await redis.hSet(prefix + 'dialogs:rate:' + actors[0].userId + ':get', {
      credit_ms: '0',
      updated_at_ms: String(Date.now() + 10000),
    });

    const limited = await agent.get('/dialogs').set('Authorization', authorization);

    const { status: limitedStatus } = limited;

    expect(limitedStatus).toBe(429);
    const { headers: limitedHeaders } = limited;

    expect(Number(limitedHeaders['retry-after'])).toBeGreaterThan(0);
    const { body: getResultBody } = await agent.get('/dialogs');

    expect(getResultBody.error.code).toBe('ACCESS_TOKEN_INVALID');
  });
  it('edits with CAS, preserves activity/read state and synchronizes coalesced old-message edits', async (): Promise<void> => {
    const id = await dialog();
    const firstInput = input('original');
    const { message: messageResult1 } = await service.send(actors[0], id, firstInput);
    const first = messageResult1;

    await service.send(actors[1], id, input('latest'));
    await service.read(actors[1], id, first.sequence);
    const { dialog: dialogResult2 } = await service.get(actors[0], id);
    const before = dialogResult2;
    const editId = randomUUID();
    const patch = {
      client_edit_id: editId,
      expected_version: 1,
      content: { kind: 'text' as const, text: '  corrected 👩‍💻\n' },
    };

    const updated = await request(app.getHttpServer())
      .patch(`/dialogs/${id}/messages/${first.message_id}`)
      .set('Authorization', 'Bearer ' + actors[0].token)
      .send(patch)
      .expect(200);
    const { body: updatedBody3 } = updated;

    expect(updatedBody3.message).toMatchObject({
      version: 2,
      edit_sequence: 1,
      last_edit_id: editId,
      status: 'read',
      content: patch.content,
      sequence: first.sequence,
      created_at: first.created_at,
    });
    expect(updatedBody3.message.edited_at).toEqual(expect.any(String));
    const { dialog: dialogResult4 } = await service.get(actors[0], id);
    const after = dialogResult4;

    expect(after.last_sequence).toBe(before.last_sequence);
    expect(after.last_message_at).toBe(before.last_message_at);
    expect(after.peer_last_read_sequence).toBe(before.peer_last_read_sequence);
    const { message: messageResult5 } = await service.send(actors[0], id, firstInput);

    expect(messageResult5.content).toEqual(patch.content);
    const replay = await service.edit(actors[0], id, first.message_id, {
      ...patch,
      content: { kind: 'text', text: 'ignored' },
    });
    const { message: replayMessage6 } = replay;

    expect(replayMessage6.version).toBe(2);
    expect(replayMessage6.content).toEqual(patch.content);
    const noOp = await service.edit(actors[0], id, first.message_id, {
      ...patch,
      expected_version: 2,
      client_edit_id: randomUUID(),
    });
    const { message: noOpMessage7 } = noOp;

    expect(noOpMessage7.version).toBe(2);
    await service.edit(actors[0], id, first.message_id, {
      ...patch,
      expected_version: 2,
      client_edit_id: randomUUID(),
      content: { kind: 'text', text: 'again' },
    });
    const page = await service.edits(actors[1], id, 0, 1);
    const { messages: pageMessages8 } = page;

    expect(page).toMatchObject({ has_more: false, next_edit_sequence: 2 });
    expect(pageMessages8).toHaveLength(1);
    expect(pageMessages8[0]).toMatchObject({
      version: 3,
      edit_sequence: 2,
      content: { kind: 'text', text: 'again' },
    });
    expect(await service.edits(actors[1], id, 2, 30)).toEqual({
      messages: [],
      has_more: false,
      next_edit_sequence: 2,
    });
    await resetRates();

    await expect(service.edit(actors[0], id, first.message_id, patch)).rejects.toMatchObject({
      status: 409,
      code: 'MESSAGE_VERSION_CONFLICT',
    });

    await expect(service.edits(actors[0], id, 3, 30)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await new Promise((resolve): void => {
      setImmediate(resolve);
    });
    const editedNotices = notices.filter(
      (notice): boolean => notice.event.type === 'dialog.message_edits_available',
    );

    expect(editedNotices).toHaveLength(2);
    expect(editedNotices.every((notice): boolean => !notice.message)).toBe(true);
  });

  it('serializes competing edits and rejects peer, sticker, foreign message and invalid PATCH bodies', async (): Promise<void> => {
    const id = await dialog();
    const { message: messageResult9 } = await service.send(actors[0], id, input());
    const original = messageResult9;
    const make = (
      text: string,
    ): {
      client_edit_id: string;
      expected_version: number;
      content: { kind: 'text'; text: string };
    } => ({ client_edit_id: randomUUID(), expected_version: 1, content: { kind: 'text', text } });
    const results = await Promise.allSettled(
      ['one', 'two'].map((text): ReturnType<typeof service.edit> =>
        service.edit(actors[0], id, original.message_id, make(text)),
      ),
    );
    const { filter: resultsFilter10 } = results;

    expect(
      resultsFilter10.bind(results)((result): boolean => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      resultsFilter10.bind(results)((result): boolean => result.status === 'rejected'),
    ).toMatchObject([{ reason: { code: 'MESSAGE_VERSION_CONFLICT' } }]);

    await expect(
      service.edit(actors[1], id, original.message_id, make('peer')),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(service.messageGet(actors[2], id, original.message_id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    await expect(service.messageGet(actors[0], id, randomUUID())).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const { message: messageResult11 } = await service.send(actors[0], id, {
      client_message_id: randomUUID(),
      content: { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' },
    });
    const sticker = messageResult11;

    await expect(
      service.edit(actors[0], id, sticker.message_id, make('sticker')),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await resetRates();

    for (const body of [
      { ...make('valid'), expected_version: '2' },
      { ...make('valid'), extra: true },
      make('   '),
      make('a'.repeat(4001)),
      { ...make('valid'), content: { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' } },
    ]) {
      await request(app.getHttpServer())
        .patch(`/dialogs/${id}/messages/${original.message_id}`)
        .set('Authorization', 'Bearer ' + actors[0].token)
        .send(body)
        .expect(400);
    }

    await request(app.getHttpServer())
      .patch(`/dialogs/${id}/messages/${original.message_id}`)
      .set('Authorization', 'Bearer ' + actors[0].token)
      .send({ ...make('valid'), padding: 'a'.repeat(65536) })
      .expect(413);

    await request(app.getHttpServer())
      .get(`/dialogs/${id}/message-edits?unknown=1`)
      .set('Authorization', 'Bearer ' + actors[0].token)
      .expect(400);
    await pool.query('DELETE FROM gchat_group_members WHERE user_id=$1', [actors[0].userId]);

    await expect(
      service.edit(actors[0], id, original.message_id, {
        ...make('lost access'),
        expected_version: 2,
      }),
    ).rejects.toMatchObject({ code: 'DIALOG_NOT_ALLOWED' });
  });
  it('forwards server snapshots once, filters original authors by group and keeps anonymous chains anonymous', async (): Promise<void> => {
    const [author, sender, recipient] = actors;
    const source = await service.create(author, sender.userId);
    const { dialog: sourceDialog94 } = source;

    const target = await service.create(sender, recipient.userId);
    const { dialog: targetDialog4 } = target;

    const { message: original } = await service.send(author, sourceDialog94.dialog_id, {
      client_message_id: randomUUID(),
      content: { kind: 'text', text: 'original snapshot' },
    });
    const input = {
      client_message_id: randomUUID(),
      source_dialog_id: original.dialog_id,
      source_message_id: original.message_id,
      expected_source_version: 1,
    };
    const forwarded = await Promise.all([
      service.forward(sender, targetDialog4.dialog_id, input),
      service.forward(sender, targetDialog4.dialog_id, input),
    ]);
    const { 0: forwardedItem01 } = forwarded;

    const { filter: forwardedFilter97 } = forwarded;

    expect(forwardedFilter97.bind(forwarded)((value) => value.created)).toHaveLength(1);
    expect(forwardedItem01.message.forward).toEqual({
      author: { id: author.userId, display_name: author.displayName },
    });
    expect(forwardedItem01.message.sender_id).toBe(sender.userId);
    expect(forwardedItem01.message.reactions).toEqual([]);

    await expect(
      service.edit(sender, targetDialog4.dialog_id, forwardedItem01.message.message_id, {
        client_edit_id: randomUUID(),
        expected_version: 1,
        content: { kind: 'text', text: 'tampered' },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const privateGroup = randomUUID();

    await pool.query('INSERT INTO gchat_groups(id,name) VALUES($1,$2)', [
      privateGroup,
      'source-only',
    ]);
    await pool.query('INSERT INTO gchat_group_members VALUES($1,$2),($1,$3)', [
      privateGroup,
      author.userId,
      sender.userId,
    ]);
    await pool.query('DELETE FROM gchat_group_members WHERE group_id=$1 AND user_id=$2', [
      group,
      author.userId,
    ]);
    await resetRates();
    const hidden = await service.forward(sender, targetDialog4.dialog_id, {
      ...input,
      client_message_id: randomUUID(),
    });
    const { message: hiddenMessage6 } = hidden;

    expect(hiddenMessage6.forward).toEqual({ author: null });
    const { rows: resolvedRows101 } = await pool.query(
      'SELECT * FROM gchat_dialog_messages WHERE id=$1',
      [hiddenMessage6.message_id],
    );
    const [hiddenRow] = resolvedRows101;

    expect(hiddenRow.encryption_version).toBe(6);
    expect(Buffer.from(hiddenRow.ciphertext).includes(Buffer.from(author.userId))).toBe(false);
    await pool.query("UPDATE gchat_users SET role='admin' WHERE id=$1", [recipient.userId]);
    const onwardTarget = await service.create(recipient, author.userId);
    const { dialog: onwardTargetDialog102 } = onwardTarget;

    const onward = await service.forward(recipient, onwardTargetDialog102.dialog_id, {
      client_message_id: randomUUID(),
      source_dialog_id: hiddenMessage6.dialog_id,
      source_message_id: hiddenMessage6.message_id,
      expected_source_version: 1,
    });
    const { message: onwardMessage105 } = onward;

    expect(onwardMessage105.forward).toEqual({ author: null });
    const { message: resolvedMessage106 } = await service.messageGetByClientId(
      sender,
      targetDialog4.dialog_id,
      input.client_message_id,
    );

    expect(resolvedMessage106.message_id).toBe(forwardedItem01.message.message_id);
    const { created: resolvedCreated107 } = await service.forward(
      sender,
      targetDialog4.dialog_id,
      input,
    );

    expect(resolvedCreated107).toBe(false);

    await expect(service.forward(author, targetDialog4.dialog_id, input)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('merges independent reaction cells and protects removals from stale retries without editing text or activity', async (): Promise<void> => {
    const [a, b] = actors;
    const id = await dialog();
    const { message } = await service.send(a, id, {
      client_message_id: randomUUID(),
      content: { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' },
    });
    const { dialog: resolvedDialog109 } = await service.get(a, id);
    const before = resolvedDialog109;
    const like = {
      client_reaction_id: randomUUID(),
      emoji: '👍',
      selected: true,
      expected_version: 0,
    };

    await Promise.all([
      service.setReaction(b, id, message.message_id, like),
      service.setReaction(b, id, message.message_id, {
        ...like,
        client_reaction_id: randomUUID(),
        emoji: '❤️',
      }),
    ]);
    await service.setReaction(a, id, message.message_id, {
      ...like,
      client_reaction_id: randomUUID(),
    });
    const removed = await service.setReaction(b, id, message.message_id, {
      ...like,
      client_reaction_id: randomUUID(),
      selected: false,
      expected_version: 1,
    });
    const { message: removedMessage110 } = removed;

    expect(removedMessage110.reaction_version).toBe(4);
    expect(removedMessage110.reactions).toEqual([
      { emoji: '👍', user_ids: [a.userId] },
      { emoji: '❤', user_ids: [b.userId] },
    ]);
    expect(removedMessage110.version).toBe(1);
    expect(removedMessage110.edited_at).toBeNull();

    await expect(service.setReaction(b, id, message.message_id, like)).rejects.toMatchObject({
      code: 'REACTION_VERSION_CONFLICT',
    });
    const page = await service.reactions(b, id, 0, 30);
    const { messages: pageMessages115 } = page;

    const { next_reaction_sequence: pageNext_reaction_sequence116 } = page;

    const { has_more: pageHas_more117 } = page;

    expect(pageMessages115).toHaveLength(1);
    expect(pageNext_reaction_sequence116).toBe(4);
    expect(pageHas_more117).toBe(false);
    const { messages: resolvedMessages118 } = await service.reactions(b, id, 4, 30);

    expect(resolvedMessages118).toEqual([]);
    const { dialog: resolvedDialog119 } = await service.get(a, id);

    expect(resolvedDialog119.last_message_at).toBe(before.last_message_at);
    const { dialog: resolvedDialog120 } = await service.get(a, id);

    expect(resolvedDialog120.last_sequence).toBe(before.last_sequence);
    expect(
      notices.filter((notice) => notice.event.type === 'dialog.message_reactions_available'),
    ).toHaveLength(4);
    expect(
      notices
        .filter((notice) => notice.event.type === 'dialog.message_reactions_available')
        .every((notice) => !notice.message),
    ).toBe(true);
  });

  it("serves strict forward/reaction HTTP operations and resolves only the actor's client key", async (): Promise<void> => {
    const [a, b, c] = actors;
    const source = await dialog();
    const { dialog: target } = await service.create(b, c.userId);
    const { message } = await service.send(a, source, {
      client_message_id: randomUUID(),
      content: { kind: 'text', text: 'http forward' },
    });
    const agent = request(app.getHttpServer());
    const key = randomUUID();
    const body = {
      client_message_id: key,
      source_dialog_id: source,
      source_message_id: message.message_id,
      expected_source_version: 1,
    };

    const forwarded = await agent
      .post('/dialogs/' + target.dialog_id + '/forwards')
      .set('Authorization', 'Bearer ' + b.token)
      .send(body)
      .expect(201);
    const { body: forwardedBody11 } = forwarded;

    await agent
      .post('/dialogs/' + target.dialog_id + '/forwards')
      .set('Authorization', 'Bearer ' + b.token)
      .send(body)
      .expect(200);

    await agent
      .get('/dialogs/' + target.dialog_id + '/messages/by-client-id/' + key)
      .set('Authorization', 'Bearer ' + b.token)
      .expect(200);

    await agent
      .get('/dialogs/' + target.dialog_id + '/messages/by-client-id/' + key)
      .set('Authorization', 'Bearer ' + c.token)
      .expect(404);

    await agent
      .put(
        '/dialogs/' +
          target.dialog_id +
          '/messages/' +
          forwardedBody11.message.message_id +
          '/reactions',
      )
      .set('Authorization', 'Bearer ' + c.token)
      .send({ client_reaction_id: randomUUID(), emoji: '👍', selected: true, expected_version: 0 })
      .expect(200);

    await agent
      .put(
        '/dialogs/' +
          target.dialog_id +
          '/messages/' +
          forwardedBody11.message.message_id +
          '/reactions',
      )
      .set('Authorization', 'Bearer ' + c.token)
      .send({
        client_reaction_id: randomUUID(),
        emoji: 'unknown',
        selected: true,
        expected_version: 0,
      })
      .expect(400);

    await agent
      .get('/dialogs/' + target.dialog_id + '/message-reactions?after_reaction_sequence=0&extra=1')
      .set('Authorization', 'Bearer ' + c.token)
      .expect(400);
  });
  it('stores fixed reply snapshots, preserves them on edit/reaction and strips them on forward', async () => {
    const id = await dialog();
    const { message: original } = await service.send(actors[0], id, input('original quote'));
    const body = {
      ...input('answer'),
      reply_to: { message_id: original.message_id, expected_version: 1 },
    };
    const { message: answer } = await service.send(actors[1], id, body);

    expect(answer.reply).toEqual({
      message_id: original.message_id,
      sequence: original.sequence,
      version: 1,
      sender_id: actors[0].userId,
      sender_display_name: 'user0',
      content: original.content,
    });
    await service.edit(actors[0], id, original.message_id, {
      client_edit_id: randomUUID(),
      expected_version: 1,
      content: { kind: 'text', text: 'changed original' },
    });
    await pool.query('UPDATE gchat_users SET display_name=$1 WHERE id=$2', [
      'Renamed',
      actors[0].userId,
    ]);
    const { message: repeated, created } = await service.send(actors[1], id, {
      ...body,
      reply_to: { message_id: randomUUID(), expected_version: 99 },
    });

    expect(created).toBe(false);
    expect(repeated.reply).toEqual(answer.reply);
    const { message: edited } = await service.edit(actors[1], id, answer.message_id, {
      client_edit_id: randomUUID(),
      expected_version: 1,
      content: { kind: 'text', text: 'edited answer' },
    });

    expect(edited.reply).toEqual(answer.reply);
    const { message: reacted } = await service.setReaction(actors[0], id, answer.message_id, {
      client_reaction_id: randomUUID(),
      emoji: '👍',
      selected: true,
      expected_version: 0,
    });

    expect(reacted.reply).toEqual(answer.reply);
    const { dialog: target } = await service.create(actors[1], actors[2].userId);
    const { message: forwarded } = await service.forward(actors[1], target.dialog_id, {
      client_message_id: randomUUID(),
      source_dialog_id: id,
      source_message_id: answer.message_id,
      expected_source_version: edited.version,
    });

    expect(forwarded.reply).toBeNull();
    expect(forwarded.content).toEqual(edited.content);
    const { rows } = await pool.query(
      'SELECT encryption_version,ciphertext FROM gchat_dialog_messages WHERE id=$1',
      [answer.message_id],
    );

    expect(rows[0].encryption_version).toBe(6);
    expect(rows[0].ciphertext.includes(Buffer.from('original quote'))).toBe(false);
  });

  it('rejects foreign reply targets and stale versions, without consuming a message sequence', async () => {
    const id = await dialog();
    const { message: source } = await service.send(actors[0], id, input('source'));
    const { dialog: other } = await service.create(actors[0], actors[2].userId);
    const { message: foreign } = await service.send(actors[0], other.dialog_id, input('foreign'));

    for (const target of [foreign.message_id, randomUUID()]) {
      await expect(
        service.send(actors[1], id, {
          ...input('bad'),
          reply_to: { message_id: target, expected_version: 1 },
        }),
      ).rejects.toMatchObject({ status: 404 });
    }

    await expect(
      service.send(actors[1], id, {
        ...input('stale'),
        reply_to: { message_id: source.message_id, expected_version: 2 },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'MESSAGE_VERSION_CONFLICT' });
    const { message: saved } = await service.send(actors[1], id, {
      ...input('valid'),
      reply_to: { message_id: source.message_id, expected_version: 1 },
    });

    expect(saved.sequence).toBe(2);
    const { message: sticker } = await service.send(actors[0], id, {
      client_message_id: randomUUID(),
      content: { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' },
      reply_to: { message_id: saved.message_id, expected_version: 1 },
    });

    expect(sticker.reply?.content).toEqual(saved.content);
    const { message: nested } = await service.send(actors[1], id, {
      ...input('reply to sticker'),
      reply_to: { message_id: sticker.message_id, expected_version: 1 },
    });

    expect(nested.reply?.content.kind).toBe('sticker');
    expect(nested.reply).not.toHaveProperty('reply');
  });
  it('validates nested reply inputs over HTTP and never accepts a client-provided quote', async () => {
    const id = await dialog();
    const { message: source } = await service.send(actors[0], id, input('source'));
    const endpoint = '/dialogs/' + id + '/messages';
    const agent = request(app.getHttpServer());

    for (const reply_to of [
      { message_id: source.message_id, expected_version: 1, text: 'forged' },
      { message_id: source.message_id, expected_version: '1' },
      { message_id: source.message_id, expected_version: 0 },
      { message_id: source.message_id, expected_version: Number.MAX_SAFE_INTEGER + 1 },
      { message_id: 'invalid', expected_version: 1 },
    ]) {
      await agent
        .post(endpoint)
        .set('Authorization', 'Bearer ' + actors[1].token)
        .send({ ...input('answer'), reply_to })
        .expect(400);
    }

    const result = await agent
      .post(endpoint)
      .set('Authorization', 'Bearer ' + actors[1].token)
      .send({
        ...input('valid answer'),
        reply_to: { message_id: source.message_id.toUpperCase(), expected_version: 1 },
      })
      .expect(201);
    const { body } = result;

    expect(body.message.reply).toMatchObject({
      message_id: source.message_id,
      sender_display_name: 'user0',
      content: { text: 'source' },
    });
  });
});
