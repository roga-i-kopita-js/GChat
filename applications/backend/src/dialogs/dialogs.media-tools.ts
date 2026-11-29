import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';

import rangeParser from 'range-parser';

export class MediaDecodeError extends Error {}

export class MediaToolsUnavailable extends Error {}

export type MediaRun = (
  command: string,
  args: string[],
  timeout: number,
  maxBuffer: number,
) => Promise<Buffer>;

export async function withMediaSource<T>(
  body: Buffer,
  signal: AbortSignal,
  task: (url: string, run: MediaRun) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const path = '/' + randomUUID();
  let active = 0;
  const server = createServer((request, response) => {
    if (request.url !== path || !['GET', 'HEAD'].includes(request.method ?? '')) {
      response.writeHead(404).end();

      return;
    }

    if (active >= 2) {
      response.writeHead(503).end();

      return;
    }

    active++;
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        active--;
      }
    };

    response.once('close', release);
    response.once('finish', release);
    let start = 0;
    let end = body.length - 1;
    const range = request.headers.range;

    if (range) {
      const ranges = rangeParser(body.length, range);

      if (typeof ranges === 'number' || ranges.type !== 'bytes' || ranges.length !== 1) {
        response.writeHead(416, { 'Content-Range': 'bytes */' + body.length }).end();

        return;
      }

      start = Math.max(0, ranges[0].start);
      end = ranges[0].end;
    }

    const headers: Record<string, string | number> = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };

    if (range) {
      headers['Content-Range'] = `bytes ${start}-${end}/${body.length}`;
    }

    response.writeHead(range ? 206 : 200, headers);

    if (request.method === 'HEAD') {
      response.end();

      return;
    }

    const chunks = function* (): Generator<Buffer> {
      for (let offset = start; offset <= end; offset += 65536) {
        yield body.subarray(offset, Math.min(end + 1, offset + 65536));
      }
    };
    const stream = Readable.from(chunks(), { objectMode: false, highWaterMark: 65536 });

    response.once('close', () => stream.destroy());
    stream.pipe(response);
  });
  const run = (
    command: string,
    args: string[],
    timeout: number,
    maxBuffer: number,
  ): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      execFile(
        command,
        args,
        {
          encoding: 'buffer',
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
          timeout,
          maxBuffer,
          killSignal: 'SIGKILL',
          signal,
        },
        (error, output) => {
          if (error) {
            reject(
              error.code === 'ENOENT'
                ? new MediaToolsUnavailable('Video tools unavailable')
                : new MediaDecodeError('Video processing failed'),
            );
          } else {
            resolve(output);
          }
        },
      );
    });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    signal.throwIfAborted();
    const address = server.address();

    if (!address || typeof address === 'string') {
      throw new MediaDecodeError('Invalid video source');
    }

    const url = `http://127.0.0.1:${address.port}${path}`;

    return await task(url, run);
  } finally {
    server.closeAllConnections();

    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}
