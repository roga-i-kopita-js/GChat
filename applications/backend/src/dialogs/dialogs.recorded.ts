import {
  MediaDecodeError,
  type MediaRun,
  MediaToolsUnavailable,
  withMediaSource,
} from './dialogs.media-tools.js';
import type { RecordingPresentation } from './dialogs.parts.js';
import { videoPoster } from './dialogs.video.js';

interface Track {
  type: string;
  codec: string;
  width: number;
  height: number;
}
interface Probe {
  duration: number;
  tracks: Track[];
}

export interface RecordedMedia {
  kind: 'audio' | 'video';
  duration: number;
  playback: Buffer;
  type: 'audio/mpeg' | 'video/mp4';
  waveform?: number[];
  width?: number;
  height?: number;
  thumbnail?: Buffer;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

async function probe(url: string, run: MediaRun, ffprobe: string, input: string[]): Promise<Probe> {
  const bytes = await run(
    ffprobe,
    [
      '-v',
      'error',
      '-max_alloc',
      '67108864',
      '-threads',
      '1',
      ...input,
      '-show_entries',
      'stream=codec_type,codec_name,width,height:format=duration',
      '-of',
      'json',
      url,
    ],
    10000,
    65536,
  );
  const { toString, fill } = bytes;

  try {
    const value: unknown = JSON.parse(toString.call(bytes, 'utf8'));

    if (!object(value) || !Array.isArray(value.streams) || value.streams.length > 2) {
      throw new MediaDecodeError('Invalid recorded tracks');
    }

    return {
      duration: object(value.format) ? Number(value.format.duration) : NaN,
      tracks: value.streams.map((track: unknown): Track => {
        if (
          !object(track) ||
          typeof track.codec_type !== 'string' ||
          typeof track.codec_name !== 'string'
        ) {
          throw new MediaDecodeError('Invalid recorded track');
        }

        return {
          type: track.codec_type,
          codec: track.codec_name,
          width: Number(track.width),
          height: Number(track.height),
        };
      }),
    };
  } finally {
    fill.bind(bytes)(0);
  }
}

function inputFor(body: Buffer): string[] {
  let format: string;

  if (body.toString('ascii', 4, 8) === 'ftyp') {
    format = 'mov';
  } else if (body.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    format = 'matroska';
  } else if (
    body.toString('ascii', 0, 3) === 'ID3' ||
    (body[0] === 0xff && (body[1] & 0xe0) === 0xe0)
  ) {
    format = 'mp3';
  } else {
    throw new MediaDecodeError('Unsupported recorded container');
  }

  return [
    '-protocol_whitelist',
    'http,tcp',
    '-f',
    format,
    ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    '-probesize',
    '8388608',
    '-analyzeduration',
    '5000000',
  ];
}

export async function recordedMedia(
  body: Buffer,
  presentation: RecordingPresentation,
  ffprobe: string,
  ffmpeg: string,
  signal: AbortSignal,
): Promise<RecordedMedia> {
  const voice = presentation === 'voice';
  const limit = voice ? 600 : 60;
  let playback: Buffer | undefined;
  let sourceDuration = NaN;

  try {
    if (!body.length || body.length > (voice ? 16777216 : 33554432)) {
      throw new MediaDecodeError('Recorded source exceeds size limit');
    }

    playback = await withMediaSource(body, signal, async (url, run) => {
      const input = inputFor(body);
      const { duration, tracks } = await probe(url, run, ffprobe, input);

      sourceDuration = duration;
      const audio = tracks.filter((track) => track.type === 'audio');
      const video = tracks.filter((track) => track.type === 'video');

      if (
        audio.length !== 1 ||
        !['aac', 'opus', 'mp3'].includes(audio[0].codec) ||
        (Number.isFinite(duration) && (duration > limit + 0.25 || duration < (voice ? 0.5 : 1)))
      ) {
        throw new MediaDecodeError('Invalid recorded audio or duration');
      }

      if (voice ? tracks.length !== 1 : tracks.length !== 2 || video.length !== 1) {
        throw new MediaDecodeError('Invalid recorded track count');
      }

      if (
        !voice &&
        (!['h264', 'vp8', 'vp9'].includes(video[0].codec) ||
          !Number.isInteger(video[0].width) ||
          !Number.isInteger(video[0].height) ||
          video[0].width < 2 ||
          video[0].height < 2 ||
          video[0].width > 4096 ||
          video[0].height > 4096 ||
          video[0].width * video[0].height > 8847360)
      ) {
        throw new MediaDecodeError('Invalid recorded video');
      }

      const common = [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-max_alloc',
        '67108864',
        '-threads',
        '1',
        '-filter_threads',
        '1',
        ...input,
        '-i',
        url,
        '-t',
        String(limit + 1),
        '-map_metadata',
        '-1',
        '-sn',
        '-dn',
        '-threads',
        '1',
      ];
      const output = voice
        ? [
            '-map',
            '0:a:0',
            '-vn',
            '-ac',
            '1',
            '-ar',
            '48000',
            '-c:a',
            'libmp3lame',
            '-b:a',
            '64k',
            '-write_xing',
            '0',
            '-id3v2_version',
            '0',
            '-f',
            'mp3',
            'pipe:1',
          ]
        : [
            '-map',
            '0:v:0',
            '-map',
            '0:a:0',
            '-vf',
            "crop=w='min(iw,ih)':h='min(iw,ih)',scale=w='trunc(min(480,iw)/2)*2':h='trunc(min(480,ih)/2)*2',setsar=1,fps=30",
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '23',
            '-pix_fmt',
            'yuv420p',
            '-g',
            '30',
            '-keyint_min',
            '30',
            '-sc_threshold',
            '0',
            '-c:a',
            'aac',
            '-b:a',
            '64k',
            '-ac',
            '1',
            '-ar',
            '48000',
            '-movflags',
            '+frag_keyframe+empty_moov+default_base_moof',
            '-frag_duration',
            '1000000',
            '-f',
            'mp4',
            'pipe:1',
          ];

      return run(ffmpeg, [...common, ...output], voice ? 45000 : 60000, voice ? 8388608 : 16777216);
    });

    signal.throwIfAborted();
    const normalized = playback;

    if (voice) {
      return await withMediaSource(normalized, signal, async (url, run) => {
        const pcm = await run(
          ffmpeg,
          [
            '-nostdin',
            '-v',
            'error',
            '-max_alloc',
            '67108864',
            '-threads',
            '1',
            '-filter_threads',
            '1',
            '-protocol_whitelist',
            'http,tcp',
            '-f',
            'mp3',
            '-i',
            url,
            '-map',
            '0:a:0',
            '-ac',
            '1',
            '-ar',
            '8000',
            '-f',
            's16le',
            'pipe:1',
          ],
          20000,
          16777216,
        );
        const { length, readInt16LE, fill } = pcm;

        try {
          const duration = length / 16000;

          if (
            duration < 0.5 ||
            duration > limit + 0.25 ||
            (Number.isFinite(sourceDuration) && Math.abs(duration - sourceDuration) > 0.25) ||
            length % 2
          ) {
            throw new MediaDecodeError('Invalid normalized duration');
          }

          const samples = length / 2;
          const waveform = Array.from({ length: 64 }, (_, bin) => {
            const start = Math.floor((samples * bin) / 64);
            const end = Math.floor((samples * (bin + 1)) / 64);
            let peak = 0;

            for (let index = start; index < end; index++) {
              peak = Math.max(peak, Math.abs(readInt16LE.call(pcm, index * 2)));
            }

            return Math.min(255, Math.round((peak / 32768) * 255));
          });

          return {
            kind: 'audio',
            duration: Math.min(limit, duration),
            playback: normalized,
            type: 'audio/mpeg',
            waveform,
          };
        } finally {
          fill.bind(pcm)(0);
        }
      });
    }

    const { width, height, duration, thumbnail } = await videoPoster(
      normalized,
      ffprobe,
      ffmpeg,
      signal,
    );

    if (
      width !== height ||
      duration < 1 ||
      duration > limit + 0.25 ||
      (Number.isFinite(sourceDuration) && Math.abs(duration - sourceDuration) > 0.25)
    ) {
      thumbnail.fill(0);

      throw new MediaDecodeError('Invalid normalized video');
    }

    return {
      kind: 'video',
      duration: Math.min(limit, duration),
      playback: normalized,
      type: 'video/mp4',
      width,
      height,
      thumbnail,
    };
  } catch (cause) {
    playback?.fill(0);

    if (
      cause instanceof MediaDecodeError ||
      cause instanceof MediaToolsUnavailable ||
      signal.aborted
    ) {
      throw cause;
    }

    throw new MediaDecodeError('Recorded media processing failed');
  }
}
