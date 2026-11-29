import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import sharp from 'sharp';

import {
  videoCandidate,
  VideoDecodeError,
  videoPoster,
  VideoToolsUnavailable,
} from '../dist/dialogs/dialogs.video.js';

const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH ?? 'ffprobe';
const folder = await mkdtemp(join(tmpdir(), 'gchat-video-'));

try {
  const fast = join(folder, 'fast.mp4');
  const tail = join(folder, 'tail.mp4');

  execFileSync(
    ffmpeg,
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=12',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=400:sample_rate=44100',
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      fast,
    ],
    { timeout: 30000 },
  );
  execFileSync(ffmpeg, ['-v', 'error', '-i', fast, '-c', 'copy', tail], { timeout: 30000 });

  for (const path of [fast, tail]) {
    test(`real MP4 poster supports ${path === fast ? 'front' : 'tail'} index with no plaintext staging`, async () => {
      const bytes = await readFile(path);

      assert.equal(videoCandidate(bytes), true);
      const original = Buffer.from(bytes);
      const poster = await videoPoster(bytes, ffprobe, ffmpeg, new AbortController().signal);
      const { width, height, duration, playable, thumbnail } = poster;

      assert.equal(playable, true);
      assert.ok(duration >= 3 && duration < 4);
      assert.ok(width <= 480 && height <= 480);
      const { format } = await sharp(thumbnail).metadata();

      assert.equal(format, 'webp');
      assert.deepEqual(bytes, original);
    });
  }

  test('corrupted MP4 and missing tool have different failure classes', async () => {
    await assert.rejects(
      videoPoster(Buffer.from('not an mp4'), ffprobe, ffmpeg, new AbortController().signal),
      VideoDecodeError,
    );
    await assert.rejects(
      videoPoster(
        Buffer.from('not an mp4'),
        '/does/not/exist',
        ffmpeg,
        new AbortController().signal,
      ),
      VideoToolsUnavailable,
    );
  });
  test('abort stops a video job', async () => {
    const controller = new AbortController();

    controller.abort();
    await assert.rejects(videoPoster(Buffer.alloc(0), ffprobe, ffmpeg, controller.signal));
  });
  test('poster applies MP4 rotation without enlarging the frame', async () => {
    const rotated = join(folder, 'rotated.mp4');

    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-display_rotation',
      '90',
      '-i',
      fast,
      '-c',
      'copy',
      rotated,
    ]);
    const bytes = await readFile(rotated);
    const { width, height, playable } = await videoPoster(
      bytes,
      ffprobe,
      ffmpeg,
      new AbortController().signal,
    );

    assert.equal(width, 180);
    assert.equal(height, 320);
    assert.equal(playable, true);
  });
  test('short silent MP4 with unsupported playback codec still has a poster', async () => {
    const short = join(folder, 'short.mp4');

    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=size=96x64:rate=25',
      '-t',
      '0.2',
      '-c:v',
      'mpeg4',
      short,
    ]);
    const bytes = await readFile(short);
    const { width, height, duration, playable } = await videoPoster(
      bytes,
      ffprobe,
      ffmpeg,
      new AbortController().signal,
    );

    assert.equal(width, 96);
    assert.equal(height, 64);
    assert.ok(duration > 0 && duration < 1);
    assert.equal(playable, false);
  });
  test('video dimensions beyond the accepted limit are rejected', async () => {
    const large = join(folder, 'large.mp4');

    execFileSync(ffmpeg, [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=size=4100x2:rate=25',
      '-t',
      '0.2',
      '-c:v',
      'libx264',
      large,
    ]);
    const bytes = await readFile(large);

    await assert.rejects(
      videoPoster(bytes, ffprobe, ffmpeg, new AbortController().signal),
      VideoDecodeError,
    );
  });
} finally {
  // Tests retain the fixtures until all registered subtests have finished.
  test.after(async () => {
    await rm(folder, { recursive: true, force: true });
  });
}
