import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

test('compiled decoder runs without application secrets or plaintext files', async () => {
  const original = await sharp({
    create: { width: 640, height: 320, channels: 3, background: 'blue' },
  })
    .png()
    .toBuffer();
  const result = await new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [
        '--max-old-space-size=128',
        fileURLToPath(new URL('../dist/dialogs/dialogs.image-worker.js', import.meta.url)),
      ],
      { env: {}, timeout: 15000, maxBuffer: 12000000 },
      (error, stdout) => {
        if (error) {
          reject(error);

          return;
        }

        resolve(JSON.parse(stdout));
      },
    );

    child.stdin.end(original);
  });
  const { kind, width, height, thumbnail } = result;

  assert.equal(kind, 'image');
  assert.equal(width, 640);
  assert.equal(height, 320);
  const { width: thumbnailWidth } = await sharp(Buffer.from(thumbnail, 'base64')).metadata();

  assert.equal(thumbnailWidth, 480);
});
