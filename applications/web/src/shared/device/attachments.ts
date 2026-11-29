import type { ApiResult, AttachmentDto, BackendApi, SendMessageDto } from '@gchat/backend-api';

import type { FilesService, StorageService } from './api';
import type { EventSource } from './api';
import { focusAttachment } from './attachment-focus';
import { localMediaControls } from './attachment-local';
import type { AttachmentReader, PreviewDocument } from './attachment-preview';
import { DeviceError, type FileRef, type Metadata } from './contract';
import { StorageArea } from './storage';

export interface AttachmentPlaybackState {
  status: 'loading' | 'paused' | 'playing' | 'buffering' | 'ended' | 'error';
  duration: number;
  position: number;
  rate: number;
  error: string | null;
}

export interface AttachmentPlayback extends EventSource<{ stateChanged: AttachmentPlaybackState }> {
  getState(): Promise<AttachmentPlaybackState>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(position: number): Promise<void>;
  setRate(rate: number): Promise<void>;
  release(): Promise<void>;
}

export interface LocalAttachment {
  ref: FileRef;
  name: string;
  size: number;
}

export interface AttachmentTarget {
  dialog_id: string;
  message_id: string;
  attachment_id: string;
}

export type MediaView =
  | { kind: 'file'; state?: 'processing' | 'failed' | 'unsupported'; error?: string }
  | { kind: 'pdf'; state: 'ready'; poster?: string; pages?: number }
  | { kind: 'image' | 'video' | 'audio'; state: 'processing' | 'failed' | 'unsupported' }
  | {
      kind: 'image' | 'video' | 'audio';
      state: 'ready';
      source: string;
      poster?: string;
      duration?: number;
      playable?: boolean;
      waveform?: number[];
      width?: number;
      height?: number;
    };

export interface AttachmentMedia {
  player?(
    host: HTMLElement,
    target: AttachmentTarget,
    reader: AttachmentReader,
    signal: AbortSignal,
    onReplaced: () => void,
  ): Promise<AttachmentPlayback>;
  watch?(
    target: AttachmentTarget,
    file: AttachmentDto,
    reader: AttachmentReader,
    signal: AbortSignal,
  ): void;
  display?(
    target: AttachmentTarget,
    reader: AttachmentReader,
    signal: AbortSignal,
  ): Promise<string>;
  document?(
    host: HTMLElement,
    file: AttachmentDto,
    reader: AttachmentReader,
    signal: AbortSignal,
  ): Promise<PreviewDocument>;
  readonly updates?: { subscribe(listener: () => void): () => void; revision(): number };
  describe(target: AttachmentTarget): MediaView;
  mount(
    host: HTMLElement,
    resource: Extract<MediaView, { state: 'ready'; source: string }>,
    signal: AbortSignal,
    replaced: () => void,
    failed?: (message: string) => void,
  ): Promise<void>;
}

export interface AttachmentService {
  createMessageId(): string;
  media: AttachmentMedia;
  preview(host: HTMLElement, file: Metadata, signal: AbortSignal): Promise<void>;
  withCopies<T>(bucket: string, task: () => Promise<T>): Promise<T>;
  retain(bucket: string, entry: Metadata, signal: AbortSignal): Promise<LocalAttachment>;
  collect(bucket: string, keep: ReadonlySet<string>): Promise<void>;
  purge(accountId: string): Promise<void>;
  send(
    api: BackendApi,
    dialogId: string,
    message: SendMessageDto,
    files: LocalAttachment[],
    signal: AbortSignal,
  ): ReturnType<BackendApi['dialogsSendMessage']>;
  download(
    read: (range?: string) => Promise<ApiResult<Blob>>,
    file: AttachmentDto,
    signal: AbortSignal,
  ): Promise<void>;
}

const chunk = 262144;

export class BrowserAttachments implements AttachmentService {
  private downloading = false;

  createMessageId(): string {
    return crypto.randomUUID();
  }

  constructor(
    private files: FilesService,
    private storage: StorageService,
    readonly media: AttachmentMedia,
  ) {}

  async preview(host: HTMLElement, file: Metadata, signal: AbortSignal): Promise<void> {
    if (
      file.size === null ||
      file.size > 100_000_000 ||
      !file.mimeType ||
      !/^(image|video|audio)\//.test(file.mimeType)
    ) {
      throw new DeviceError('UNSUPPORTED');
    }

    const pieces: BlobPart[] = [];

    for (let offset = 0; offset < file.size; offset += chunk) {
      const length = Math.min(chunk, file.size - offset);
      const { data } = await this.files.read(file.ref, { offset, length }, { signal });

      if (data.length !== length) {
        throw new DeviceError('IO_ERROR');
      }

      pieces.push(new Uint8Array(data));
    }

    signal.throwIfAborted();
    const url = URL.createObjectURL(new Blob(pieces, { type: file.mimeType }));
    let tag: 'img' | 'audio' | 'video' = 'video';

    if (file.mimeType.startsWith('image/')) {
      tag = 'img';
    } else if (file.mimeType.startsWith('audio/')) {
      tag = 'audio';
    }

    const element = document.createElement(tag);
    let removeControls = (): void => {};
    let unfocus = (): void => {};
    const ownPause = (): void => {
      if (element instanceof HTMLMediaElement) {
        element.pause();
      }
    };
    const played = (): void => {
      if (element instanceof HTMLMediaElement) {
        unfocus = focusAttachment(ownPause);
      }
    };
    const paused = (): void => unfocus();

    element.addEventListener('play', played);
    element.addEventListener('pause', paused);
    const release = (): void => {
      removeControls();
      unfocus();
      element.removeEventListener('play', played);
      element.removeEventListener('pause', paused);
      signal.removeEventListener('abort', release);

      if (element instanceof HTMLMediaElement) {
        element.pause();
      }

      element.removeAttribute('src');

      if (element instanceof HTMLMediaElement) {
        element.load();
      }

      element.remove();
      URL.revokeObjectURL(url);
    };

    signal.addEventListener('abort', release, { once: true });

    if (element instanceof HTMLMediaElement) {
      element.controls = false;

      if (element instanceof HTMLVideoElement) {
        element.playsInline = true;
      }

      element.preload = 'auto';
      element.setAttribute(
        'aria-label',
        file.mimeType.startsWith('audio/') ? 'Прослушивание записи' : 'Просмотр записанного видео',
      );
    } else {
      element.alt = 'Снятое фото';
    }

    host.append(element);

    if (element instanceof HTMLMediaElement) {
      removeControls = localMediaControls(element, host);
    }

    try {
      await new Promise<void>((resolve, reject): void => {
        const abort = (): void => reject(new DeviceError('CANCELLED'));
        const done = (error?: DeviceError): void => {
          signal.removeEventListener('abort', abort);
          element.onload = null;
          element.onloadedmetadata = null;
          element.onloadeddata = null;
          element.onerror = null;

          if (error) {
            reject(error);
          } else {
            resolve();
          }
        };

        signal.addEventListener('abort', abort, { once: true });
        element.onload = (): void => done();

        if (element instanceof HTMLVideoElement) {
          element.onloadeddata = (): void => done();
        } else {
          element.onloadedmetadata = (): void => done();
        }

        element.onerror = (): void => done(new DeviceError('UNSUPPORTED'));
        element.src = url;
      });
    } catch (cause) {
      release();

      throw cause;
    }
  }

  async withCopies<T>(bucket: string, task: () => Promise<T>): Promise<T> {
    return navigator.locks.request('gchat-attachments:' + bucket, task);
  }

  private async entries(dir: FileRef): Promise<Metadata[]> {
    const entries: Metadata[] = [];
    let cursor: string | null = null;

    do {
      const { entries: items, nextCursor } = await this.files.list(dir, { cursor, limit: 200 });

      entries.push(...items);
      cursor = nextCursor;
    } while (cursor);

    return entries;
  }

  private async bucket(name: string, create: boolean): Promise<FileRef | undefined> {
    const key = 'gchat.attachment-directory.' + name;
    let directoryName = localStorage.getItem(key);

    if (!directoryName) {
      if (!create) {
        return undefined;
      }

      directoryName = 'dialog-files-' + crypto.randomUUID();
      localStorage.setItem(key, directoryName);
    }

    const root = await this.storage.getRoot(StorageArea.Data);
    const entries = await this.entries(root);
    const existing = Array.from(entries).find(
      (entry) => entry.ref.name === directoryName && entry.ref.kind === 'directory',
    );

    if (existing || !create) {
      return existing?.ref;
    }

    const { ref } = await this.files.createDirectory(root, directoryName);

    return ref;
  }

  async retain(bucket: string, entry: Metadata, signal: AbortSignal): Promise<LocalAttachment> {
    const dir = await this.bucket(bucket, true);

    signal.throwIfAborted();
    const { size, ref } = await this.files.copy(
      entry.ref,
      { directory: dir!, name: crypto.randomUUID() },
      { signal },
    );

    if (size === null || size !== entry.size) {
      await this.files.remove(ref, { recursive: false });

      throw new DeviceError('CONFLICT');
    }

    return { ref, name: entry.ref.name, size };
  }

  async collect(bucket: string, keep: ReadonlySet<string>): Promise<void> {
    const dir = await this.bucket(bucket, false);

    if (!dir) {
      return;
    }

    for (const entry of await this.entries(dir)) {
      if (!keep.has(entry.ref.name)) {
        await this.files.remove(entry.ref, { recursive: false });
      }
    }

    if (!keep.size) {
      await this.files.remove(dir, { recursive: false });
      localStorage.removeItem('gchat.attachment-directory.' + bucket);
    }
  }

  async purge(accountId: string): Promise<void> {
    const prefix = 'gchat.attachment-directory.';

    for (const key of Object.keys(localStorage).filter((key) =>
      key.startsWith(prefix + 'gchat-dialog-' + accountId + '-'),
    )) {
      const name = key.slice(prefix.length);

      await this.withCopies(name, async () => {
        const dir = await this.bucket(name, false);

        if (dir) {
          await this.files.remove(dir, { recursive: true });
        }

        localStorage.removeItem(key);
      });
    }
  }

  async send(
    api: BackendApi,
    dialogId: string,
    message: SendMessageDto,
    files: LocalAttachment[],
    signal: AbortSignal,
  ): ReturnType<BackendApi['dialogsSendMessage']> {
    const uploads: File[] = [];

    for (const file of files) {
      const pieces: BlobPart[] = [];

      for (let offset = 0; offset < file.size;) {
        const length = Math.min(chunk, file.size - offset);
        const { data } = await this.files.read(file.ref, { offset, length }, { signal });

        if (data.length !== length) {
          throw new DeviceError('IO_ERROR');
        }

        pieces.push(new Uint8Array(data));
        offset += length;
      }

      uploads.push(new File(pieces, file.name));
    }

    signal.throwIfAborted();

    return api.dialogsSendMessage({
      path: { dialog_id: dialogId },
      multipart: { message, files: uploads },
      signal,
    });
  }

  async download(
    read: (range?: string) => Promise<ApiResult<Blob>>,
    file: AttachmentDto,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.downloading) {
      throw new DeviceError('BUSY');
    }

    this.downloading = true;
    let temp: FileRef | undefined;

    try {
      const root = await this.storage.getRoot(StorageArea.Temporary, { signal });

      const { ref } = await this.files.create(root, crypto.randomUUID(), { signal });

      temp = ref;
      const { write, commit, abort } = await this.files.beginWrite(
        temp,
        { mode: 'replace', expectedVersion: null },
        { signal },
      );

      try {
        let offset = 0;

        do {
          const end = Math.min(file.size, offset + 4 * 1024 * 1024);
          const { data, status, headers } = await read(
            file.size ? 'bytes=' + offset + '-' + (end - 1) : undefined,
          );

          if (
            file.size &&
            headers.get('Content-Range') !== 'bytes ' + offset + '-' + (end - 1) + '/' + file.size
          ) {
            throw new DeviceError('IO_ERROR');
          }

          if (
            data.size !== end - offset ||
            (file.size && status !== 206) ||
            (!file.size && status !== 200)
          ) {
            throw new DeviceError('IO_ERROR');
          }

          for (let i = 0; i < data.size; i += chunk) {
            const bytes = new Uint8Array(await data.slice(i, i + chunk).arrayBuffer());

            await write(offset + i, bytes, { signal });
          }

          offset = end;
        } while (offset < file.size);

        await commit({ signal });
      } catch (error) {
        try {
          await abort();
        } catch {
          /* Temporary file is removed below. */
        }

        throw error;
      }

      await this.files.export(temp, file.name, { signal });
    } finally {
      try {
        if (temp) {
          await this.files.remove(temp, { recursive: false });
        }
      } finally {
        this.downloading = false;
      }
    }
  }
}
