import { ApiError } from '@gchat/backend-api';

import { prepareUpdate, updateChannel } from '../pwa-update';
import type { AttachmentReader } from './attachment-preview';

const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

export async function videoSource(
  size: number,
  reader: AttachmentReader,
  signal: AbortSignal,
  lost: () => void,
  report: (cause: unknown) => void,
  contentType: 'audio/mpeg' | 'video/mp4' = 'video/mp4',
): Promise<{ source: string; dispose(): void }> {
  signal.throwIfAborted();

  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) {
    throw new Error('MEDIA_WORKER_REQUIRED');
  }

  const worker = navigator.serviceWorker.controller;
  const registration = await navigator.serviceWorker.getRegistration();

  signal.throwIfAborted();

  if (!registration || worker.state !== 'activated') {
    throw new Error('MEDIA_WORKER_REQUIRED');
  }

  const { scope: registrationScope } = registration;

  if (new URL(registrationScope).origin !== location.origin) {
    throw new Error('MEDIA_WORKER_REQUIRED');
  }

  const id = crypto.randomUUID();
  const channel = new MessageChannel();
  const updates = new BroadcastChannel(updateChannel);
  const lifetime = new AbortController();
  const combined = AbortSignal.any([signal, lifetime.signal]);
  const requests = new Map<string, AbortController>();
  const cache = new Map<string, Uint8Array>();
  let disposed = false;
  let rejectReady!: (cause: unknown) => void;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const timer = setTimeout(() => rejectReady(new Error('MEDIA_WORKER_REQUIRED')), 5000);
  const dispose = (): void => {
    if (disposed) {
      return;
    }

    disposed = true;
    clearTimeout(timer);
    lifetime.abort();
    signal.removeEventListener('abort', aborted);
    navigator.serviceWorker.removeEventListener('controllerchange', changed);
    window.removeEventListener(prepareUpdate, changed);
    updates.close();
    channel.port1.postMessage({ type: 'GCHAT_MEDIA_CLOSE', id });
    channel.port1.close();

    for (const bytes of cache.values()) {
      bytes.fill(0);
    }

    cache.clear();

    for (const ctrl of requests.values()) {
      ctrl.abort();
    }

    requests.clear();
    rejectReady(new DOMException('Media closed', 'AbortError'));
  };
  const aborted = (): void => dispose();
  const changed = (): void => {
    dispose();
    lost();
  };

  signal.addEventListener('abort', aborted, { once: true });
  navigator.serviceWorker.addEventListener('controllerchange', changed);
  window.addEventListener(prepareUpdate, changed);
  updates.onmessage = (event) => {
    if (event.data === 'prepare') {
      changed();
    }
  };
  const read = async (
    offset: number,
    length: number,
    requestSignal: AbortSignal,
  ): Promise<Uint8Array> => {
    const key = `${offset}:${length}`;
    const cached = cache.get(key);

    if (cached) {
      cache.delete(key);
      cache.set(key, cached);

      return cached;
    }

    const task = (async (): Promise<Uint8Array> => {
      const result = await reader.range(
        offset,
        offset + length - 1,
        AbortSignal.any([combined, requestSignal, AbortSignal.timeout(15000)]),
      );
      const { status, headers, data } = result;

      combined.throwIfAborted();
      requestSignal.throwIfAborted();

      if (
        status !== 206 ||
        headers.get('Content-Range') !== `bytes ${offset}-${offset + length - 1}/${size}` ||
        data.size !== length
      ) {
        throw new Error('Invalid video range');
      }

      const bytes = new Uint8Array(await data.arrayBuffer());

      combined.throwIfAborted();
      requestSignal.throwIfAborted();
      cache.set(key, bytes);

      if (cache.size > 8) {
        const first = cache.keys().next().value;

        if (first) {
          cache.delete(first);
        }
      }

      return bytes;
    })();

    return task;
  };
  const serve = async (data: {
    requestId: string;
    offset: number;
    length: number;
  }): Promise<void> => {
    const ctrl = new AbortController();

    requests.set(data.requestId, ctrl);

    try {
      const bytes = await read(data.offset, data.length, ctrl.signal);
      const { slice } = bytes;

      if (combined.aborted || ctrl.signal.aborted) {
        return;
      }

      const buffer = slice.call(bytes).buffer;

      channel.port1.postMessage({ type: 'chunk', requestId: data.requestId, data: buffer }, [
        buffer,
      ]);
    } catch (cause) {
      if (!disposed && !ctrl.signal.aborted) {
        report(cause);
      }

      if (!disposed) {
        channel.port1.postMessage({
          type: 'error',
          requestId: data.requestId,
          status: cause instanceof ApiError ? cause.status : 503,
        });
      }
    } finally {
      requests.delete(data.requestId);
    }
  };

  channel.port1.onmessage = (event) => {
    const data = event.data;

    if (data?.type === 'ready') {
      clearTimeout(timer);
      resolveReady();

      return;
    }

    if (data?.type === 'cancel' && uuid(data.requestId)) {
      requests.get(data.requestId)?.abort();

      return;
    }

    if (data?.type === 'error' && !data.requestId) {
      rejectReady(new Error('MEDIA_WORKER_REQUIRED'));

      return;
    }

    if (data?.type !== 'read' || !uuid(data.requestId)) {
      return;
    }

    if (
      disposed ||
      requests.size >= 2 ||
      requests.has(data.requestId) ||
      !Number.isSafeInteger(data.offset) ||
      !Number.isSafeInteger(data.length) ||
      data.offset < 0 ||
      data.length < 1 ||
      data.length > 1048576 ||
      data.offset + data.length > size
    ) {
      channel.port1.postMessage({ type: 'error', requestId: data.requestId, status: 400 });

      return;
    }

    void serve(data);
  };
  channel.port1.onmessageerror = changed;
  channel.port1.start();

  try {
    signal.throwIfAborted();
    worker.postMessage({ type: 'GCHAT_MEDIA_OPEN', id, size, contentType }, [channel.port2]);
    await ready;
    signal.throwIfAborted();
    const source = new URL(`__gchat_media/${id}`, registrationScope.replace(/\/?$/, '/')).href;

    return { source, dispose };
  } catch (cause) {
    dispose();

    throw cause;
  }
}
