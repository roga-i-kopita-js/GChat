import { fileURLToPath } from 'node:url';

import sharp, { type OutputInfo } from 'sharp';

export type ImageResult =
  | { kind: 'image'; width: number; height: number; thumbnail: string; display: string }
  | { kind: 'file' };

export function imageCandidate(body: Buffer): boolean {
  return (
    body.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
    body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    (body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP') ||
    (body.toString('ascii', 4, 8) === 'ftyp' && /avif|avis/.test(body.toString('ascii', 8, 40)))
  );
}

export async function renderImage(body: Buffer): Promise<ImageResult> {
  if (!imageCandidate(body)) {
    return { kind: 'file' };
  }

  sharp.cache(false);
  sharp.concurrency(1);
  const options = { limitInputPixels: 40_000_000, pages: 1, failOn: 'warning' as const };
  const info = await sharp(body, options).metadata();
  const { format: infoFormat } = info;

  if (!['jpeg', 'png', 'webp', 'avif', 'heif'].includes(infoFormat)) {
    throw new Error('Unsupported image');
  }

  const render = (size: number): Promise<{ data: Buffer; info: OutputInfo }> =>
    sharp(body, options)
      .autoOrient()
      .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .timeout({ seconds: 10 })
      .toBuffer({ resolveWithObject: true });
  const thumbnail = await render(480);
  const { data: thumbnailData } = thumbnail;
  const display = await render(2560);
  const { data: displayData, info: displayInfo } = display;

  if (thumbnailData.length > 4_194_304 || displayData.length > 4_194_304) {
    throw new Error('Preview budget exceeded');
  }

  return {
    kind: 'image',
    width: displayInfo.width,
    height: displayInfo.height,
    thumbnail: thumbnailData.toString('base64'),
    display: displayData.toString('base64'),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const pieces: Buffer[] = [];
    let size = 0;

    for await (const piece of process.stdin) {
      size += piece.length;

      if (size > 100_000_000) {
        throw new Error('Input budget exceeded');
      }

      pieces.push(piece);
    }

    const body = Buffer.concat(pieces);

    try {
      process.stdout.write(JSON.stringify(await renderImage(body)));
    } finally {
      body.fill(0);
    }
  } catch {
    process.exitCode = 1;
  }
}
