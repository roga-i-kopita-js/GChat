import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { expect, test } from '@playwright/test';

const resolveVideo = createRequire(
  new URL('../../../../applications/web/package.json', import.meta.url),
);
const formats = createRequire(resolveVideo.resolve('video.js/package.json'));
const fixturePath = (name: string): string =>
  formats.resolve('@videojs/vhs-utils/test/fixtures/formats/' + name);

test('renders album states and opens image, seekable video and audio via device', async ({
  page,
}) => {
  await page.route('**/tests/pixel.png', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV6kAAAAASUVORK5CYII=',
        'base64',
      ),
    }),
  );

  for (const [name, type, path] of [
    ['video.mp4', 'video/mp4', ''],
    ['audio.mp3', 'audio/mpeg', 'mp3/mp3.mp3'],
  ]) {
    const bytes = Buffer.from(
      await readFile(
        path
          ? fixturePath(path)
          : new URL('../../../../applications/web/tests/attachment-seek.mp4', import.meta.url),
      ),
    );

    await page.route('**/fixture/' + name, async (route) => {
      const range = route
        .request()
        .headers()
        .range?.match(/^bytes=(\d+)-(\d*)$/);

      if (!range) {
        return route.fulfill({ body: bytes, contentType: type });
      }

      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;

      return route.fulfill({
        status: 206,
        body: bytes.subarray(start, end + 1),
        contentType: type,
        headers: {
          'Accept-Ranges': 'bytes',
          'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length,
        },
      });
    });
  }

  await page.goto('/tests/device-harness.html');
  await page.evaluate(async () => {
    const path = '/tests/attachments-harness.tsx';
    const { start } = await import(path);

    await start();
  });
  await expect(page.getByText('Превью пока не готово')).toBeVisible();
  await expect(page.getByText('Не удалось обработать файл')).toBeVisible();
  await expect(page.getByText('Формат не поддерживается')).toBeVisible();
  await page.getByRole('button', { name: 'Просмотреть image-0' }).click();
  await expect(page.getByRole('dialog').getByRole('img')).toBeVisible();
  await page.getByRole('button', { name: 'Далее' }).click();
  const video = page.locator('video');

  await expect
    .poll(() => video.evaluate((e) => (e as HTMLVideoElement).duration))
    .toBeGreaterThan(0);
  await video.evaluate(async (element) => {
    const e = element as HTMLVideoElement;

    await e.play();
    e.pause();
    e.currentTime = e.duration / 2;
  });
  await expect
    .poll(() => video.evaluate((e) => (e as HTMLVideoElement).currentTime))
    .toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(video).toHaveCount(0);
  await page.getByRole('button', { name: 'Открыть audio-2' }).click();
  await expect
    .poll(() => page.locator('audio').evaluate((e) => (e as HTMLAudioElement).readyState))
    .toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Закрыть плеер' }).click();
  await expect(page.locator('audio')).toHaveCount(0);
});

test('retains picked originals through reload and sends a single SDK multipart request', async ({
  page,
}) => {
  async function setup(): Promise<void> {
    await page.goto('/tests/device-harness.html');
    await page.evaluate(async () => {
      const path = '/tests/attachments-harness.tsx';
      const { start } = await import(path);
      const h = await start();

      Object.assign(window, { attachmentsHarness: h });
    });
  }
  await setup();
  const chooser = page.waitForEvent('filechooser');
  const picking = page.evaluate(() => Reflect.get(window, 'attachmentsHarness').pick());

  const choice = await chooser;
  const { setFiles } = choice;

  await setFiles.call(choice, {
    name: 'заметки.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('first line\nsecond line'),
  });
  await picking;
  await setup();
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').names())).toEqual([
    'заметки.txt',
  ]);
  let count = 0;
  let confirmation: Record<string, unknown> = {};

  await page.route('**/fixture/dialogs/*/messages', async (route) => {
    const request = route.request();
    const response = new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    });
    const form = await response.formData();
    const { get } = form;
    const body = JSON.parse(String(get.call(form, 'message')));

    expect(body.parts).toEqual([{ kind: 'attachment', index: 0 }]);
    const file = get.call(form, 'files') as File;

    expect(file.name).toBe('заметки.txt');
    expect(await file.text()).toBe('first line\nsecond line');
    count++;
    const uuid = (n: number): string => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

    confirmation = {
      dialog_id: uuid(4),
      sender_id: uuid(1),
      client_message_id: body.client_message_id,
      message_id: uuid(9),
      created_at: new Date().toISOString(),
      sequence: 1,
      reply: null,
      forward: null,
      reactions: [],
      own_reaction_states: [],
      reaction_version: 0,
      reaction_sequence: 0,
      status: 'sent',
      content: { kind: 'text', text: 'Файл' },
      parts: body.parts,
      attachments: [{ id: uuid(10), name: file.name, size: file.size }],
    };
    await route.abort('connectionreset');
  });
  await expect(
    page.evaluate(() => Reflect.get(window, 'attachmentsHarness').send()),
  ).rejects.toThrow();
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').counts())).toEqual([
    1, 0,
  ]);
  await setup();
  await page.route('**/fixture/dialogs/*/messages/by-client-id/*', async (route) => {
    expect(route.request().url().split('/').at(-1)).toBe(confirmation.client_message_id);
    await route.fulfill({ json: { message: confirmation } });
  });
  await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').recover());
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, 'attachmentsHarness').counts()))
    .toEqual([0, 1]);
  expect(count).toBe(1);
});

test('exports the intact original across ranges and rejects an incomplete response', async ({
  page,
}) => {
  await page.goto('/tests/device-harness.html');
  await page.evaluate(async () => {
    const path = '/tests/attachments-harness.tsx';
    const { start } = await import(path);

    const harness = await start();

    Object.assign(window, { attachmentsHarness: harness });
  });
  const size = 4 * 1024 * 1024 + 17;
  const file = Buffer.alloc(size, 13);

  file[size - 1] = 42;
  const ranges: string[] = [];

  await page.route('**/fixture/dialogs/*/messages/*/attachments/*', async (route) => {
    const range = route.request().headers().range;

    ranges.push(range);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!;

    await route.fulfill({
      status: 206,
      contentType: 'application/octet-stream',
      headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size },
      body: file.subarray(Number(start), Number(end) + 1),
    });
  });
  const exported = page.waitForEvent('download');

  await page.evaluate((size) => Reflect.get(window, 'attachmentsHarness').download(size), size);
  const download = await exported;

  const { suggestedFilename, path: getPath } = download;

  expect(suggestedFilename.call(download)).toBe('export.bin');
  const path = await getPath.call(download);

  expect(file.equals(await readFile(path!))).toBe(true);
  expect(ranges).toEqual(['bytes=0-4194303', 'bytes=4194304-4194320']);
  await expect(
    page.evaluate(() => Reflect.get(window, 'attachmentsHarness').download(99)),
  ).rejects.toThrow();
});

test('discarding a restored unknown upload removes its unused local original without resending', async ({
  page,
}) => {
  async function open(): Promise<void> {
    await page.goto('/tests/device-harness.html');
    await page.evaluate(async () => {
      const path = '/tests/attachments-harness.tsx';
      const { start } = await import(path);

      const harness = await start();

      Object.assign(window, { attachmentsHarness: harness });
    });
  }
  await open();
  const chooser = page.waitForEvent('filechooser');
  const pick = page.evaluate(() => Reflect.get(window, 'attachmentsHarness').pick());
  const selection = await chooser;
  const { setFiles } = selection;

  await setFiles.call(selection, {
    name: 'old-upload.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('old attempt'),
  });
  await pick;
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').copies())).toBe(1);
  let sends = 0;

  await page.route('**/fixture/dialogs/*/messages', async (route) => {
    sends++;
    await route.abort('failed');
  });
  await expect(
    page.evaluate(() => Reflect.get(window, 'attachmentsHarness').send()),
  ).rejects.toThrow();
  await open();
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').counts())).toEqual([
    1, 0,
  ]);
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').copies())).toBe(1);
  await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').discard());
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').counts())).toEqual([
    0, 0,
  ]);
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').copies())).toBe(0);
  expect(sends).toBe(1);
  await open();
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').counts())).toEqual([
    0, 0,
  ]);
  expect(await page.evaluate(() => Reflect.get(window, 'attachmentsHarness').copies())).toBe(0);
  expect(sends).toBe(1);
});
