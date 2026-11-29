import type { ApiResult, AttachmentDto, AttachmentMediaDto } from '@gchat/backend-api';
import { ApiError } from '@gchat/backend-api';

import { BrowserAttachmentMedia } from './attachment-media';
import type { PdfDocument } from './attachment-pdf';
import { videoSource } from './attachment-video';
import type {
  AttachmentMedia,
  AttachmentPlayback,
  AttachmentTarget,
  MediaView,
} from './attachments';
import { DeviceError } from './contract';

export interface AttachmentReader {
  readonly scope: AbortSignal;
  metadata(signal: AbortSignal): Promise<AttachmentMediaDto>;
  image(variant: 'thumbnail' | 'display', signal: AbortSignal): Promise<ApiResult<Blob>>;
  range(start: number, end: number, signal: AbortSignal): Promise<ApiResult<Blob>>;
  playbackRange?(start: number, end: number, signal: AbortSignal): Promise<ApiResult<Blob>>;
}

export interface PreviewDocument extends PdfDocument {}

export function previewError(cause: unknown): string {
  if (cause instanceof Error && cause.message === 'MEDIA_WORKER_REQUIRED') {
    return 'Для просмотра видео обновите или перезагрузите PWA.';
  }

  if (cause instanceof Error && cause.message === 'VIDEO_CODEC_UNSUPPORTED') {
    return 'Формат видео не поддерживается. Скачайте оригинал.';
  }

  if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
    return 'Нет доступа к вложению';
  }

  if (cause instanceof Error && cause.name === 'PasswordException') {
    return 'PDF защищён паролем';
  }

  if (cause instanceof Error && cause.message === 'PDF_LIMIT') {
    return 'Документ превышает ограничения просмотра';
  }

  if (cause instanceof Error && cause.message === 'PREVIEW_TIMEOUT') {
    return 'Не удалось загрузить превью. Повторите попытку';
  }

  if (
    cause instanceof Error &&
    ['InvalidPDFException', 'UnknownErrorException'].includes(cause.name)
  ) {
    return 'Не удалось прочитать PDF';
  }

  return 'Не удалось загрузить превью. Проверьте соединение и повторите';
}

interface Entry {
  view: MediaView;
  controller: AbortController;
  refs: number;
  bytes: number;
  urls: string[];
  complete: boolean;
  scope: AbortSignal;
  forget: () => void;
}
const keyOf = (t: AttachmentTarget): string =>
  [t.dialog_id, t.message_id, t.attachment_id].join('/');
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);

    signal.addEventListener('abort', abort, { once: true });
  });

export class AttachmentPreviews implements AttachmentMedia {
  private entries = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private bytes = 0;
  private renderer = new BrowserAttachmentMedia();
  private videos = new WeakMap<
    Extract<MediaView, { state: 'ready'; source: string }>,
    {
      file: AttachmentDto;
      reader: AttachmentReader;
      playback?: { size: number; type: 'audio/mpeg' | 'video/mp4' };
    }
  >();
  private pdfTail: Promise<void> = Promise.resolve();
  private thumbnail?: AbortController;
  private viewers = 0;
  private requests = 0;
  readonly updates = {
    subscribe: (listener: () => void) => {
      this.listeners.add(listener);

      return () => {
        this.listeners.delete(listener);
      };
    },
    revision: () => this.revision,
  };

  private changed(): void {
    this.revision++;

    for (const listener of this.listeners) {
      listener();
    }
  }

  describe = (target: AttachmentTarget): MediaView =>
    this.entries.get(keyOf(target))?.view ?? { kind: 'file' };
  mount: AttachmentMedia['mount'] = async (host, resource, signal, replaced, failed) => {
    const context = this.videos.get(resource);

    if (!context) {
      await this.renderer.mount(host, resource, signal, replaced, failed);

      return;
    }

    if (resource.playable === false) {
      throw new Error('VIDEO_CODEC_UNSUPPORTED');
    }

    let size = context.file.size;
    let reader = context.reader;
    let type: 'audio/mpeg' | 'video/mp4' = 'video/mp4';

    if (context.playback) {
      if (!reader.playbackRange) {
        throw new DeviceError('IO_ERROR');
      }

      size = context.playback.size;
      type = context.playback.type;
      reader = { ...reader, range: reader.playbackRange.bind(reader) };
    }

    const proxy = await videoSource(
      size,
      reader,
      signal,
      replaced,
      (cause) =>
        host.dispatchEvent(
          new CustomEvent('gchat-attachment-error', { detail: previewError(cause) }),
        ),
      type,
    );
    const { source: proxySource, dispose: proxyDispose } = proxy;

    try {
      await this.renderer.mount(
        host,
        { ...resource, source: proxySource },
        signal,
        replaced,
        failed,
      );
    } catch (cause) {
      proxyDispose.bind(proxy)();

      throw cause;
    }
  };

  player: NonNullable<AttachmentMedia['player']> = async (
    host,
    _target,
    reader,
    signal,
    replaced,
  ): Promise<AttachmentPlayback> => {
    const meta = await reader.metadata(signal);
    const { state, kind, playback_size, playback_type, duration } = meta;

    if (
      state !== 'ready' ||
      (kind !== 'audio' && kind !== 'video') ||
      !playback_size ||
      !playback_type ||
      !reader.playbackRange
    ) {
      throw new Error('PREVIEW_TIMEOUT');
    }

    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    const remote = { ...reader, range: reader.playbackRange.bind(reader) };
    const { source, dispose } = await videoSource(
      playback_size,
      remote,
      combined,
      replaced,
      (cause) =>
        host.dispatchEvent(
          new CustomEvent('gchat-attachment-error', { detail: previewError(cause) }),
        ),
      playback_type,
    );

    try {
      const playback = await this.renderer.openPlayer(
        host,
        { state: 'ready', kind, source, duration },
        combined,
        replaced,
      );
      const { release } = playback;

      return {
        ...playback,
        release: async () => {
          controller.abort();
          dispose();
          await release.call(playback);
        },
      };
    } catch (cause) {
      controller.abort();
      dispose();

      throw cause;
    }
  };

  watch(
    target: AttachmentTarget,
    file: AttachmentDto,
    reader: AttachmentReader,
    signal: AbortSignal,
  ): void {
    signal.throwIfAborted();
    reader.scope.throwIfAborted();
    const key = keyOf(target);
    let entry = this.entries.get(key);

    if (entry && entry.scope !== reader.scope) {
      this.remove(key, entry);
      entry = undefined;
    }

    if (!entry) {
      const forget = (): void => {
        const current = this.entries.get(key);

        if (current?.scope === reader.scope) {
          this.remove(key, current);
          this.changed();
        }
      };

      entry = {
        view: { kind: 'file', state: 'processing' },
        controller: new AbortController(),
        refs: 0,
        bytes: 0,
        urls: [],
        complete: false,
        scope: reader.scope,
        forget,
      };
      this.entries.set(key, entry);
      reader.scope.addEventListener('abort', forget, { once: true });
      void this.load(entry, file, reader);
    }

    this.entries.delete(key);
    this.entries.set(key, entry);
    entry.refs++;
    const retained = entry;

    signal.addEventListener(
      'abort',
      () => {
        if (--retained.refs === 0) {
          if (!retained.complete || !retained.urls.length) {
            this.remove(key, retained);
          } else if (this.entries.get(key) === retained) {
            this.entries.delete(key);
            this.entries.set(key, retained);
          }

          this.changed();
        }
      },
      { once: true },
    );
    this.changed();
  }

  private remove(key: string, entry: Entry): void {
    entry.controller.abort();
    entry.scope.removeEventListener('abort', entry.forget);

    for (const url of entry.urls.splice(0)) {
      URL.revokeObjectURL(url);
    }

    this.bytes -= entry.bytes;
    entry.bytes = 0;

    if (this.entries.get(key) === entry) {
      this.entries.delete(key);
    }
  }

  private reserve(entry: Entry, bytes: number): boolean {
    entry.controller.signal.throwIfAborted();

    while (
      this.bytes + bytes > 16_777_216 ||
      [...this.entries.values()].filter((item) => item.bytes > 0).length >= 32
    ) {
      const oldest = [...this.entries].find(([, item]) => item.refs === 0 && item.bytes > 0);

      if (!oldest) {
        return false;
      }

      this.remove(...oldest);
    }

    entry.bytes = bytes;
    this.bytes += bytes;

    return true;
  }

  private async limited<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
    while (this.requests >= 2) {
      await sleep(50, signal);
    }

    signal.throwIfAborted();
    this.requests++;

    try {
      return await task();
    } finally {
      this.requests--;
    }
  }

  private async load(entry: Entry, file: AttachmentDto, reader: AttachmentReader): Promise<void> {
    const signal = entry.controller.signal;

    try {
      const deadline = Date.now() + 60_000;
      let meta = await this.limited(
        () => reader.metadata(AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
        signal,
      );

      while (meta.state === 'processing' && Date.now() < deadline) {
        await sleep(2000, signal);
        meta = await this.limited(
          () => reader.metadata(AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
          signal,
        );
      }

      signal.throwIfAborted();

      if (meta.state === 'processing') {
        throw new Error('PREVIEW_TIMEOUT');
      }

      if ((meta.kind === 'image' || meta.kind === 'video') && meta.state === 'ready') {
        if (!meta.thumbnail_size || meta.thumbnail_size > 4_194_304) {
          throw new DeviceError('IO_ERROR');
        }

        while (!this.reserve(entry, meta.thumbnail_size)) {
          await sleep(100, signal);
        }

        const result = await this.limited(
          () => reader.image('thumbnail', AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
          signal,
        );
        const { data: resultData } = result;

        if (resultData.size !== meta.thumbnail_size || resultData.type !== 'image/webp') {
          throw new DeviceError('IO_ERROR');
        }

        signal.throwIfAborted();
        const source = URL.createObjectURL(resultData);

        entry.urls.push(source);
        entry.view = {
          kind: meta.kind,
          state: 'ready',
          source: meta.kind === 'video' ? '' : source,
          poster: meta.kind === 'video' ? source : undefined,
          duration: meta.duration,
          playable: meta.playable,
          width: meta.width,
          height: meta.height,
        };

        if (meta.kind === 'video' && entry.view.state === 'ready' && 'source' in entry.view) {
          this.videos.set(entry.view, {
            file,
            reader,
            ...(meta.playback_size && meta.playback_type
              ? { playback: { size: meta.playback_size, type: meta.playback_type } }
              : {}),
          });
        }
      } else if (meta.kind === 'audio' && meta.state === 'ready') {
        if (
          !meta.duration ||
          !meta.playback_size ||
          !meta.playback_type ||
          !meta.waveform ||
          meta.waveform.length !== 64
        ) {
          throw new DeviceError('IO_ERROR');
        }

        entry.view = {
          kind: 'audio',
          state: 'ready',
          source: '',
          duration: meta.duration,
          playable: true,
          waveform: meta.waveform,
        };
      } else if (meta.kind === 'pdf' && meta.state === 'ready') {
        entry.view = { kind: 'pdf', state: 'ready' };
        this.changed();

        // A thumbnail failure must leave the explicit document viewer available.
        try {
          const ctrl = new AbortController();
          const combined = AbortSignal.any([signal, ctrl.signal]);
          const release = await this.pdfLease(combined, false);

          this.thumbnail = ctrl;

          try {
            const { openPdf } = await import('./attachment-pdf');
            const host = document.createElement('div');
            const doc = await openPdf(host, file.size, reader, combined, true);
            const {
              render: docRender,
              thumbnail: docThumbnail,
              pages: docPages,
              dispose: docDispose,
            } = doc;

            try {
              await docRender.bind(doc)(1, 1, combined);
              const blob = await docThumbnail.bind(doc)();
              const { size: blobSize } = blob;

              signal.throwIfAborted();

              if (this.reserve(entry, blobSize)) {
                const source = URL.createObjectURL(blob);

                entry.urls.push(source);
                entry.view = { kind: 'pdf', state: 'ready', poster: source, pages: docPages };
              }
            } finally {
              docDispose.bind(doc)();
            }
          } finally {
            this.thumbnail = undefined;
            release();
          }
        } catch (cause) {
          if (signal.aborted) {
            throw cause;
          }
        }
      } else {
        entry.view = meta.state === 'failed' ? { kind: 'file', state: 'failed' } : { kind: 'file' };
      }

      entry.complete = true;
      this.changed();
    } catch (cause) {
      if (!entry.urls.length && entry.bytes) {
        this.bytes -= entry.bytes;
        entry.bytes = 0;
      }

      if (!signal.aborted) {
        entry.view = { kind: 'file', state: 'failed', error: previewError(cause) };
        this.changed();
      }
    }
  }

  async display(
    target: AttachmentTarget,
    reader: AttachmentReader,
    signal: AbortSignal,
  ): Promise<string> {
    const result = await this.limited(
      () => reader.image('display', AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
      signal,
    );
    const { data: resultData1 } = result;

    signal.throwIfAborted();

    if (resultData1.size > 4_194_304 || resultData1.type !== 'image/webp') {
      throw new DeviceError('IO_ERROR');
    }

    const source = URL.createObjectURL(resultData1);
    const release = (): void => URL.revokeObjectURL(source);

    signal.addEventListener('abort', release, { once: true });

    return source;
  }

  private async pdfLease(signal: AbortSignal, viewer: boolean): Promise<() => void> {
    if (viewer) {
      this.viewers++;
      this.thumbnail?.abort();
    }

    const previous = this.pdfTail;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    this.pdfTail = (async (): Promise<void> => {
      await previous;
      await held;
    })();
    await previous;

    if (signal.aborted || (!viewer && this.viewers > 0)) {
      if (viewer) {
        this.viewers--;
      }

      release();
      signal.throwIfAborted();

      throw new DeviceError('CANCELLED');
    }

    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;

      if (viewer) {
        this.viewers--;
      }

      release();
    };
  }

  async document(
    host: HTMLElement,
    file: AttachmentDto,
    reader: AttachmentReader,
    signal: AbortSignal,
  ): Promise<PreviewDocument> {
    const release = await this.pdfLease(signal, true);

    try {
      const { openPdf } = await import('./attachment-pdf');

      signal.throwIfAborted();
      const doc = await openPdf(host, file.size, reader, signal, false);

      signal.throwIfAborted();
      const { dispose: docDispose1 } = doc;
      const dispose = docDispose1;
      let disposed = false;
      const close = (): void => {
        if (disposed) {
          return;
        }

        disposed = true;
        dispose();
        release();
      };

      signal.addEventListener('abort', close, { once: true });

      return {
        ...doc,
        dispose: () => {
          signal.removeEventListener('abort', close);
          close();
        },
      };
    } catch (cause) {
      release();

      throw cause;
    }
  }
}
