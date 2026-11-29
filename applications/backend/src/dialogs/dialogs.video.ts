import sharp from 'sharp';

import {
  MediaDecodeError as VideoDecodeError,
  MediaToolsUnavailable as VideoToolsUnavailable,
  withMediaSource,
} from './dialogs.media-tools.js';

export {
  MediaDecodeError as VideoDecodeError,
  MediaToolsUnavailable as VideoToolsUnavailable,
} from './dialogs.media-tools.js';

export interface VideoPoster {
  width: number;
  height: number;
  duration: number;
  playable: boolean;
  thumbnail: Buffer;
}

export function videoCandidate(body: Buffer): boolean {
  return (
    body.toString('ascii', 4, 8) === 'ftyp' &&
    /isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV/.test(body.toString('ascii', 8, 64))
  );
}

export async function videoPoster(
  body: Buffer,
  ffprobe: string,
  ffmpeg: string,
  signal: AbortSignal,
): Promise<VideoPoster> {
  return withMediaSource(body, signal, async (url, run) => {
    try {
      const input = [
        '-protocol_whitelist',
        'http,tcp',
        '-f',
        'mov',
        '-enable_drefs',
        '0',
        '-use_absolute_path',
        '0',
        '-probesize',
        '8388608',
        '-analyzeduration',
        '5000000',
      ];
      const metadata = await run(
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
          'stream=codec_type,codec_name,width,height,pix_fmt,duration:format=duration',
          '-of',
          'json',
          url,
        ],
        10_000,
        65_536,
      );
      const { toString: metadataToString } = metadata;
      const value: unknown = JSON.parse(metadataToString.bind(metadata)('utf8'));

      if (
        !value ||
        typeof value !== 'object' ||
        !('streams' in value) ||
        !Array.isArray(value.streams) ||
        !('format' in value) ||
        !value.format ||
        typeof value.format !== 'object' ||
        !('duration' in value.format)
      ) {
        throw new VideoDecodeError('Invalid video metadata');
      }

      const videos = value.streams.filter((s) => s.codec_type === 'video');
      const audio = value.streams.filter((s) => s.codec_type === 'audio');
      const video = videos[0];
      const duration = Number(value.format.duration);

      if (
        videos.length !== 1 ||
        !video ||
        !Number.isInteger(video.width) ||
        !Number.isInteger(video.height) ||
        video.width < 1 ||
        video.height < 1 ||
        video.width > 4096 ||
        video.height > 4096 ||
        video.width * video.height > 8_847_360 ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        duration > 86400
      ) {
        throw new VideoDecodeError('Video exceeds processing limits');
      }

      const playable =
        video.codec_name === 'h264' &&
        ['yuv420p', 'yuvj420p'].includes(video.pix_fmt) &&
        audio.length <= 1 &&
        audio.every((s) => s.codec_name === 'aac');
      const frame = await run(
        ffmpeg,
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-max_alloc',
          '67108864',
          ...input,
          '-threads',
          '1',
          '-ss',
          String(Math.min(1, duration / 2)),
          '-i',
          url,
          '-map',
          '0:v:0',
          '-frames:v',
          '1',
          '-an',
          '-sn',
          '-dn',
          '-vf',
          "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease",
          '-threads',
          '1',
          '-c:v',
          'png',
          '-f',
          'image2pipe',
          'pipe:1',
        ],
        20_000,
        4_194_304,
      );
      const { fill: frameFill } = frame;

      try {
        const result = await sharp(frame, { limitInputPixels: 480 * 480 })
          .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer({ resolveWithObject: true });
        const { info: resultInfo, data: resultData } = result;

        return {
          width: resultInfo.width,
          height: resultInfo.height,
          duration,
          playable,
          thumbnail: resultData,
        };
      } finally {
        frameFill.bind(frame)(0);
      }
    } catch (cause) {
      if (
        cause instanceof VideoToolsUnavailable ||
        cause instanceof VideoDecodeError ||
        signal.aborted
      ) {
        throw cause;
      }

      throw new VideoDecodeError('Video processing failed');
    }
  });
}
