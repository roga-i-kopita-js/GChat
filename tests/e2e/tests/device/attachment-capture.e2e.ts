import { expect, type Page, test } from '@playwright/test';

import { setupDialogUi } from '../../fixtures/web/dialog-ui';

test.use({
  permissions: ['camera', 'microphone'],
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

async function installCaptureProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const probe = { streams: [] as MediaStream[], audioRequests: 0, denyAudio: false };

    Object.assign(window, { captureProbe: probe });
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (constraints?.audio) {
        probe.audioRequests++;

        if (probe.denyAudio) {
          throw new DOMException('Denied', 'NotAllowedError');
        }
      }

      const stream = await getUserMedia(constraints);

      probe.streams.push(stream);

      return stream;
    };
  });
}

async function expectReleased(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() =>
        Reflect.get(window, 'captureProbe').streams.flatMap((stream: MediaStream) =>
          stream.getTracks().map((track) => track.readyState),
        ),
      ),
    )
    .not.toContain('live');
}

async function cameraFiles(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const { getDirectoryHandle: getBase } = root;
    const base = await getBase.call(root, 'gchat-device-storage-v1', { create: true });
    const { getDirectoryHandle: getData } = base;
    const data = await getData.call(base, 'data', { create: true });
    const { keys } = data as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };
    let count = 0;

    for await (const name of keys.call(data)) {
      if (name.startsWith('camera-')) {
        count++;
      }
    }

    return count;
  });
}

async function openCapture(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Прикрепить файлы', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Прикрепить', exact: true })
    .getByRole('button', { name, exact: true })
    .click();
}

test('photo can be retaken, cancelled and added to a persistent draft without a microphone', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await installCaptureProbe(page);
  const { requests } = await setupDialogUi(page);
  const caption = page.getByRole('textbox', { name: 'Сообщение', exact: true });

  await caption.fill('Подпись к фото');
  await openCapture(page, 'Сфотографировать');
  await expect(page.getByText('Камера устройства', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Сделать фото', exact: true }).click();
  const add = page.getByRole('button', { name: 'Добавить в сообщение', exact: true });

  await expect(add).toBeEnabled();
  await expect(page.getByRole('img', { name: 'Снятое фото' })).toBeVisible();
  await expectReleased(page);
  expect(await cameraFiles(page)).toBe(1);
  await page.screenshot({ path: info.outputPath('photo-review-360.png') });
  const bounds = await page.getByRole('dialog').boundingBox();

  const { width } = bounds!;

  expect(width).toBeLessThanOrEqual(360);
  await page.getByRole('button', { name: 'Переснять', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Сделать фото', exact: true })).toBeEnabled();
  await expect.poll(() => cameraFiles(page)).toBe(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expectReleased(page);
  await expect(caption).toHaveValue('Подпись к фото');
  await expect(page.getByRole('button', { name: 'Прикрепить файлы', exact: true })).toBeFocused();
  await openCapture(page, 'Сфотографировать');
  await page.getByRole('button', { name: 'Сделать фото', exact: true }).click();
  await add.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.attachment-draft')).toContainText('.jpg');
  await expect.poll(() => cameraFiles(page)).toBe(0);
  expect(requests()).toBe(0);
  expect(await page.evaluate(() => Reflect.get(window, 'captureProbe').audioRequests)).toBe(0);
  await page.reload();
  await expect(page.locator('.attachment-draft')).toContainText('.jpg');
  await expect(caption).toHaveValue('Подпись к фото');
});

test('video records real audio, confirms separately, and sends an original with a caption', async ({
  page,
}, info) => {
  await installCaptureProbe(page);
  await setupDialogUi(page);
  let sent = 0;
  let recorded: number[] = [];

  await page.route('**/api/dialogs/*/messages', async (route) => {
    if (route.request().method() !== 'POST') {
      return route.fallback();
    }

    sent++;
    const request = route.request();
    const form = await new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    }).formData();
    const { get } = form;
    const message = JSON.parse(String(get.call(form, 'message')));
    const file = get.call(form, 'files') as File;

    expect(file.size).toBeGreaterThan(0);
    recorded = Array.from(new Uint8Array(await file.arrayBuffer()));
    expect(message.parts).toEqual([
      { kind: 'attachment', index: 0 },
      { kind: 'text', text: 'Видео со звуком' },
    ]);
    await route.fulfill({
      status: 201,
      json: {
        message: {
          ...message,
          dialog_id: '00000000-0000-4000-8000-000000000003',
          message_id: '00000000-0000-4000-8000-000000000999',
          sender_id: '00000000-0000-4000-8000-000000000001',
          sequence: 18,
          created_at: new Date().toISOString(),
          status: 'sent',
          content: { kind: 'text', text: 'Видео со звуком' },
          attachments: [
            { id: '00000000-0000-4000-8000-000000000998', name: file.name, size: file.size },
          ],
        },
      },
    });
  });
  await page.getByRole('textbox', { name: 'Сообщение', exact: true }).fill('Видео со звуком');
  await openCapture(page, 'Записать видео');
  await page
    .getByRole('dialog', { name: 'Записать видео', exact: true })
    .getByRole('button', { name: 'Начать запись', exact: true })
    .click();
  await expect(page.getByText('Идёт запись со звуком', { exact: true })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => Reflect.get(window, 'captureProbe').audioRequests))
    .toBe(1);
  // Collect several real encoder chunks before finalisation.
  await expect
    .poll(() =>
      page
        .locator('[data-gchat-camera-preview]')
        .evaluate((video) => (video as HTMLVideoElement).currentTime),
    )
    .toBeGreaterThan(1.2);
  await page.getByRole('button', { name: 'Остановить запись', exact: true }).click();
  const add = page.getByRole('button', { name: 'Добавить в сообщение', exact: true });

  await expect(add).toBeEnabled();
  const video = page.getByLabel('Просмотр записанного видео');

  expect(await video.evaluate((element) => (element as HTMLVideoElement).paused)).toBe(true);
  await expectReleased(page);
  expect(sent).toBe(0);
  await page.screenshot({ path: info.outputPath('video-review.png') });
  await add.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(sent).toBe(0);
  await page.getByRole('button', { name: 'Отправить сообщение', exact: true }).click();
  await expect.poll(() => sent).toBe(1);
  await expect(page.locator('.attachment-upload-state')).toHaveCount(0);
  const audio = await page.evaluate(async (bytes) => {
    const context = new AudioContext();

    try {
      const decoded = await context.decodeAudioData(new Uint8Array(bytes).buffer);

      const { numberOfChannels, duration } = decoded;

      return { channels: numberOfChannels, duration };
    } finally {
      await context.close();
    }
  }, recorded);

  const { channels, duration } = audio;

  expect(channels).toBeGreaterThan(0);
  expect(duration).toBeGreaterThan(0.5);
  await expect.poll(() => cameraFiles(page)).toBe(0);
});

test('microphone denial preserves the draft and never starts silent video', async ({ page }) => {
  await installCaptureProbe(page);
  const { requests } = await setupDialogUi(page);
  const caption = page.getByRole('textbox', { name: 'Сообщение', exact: true });

  await caption.fill('Сохранить подпись');
  await page.evaluate(() => {
    Reflect.get(window, 'captureProbe').denyAudio = true;
  });
  await openCapture(page, 'Записать видео');
  await page
    .getByRole('dialog', { name: 'Записать видео', exact: true })
    .getByRole('button', { name: 'Начать запись', exact: true })
    .click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Остановить запись', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expectReleased(page);
  await expect(caption).toHaveValue('Сохранить подпись');
  expect(requests()).toBe(0);
  expect(await cameraFiles(page)).toBe(0);
});

test('cancelling an active recording removes the finished original and releases every track', async ({
  page,
}) => {
  await installCaptureProbe(page);
  const { requests } = await setupDialogUi(page);

  await openCapture(page, 'Записать видео');
  await page
    .getByRole('dialog', { name: 'Записать видео', exact: true })
    .getByRole('button', { name: 'Начать запись', exact: true })
    .click();
  await expect(page.getByText('Идёт запись со звуком', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expectReleased(page);
  await expect.poll(() => cameraFiles(page)).toBe(0);
  expect(requests()).toBe(0);
});

test('a call blocks audio recording and interrupts it without closing the shared camera', async ({
  page,
}) => {
  await installCaptureProbe(page);
  await setupDialogUi(page);
  const result = await page.evaluate(async () => {
    const path = '/src/shared/device/camera-browser.ts';
    const { BrowserCamera } = await import(path);
    let call = true;
    let saved = 0;
    const controller = new AbortController();
    const camera = new BrowserCamera(
      {
        begin: async () => ({
          write: async () => {},
          commit: async () => ({
            id: crypto.randomUUID(),
            name: 'recording.mp4',
            kind: 'file',
            persistence: 'persistent',
          }),
          abort: async () => {},
        }),
      },
      () => controller.signal,
      () => null,
      () => true,
      () => call,
    );
    const session = await camera.open({ facing: 'default' });
    const { startRecording, on, release, getState } = session;
    let blocked = '';

    try {
      await startRecording.call(session, { audio: true });
    } catch (error) {
      blocked = (error as { code: string }).code;
    }

    call = false;
    on.call(session, 'recordingSaved', () => {
      saved++;
    });
    const recording = await startRecording.call(session, { audio: true });
    const { stop } = recording;
    const probe = Reflect.get(window, 'captureProbe');
    const microphone = probe.streams.flatMap((s: MediaStream) => s.getAudioTracks());

    call = true;
    camera.callChanged();
    const releasedImmediately = microphone.every(
      (track: MediaStreamTrack) => track.readyState === 'ended',
    );

    await stop.call(recording);
    const { status } = await getState.call(session);

    await release.call(session);

    return { blocked, saved, releasedImmediately, status, audioRequests: probe.audioRequests };
  });

  expect(result).toEqual({
    blocked: 'BUSY',
    saved: 1,
    releasedImmediately: true,
    status: 'streaming',
    audioRequests: 1,
  });
});

for (const interruption of ['call', 'cancel'] as const) {
  test(
    interruption + ' during a microphone prompt discards late access without starting a recorder',
    async ({ page }) => {
      await installCaptureProbe(page);
      await setupDialogUi(page);
      const result = await page.evaluate(async (interruption) => {
        const path = '/src/shared/device/camera-browser.ts';
        const { BrowserCamera } = await import(path);
        const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        let continuePrompt!: () => void;
        let microphoneAcquired!: () => void;
        const acquired = new Promise<void>((resolve) => {
          microphoneAcquired = resolve;
        });
        const prompt = new Promise<void>((resolve) => {
          continuePrompt = resolve;
        });
        let writes = 0;
        let call = false;
        const controller = new AbortController();
        const camera = new BrowserCamera(
          {
            begin: async () => {
              writes++;

              throw new Error('No recording expected');
            },
          },
          () => controller.signal,
          () => null,
          () => true,
          () => call,
        );
        const session = await camera.open({ facing: 'default' });
        const { startRecording, release } = session;

        navigator.mediaDevices.getUserMedia = async (options) => {
          const stream = await capture(options);

          microphoneAcquired();
          await prompt;

          return stream;
        };
        const pending = startRecording.call(session, { audio: true });

        await acquired;

        if (interruption === 'call') {
          call = true;
          camera.callChanged();
        } else {
          await release.call(session);
        }

        continuePrompt();
        let code = '';

        try {
          await pending;
        } catch (error) {
          code = (error as { code: string }).code;
        }

        const microphone = Reflect.get(window, 'captureProbe').streams.flatMap((s: MediaStream) =>
          s.getAudioTracks(),
        );
        const released = microphone.every(
          (track: MediaStreamTrack) => track.readyState === 'ended',
        );

        await camera.stop();
        navigator.mediaDevices.getUserMedia = capture;

        return { code, released, writes };
      }, interruption);

      expect(result).toEqual({
        code: interruption === 'call' ? 'BUSY' : 'CANCELLED',
        released: true,
        writes: 0,
      });
      await expectReleased(page);
    },
  );
}

test('cancelling while a photo commits cleans up its late result', async ({ page }) => {
  await installCaptureProbe(page);
  await setupDialogUi(page);
  const result = await page.evaluate(async () => {
    const path = '/src/shared/device/camera-browser.ts';
    const { BrowserCamera } = await import(path);
    let finishPhoto!: () => void;
    let writingPhoto!: () => void;
    const writing = new Promise<void>((resolve) => {
      writingPhoto = resolve;
    });
    const commit = new Promise<void>((resolve) => {
      finishPhoto = resolve;
    });
    let discarded = 0;
    const controller = new AbortController();
    const camera = new BrowserCamera(
      {
        photo: async () => {
          writingPhoto();
          await commit;

          return {
            id: crypto.randomUUID(),
            name: 'photo.jpg',
            kind: 'file',
            persistence: 'persistent',
          };
        },
        discard: async () => {
          discarded++;
        },
      },
      () => new AbortController().signal,
      () => null,
      () => true,
    );
    const session = await camera.open({ facing: 'default' });
    const { takePhoto, release } = session;
    const pending = takePhoto.call(session, { signal: controller.signal });

    await writing;
    controller.abort();
    let code = '';

    try {
      await pending;
    } catch (error) {
      code = (error as { code: string }).code;
    }

    finishPhoto();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await release.call(session);

    return { code, discarded };
  });

  expect(result).toEqual({ code: 'CANCELLED', discarded: 1 });
  await expectReleased(page);
});

test('default camera shares a source without facing metadata while explicit front and back stay strict', async ({
  page,
}) => {
  await installCaptureProbe(page);
  await setupDialogUi(page);
  const result = await page.evaluate(async () => {
    const path = '/src/shared/device/camera-browser.ts';
    const { BrowserCamera } = await import(path);
    const controller = new AbortController();
    const camera = new BrowserCamera(
      {},
      () => controller.signal,
      () => null,
      () => true,
    );
    const first = await camera.open({ facing: 'default' });
    const second = await camera.open({ facing: 'default' });
    const { getStream: firstStream, release: releaseFirst } = first;
    const { getStream: secondStream, getState, release: releaseSecond } = second;
    const { id: one } = await firstStream.call(first);
    const { id: two } = await secondStream.call(second);
    const { facing } = await getState.call(second);
    const probe = Reflect.get(window, 'captureProbe');
    const tracks = probe.streams.flatMap((stream: MediaStream) => stream.getVideoTracks());
    const actualFacing = tracks.map(
      (track: MediaStreamTrack) => track.getSettings().facingMode ?? null,
    );
    const captures = probe.streams.length;

    await releaseFirst.call(first);
    const kept = tracks.every((track: MediaStreamTrack) => track.readyState === 'live');

    await releaseSecond.call(second);
    const errors = [];

    for (const facing of ['front', 'back']) {
      try {
        const unexpected = await camera.open({ facing });
        const { release } = unexpected;

        await release.call(unexpected);
        errors.push('unexpected success');
      } catch (error) {
        errors.push((error as { code: string }).code);
      }
    }

    await camera.stop();

    return { shared: one === two, facing, actualFacing, captures, kept, errors };
  });

  expect(result).toEqual({
    shared: true,
    facing: 'default',
    actualFacing: [null],
    captures: 1,
    kept: true,
    errors: ['DEVICE_UNAVAILABLE', 'DEVICE_UNAVAILABLE'],
  });
  await expectReleased(page);
});

test('default camera preserves denial and absence errors and never retries another camera', async ({
  page,
}) => {
  await setupDialogUi(page);
  const result = await page.evaluate(async () => {
    const path = '/src/shared/device/camera-browser.ts';
    const { BrowserCamera } = await import(path);
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const camera = new BrowserCamera(
      {},
      () => new AbortController().signal,
      () => null,
      () => true,
    );
    const results = [];
    let requests = 0;

    try {
      for (const name of ['NotAllowedError', 'NotFoundError']) {
        navigator.mediaDevices.getUserMedia = async () => {
          requests++;

          throw new DOMException('Unavailable', name);
        };

        try {
          await camera.open({ facing: 'default' });
          results.push('unexpected success');
        } catch (error) {
          results.push((error as { code: string }).code);
        }
      }
    } finally {
      navigator.mediaDevices.getUserMedia = capture;
      await camera.stop();
    }

    return { results, requests };
  });

  expect(result).toEqual({ results: ['PERMISSION_DENIED', 'DEVICE_UNAVAILABLE'], requests: 2 });
});
