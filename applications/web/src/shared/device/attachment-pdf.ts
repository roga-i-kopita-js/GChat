import type { RenderTask } from 'pdfjs-dist';
import { AnnotationMode, getDocument, PDFDataRangeTransport, PDFWorker } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

import type { AttachmentReader } from './attachment-preview';

async function settle(task: Promise<unknown>): Promise<void> {
  try {
    await task;
  } catch {}
}

export interface PdfDocument {
  pages: number;
  render(page: number, zoom: number, signal: AbortSignal): Promise<void>;
  thumbnail(): Promise<Blob>;
  dispose(): void;
}

export async function readPdfRange(
  reader: AttachmentReader,
  size: number,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (start < 0 || end <= start || end > size || end - start > 262_144) {
    throw new Error('PDF_LIMIT');
  }

  const result = await reader.range(start, end - 1, signal);
  const { status: resultStatus, headers: resultHeaders, data: resultData } = result;

  signal.throwIfAborted();

  if (
    resultStatus !== 206 ||
    resultHeaders.get('Content-Range') !== `bytes ${start}-${end - 1}/${size}` ||
    resultData.size !== end - start
  ) {
    throw new Error('Invalid PDF range');
  }

  return new Uint8Array(await resultData.arrayBuffer());
}

export async function openPdf(
  host: HTMLElement,
  size: number,
  reader: AttachmentReader,
  signal: AbortSignal,
  thumbnail: boolean,
): Promise<PdfDocument> {
  signal.throwIfAborted();

  if (!Number.isSafeInteger(size) || size <= 0 || size > 100_000_000) {
    throw new Error('PDF_LIMIT');
  }

  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const nativeWorker = new Worker(workerUrl, { type: 'module' });
  const worker = PDFWorker.create({ port: nativeWorker });
  let failure: unknown;
  let rejectFailure!: (error: unknown) => void;
  const failed = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });

  // Every consumer races this promise; retain a handler during idle periods too.
  void settle(failed);
  let rendering: RenderTask | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const canvas = document.createElement('canvas');

  canvas.setAttribute('role', 'img');
  let task: ReturnType<typeof getDocument> | undefined;
  const dispose = (): void => {
    if (disposed) {
      return;
    }

    disposed = true;
    clearTimeout(timer);
    combined.removeEventListener('abort', aborted);
    controller.abort();
    rendering?.cancel();
    nativeWorker.terminate();

    if (task) {
      void settle(task.destroy());
    }

    void worker.destroy();
    canvas.remove();
    canvas.width = canvas.height = 0;
  };
  const stop = (cause: unknown): void => {
    failure = cause;
    rejectFailure(cause);
    dispose();
  };
  const aborted = (): void => stop(combined.reason);

  combined.addEventListener('abort', aborted, { once: true });
  const deadline = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => stop(new Error('PREVIEW_TIMEOUT')), 15_000);
  };
  const chunks = new Map<number, Promise<Uint8Array>>();
  let bytes = 0;
  let active = 0;
  const waiting: (() => void)[] = [];
  const read = (start: number, end: number): Promise<Uint8Array> => {
    const existing = chunks.get(start);

    if (existing) {
      return existing;
    }

    bytes += end - start;

    if (bytes > (thumbnail ? 16_777_216 : size)) {
      return Promise.reject(new Error('PDF_LIMIT'));
    }

    const promise = (async () => {
      while (active >= 2) {
        combined.throwIfAborted();
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
        });
      }

      combined.throwIfAborted();
      active++;

      try {
        return await readPdfRange(reader, size, start, end, combined);
      } finally {
        active--;
        waiting.shift()?.();
      }
    })();

    chunks.set(start, promise);

    return promise;
  };

  combined.addEventListener(
    'abort',
    () => {
      for (const wake of waiting.splice(0)) {
        wake();
      }

      chunks.clear();
    },
    { once: true },
  );

  class Ranges extends PDFDataRangeTransport {
    override requestDataRange(begin: number, end: number): void {
      void (async () => {
        try {
          for (let start = begin; start < end; start += 262_144) {
            const data = await read(start, Math.min(start + 262_144, end));
            const { slice: dataSlice } = data;

            combined.throwIfAborted();
            this.onDataRange(start, dataSlice.bind(data)());
          }
        } catch (cause) {
          stop(cause);
        }
      })();
    }

    override abort(): void {
      if (!disposed) {
        stop(new DOMException('Cancelled', 'AbortError'));
      }
    }
  }

  try {
    deadline();
    const initial = await Promise.race([read(0, Math.min(262_144, size)), failed]);
    const { slice: initialSlice } = initial;
    const base = new URL(import.meta.env.BASE_URL + 'pdf-assets/', location.origin).href;

    task = getDocument({
      range: new Ranges(size, initialSlice.bind(initial)(), true),
      worker,
      rangeChunkSize: 262_144,
      disableStream: true,
      disableAutoFetch: true,
      stopAtErrors: true,
      maxImageSize: 8_000_000,
      canvasMaxAreaInBytes: 32_000_000,
      cMapUrl: base + 'cmaps/',
      cMapPacked: true,
      standardFontDataUrl: base + 'standard_fonts/',
      wasmUrl: base + 'wasm/',
      iccUrl: base + 'iccs/',
      verbosity: 0,
    });
    const doc = await Promise.race([task.promise, failed]);
    const { numPages: docNumPages, getPage: docGetPage } = doc;

    clearTimeout(timer);

    if (docNumPages > 2000) {
      throw new Error('PDF_LIMIT');
    }

    host.append(canvas);

    return {
      pages: docNumPages,
      dispose,
      async render(page, zoom, renderSignal) {
        if (failure) {
          throw failure;
        }

        combined.throwIfAborted();
        renderSignal.throwIfAborted();

        if (!Number.isInteger(page) || page < 1 || page > docNumPages) {
          throw new Error('Invalid page');
        }

        deadline();
        const abortRender = (): void => {
          rendering?.cancel();
        };

        renderSignal.addEventListener('abort', abortRender, { once: true });

        try {
          const pdfPage = await Promise.race([docGetPage.bind(doc)(page), failed]);
          const {
            getViewport: pdfPageGetViewport,
            render: pdfPageRender,
            cleanup: pdfPageCleanup,
          } = pdfPage;

          renderSignal.throwIfAborted();
          const original = pdfPageGetViewport.bind(pdfPage)({ scale: 1 });
          const width = thumbnail ? 480 : Math.max(1, host.clientWidth);
          const fit = thumbnail
            ? Math.min(480 / original.width, 480 / original.height)
            : width / original.width;
          const requested = fit * zoom * (thumbnail ? 1 : Math.min(devicePixelRatio || 1, 2));
          const scale = Math.min(
            requested,
            Math.sqrt((thumbnail ? 230_400 : 8_000_000) / (original.width * original.height)),
          );
          const viewport = pdfPageGetViewport.bind(pdfPage)({ scale });

          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          canvas.style.width = `${viewport.width / (thumbnail ? 1 : Math.min(devicePixelRatio || 1, 2))}px`;
          canvas.style.height = 'auto';
          canvas.setAttribute('aria-label', `Страница ${page} из ${docNumPages}`);
          rendering = pdfPageRender.bind(pdfPage)({
            canvas,
            viewport,
            annotationMode: AnnotationMode.DISABLE,
          });
          await Promise.race([rendering.promise, failed]);
          pdfPageCleanup.bind(pdfPage)();
        } finally {
          clearTimeout(timer);
          renderSignal.removeEventListener('abort', abortRender);
          rendering = undefined;
        }
      },
      thumbnail: () =>
        new Promise((resolve, reject) =>
          canvas.toBlob(
            (blob) => (blob ? resolve(blob) : reject(new Error('Invalid canvas'))),
            'image/webp',
            0.82,
          ),
        ),
    };
  } catch (cause) {
    dispose();

    throw cause;
  }
}
