import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, type Page, test } from '@playwright/test';

const ffmpeg =
  process.env.FFMPEG_PATH ??
  (existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const ffprobe =
  process.env.FFPROBE_PATH ??
  (existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe');
const available =
  spawnSync(ffmpeg, ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync(ffprobe, ['-version'], { stdio: 'ignore' }).status === 0;

test.skip(!available, 'FFmpeg/FFprobe are required for actual MP4 transport tests');
const servers: Server[] = [];
const fixtureErrors: unknown[] = [];

test.afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }

  expect(fixtureErrors.splice(0)).toEqual([]);
});
let folder: string;
let front: Buffer;
let tail: Buffer;
let poster: Buffer;
let duration: number;

interface RecordedFixture {
  kind: 'audio' | 'video';
  duration: number;
  playback: Buffer;
  type: 'audio/mpeg' | 'video/mp4';
  waveform?: number[];
  thumbnail?: Buffer;
  width?: number;
  height?: number;
}
let voiceSource: Buffer;
let voice: RecordedFixture;
let note: RecordedFixture;

test.beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'gchat-video-e2e-'));
  const first = join(folder, 'front.mp4');
  const last = join(folder, 'tail.mp4');

  execFileSync(
    ffmpeg,
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=400:sample_rate=44100',
      '-t',
      '20',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      '3M',
      '-minrate',
      '3M',
      '-maxrate',
      '3M',
      '-bufsize',
      '6M',
      '-x264-params',
      'nal-hrd=cbr:force-cfr=1',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      first,
    ],
    { timeout: 30000 },
  );
  execFileSync(ffmpeg, ['-v', 'error', '-i', first, '-c', 'copy', last], { timeout: 30000 });
  front = await readFile(first);
  tail = await readFile(last);
  const module = new URL(
    '../../../../applications/backend/dist/dialogs/dialogs.video.js',
    import.meta.url,
  ).href;
  const { videoPoster } = await import(module);
  const result = await videoPoster(front, ffprobe, ffmpeg, new AbortController().signal);
  const { thumbnail, duration: seconds } = result;

  poster = thumbnail;
  duration = seconds;
  const { recordedMedia } = await import(module.replace('dialogs.video.js', 'dialogs.recorded.js'));

  voiceSource = execFileSync(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    '3',
    '-c:a',
    'libopus',
    '-f',
    'webm',
    'pipe:1',
  ]);
  voice = await recordedMedia(voiceSource, 'voice', ffprobe, ffmpeg, new AbortController().signal);
  note = await recordedMedia(front, 'video_note', ffprobe, ffmpeg, new AbortController().signal);
});
test.afterAll(async () => {
  if (folder) {
    await rm(folder, { recursive: true, force: true });
  }
});

async function setup(
  page: Page,
  file: Buffer,
  options: { deny?: boolean; worker?: boolean; recording?: 'voice' | 'video_note' } = {},
): Promise<{ ranges: string[]; bytes(): number }> {
  const ranges: string[] = [];
  let bytes = 0;

  // WebKit cannot intercept controlled fetches with page.route; use real HTTP for both engines.
  const server = createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', 'http://127.0.0.1:5175');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();

      return;
    }

    const request = { headers: () => req.headers, url: () => 'http://fixture' + req.url };
    const route = {
      fulfill: async (response: {
        json?: unknown;
        body?: Buffer;
        status?: number;
        contentType?: string;
        headers?: Record<string, string>;
      }): Promise<void> => {
        const body =
          response.json === undefined ? response.body : Buffer.from(JSON.stringify(response.json));

        res.writeHead(response.status ?? 200, {
          'Content-Type': response.contentType ?? 'application/json',
          ...(body ? { 'Content-Length': String(body.length) } : {}),
          ...response.headers,
        });
        res.end(body);
      },
    };

    void (async () => {
      try {
        expect(request.headers().authorization).toBe('Bearer fixture');
        const path = new URL(request.url()).pathname;
        const media = options.recording === 'voice' ? voice : note;

        if (path.endsWith('/media')) {
          if (options.recording) {
            return route.fulfill({
              json: {
                kind: media.kind,
                state: 'ready',
                playable: true,
                duration: media.duration,
                width: media.width,
                height: media.height,
                thumbnail_size: media.thumbnail?.length,
                waveform: media.waveform,
                playback_size: media.playback.length,
                playback_type: media.type,
              },
            });
          }

          return route.fulfill({
            json: {
              kind: 'video',
              state: 'ready',
              width: 320,
              height: 180,
              duration,
              playable: true,
              thumbnail_size: poster.length,
            },
          });
        }

        if (path.endsWith('/preview')) {
          return route.fulfill({
            contentType: 'image/webp',
            body: options.recording ? media.thumbnail : poster,
          });
        }

        if (options.deny) {
          return route.fulfill({
            status: 403,
            json: { error: { code: 'FORBIDDEN', message: 'Denied' } },
          });
        }

        const range = request.headers().range;
        const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');

        if (!match) {
          throw new Error('Missing authorized range');
        }

        const start = Number(match[1]);
        const end = Number(match[2]);
        const body = options.recording && path.endsWith('/playback') ? media.playback : file;

        ranges.push(range!);
        bytes += end - start + 1;
        expect(end - start + 1).toBeLessThanOrEqual(1048576);
        await new Promise((resolve) => setTimeout(resolve, 80));

        return route.fulfill({
          status: 206,
          contentType: 'application/octet-stream',
          headers: { 'Content-Range': `bytes ${start}-${end}/${body.length}` },
          body: body.subarray(start, end + 1),
        });
      } catch (error) {
        fixtureErrors.push(error);
        res.writeHead(500);
        res.end();
      }
    })();
  });

  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();

  if (!address || typeof address === 'string') {
    throw new Error('Fixture server not listening');
  }

  const apiOrigin = `http://127.0.0.1:${address.port}`;

  await page.goto('/tests/device-harness.html');

  if (options.worker !== false) {
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/tests/video-worker.js', { scope: '/tests/' });

      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve) =>
          navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), {
            once: true,
          }),
        );
      }
    });
  }

  await page.evaluate(
    async ({ size, presentation, apiOrigin }) => {
      const path = '/tests/attachment-previews-harness.tsx';
      const { start } = await import(path);
      const h = await start(size, 0, true, presentation, apiOrigin);

      Object.assign(window, { videoHarness: h });
    },
    { size: file.length, presentation: options.recording, apiOrigin },
  );

  return { ranges, bytes: () => bytes };
}

for (const presentation of ['voice', 'video_note'] as const) {
  test(`normalized ${presentation} plays with real controls, authorized seek and speed`, async ({
    page,
  }) => {
    const media = presentation === 'voice' ? voice : note;

    await setup(page, presentation === 'voice' ? voiceSource : front, { recording: presentation });
    const region = page.getByRole('region', {
      name: presentation === 'voice' ? 'Голосовое сообщение' : 'Видеосообщение',
      exact: true,
    });
    const play = region.getByRole('button', {
      name:
        presentation === 'voice'
          ? 'Воспроизвести голосовое сообщение'
          : 'Воспроизвести видеосообщение',
      exact: true,
    });

    await expect(play).toBeEnabled();

    if (presentation === 'voice') {
      await expect(region.locator('.recorded-waveform rect')).toHaveCount(64);
    } else {
      await expect(region.getByRole('img', { name: 'Постер видеосообщения' })).toBeVisible();
    }

    await play.click();
    const element = region.locator(presentation === 'voice' ? 'audio' : 'video');

    await expect
      .poll(() => element.evaluate((media) => (media as HTMLMediaElement).readyState), {
        timeout: 5000,
      })
      .toBeGreaterThanOrEqual(1);

    // Browsers may require a fresh gesture once asynchronous source preparation completes.
    if (await element.evaluate((media) => (media as HTMLMediaElement).paused)) {
      await play.click();
    }

    await expect
      .poll(() => element.evaluate((media) => (media as HTMLMediaElement).currentTime), {
        timeout: 5000,
      })
      .toBeGreaterThan(0.1);
    await region.getByRole('button', { name: 'Приостановить запись', exact: true }).click();
    expect(await element.evaluate((media) => (media as HTMLMediaElement).paused)).toBe(true);
    expect(
      await element.evaluate((media) => Number.isFinite((media as HTMLMediaElement).duration)),
    ).toBe(true);
    await region.getByRole('button', { name: 'Скорость воспроизведения', exact: true }).click();
    await expect
      .poll(() => element.evaluate((media) => (media as HTMLMediaElement).playbackRate))
      .toBe(1.5);
    const slider = region.getByRole('slider', { name: 'Позиция записи' });
    const bounds = await slider.boundingBox();

    if (!bounds) {
      throw new Error('Playback slider missing');
    }

    const { width, height } = bounds;

    await slider.click({ position: { x: width * 0.75, y: height / 2 } });
    await expect
      .poll(() => element.evaluate((media) => (media as HTMLMediaElement).currentTime))
      .toBeGreaterThan(media.duration / 2);

    if (presentation === 'video_note') {
      await page.screenshot({ path: '/tmp/gchat-recorded-circle.png' });
      await region.getByRole('button', { name: 'Увеличить видеосообщение' }).click();
      const viewer = page.getByRole('dialog');
      const video = viewer.locator('video');

      await expect
        .poll(() => video.evaluate((media) => (media as HTMLVideoElement).duration))
        .toBeGreaterThan(10);
      const box = await video.boundingBox();
      const { height } = box!;

      expect(height).toBeGreaterThan(100);
      await viewer.locator('.vjs-big-play-button').click();
      await expect
        .poll(() => video.evaluate((media) => (media as HTMLVideoElement).currentTime))
        .toBeGreaterThan(0.1);
    }

    await page.screenshot({ path: `/tmp/gchat-recorded-${presentation}.png` });
  });
}

for (const index of ['front', 'tail']) {
  test(`MP4 with ${index} index plays and seeks through authorized PWA ranges`, async ({
    page,
  }) => {
    const errors: string[] = [];

    page.on('pageerror', (error) => errors.push(error.message));
    const { ranges, bytes } = await setup(page, index === 'front' ? front : tail);

    await page.getByRole('button', { name: 'Просмотреть Ролик.mp4', exact: true }).click();
    const viewer = page.getByRole('dialog');
    const video = viewer.locator('video');

    await expect
      .poll(() => video.evaluate((element) => (element as HTMLVideoElement).duration), {
        timeout: 5000,
      })
      .toBeGreaterThan(10);
    expect(bytes(), JSON.stringify(ranges)).toBeLessThan(front.length);
    expect(await video.evaluate((element) => (element as HTMLVideoElement).paused)).toBe(true);
    const url = await video.evaluate((element) => (element as HTMLVideoElement).currentSrc);

    expect(url).toContain('/tests/__gchat_media/');
    const bounds = await video.boundingBox();

    const { height: videoHeight } = bounds!;

    expect(videoHeight).toBeGreaterThan(100);
    await expect(viewer.locator('.vjs-big-play-button')).toBeInViewport();
    await viewer.locator('.vjs-big-play-button').click();
    await expect
      .poll(() => video.evaluate((element) => (element as HTMLVideoElement).currentTime))
      .toBeGreaterThan(0.1);
    await viewer.locator('.vjs-play-control').click();
    expect(await video.evaluate((element) => (element as HTMLVideoElement).paused)).toBe(true);

    if (index === 'front') {
      await page.screenshot({ path: '/tmp/gchat-video-playing-desktop.png' });
    }

    await video.evaluate((element) => {
      const v = element as HTMLVideoElement;

      v.currentTime = 17;
    });
    await expect
      .poll(
        () =>
          video.evaluate(
            (element) =>
              !(element as HTMLVideoElement).seeking &&
              (element as HTMLVideoElement).readyState >= 2 &&
              Math.abs((element as HTMLVideoElement).currentTime - 17) < 0.2,
          ),
        { timeout: 5000 },
      )
      .toBe(true);
    // A seek may reuse buffered bytes; it must land correctly through the same authorized source.
    expect(ranges.some((range) => !range.startsWith('bytes=0-'))).toBe(true);
    const head = await page.evaluate(async (url) => {
      const response = await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=-17' } });
      const { status: responseStatus, headers: responseHeaders } = response;

      return {
        status: responseStatus,
        range: responseHeaders.get('Content-Range'),
        length: responseHeaders.get('Content-Length'),
      };
    }, url);
    const { status: headStatus, length: headLength } = head;

    expect(headStatus).toBe(206);
    expect(headLength).toBe('17');
    const protocol = await page.evaluate(async (url) => {
      const { status: malformed } = await fetch(url, {
        method: 'HEAD',
        headers: { Range: 'bytes=0-1,4-5' },
      });
      const { status: outside, headers } = await fetch(url, {
        method: 'HEAD',
        headers: { Range: 'bytes=99999999-' },
      });
      const { status: method } = await fetch(url, { method: 'POST' });

      return { malformed, outside, method, range: headers.get('Content-Range') };
    }, url);

    expect(protocol).toEqual({
      malformed: 400,
      outside: 416,
      method: 405,
      range: `bytes */${index === 'front' ? front.length : tail.length}`,
    });
    const other = await page.context().newPage();
    const { goto: otherGoto, evaluate: otherEvaluate, close: otherClose } = other;

    await otherGoto.bind(other)('/tests/device-harness.html');
    expect(
      await otherEvaluate.bind(other)(async (url) => {
        const { status } = await fetch(url);

        return status;
      }, url),
    ).toBe(403);
    await otherClose.bind(other)();
    expect(await page.evaluate(async (url) => (await caches.match(url)) === undefined, url)).toBe(
      true,
    );
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(async (url) => {
          const { status } = await fetch(url);

          return status;
        }, url),
      )
      .toBe(410);
    expect(errors).toEqual([]);
  });
}

test('posters remain visible when PWA worker is unavailable', async ({ page }) => {
  await setup(page, front, { worker: false });
  await page.getByRole('button', { name: 'Просмотреть Ролик.mp4', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText(
    'обновите или перезагрузите PWA',
  );
  await expect(page.getByRole('button', { name: 'Скачать оригинал' })).toBeEnabled();
});

test('access revoked during seek closes the stream and shows a playable error', async ({
  page,
}) => {
  const options = { deny: false };

  await setup(page, front, options);
  await page.getByRole('button', { name: 'Просмотреть Ролик.mp4', exact: true }).click();
  const viewer = page.getByRole('dialog');
  const video = viewer.locator('video');

  await expect
    .poll(() => video.evaluate((element) => (element as HTMLVideoElement).duration))
    .toBeGreaterThan(10);
  options.deny = true;
  await video.evaluate((element) => {
    (element as HTMLVideoElement).currentTime = 18.5;
  });
  await expect(viewer.locator('.attachment-player-error')).toBeVisible();
  await page.evaluate(() => Reflect.get(window, 'videoHarness').deny());
  await expect(viewer).toHaveCount(0);
});

test('controllerchange closes the active lease and allows an explicit retry', async ({ page }) => {
  await setup(page, front);
  const open = page.getByRole('button', { name: 'Просмотреть Ролик.mp4', exact: true });

  await open.click();
  await expect
    .poll(() =>
      page
        .getByRole('dialog')
        .locator('video')
        .evaluate((element) => (element as HTMLVideoElement).duration),
    )
    .toBeGreaterThan(10);
  await page.evaluate(() => navigator.serviceWorker.dispatchEvent(new Event('controllerchange')));
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await open.click();
  await expect
    .poll(() =>
      page
        .getByRole('dialog')
        .locator('video')
        .evaluate((element) => (element as HTMLVideoElement).duration),
    )
    .toBeGreaterThan(10);
});

test('PWA update releases active preload before activating its replacement worker', async ({
  page,
}) => {
  await setup(page, front);
  const open = page.getByRole('button', { name: 'Просмотреть Ролик.mp4', exact: true });

  await open.click();
  await expect
    .poll(() =>
      page
        .getByRole('dialog')
        .locator('video')
        .evaluate((element) => (element as HTMLVideoElement).duration),
    )
    .toBeGreaterThan(10);
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.register(
      '/tests/video-worker.js?replacement',
      { scope: '/tests/' },
    );
    const { installing, waiting } = registration;
    const next = installing ?? waiting;

    if (next && next.state !== 'installed') {
      await new Promise<void>((resolve) =>
        next.addEventListener('statechange', () => {
          if (next.state === 'installed') {
            resolve();
          }
        }),
      );
    }

    const path = '/src/shared/pwa-update.ts';
    const { prepareUpdate } = await import(path);

    window.dispatchEvent(new Event(prepareUpdate));
    next?.postMessage('GCHAT_ACTIVATE_TEST_WORKER');
  });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => ({
        url: navigator.serviceWorker.controller?.scriptURL,
        state: navigator.serviceWorker.controller?.state,
      })),
    )
    .toEqual({ url: expect.stringContaining('?replacement'), state: 'activated' });
  await open.click();
  await expect
    .poll(() =>
      page
        .getByRole('dialog')
        .locator('video')
        .evaluate((element) => (element as HTMLVideoElement).duration),
    )
    .toBeGreaterThan(10);
});

test('cancelling one overlapping read preserves the other reader', async ({ page }) => {
  await setup(page, front);
  const result = await page.evaluate(async () => {
    const path = '/src/shared/device/attachment-video.ts';
    const { videoSource } = await import(path);
    const pending: { resolve: (value: unknown) => void; signal: AbortSignal }[] = [];
    const reader = {
      range: (_start: number, _end: number, signal: AbortSignal): Promise<unknown> =>
        new Promise((resolve, reject) => {
          pending.push({ resolve, signal });
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    };
    const lifetime = new AbortController();
    const { source, dispose } = await videoSource(
      4096,
      reader,
      lifetime.signal,
      () => {},
      () => {},
    );
    const first = new AbortController();
    const second = new AbortController();
    const request = async (signal: AbortSignal): Promise<number> => {
      try {
        const response = await fetch(source, { signal, headers: { Range: 'bytes=0-16' } });
        const { arrayBuffer } = response;
        const { byteLength } = await arrayBuffer.call(response);

        return byteLength;
      } catch {
        return 0;
      }
    };
    const one = request(first.signal);
    const two = request(second.signal);
    const deadline = Date.now() + 5000;

    while (pending.length !== 2) {
      if (Date.now() > deadline) {
        throw new Error('Expected independent reads');
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    first.abort();

    while (!pending.some((item) => item.signal.aborted)) {
      if (Date.now() > deadline) {
        throw new Error('First read was not cancelled');
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const remaining = pending.find((item) => !item.signal.aborted);

    if (!remaining) {
      throw new Error('Both reads were cancelled');
    }

    remaining.resolve({
      status: 206,
      headers: new Headers({ 'Content-Range': 'bytes 0-16/4096' }),
      data: new Blob([new Uint8Array(17)]),
    });
    const values = await Promise.all([one, two]);

    dispose();

    return values;
  });

  expect(result).toEqual([0, 17]);
});

test('worker bounds streams and releases cancelled or timed out reads', async ({ page }) => {
  await setup(page, front);
  const result = await page.evaluate(async () => {
    const channel = new MessageChannel();
    const id = crypto.randomUUID();
    const url = new URL(`__gchat_media/${id}`, new URL('/tests/', location.origin)).href;
    let reads = 0;
    let cancelled = 0;
    let answer = false;
    let ready!: () => void;
    const registered = new Promise<void>((resolve) => {
      ready = resolve;
    });

    channel.port1.onmessage = ({ data }) => {
      if (data.type === 'ready') {
        ready();
      }

      if (data.type === 'cancel') {
        cancelled++;
      }

      if (data.type === 'read') {
        reads++;

        if (answer) {
          const bytes = new ArrayBuffer(data.length);

          channel.port1.postMessage({ type: 'chunk', requestId: data.requestId, data: bytes }, [
            bytes,
          ]);
        }
      }
    };
    navigator.serviceWorker.controller!.postMessage(
      { type: 'GCHAT_MEDIA_OPEN', id, size: 4194304 },
      [channel.port2],
    );
    await registered;
    const until = async (check: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5000;

      while (!check()) {
        if (Date.now() > deadline) {
          throw new Error('Media protocol timed out');
        }

        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    const request = async (
      signal: AbortSignal,
      range: string,
    ): Promise<{ status: number; length: number }> => {
      try {
        const response = await fetch(url, { signal, headers: { Range: range } });
        const { status, arrayBuffer } = response;

        if (status !== 206) {
          return { status, length: 0 };
        }

        const { byteLength } = await arrayBuffer.call(response);

        return { status, length: byteLength };
      } catch {
        return { status: 0, length: 0 };
      }
    };
    const first = new AbortController();
    const second = new AbortController();
    const pending = [
      request(first.signal, 'bytes=0-1048575'),
      request(second.signal, 'bytes=1048576-2097151'),
    ];

    await until(() => reads === 2);
    const limited = await request(new AbortController().signal, 'bytes=2097152-3145727');

    first.abort();
    second.abort();
    await Promise.all(pending);
    await until(() => cancelled === 2);
    answer = true;
    const retry = await request(new AbortController().signal, 'bytes=0-16');

    answer = false;
    const timedOut = await request(new AbortController().signal, 'bytes=32-48');

    await until(() => cancelled === 3);
    answer = true;
    const recovered = await request(new AbortController().signal, 'bytes=32-48');

    channel.port1.postMessage({ type: 'GCHAT_MEDIA_CLOSE', id });
    channel.port1.close();

    return { limited, cancelled, retry, timedOut, recovered };
  });

  expect(result).toEqual({
    limited: { status: 503, length: 0 },
    cancelled: 3,
    retry: { status: 206, length: 17 },
    timedOut: { status: 0, length: 0 },
    recovered: { status: 206, length: 17 },
  });
});

for (const kind of ['voice', 'video_note'] as const) {
  test('local recording preview uses compact controls for ' + kind, async ({ page }) => {
    const media = kind === 'voice' ? voice : note;

    await page.goto('/tests/device-harness.html');
    await page.evaluate(
      async ({ bytes, type }) => {
        const path = '/src/shared/device/attachments.ts';
        const { BrowserAttachments } = await import(path);
        const body = new Uint8Array(bytes);
        const controller = new AbortController();
        const host = document.createElement('section');

        host.setAttribute('aria-label', 'Локальный предпросмотр');
        document.body.append(host);
        const attachments = new BrowserAttachments(
          {
            read: async (_file: unknown, range: { offset: number; length: number }) => ({
              data: body.slice(range.offset, range.offset + range.length),
            }),
          },
          {},
          {},
        );

        await attachments.preview(
          host,
          { size: body.length, mimeType: type, ref: {} },
          controller.signal,
        );
        Object.assign(window, { localRecordingPreview: { stop: () => controller.abort() } });
      },
      { bytes: Array.from(media.playback), type: media.type },
    );
    const host = page.getByRole('region', { name: 'Локальный предпросмотр' });
    const element = host.locator(kind === 'voice' ? 'audio' : 'video');

    expect(await element.evaluate((element) => (element as HTMLMediaElement).controls)).toBe(false);
    await host.getByRole('button', { name: 'Воспроизвести предпросмотр' }).click();
    await expect
      .poll(() => element.evaluate((element) => (element as HTMLMediaElement).currentTime))
      .toBeGreaterThan(0.1);
    await host.getByRole('button', { name: 'Приостановить предпросмотр' }).click();
    expect(await element.evaluate((element) => (element as HTMLMediaElement).paused)).toBe(true);
    const slider = host.getByRole('slider', { name: 'Позиция предпросмотра' });

    await slider.focus();
    await slider.press('End');
    await expect
      .poll(() => element.evaluate((element) => (element as HTMLMediaElement).currentTime))
      .toBeGreaterThan(media.duration * 0.8);
    await page.evaluate(() => Reflect.get(window, 'localRecordingPreview').stop());
    await expect(element).toHaveCount(0);
    await expect(slider).toHaveCount(0);
  });
}
