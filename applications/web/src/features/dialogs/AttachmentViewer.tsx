import type { AttachmentDto } from '@gchat/backend-api';
import { ArrowLeft, ArrowRight, Download, Minus, Plus, RotateCcw, X } from 'lucide-react';
import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  type AttachmentReader,
  type PreviewDocument,
  previewError,
} from '../../shared/device/attachment-preview';
import type { AttachmentMedia, AttachmentTarget, MediaView } from '../../shared/device/attachments';
import { Button } from '../../shared/ui';

function imageOffset(
  image: HTMLImageElement | null,
  zoom: number,
  value: { x: number; y: number },
): { x: number; y: number } {
  if (!image?.parentElement || !image.naturalWidth || !image.naturalHeight) {
    return { x: 0, y: 0 };
  }

  const { clientWidth: width, clientHeight: height } = image.parentElement;
  const fit = Math.min(width / image.naturalWidth, height / image.naturalHeight);
  const x = Math.max(0, (image.naturalWidth * fit * zoom - width) / 2);
  const y = Math.max(0, (image.naturalHeight * fit * zoom - height) / 2);

  return {
    x: Math.max(-x, Math.min(x, value.x)),
    y: Math.max(-y, Math.min(y, value.y)),
  };
}

export function AttachmentViewer({
  file,
  view,
  target,
  reader,
  media,
  signal,
  close,
  previous,
  next,
  save,
  saving,
  saveError,
  position,
  total,
}: {
  file: AttachmentDto;
  view: Extract<MediaView, { state: 'ready' }>;
  target: AttachmentTarget;
  reader: AttachmentReader;
  media: AttachmentMedia;
  signal: AbortSignal;
  close(): void;
  previous?: () => void;
  next?: () => void;
  save(): void;
  saving: boolean;
  saveError: string;
  position: number;
  total: number;
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [source, setSource] = useState('');
  const [zoom, setZoom] = useState(1);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(0);
  const [document, setDocument] = useState<PreviewDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const renderQueue = useRef<Promise<void>>(Promise.resolve());
  const pdf = view.kind === 'pdf';
  const video = view.kind === 'video';
  const fallbackSource = 'source' in view ? view.source : '';

  useEffect(() => {
    const focused = window.document.activeElement;

    dialog.current?.showModal();

    return () => {
      dialog.current?.close();

      if (focused instanceof HTMLElement && focused.isConnected) {
        focused.focus({ preventScroll: true });
      }
    };
  }, []);
  useEffect(() => {
    const ctrl = new AbortController();
    const combined = AbortSignal.any([signal, ctrl.signal]);

    setLoading(true);
    setError('');
    setZoom(1);
    setPage(1);
    setOffset({ x: 0, y: 0 });
    let doc: PreviewDocument | undefined;

    void (async () => {
      try {
        if (pdf) {
          if (!media.document || !host.current) {
            throw new Error('PDF unsupported');
          }

          doc = await media.document(host.current, file, reader, combined);
          combined.throwIfAborted();
          setPages(doc.pages);
          setDocument(doc);
        } else if (video && view.kind === 'video') {
          if (!host.current) {
            return;
          }

          await media.mount(host.current, view, combined, close, (message) => {
            if (!combined.aborted) {
              setError(message);
              setLoading(false);
            }
          });
          combined.throwIfAborted();
          setLoading(false);
        } else {
          const url = media.display
            ? await media.display(target, reader, combined)
            : fallbackSource;

          combined.throwIfAborted();
          setSource(url);
          setLoading(false);
        }
      } catch (cause) {
        if (!combined.aborted) {
          setError(previewError(cause));
          setLoading(false);
        }
      }
    })();

    return () => {
      ctrl.abort();
      doc?.dispose();
      setDocument(null);
      setSource('');
    };
  }, [file.id, pdf, video, media, signal, retry]);
  useEffect(() => {
    if (!document) {
      return;
    }

    const ctrl = new AbortController();

    setLoading(true);
    setError('');
    const previousRender = renderQueue.current;

    renderQueue.current = (async (): Promise<void> => {
      try {
        await previousRender;
      } catch {}

      if (ctrl.signal.aborted) {
        return;
      }

      try {
        await document.render(page, zoom, ctrl.signal);
      } catch (cause) {
        if (!ctrl.signal.aborted) {
          setError(previewError(cause));
        }
      } finally {
        if (!ctrl.signal.aborted) {
          setLoading(false);
        }
      }
    })();

    return () => ctrl.abort();
  }, [document, page, zoom]);
  useEffect(() => {
    const element = image.current;

    if (!element?.parentElement) {
      return;
    }

    const update = (): void => setOffset((value) => imageOffset(element, zoom, value));
    const observer = new ResizeObserver(update);

    observer.observe(element.parentElement);
    update();

    return () => observer.disconnect();
  }, [source, zoom]);
  const changeZoom = (value: number): void => {
    setZoom(Math.max(0.5, Math.min(4, value)));
    setOffset({ x: 0, y: 0 });
  };
  let before = previous;
  let after = next;

  if (pdf) {
    before = page > 1 ? () => setPage(page - 1) : undefined;
    after = page < pages ? () => setPage(page + 1) : undefined;
  }

  let status = '';

  if (loading) {
    status = 'Загружаем…';
  }

  if (saving) {
    status = 'Скачиваем…';
  }

  if (error || saveError) {
    status = error || saveError;
  }

  return createPortal(
    <dialog
      className={'attachment-viewer' + (pdf ? ' attachment-viewer-pdf' : '')}
      ref={dialog}
      aria-label={file.name}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        if (event.target instanceof HTMLInputElement) {
          return;
        }

        if (event.key === 'ArrowLeft' && before) {
          event.preventDefault();
          before();
        }

        if (event.key === 'ArrowRight' && after) {
          event.preventDefault();
          after();
        }
      }}
    >
      <header className="attachment-viewer-header">
        <div className="attachment-viewer-title">
          <strong title={file.name}>{pdf || video ? file.name : 'Фотография'}</strong>
          <span>{pdf ? 'PDF' : `${position} из ${total}`}</span>
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label={saving ? 'Отменить скачивание' : 'Скачать оригинал'}
          onClick={save}
        >
          <Download aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Закрыть" onClick={close}>
          <X aria-hidden="true" />
        </Button>
      </header>
      <div className="attachment-viewer-stage" aria-busy={loading}>
        {pdf && <div className="attachment-pdf-page" ref={host} />}
        {video && <div className="attachment-video-player" ref={host} />}
        {!pdf && !video && source && (
          <div
            className="attachment-image-surface"
            tabIndex={zoom > 1 ? 0 : -1}
            aria-label="Увеличенное изображение"
            onKeyDown={(event) => {
              if (
                zoom <= 1 ||
                !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)
              ) {
                return;
              }

              event.stopPropagation();
              event.preventDefault();
              setOffset((v) =>
                imageOffset(image.current, zoom, {
                  x:
                    v.x +
                    (Number(event.key === 'ArrowLeft') - Number(event.key === 'ArrowRight')) * 40,
                  y:
                    v.y +
                    (Number(event.key === 'ArrowUp') - Number(event.key === 'ArrowDown')) * 40,
                }),
              );
            }}
            onPointerDown={(event) => {
              if (zoom <= 1) {
                return;
              }

              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = {
                x: event.clientX,
                y: event.clientY,
                left: offset.x,
                top: offset.y,
              };
            }}
            onPointerMove={(event) => {
              const held = drag.current;

              if (held) {
                setOffset(
                  imageOffset(image.current, zoom, {
                    x: held.left + event.clientX - held.x,
                    y: held.top + event.clientY - held.y,
                  }),
                );
              }
            }}
            onPointerUp={() => {
              drag.current = null;
            }}
            onPointerCancel={() => {
              drag.current = null;
            }}
          >
            <img
              ref={image}
              src={source}
              alt={file.name}
              draggable={false}
              style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})` }}
              onLoad={() => setOffset((value) => imageOffset(image.current, zoom, value))}
              onError={() => setError('Не удалось открыть изображение')}
            />
          </div>
        )}
      </div>
      <div
        className="attachment-viewer-status"
        hidden={!status}
        role={error || saveError ? 'alert' : 'status'}
      >
        {status}
        {error && (
          <Button variant="ghost" onClick={() => setRetry((value) => value + 1)}>
            Повторить
          </Button>
        )}
      </div>
      <footer className="attachment-viewer-controls">
        <div className="attachment-page-controls">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Назад"
            disabled={!before}
            onClick={before}
          >
            <ArrowLeft aria-hidden="true" />
          </Button>
          {!pdf && (
            <span className="attachment-gallery-position">
              {position} / {total}
            </span>
          )}
          {pdf && (
            <label className="attachment-page-number">
              <input
                aria-label="Номер страницы"
                type="number"
                min={1}
                max={pages || 1}
                value={page}
                onChange={(event) => {
                  const value = Number(event.target.value);

                  if (Number.isInteger(value) && value >= 1 && value <= pages) {
                    setPage(value);
                  }
                }}
              />{' '}
              / {pages || '…'}
            </label>
          )}
          <Button variant="ghost" size="icon" aria-label="Далее" disabled={!after} onClick={after}>
            <ArrowRight aria-hidden="true" />
          </Button>
        </div>
        {!video && (
          <span className="attachment-zoom-controls">
            <Button
              variant="ghost"
              size="icon"
              aria-label="Уменьшить"
              disabled={zoom <= 0.5}
              onClick={() => changeZoom(zoom - 0.25)}
            >
              <Minus aria-hidden="true" />
            </Button>
            <span aria-live="polite">{Math.round(zoom * 100)}%</span>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Увеличить"
              disabled={zoom >= 4}
              onClick={() => changeZoom(zoom + 0.25)}
            >
              <Plus aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Сбросить масштаб"
              onClick={() => changeZoom(1)}
            >
              <RotateCcw aria-hidden="true" />
            </Button>
          </span>
        )}
      </footer>
    </dialog>,
    window.document.body,
  );
}
