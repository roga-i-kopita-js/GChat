import { expect, type Locator, type Page, test } from '@playwright/test';

import { setupDialogUi } from '../../fixtures/web/dialog-ui';

test.use({
  permissions: ['camera', 'microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

async function setup(page: Page): Promise<Awaited<ReturnType<typeof setupDialogUi>>> {
  await page.addInitScript(() => {
    const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const probe = { streams: [] as MediaStream[], audio: 0, video: 0 };

    Object.assign(window, { recordingProbe: probe });
    navigator.mediaDevices.getUserMedia = async (options) => {
      if (options?.audio) {
        probe.audio++;
      }

      if (options?.video) {
        probe.video++;
      }

      const stream = await acquire(options);

      probe.streams.push(stream);

      return stream;
    };
  });

  return setupDialogUi(page, { sendResult: 'unknown' });
}

async function open(page: Page, kind: 'voice' | 'video_note'): Promise<void> {
  await page.getByRole('button', { name: 'Прикрепить файлы', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Прикрепить', exact: true })
    .getByRole('button', {
      name: kind === 'voice' ? 'Голосовое сообщение' : 'Видеокружочек',
      exact: true,
    })
    .click();
  await expect(page.getByRole('button', { name: 'Начать запись', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Отправить запись', exact: true })).toBeDisabled();
}

async function elapsed(region: Locator): Promise<number> {
  const value = await region.locator('.message-recording-time').textContent();
  const match = /(\d+):(\d+)/.exec(value ?? '');

  return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

async function released(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() =>
        Reflect.get(window, 'recordingProbe').streams.flatMap((stream: MediaStream) =>
          stream.getTracks().map((track) => track.readyState),
        ),
      ),
    )
    .not.toContain('live');
}

test('voice pauses, previews, survives reload and keeps the text draft', async ({ page }) => {
  await setup(page);
  const text = page.locator('textarea[aria-label="Сообщение"]');

  await text.fill('Сохранённый текст');
  await open(page, 'voice');
  const modal = page.getByRole('region', { name: 'Запись голосового сообщения', exact: true });

  await modal.getByRole('button', { name: 'Начать запись', exact: true }).click();
  await expect(modal.getByRole('button', { name: 'Пауза', exact: true })).toBeEnabled();
  await expect.poll(() => elapsed(modal)).toBeGreaterThanOrEqual(1);
  await modal.getByRole('button', { name: 'Пауза', exact: true }).click();
  const paused = await modal.locator('.message-recording-time').textContent();

  await expect(modal.getByRole('button', { name: 'Продолжить', exact: true })).toBeEnabled();
  await page.waitForTimeout(350);
  await expect(modal.locator('.message-recording-time')).toHaveText(paused!);
  await modal.getByRole('button', { name: 'Продолжить', exact: true }).click();
  await modal.getByRole('button', { name: 'Остановить', exact: true }).click();
  await expect(
    modal.getByRole('button', { name: 'Воспроизвести предпросмотр', exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      modal.locator('audio').evaluate((element) => (element as HTMLAudioElement).duration),
    )
    .toBeGreaterThan(0.5);
  await modal.getByRole('button', { name: 'Воспроизвести предпросмотр', exact: true }).click();
  await expect
    .poll(() =>
      modal.locator('audio').evaluate((element) => (element as HTMLAudioElement).currentTime),
    )
    .toBeGreaterThan(0.1);
  await modal.getByRole('button', { name: 'Приостановить предпросмотр', exact: true }).click();
  expect(
    await modal.locator('audio').evaluate((element) => (element as HTMLAudioElement).paused),
  ).toBe(true);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await released(page);
  expect(await page.evaluate(() => Reflect.get(window, 'recordingProbe').video)).toBe(0);
  await page.keyboard.press('Escape');
  await expect(text).toHaveValue('Сохранённый текст');
  await expect(page.locator('.message-recording-draft')).toBeVisible();
  await page.reload();
  await expect(text).toHaveValue('Сохранённый текст');
  await expect(page.locator('.message-recording-draft')).toBeVisible();
  await page
    .locator('.message-recording-draft')
    .getByRole('button', { name: /Голосовое сообщение/ })
    .click();
  await expect(
    modal.getByRole('button', { name: 'Воспроизвести предпросмотр', exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      modal.locator('audio').evaluate((element) => (element as HTMLAudioElement).duration),
    )
    .toBeGreaterThan(0.5);
  await modal.getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(page.locator('.message-recording-draft')).toHaveCount(0);
  await expect(text).toHaveValue('Сохранённый текст');
});

test('video note records both tracks and sends its presentation with an intact draft', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 740 });
  await setup(page);
  const text = page.locator('textarea[aria-label="Сообщение"]');

  await text.fill('Отдельная подпись');
  let sent: { client_message_id: string; parts: unknown[] } | undefined;

  await page.route('**/api/dialogs/*/messages', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();

      return;
    }

    const body = route.request().postDataBuffer()!.toString('latin1');
    const json = /name="message"\r\n\r\n([^\r]+)/.exec(body)?.[1];

    sent = JSON.parse(json!);
    await route.abort('failed');
  });
  await open(page, 'video_note');
  const modal = page.getByRole('region', { name: 'Запись видеосообщения', exact: true });

  await expect(modal.locator('video')).toBeVisible();
  await modal.getByRole('button', { name: 'Начать запись', exact: true }).click();
  await page.screenshot({ path: '/tmp/gchat-telegram-video-start.png' });
  await expect(modal.getByRole('button', { name: 'Пауза', exact: true })).toBeVisible();
  await expect.poll(() => elapsed(modal)).toBeGreaterThanOrEqual(2);
  await page.screenshot({ path: '/tmp/gchat-telegram-video-live.png' });
  await modal.getByRole('button', { name: 'Остановить', exact: true }).click();
  await expect(
    modal.getByRole('button', { name: 'Воспроизвести предпросмотр', exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: '/tmp/gchat-telegram-video-review.png' });
  await released(page);
  const tracks = await page.evaluate(() =>
    Reflect.get(window, 'recordingProbe').streams.flatMap((stream: MediaStream) =>
      stream.getTracks().map((track) => track.kind),
    ),
  );

  expect(tracks).toContain('audio');
  expect(tracks).toContain('video');
  await modal.getByRole('button', { name: 'Отправить запись', exact: true }).click();
  await expect.poll(() => sent).toBeDefined();
  await expect(modal).toHaveCount(0);
  expect(sent?.parts).toEqual([{ kind: 'attachment', index: 0, presentation: 'video_note' }]);
  await expect(text).toHaveValue('Отдельная подпись');
  await expect(page.getByText('Результат неизвестен.', { exact: false })).toBeVisible();
});

test('a short tap changes mode and cancellation releases the microphone without sending', async ({
  page,
}) => {
  await setup(page);
  await page
    .getByRole('button', { name: 'Голосовое сообщение: переключить на видеокружочек', exact: true })
    .click();
  await expect(
    page.getByRole('button', {
      name: 'Видеокружочек: переключить на голосовое сообщение',
      exact: true,
    }),
  ).toBeVisible();
  await open(page, 'voice');
  const modal = page.getByRole('region', { name: 'Запись голосового сообщения', exact: true });

  await modal.getByRole('button', { name: 'Начать запись', exact: true }).click();
  await expect(modal.getByRole('button', { name: 'Пауза', exact: true })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(modal.getByRole('alertdialog', { name: 'Удалить запись?' })).toBeVisible();
  await modal.getByRole('button', { name: 'Удалить запись', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await released(page);
  await expect(page.locator('.message-recording-draft')).toHaveCount(0);
});

for (const kind of ['voice', 'video_note'] as const) {
  test(
    kind + ' starts with a tap and sends once using the microphone or camera',
    async ({ page }) => {
      const { requests } = await setup(page);

      if (kind === 'video_note') {
        await page
          .getByRole('button', {
            name: 'Голосовое сообщение: переключить на видеокружочек',
            exact: true,
          })
          .click();
      }

      await page.getByRole('button', { name: 'Начать запись', exact: true }).click();
      const recording = page.getByRole('region', {
        name: kind === 'voice' ? 'Запись голосового сообщения' : 'Запись видеосообщения',
        exact: true,
      });

      await expect(recording.getByRole('button', { name: 'Пауза', exact: true })).toBeEnabled();
      await expect.poll(() => elapsed(recording)).toBeGreaterThanOrEqual(2);
      expect(requests()).toBe(0);

      if (kind === 'video_note') {
        await recording.getByRole('button', { name: 'Пауза', exact: true }).click();
        await expect(
          recording.getByRole('button', { name: 'Продолжить', exact: true }),
        ).toBeEnabled();
      }

      const send = recording.getByRole('button', { name: 'Отправить запись', exact: true });

      await expect(send.locator(kind === 'voice' ? '.lucide-mic' : '.lucide-video')).toHaveCount(1);
      await send.dblclick();
      await expect.poll(requests).toBe(1);
      await released(page);
      await expect(recording).toHaveCount(0);
      await expect(page.locator('.message-recording-draft')).toHaveCount(0);
      await expect(page.getByText('Результат неизвестен.', { exact: false })).toBeVisible();
    },
  );
}

test('pointer cancellation and release keep recording until an explicit action', async ({
  page,
}) => {
  const { requests } = await setup(page);

  await page.getByRole('button', { name: 'Начать запись', exact: true }).click();
  const recording = page.getByRole('region', { name: 'Запись голосового сообщения', exact: true });
  const pause = recording.getByRole('button', { name: 'Пауза', exact: true });

  await expect(pause).toBeEnabled();
  await pause.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'touch' });
  await pause.dispatchEvent('lostpointercapture', { pointerId: 1, pointerType: 'touch' });
  await pause.dispatchEvent('pointerup', { pointerId: 1, pointerType: 'touch' });
  await expect.poll(() => elapsed(recording)).toBeGreaterThanOrEqual(1);
  await expect(pause).toBeEnabled();
  expect(requests()).toBe(0);
  await pause.click();
  await expect(recording.getByRole('button', { name: 'Продолжить', exact: true })).toBeEnabled();
  await recording.getByRole('button', { name: 'Удалить', exact: true }).click();
  await released(page);
  await expect(recording).toHaveCount(0);
  expect(requests()).toBe(0);
});

test('permission denial and explicit cancellation before permission resolves leave no live tracks', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);

    Object.assign(window, {
      recordingGate: { deny: true, delayed: false, release: undefined as (() => void) | undefined },
    });
    navigator.mediaDevices.getUserMedia = async (options) => {
      const gate = Reflect.get(window, 'recordingGate');

      if (options?.audio && gate.deny) {
        throw new DOMException('Denied', 'NotAllowedError');
      }

      if (options?.audio && gate.delayed) {
        await new Promise<void>((resolve) => {
          gate.release = resolve;
        });
      }

      return acquire(options);
    };
  });
  const { requests } = await setup(page);

  await page.getByRole('button', { name: 'Прикрепить файлы', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Прикрепить', exact: true })
    .getByRole('button', { name: 'Голосовое сообщение', exact: true })
    .click();
  const modal = page.getByRole('region', { name: 'Запись голосового сообщения', exact: true });

  await expect(modal.getByRole('alert')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const gate = Reflect.get(window, 'recordingGate');

    gate.deny = false;
    gate.delayed = true;
  });
  await page.getByRole('button', { name: 'Начать запись', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => typeof Reflect.get(window, 'recordingGate').release))
    .toBe('function');
  await expect(modal.getByRole('button', { name: 'Отправить запись', exact: true })).toBeDisabled();
  await modal.getByRole('button', { name: 'Удалить', exact: true }).click();
  await page.evaluate(() => Reflect.get(window, 'recordingGate').release());
  await released(page);
  expect(requests()).toBe(0);
  await expect(page.locator('.message-recording-draft')).toHaveCount(0);
});

for (const reason of ['background', 'update'] as const) {
  test(
    reason + ' stops capture, preserves review and never sends automatically',
    async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 740 });
      const { requests } = await setup(page);

      await open(page, 'voice');
      const modal = page.getByRole('region', { name: 'Запись голосового сообщения', exact: true });

      await modal.getByRole('button', { name: 'Начать запись', exact: true }).click();
      await expect.poll(() => elapsed(modal)).toBeGreaterThanOrEqual(1);
      await page.screenshot({ path: `/tmp/gchat-recording-${reason}-mobile.png` });
      await page.evaluate(async (reason) => {
        if (reason === 'background') {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'hidden',
          });
          document.dispatchEvent(new Event('visibilitychange'));
        } else {
          const path = '/src/shared/pwa-update.ts';
          const { prepareUpdate } = await import(path);

          window.dispatchEvent(new Event(prepareUpdate));
        }
      }, reason);
      await released(page);
      await expect(page.locator('.message-recording-draft')).toHaveCount(1);
      await expect(
        page.getByRole('region', { name: 'Запись голосового сообщения', exact: true }),
      ).toBeVisible();
      expect(requests()).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );

      if (reason === 'background') {
        await page.evaluate(() => {
          Reflect.deleteProperty(document, 'visibilityState');
          document.dispatchEvent(new Event('visibilitychange'));
        });
      }

      await page.reload();
      await expect(page.locator('.message-recording-draft')).toBeVisible();
      expect(requests()).toBe(0);
    },
  );
}

test('an incoming call finalizes voice capture and releases its microphone', async ({ page }) => {
  await setup(page);
  const result = await page.evaluate(async () => {
    const cameraPath = '/src/shared/device/camera-browser.ts';
    const recordingPath = '/src/shared/device/recordings.ts';
    const storePath = '/src/shared/device/camera-store.ts';
    const storagePath = '/tests/storage-harness.ts';
    const { BrowserCamera } = await import(cameraPath);
    const { BrowserRecordings } = await import(recordingPath);
    const { CameraStore } = await import(storePath);
    const { storage, bridge } = await import(storagePath);
    const filesPath = '/src/shared/device/files.ts';
    const { DeviceFiles } = await import(filesPath);
    const context = new AbortController();
    const files = new DeviceFiles(bridge, storage, () => context.signal);
    let call = false;
    const store = new CameraStore(files, storage, async () => {});
    const camera = new BrowserCamera(
      store,
      () => context.signal,
      () => null,
      () => true,
      () => call,
    );
    const recordings = new BrowserRecordings(
      store,
      files,
      camera,
      () => context.signal,
      () => call,
    );
    const session = await recordings.open({ kind: 'voice' });
    const {
      start: sessionStart,
      stop: sessionStop,
      getState: sessionGetState,
      release: sessionRelease,
    } = session;

    await sessionStart.bind(session)();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    call = true;
    recordings.sync();
    const recorded = await sessionStop.bind(session)();
    const { file: recordedFile, duration: recordedDuration } = recorded;
    const state = await sessionGetState.bind(session)();
    const { status: stateStatus, reason: stateReason } = state;
    const meta = await files.stat(recordedFile);
    const { size: metaSize } = meta;
    const answer = {
      status: stateStatus,
      reason: stateReason,
      size: metaSize,
      duration: recordedDuration,
    };

    await sessionRelease.bind(session)();
    await camera.stop();

    return answer;
  });
  const { size: resultSize, duration: resultDuration } = result;

  expect(result).toMatchObject({ status: 'stopped', reason: 'call' });
  expect(resultSize).toBeGreaterThan(0);
  expect(resultDuration).toBeGreaterThan(0.5);
  await released(page);
});

for (const width of [320, 390, 1280]) {
  test('tap recording stays in the composer at ' + width + 'px', async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    const { requests } = await setup(page);
    const start = page.getByRole('button', { name: 'Начать запись', exact: true });

    await expect(start).toBeVisible();
    const { height: controlHeight } = (await start.boundingBox())!;

    expect(controlHeight).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await start.click();
    const bar = page.getByRole('region', { name: 'Запись голосового сообщения', exact: true });

    await expect(bar.getByRole('button', { name: 'Пауза', exact: true })).toBeEnabled();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const { y: barY, height: barHeight } = (await bar.boundingBox())!;

    expect(barY).toBeGreaterThan(600);
    expect(barHeight).toBeLessThan(130);
    await expect.poll(() => elapsed(bar)).toBeGreaterThanOrEqual(1);
    expect(requests()).toBe(0);
    await bar.getByRole('button', { name: 'Пауза', exact: true }).click();
    await expect(bar.getByRole('button', { name: 'Продолжить', exact: true })).toBeEnabled();
    await page.screenshot({ path: `/tmp/gchat-tap-paused-${width}.png` });
    await bar.getByRole('button', { name: 'Остановить', exact: true }).click();
    await expect(
      bar.getByRole('button', { name: 'Воспроизвести предпросмотр', exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: `/tmp/gchat-tap-review-${width}.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await released(page);
    expect(requests()).toBe(0);
  });
}

test('losing focus keeps review without sending on a late pointer release', async ({ page }) => {
  const { requests } = await setup(page);

  await page.getByRole('button', { name: 'Начать запись', exact: true }).click();
  const bar = page.getByRole('region', { name: 'Запись голосового сообщения', exact: true });

  await expect.poll(() => elapsed(bar)).toBeGreaterThanOrEqual(1);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(
    bar.getByRole('button', { name: 'Воспроизвести предпросмотр', exact: true }),
  ).toBeVisible();
  await bar.dispatchEvent('pointerup', { pointerId: 1, pointerType: 'touch' });
  await released(page);
  expect(requests()).toBe(0);
  await expect(bar).toBeVisible();
});
