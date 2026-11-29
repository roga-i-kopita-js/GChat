import { createRequire } from 'node:module';

import { expect, type Page, test } from '@playwright/test';

// Deterministic, valid two-page PDF with a distant xref to exercise Range delivery.
function pdf(): Buffer {
  const stream = (text: string): string => {
    const content = `BT /F1 24 Tf 30 300 Td (${text}) Tj ET\n`;

    return `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`;
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    stream('First page'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    stream('Second page'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let result = '%PDF-1.7\n';
  const offsets = [0];

  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(result));
    result += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  result += '%' + 'padding'.repeat(90_000) + '\n';
  const xref = Buffer.byteLength(result);

  result +=
    `xref\n0 8\n0000000000 65535 f \n` +
    offsets
      .slice(1)
      .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
      .join('');
  result += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return Buffer.from(result);
}
const sharp = createRequire(
  new URL('../../../../applications/backend/package.json', import.meta.url),
)('sharp');
const image: Buffer = await sharp(
  Buffer.from(
    `<svg width="800" height="600" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#91c1d1"/><stop offset="1" stop-color="#dae9e5"/></linearGradient><linearGradient id="water" x2="0" y2="1"><stop stop-color="#6d9aab"/><stop offset="1" stop-color="#31586d"/></linearGradient></defs><path fill="url(#sky)" d="M0 0h800v600H0z"/><circle cx="620" cy="110" r="44" fill="#f9edcd"/><path fill="#90a9b7" d="M-80 370 180 70 390 370z"/><path fill="#dfe9e8" d="m180 70-96 110 73-29 32 45 44-66z"/><path fill="#627e91" d="M230 390 510 120 820 390z"/><path fill="#f0f3eb" d="m510 120-109 105 69-22 44 50 50-30 54 9z"/><path fill="url(#water)" d="M0 360h800v240H0z"/><path fill="#315866" d="M0 420q150-80 280 30L0 600z"/><path fill="#234a57" d="M800 450q-140-80-260 40l260 110z"/></svg>`,
  ),
)
  .webp()
  .toBuffer();
const { length: imageLength } = image;

async function setup(
  page: Page,
  document = pdf(),
  failed = false,
  delay = 0,
  album = 0,
): Promise<string[]> {
  const ranges: string[] = [];

  await page.route('**/fixture/dialogs/*/messages/*/attachments/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    expect(request.headers().authorization).toBe('Bearer fixture');

    if (path.endsWith('/media')) {
      const isPdf = path.includes('000000000011/');

      let json: object = {
        kind: 'image',
        state: 'ready',
        width: 800,
        height: 600,
        thumbnail_size: imageLength,
        display_size: imageLength,
      };

      if (isPdf) {
        json = { kind: 'pdf', state: 'ready' };
      } else if (failed) {
        json = { kind: 'file', state: 'failed' };
      }

      return route.fulfill({ json });
    }

    if (path.endsWith('/preview') || path.endsWith('/display')) {
      return route.fulfill({ body: image, contentType: 'image/webp' });
    }

    if (delay) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    const range = request.headers().range;

    ranges.push(range);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!;

    return route.fulfill({
      status: 206,
      body: document.subarray(Number(start), Number(end) + 1),
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${end}/${document.length}`,
      },
    });
  });
  await page.goto('/tests/device-harness.html');
  await page.evaluate(
    async ({ size, album }) => {
      const path = '/tests/attachment-previews-harness.tsx';
      const { start } = await import(path);

      const previewHarness = await start(size, album);

      Object.assign(window, { previewHarness });
    },
    { size: document.length, album },
  );

  return ranges;
}

test('ready thumbnails survive scrolling and remounting without another media request', async ({
  page,
}) => {
  const requests: string[] = [];

  page.on('request', (request) => {
    if (/\/fixture\/.*\/(media|preview)$/.test(request.url())) {
      requests.push(request.url());
    }
  });
  await setup(page, pdf(), false, 0, 1);
  const photo = page.getByRole('img');

  await expect(photo).toBeVisible();
  const source = await photo.getAttribute('src');

  expect(requests).toHaveLength(2);
  await page.addStyleTag({ content: 'main { padding-bottom: 300vh; }' });

  for (let i = 0; i < 3; i++) {
    await page.evaluate(async () => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      await new Promise<void>((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          if (!entry.isIntersecting) {
            observer.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }
        });

        observer.observe(document.querySelector('.attachment-content')!);
      });
    });
    await expect(photo).not.toBeInViewport();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(photo).toBeInViewport();
    await expect(photo).toHaveAttribute('src', source!);
    await page.evaluate(() => Reflect.get(window, 'previewHarness').hide());
    await expect(photo).toHaveCount(0);
    await page.evaluate(() => Reflect.get(window, 'previewHarness').show());
    await expect(photo).toBeVisible();
    await expect(photo).toHaveAttribute('src', source!);
  }

  expect(requests).toHaveLength(2);
  await expect
    .poll(() => photo.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
  await page.evaluate(() => Reflect.get(window, 'previewHarness').stop());
});

test('real device previews images and paginates PDF through authorized ranges', async ({
  page,
}) => {
  const errors: string[] = [];

  page.on('pageerror', (error) => errors.push(error.message));
  const ranges = await setup(page);

  await page.getByRole('button', { name: 'Просмотреть Фото.webp', exact: true }).click();
  const viewer = page.getByRole('dialog');

  await expect(viewer.getByRole('img')).toBeVisible();
  await page.getByRole('button', { name: 'Увеличить', exact: true }).click();
  await expect(viewer.getByText('125%')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Просмотреть Фото.webp', exact: true }),
  ).toBeFocused();
  await expect(page.getByText('Страниц: 2', { exact: false })).toBeVisible();
  await expect.poll(() => page.workers().length).toBe(0);
  await page.getByRole('button', { name: 'Открыть Две страницы.pdf', exact: true }).click();
  await expect(viewer.getByRole('img', { name: 'Страница 1 из 2' })).toBeVisible();
  await expect(viewer.locator('[aria-busy]')).toHaveAttribute('aria-busy', 'false');
  const firstPage = await viewer
    .locator('canvas')
    .evaluate((canvas) => (canvas as HTMLCanvasElement).toDataURL());

  await viewer.getByRole('button', { name: 'Далее', exact: true }).click();
  await expect(viewer.getByRole('img', { name: 'Страница 2 из 2' })).toBeVisible();
  await expect(viewer.locator('canvas')).toHaveCount(1);
  await expect(viewer.locator('[aria-busy]')).toHaveAttribute('aria-busy', 'false');
  expect(
    await viewer.locator('canvas').evaluate((canvas) => (canvas as HTMLCanvasElement).toDataURL()),
  ).not.toBe(firstPage);
  await viewer.getByRole('spinbutton', { name: 'Номер страницы' }).fill('1');
  await expect(viewer.getByRole('img', { name: 'Страница 1 из 2' })).toBeVisible();
  const { length: rangesLength, every: rangesEvery } = ranges;

  expect(rangesLength).toBeGreaterThan(1);
  expect(rangesEvery.bind(ranges)((range) => /^bytes=\d+-\d+$/.test(range))).toBe(true);
  await page.evaluate(() => Reflect.get(window, 'previewHarness').deny());
  await expect(viewer).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  expect(errors).toEqual([]);
});

for (const width of [320, 1280]) {
  test(`zoomed photo remains fitted and both edges are reachable at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await setup(page);
    await page.getByRole('button', { name: 'Просмотреть Фото.webp', exact: true }).click();
    const viewer = page.getByRole('dialog');
    const photo = viewer.getByRole('img');
    const surface = viewer.locator('.attachment-image-surface');

    await expect(photo).toBeVisible();
    const fitted = await photo.boundingBox();
    const viewport = await surface.boundingBox();

    expect(fitted).not.toBeNull();
    expect(viewport).not.toBeNull();
    const { x: fittedX, y: fittedY, width: fittedWidth, height: fittedHeight } = fitted!;
    const { x: viewportX, y: viewportY, width: viewportWidth, height: viewportHeight } = viewport!;

    expect(fittedX).toBeCloseTo(viewportX, 0);
    expect(fittedY).toBeCloseTo(viewportY, 0);
    expect(fittedWidth).toBeCloseTo(viewportWidth, 0);
    expect(fittedHeight).toBeCloseTo(viewportHeight, 0);

    if (width === 1280) {
      await page.screenshot({ path: '/tmp/gchat-photo-fitted-desktop.png' });
    }

    for (let i = 0; i < 8; i++) {
      await viewer.getByRole('button', { name: 'Увеличить', exact: true }).click();
    }

    await surface.focus();

    for (let i = 0; i < 100; i++) {
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowDown');
    }

    const edge = async (): Promise<{ x: number; y: number; limitX: number; limitY: number }> =>
      photo.evaluate((image) => {
        const element = image as HTMLImageElement;
        const { width: stageWidth, height: stageHeight } =
          element.parentElement!.getBoundingClientRect();
        const fittedScale = Math.min(
          stageWidth / element.naturalWidth,
          stageHeight / element.naturalHeight,
        );
        const transform = new DOMMatrix(getComputedStyle(element).transform);

        return {
          x: transform.e,
          y: transform.f,
          limitX: Math.max(0, element.naturalWidth * fittedScale * transform.a - stageWidth) / 2,
          limitY: Math.max(0, element.naturalHeight * fittedScale * transform.a - stageHeight) / 2,
        };
      });
    const right = await edge();
    const { x: rightX, y: rightY, limitX, limitY } = right;

    expect(rightX).toBeCloseTo(-limitX, 0);
    expect(rightY).toBeCloseTo(-limitY, 0);

    if (width === 1280) {
      await page.screenshot({ path: '/tmp/gchat-photo-zoom-right.png' });
    }

    for (let i = 0; i < 200; i++) {
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowUp');
    }

    const { x: leftX, y: leftY } = await edge();

    expect(leftX).toBeCloseTo(limitX, 0);
    expect(leftY).toBeCloseTo(limitY, 0);
    await viewer.getByRole('button', { name: 'Сбросить масштаб' }).click();
    const { x, y } = await edge();

    expect(x).toBe(0);
    expect(y).toBe(0);
    await expect(viewer.getByText('100%', { exact: true })).toBeVisible();
  });
}

test('PDF parse failure keeps download available and viewer stays within a narrow viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await setup(page, Buffer.from('%PDF-1.7\nbroken'));
  await page.getByRole('button', { name: 'Открыть Две страницы.pdf', exact: true }).click();
  const viewer = page.getByRole('dialog');

  await expect(viewer.getByRole('alert')).toContainText('Не удалось прочитать PDF');
  await expect(viewer.getByRole('button', { name: 'Скачать оригинал' })).toBeEnabled();
  expect(await viewer.evaluate((element) => element.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
});

for (const width of [320, 360, 390, 430, 1280]) {
  test(`PDF remains usable at ${width}px with enlarged text`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await setup(page);
    await page.addStyleTag({ content: ':root { font-size: 200%; }' });
    await page.getByRole('button', { name: 'Открыть Две страницы.pdf', exact: true }).click();
    const viewer = page.getByRole('dialog');

    await expect(viewer.getByRole('img', { name: 'Страница 1 из 2' })).toBeVisible();
    await expect(viewer.locator('[aria-busy]')).toHaveAttribute('aria-busy', 'false');

    for (const label of ['Закрыть', 'Увеличить', 'Далее']) {
      await expect(viewer.getByRole('button', { name: label, exact: true })).toBeInViewport();
    }

    expect(await viewer.evaluate((element) => element.scrollWidth <= innerWidth)).toBe(true);

    if (width === 390) {
      await page.screenshot({ path: '/tmp/gchat-preview-pdf.png' });
    }

    await page.keyboard.press('Escape');
    await expect.poll(() => page.workers().length).toBe(0);
  });
}

test('closing a pending PDF load releases its worker and permits reopening', async ({ page }) => {
  const errors: string[] = [];

  page.on('pageerror', (error) => errors.push(error.message));
  await setup(page, pdf(), false, 500);
  await page.getByRole('button', { name: 'Открыть Две страницы.pdf', exact: true }).click();
  const viewer = page.getByRole('dialog');

  await expect(viewer).toBeVisible();
  await expect.poll(() => page.workers().length).toBeGreaterThan(0);
  await viewer.getByRole('button', { name: 'Закрыть', exact: true }).click();
  await expect(viewer).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
  await page.getByRole('button', { name: 'Открыть Две страницы.pdf', exact: true }).click();
  await expect(viewer.getByRole('img', { name: 'Страница 1 из 2' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect.poll(() => page.workers().length).toBe(0);
  expect(errors).toEqual([]);
});

for (const count of [1, 2, 3, 4]) {
  test(`photo album with ${count} items uses clean Telegram-style tiles`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page, pdf(), false, 0, count);
    const album = page.locator('.attachment-album');

    await expect(album.getByRole('img')).toHaveCount(count);
    await expect
      .poll(() =>
        album
          .locator('img')
          .evaluateAll((images) =>
            images.every(
              (image) =>
                image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
            ),
          ),
      )
      .toBe(true);
    await expect(album.locator('.attachment-caption')).toHaveCount(0);
    await expect(
      album.getByRole('button', { name: 'Просмотреть Фото.webp', exact: true }),
    ).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: `/tmp/gchat-telegram-album-${count}.png` });

    if (count === 3) {
      await album.getByRole('button', { name: 'Просмотреть Фото.webp', exact: true }).click();
      await expect(page.getByRole('dialog').getByRole('img')).toBeVisible();
      await page.screenshot({ path: '/tmp/gchat-telegram-photo-viewer.png' });
      await page.keyboard.press('Escape');
    }
  });
}
