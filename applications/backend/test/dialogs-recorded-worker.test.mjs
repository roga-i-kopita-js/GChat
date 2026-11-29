import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MediaDecodeError } from '../dist/dialogs/dialogs.media-tools.js';
import { recordedMedia } from '../dist/dialogs/dialogs.recorded.js';

const ffmpeg = process.env.FFMPEG_PATH ?? 'ffmpeg';
const ffprobe = process.env.FFPROBE_PATH ?? 'ffprobe';
const folder = await mkdtemp(join(tmpdir(), 'gchat-recorded-'));
const aac = join(folder, 'voice.m4a');

execFileSync(ffmpeg, [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=600:sample_rate=48000',
  '-t',
  '3',
  '-c:a',
  'aac',
  aac,
]);
const mp4 = await readFile(aac);
// Streaming WebM intentionally has no duration in its initial metadata, like MediaRecorder.
const opus = execFileSync(ffmpeg, [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=600:sample_rate=48000',
  '-t',
  '3',
  '-c:a',
  'libopus',
  '-f',
  'webm',
  'pipe:1',
]);

test.after(async () => {
  await rm(folder, { recursive: true, force: true });
});

for (const [name, bytes] of [
  ['AAC', mp4],
  ['streamed Opus', opus],
]) {
  test(`${name} becomes an intact-source MP3 with real waveform`, async () => {
    const original = Buffer.from(bytes);
    const { playback, type, duration, kind, waveform } = await recordedMedia(
      bytes,
      'voice',
      ffprobe,
      ffmpeg,
      new AbortController().signal,
    );

    assert.deepEqual(bytes, original);
    assert.equal(kind, 'audio');
    assert.equal(type, 'audio/mpeg');
    assert.ok(duration >= 3 && duration < 3.2);
    assert.equal(waveform.length, 64);
    assert.ok(waveform.every((value) => Number.isInteger(value) && value >= 0 && value <= 255));
    assert.ok(waveform.some((value) => value > 0));
    const metadata = JSON.parse(
      execFileSync(
        ffprobe,
        [
          '-v',
          'error',
          '-show_entries',
          'stream=codec_name,channels,sample_rate',
          '-of',
          'json',
          'pipe:0',
        ],
        { input: playback },
      ).toString(),
    );
    const { streams } = metadata;

    assert.equal(streams[0].codec_name, 'mp3');
    assert.equal(streams[0].channels, 1);
    assert.equal(streams[0].sample_rate, '48000');
  });
}

test('streamed VP8/Opus becomes a square indexed H.264/AAC MP4 and poster', async () => {
  const source = execFileSync(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=640x480:rate=15',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=400:sample_rate=48000',
    '-t',
    '3',
    '-c:v',
    'libvpx',
    '-deadline',
    'realtime',
    '-c:a',
    'libopus',
    '-f',
    'webm',
    'pipe:1',
  ]);
  const { playback, width, height, thumbnail, duration, type } = await recordedMedia(
    source,
    'video_note',
    ffprobe,
    ffmpeg,
    new AbortController().signal,
  );

  assert.equal(width, 480);
  assert.equal(height, 480);
  assert.equal(type, 'video/mp4');
  assert.ok(thumbnail.length > 0);
  assert.ok(duration >= 3 && duration < 3.25);
  assert.ok(playback.includes(Buffer.from('moov')));
  assert.ok(playback.includes(Buffer.from('moof')));
  assert.ok(playback.includes(Buffer.from('mfra')));
});

test('invalid bytes, missing video, short recordings and long source are rejected', async () => {
  await assert.rejects(
    recordedMedia(Buffer.from('invalid'), 'voice', ffprobe, ffmpeg, new AbortController().signal),
    MediaDecodeError,
  );
  await assert.rejects(
    recordedMedia(mp4, 'video_note', ffprobe, ffmpeg, new AbortController().signal),
    MediaDecodeError,
  );
  const short = execFileSync(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=mono',
    '-t',
    '0.1',
    '-c:a',
    'libopus',
    '-f',
    'webm',
    'pipe:1',
  ]);

  await assert.rejects(
    recordedMedia(short, 'voice', ffprobe, ffmpeg, new AbortController().signal),
    MediaDecodeError,
  );
  const long = join(folder, 'long.m4a');

  execFileSync(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=mono',
    '-t',
    '601',
    '-c:a',
    'aac',
    long,
  ]);
  const bytes = await readFile(long);

  await assert.rejects(
    recordedMedia(bytes, 'voice', ffprobe, ffmpeg, new AbortController().signal),
    MediaDecodeError,
  );
});

test('silence has a zero waveform and cancellation preserves source bytes', async () => {
  const silent = execFileSync(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=mono',
    '-t',
    '2',
    '-c:a',
    'libopus',
    '-f',
    'webm',
    'pipe:1',
  ]);
  const { waveform } = await recordedMedia(
    silent,
    'voice',
    ffprobe,
    ffmpeg,
    new AbortController().signal,
  );

  assert.deepEqual(waveform, Array(64).fill(0));
  const controller = new AbortController();
  const original = Buffer.from(mp4);

  controller.abort();
  await assert.rejects(recordedMedia(mp4, 'voice', ffprobe, ffmpeg, controller.signal));
  assert.deepEqual(mp4, original);
});
