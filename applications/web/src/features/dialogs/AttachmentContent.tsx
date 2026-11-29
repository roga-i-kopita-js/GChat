import type { AttachmentDto } from '@gchat/backend-api';
import { Download, FileText, Play, X } from 'lucide-react';
import type { JSX, ReactNode } from 'react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { CallEvent, LifecycleEvent } from '../../shared/device/api';
import type { MediaView } from '../../shared/device/attachments';
import type { DialogMessage } from '../../shared/dialogs/model';
import { dialogError, type DialogRuntime } from '../../shared/dialogs/runtime';
import { Modal } from '../../shared/ui';
import { AttachmentViewer } from './AttachmentViewer';
import { RecordedMessage } from './RecordedMessage';

interface Asset {
  index: number;
  file: AttachmentDto;
  view: MediaView;
}
const staticRevision = (): number => 0;
const staticSubscription = (): (() => void) => () => {};
const sizes = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 });

function fileSize(bytes: number): string {
  if (bytes < 1000) {
    return bytes + ' Б';
  }

  if (bytes < 1_000_000) {
    return sizes.format(bytes / 1000) + ' КБ';
  }

  return sizes.format(bytes / 1_000_000) + ' МБ';
}
function timestamp(seconds: number): string {
  return (
    Math.floor(seconds / 60) +
    ':' +
    Math.floor(seconds % 60)
      .toString()
      .padStart(2, '0')
  );
}

export function AttachmentContent({
  message,
  runtime,
  content,
  canRead,
}: {
  message: DialogMessage;
  runtime: Pick<DialogRuntime, 'device' | 'signal' | 'download' | 'attachmentReader'>;
  content: (part: DialogMessage['content']) => ReactNode;
  canRead: boolean;
}): JSX.Element {
  const [active, setActive] = useState<number | null>(null);
  const [loading, setLoading] = useState<number | null>(null);
  const [error, setError] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const visibleHost = useRef<HTMLDivElement>(null);
  const [retry, setRetry] = useState(0);
  const download = useRef<AbortController | null>(null);
  const device = runtime.device;
  const service = device?.attachments;
  const updates = service?.media.updates;

  useSyncExternalStore(
    updates?.subscribe ?? staticSubscription,
    updates?.revision ?? staticRevision,
  );
  const assets = (message.attachments ?? []).map((file, index): Asset => ({
    file,
    index,
    view:
      canRead && service
        ? service.media.describe({
            dialog_id: message.dialog_id,
            message_id: message.message_id,
            attachment_id: file.id,
          })
        : { kind: 'file' },
  }));
  const selected = active === null ? undefined : assets[active];
  const ready =
    selected?.view.kind !== 'file' && selected?.view.state === 'ready' ? selected.view : undefined;
  const source = ready && 'source' in ready ? ready.source : undefined;
  const close = (): void => setActive(null);

  useEffect(() => {
    if (!canRead) {
      close();
      setError('');
    }

    return () => download.current?.abort();
  }, [canRead, runtime, message.message_id]);
  useEffect(() => {
    if (!device || active === null) {
      return;
    }

    const ctrl = new AbortController();
    const stop = (): void => {
      ctrl.abort();
      close();
    };
    const offCall = device.calls.on(CallEvent.StateChanged, (s) => {
      if (s.call && s.call.state !== 'ended') {
        stop();
      }
    });
    const offVisibility = device.lifecycle.on(LifecycleEvent.VisibilityChanged, (s) => {
      if (s.visibility === 'background') {
        stop();
      }
    });

    runtime.signal.addEventListener('abort', stop, { once: true });
    void (async () => {
      try {
        const [calls, life] = await Promise.all([
          device.calls.getState(),
          device.lifecycle.getState(),
        ]);

        if (ctrl.signal.aborted) {
          return;
        }

        if ((calls.call && calls.call.state !== 'ended') || life.visibility === 'background') {
          stop();

          return;
        }

        if (ready && ready.kind === 'audio' && host.current && service) {
          await service.media.mount(host.current, ready, ctrl.signal, close);
        }
      } catch (cause) {
        if (!ctrl.signal.aborted) {
          setError(dialogError(cause));
          close();
        }
      }
    })();

    return () => {
      ctrl.abort();
      offCall();
      offVisibility();
      runtime.signal.removeEventListener('abort', stop);
    };
  }, [device, service, runtime, active, source, canRead]);
  useEffect(() => {
    if (!canRead || !service?.media.watch || !visibleHost.current) {
      return;
    }

    let lease: AbortController | undefined;
    let visible = false;
    let foreground = true;
    const stop = (): void => {
      lease?.abort();
      lease = undefined;
    };
    const update = (): void => {
      if (!visible || !foreground || runtime.signal.aborted) {
        stop();

        return;
      }

      if (lease) {
        return;
      }

      lease = new AbortController();
      const signal = AbortSignal.any([lease.signal, runtime.signal]);

      for (const [index, file] of (message.attachments ?? []).entries()) {
        service.media.watch?.(
          { dialog_id: message.dialog_id, message_id: message.message_id, attachment_id: file.id },
          file,
          runtime.attachmentReader(message, index),
          signal,
        );
      }
    };
    const observer = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      update();
    });

    observer.observe(visibleHost.current);
    const off = device?.lifecycle.on(LifecycleEvent.VisibilityChanged, (state) => {
      foreground = state.visibility !== 'background';
      update();
    });

    runtime.signal.addEventListener('abort', stop, { once: true });

    return () => {
      observer.disconnect();
      off?.();
      stop();
      runtime.signal.removeEventListener('abort', stop);
    };
  }, [service, device, runtime, message.message_id, canRead, retry]);

  async function save(index: number): Promise<void> {
    if (download.current || !canRead) {
      return;
    }

    const ctrl = new AbortController();

    download.current = ctrl;
    setError('');
    setLoading(index);

    try {
      await runtime.download(message, index, ctrl.signal);
    } catch (cause) {
      if (!ctrl.signal.aborted) {
        setError(dialogError(cause));
      }
    } finally {
      download.current = null;
      setLoading(null);
    }
  }
  function saveButton(asset: Asset): JSX.Element {
    return (
      <button
        type="button"
        className="attachment-download"
        title={loading === asset.index ? 'Отменить скачивание' : 'Скачать оригинал'}
        disabled={!service || !canRead || (loading !== null && loading !== asset.index)}
        aria-label={
          (loading === asset.index ? 'Отменить скачивание ' : 'Скачать ') + asset.file.name
        }
        onClick={() =>
          loading === asset.index ? download.current?.abort() : void save(asset.index)
        }
      >
        {loading === asset.index ? <X aria-hidden="true" /> : <Download aria-hidden="true" />}
      </button>
    );
  }
  function item(asset: Asset, single = false): JSX.Element {
    const { file, view, index } = asset;
    const isReady = view.kind !== 'file' && view.state === 'ready';
    const picture = isReady && (view.kind === 'image' ? (view.poster ?? view.source) : view.poster);
    const tile = view.kind === 'image' || view.kind === 'video';
    const pdf = view.kind === 'pdf';
    const open = (): void => {
      setError('');
      setActive(index);
    };
    const label = (
      <span className="attachment-caption">
        <span className="attachment-name" title={file.name}>
          {file.name}
        </span>
        <small>
          {pdf && 'PDF · '}
          {fileSize(file.size)}
          {pdf && view.pages && ' · Страниц: ' + view.pages}
        </small>
      </span>
    );
    let state = '';

    if (view.state && view.state !== 'ready') {
      state = {
        processing: 'Превью пока не готово',
        failed: 'Не удалось обработать файл',
        unsupported: 'Формат не поддерживается',
      }[view.state];
    }

    if (view.kind === 'file' && view.error) {
      state = view.error;
    }

    let primary: ReactNode;

    if (tile) {
      primary = (
        <button
          type="button"
          className="attachment-picture"
          disabled={!isReady}
          aria-label={state ? state + '. ' + file.name : 'Просмотреть ' + file.name}
          onClick={open}
        >
          {picture && <img alt={file.name} loading="lazy" src={picture} />}
          {view.kind === 'video' && isReady && (
            <span className="attachment-play">
              <Play aria-hidden="true" />
            </span>
          )}
          {isReady && 'duration' in view && view.duration !== undefined && (
            <span className="attachment-duration">{timestamp(view.duration)}</span>
          )}
          {state && (
            <span className="attachment-placeholder">
              <FileText aria-hidden="true" />
              <span>{state}</span>
            </span>
          )}
        </button>
      );
    } else if (pdf) {
      primary = (
        <button
          type="button"
          className="attachment-document-open"
          aria-label={'Открыть ' + file.name}
          onClick={open}
        >
          <span className="attachment-document-cover">
            {picture ? (
              <img src={picture} alt="" loading="lazy" />
            ) : (
              <FileText aria-hidden="true" />
            )}
            <span>PDF</span>
          </span>
          {label}
        </button>
      );
    } else {
      primary = (
        <div className="attachment-file-copy">
          <span className="attachment-file-icon">
            <FileText aria-hidden="true" />
          </span>
          {label}
        </div>
      );
    }

    return (
      <div
        key={file.id}
        style={
          single &&
          isReady &&
          (view.kind === 'image' || view.kind === 'video') &&
          view.width &&
          view.height
            ? { aspectRatio: view.width / view.height }
            : undefined
        }
        className={
          'attachment-item ' +
          (tile ? 'attachment-tile' : 'attachment-row') +
          (single && tile ? ' attachment-single' : '')
        }
      >
        {primary}
        {!tile && isReady && view.kind !== 'pdf' && (
          <button
            type="button"
            className="attachment-play-audio"
            aria-label={'Открыть ' + file.name}
            onClick={open}
          >
            <Play aria-hidden="true" />
          </button>
        )}
        {!(isReady && view.kind === 'image') && saveButton(asset)}
        {!tile && state && (
          <small
            className="attachment-state"
            role={view.kind === 'file' && view.error ? 'alert' : 'status'}
          >
            {state}
          </small>
        )}
        {view.kind === 'file' && (view.state === 'failed' || view.error) && (
          <button
            type="button"
            className="attachment-retry"
            onClick={() => setRetry((value) => value + 1)}
          >
            Повторить
          </button>
        )}
      </div>
    );
  }
  const nodes: ReactNode[] = [];
  let album: Asset[] = [];

  function flush(): void {
    if (album.length) {
      nodes.push(
        <div
          className="attachment-album"
          data-count={album.length}
          key={'album-' + album[0].file.id}
        >
          {album.map((asset) => item(asset, album.length === 1))}
        </div>,
      );
    }

    album = [];
  }
  const gallery: number[] = [];

  for (const [i, part] of (message.parts ?? [message.content]).entries()) {
    const asset = part.kind === 'attachment' ? assets[part.index] : undefined;

    if (asset && part.kind === 'attachment' && part.presentation) {
      flush();

      if (asset.view.kind === 'video' && asset.view.state === 'ready') {
        gallery.push(asset.index);
      }

      nodes.push(
        <RecordedMessage
          key={asset.file.id}
          message={message}
          file={asset.file}
          index={asset.index}
          presentation={part.presentation}
          view={asset.view}
          runtime={runtime}
          canRead={canRead}
          save={() => void save(asset.index)}
          expand={() => setActive(asset.index)}
        />,
      );
      continue;
    }

    if (asset && (asset.view.kind === 'video' || asset.view.kind === 'image')) {
      album.push(asset);

      if (asset.view.state === 'ready') {
        gallery.push(asset.index);
      }

      continue;
    }

    flush();

    if (part.kind === 'unsupported') {
      nodes.push(<span key={'unsupported-' + i}>Часть сообщения недоступна</span>);
    } else if (part.kind === 'attachment') {
      nodes.push(asset ? item(asset) : <span key={i}>Вложение недоступно</span>);
    } else {
      nodes.push(
        <div className="attachment-text-part" key={'part-' + i}>
          {content(part)}
        </div>,
      );
    }
  }

  flush();
  const pos = active === null ? -1 : gallery.indexOf(active);

  let viewer: ReactNode = null;

  if (selected && ready && canRead) {
    if (ready.kind === 'image' || ready.kind === 'pdf' || ready.kind === 'video') {
      viewer = (
        <AttachmentViewer
          file={selected.file}
          view={ready}
          target={{
            dialog_id: message.dialog_id,
            message_id: message.message_id,
            attachment_id: selected.file.id,
          }}
          reader={runtime.attachmentReader(message, selected.index)}
          media={service!.media}
          signal={runtime.signal}
          close={close}
          position={pos + 1}
          total={gallery.length}
          previous={pos > 0 ? () => setActive(gallery[pos - 1]) : undefined}
          next={
            pos >= 0 && pos < gallery.length - 1 ? () => setActive(gallery[pos + 1]) : undefined
          }
          save={() =>
            loading === selected.index ? download.current?.abort() : void save(selected.index)
          }
          saveError={error}
          saving={loading === selected.index}
        />
      );
    } else if (ready.kind === 'audio') {
      viewer = (
        <div className="attachment-audio">
          <div ref={host} />
          <button type="button" onClick={close}>
            Закрыть плеер
          </button>
        </div>
      );
    } else {
      viewer = (
        <Modal title={selected.file.name} close={close}>
          <div ref={host} />
          {gallery.length > 1 && (
            <div className="attachment-picker">
              <button type="button" disabled={pos <= 0} onClick={() => setActive(gallery[pos - 1])}>
                Назад
              </button>
              <button
                type="button"
                disabled={pos >= gallery.length - 1}
                onClick={() => setActive(gallery[pos + 1])}
              >
                Далее
              </button>
            </div>
          )}
        </Modal>
      );
    }
  }

  return (
    <div className="attachment-content" ref={visibleHost}>
      {nodes}
      {error && <small role="alert">{error}</small>}
      {viewer}
    </div>
  );
}
