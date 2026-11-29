import type { AttachmentDto } from '@gchat/backend-api';
import { Download, LoaderCircle, Maximize2, Pause, Play } from 'lucide-react';
import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';

import { CallEvent, LifecycleEvent } from '../../shared/device/api';
import { previewError } from '../../shared/device/attachment-preview';
import type {
  AttachmentPlayback,
  AttachmentPlaybackState,
  MediaView,
} from '../../shared/device/attachments';
import type { DialogMessage } from '../../shared/dialogs/model';
import type { DialogRuntime } from '../../shared/dialogs/runtime';
import { Button } from '../../shared/ui';

const time = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60)
    .toString()
    .padStart(2, '0')}`;

export function RecordedMessage({
  message,
  file,
  index,
  presentation,
  view,
  runtime,
  canRead,
  save,
  expand,
}: {
  message: DialogMessage;
  file: AttachmentDto;
  index: number;
  presentation: 'voice' | 'video_note';
  view: MediaView;
  runtime: Pick<DialogRuntime, 'device' | 'signal' | 'attachmentReader'>;
  canRead: boolean;
  save(): void;
  expand(): void;
}): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const player = useRef<AttachmentPlayback | null>(null);
  const [opened, setOpened] = useState(false);
  const [state, setState] = useState<AttachmentPlaybackState>({
    status: 'paused',
    position: 0,
    duration: 0,
    rate: 1,
    error: null,
  });
  const [error, setError] = useState('');
  const [rate, setRate] = useState(1);
  const voice = presentation === 'voice';
  const ready = view.kind !== 'file' && view.state === 'ready';
  const duration = ready && 'duration' in view ? (view.duration ?? 0) : 0;
  const waveform = ready && 'waveform' in view ? view.waveform : undefined;
  const poster = ready && 'poster' in view ? view.poster : undefined;
  const service = runtime.device?.attachments?.media;
  const playing = state.status === 'playing' || state.status === 'buffering';
  const close = (): void => {
    setOpened(false);
    player.current = null;
    setState((value) => ({ ...value, status: 'paused', position: 0 }));
  };

  useEffect(() => {
    if (!opened || !canRead || !host.current || !service?.player) {
      return;
    }

    const ctrl = new AbortController();
    const signal = AbortSignal.any([ctrl.signal, runtime.signal]);
    const stop = (): void => {
      ctrl.abort();
      close();
    };
    const offCall = runtime.device?.calls.on(CallEvent.StateChanged, (value) => {
      if (value.call && value.call.state !== 'ended') {
        stop();
      }
    });
    const offLife = runtime.device?.lifecycle.on(LifecycleEvent.VisibilityChanged, (value) => {
      if (value.visibility === 'background') {
        stop();
      }
    });
    let off: (() => void) | undefined;
    let playback: AttachmentPlayback | undefined;

    void (async () => {
      try {
        const [call, life] = await Promise.all([
          runtime.device?.calls.getState(),
          runtime.device?.lifecycle.getState(),
        ]);

        if (signal.aborted) {
          return;
        }

        if ((call?.call && call.call.state !== 'ended') || life?.visibility === 'background') {
          stop();

          return;
        }

        playback = await service.player!(
          host.current!,
          { dialog_id: message.dialog_id, message_id: message.message_id, attachment_id: file.id },
          runtime.attachmentReader(message, index),
          signal,
          stop,
        );

        if (signal.aborted) {
          await playback.release();

          return;
        }

        player.current = playback;
        off = playback.on('stateChanged', setState);
        setState(await playback.getState());
        await playback.setRate(rate);
        await playback.play();
      } catch (cause) {
        if (!signal.aborted) {
          setError(previewError(cause));
          setOpened(false);
        }
      }
    })();

    return () => {
      ctrl.abort();
      off?.();
      offCall?.();
      offLife?.();
      player.current = null;
      void playback?.release();
    };
  }, [opened, service, runtime, file.id, canRead]);

  const run = (operation: (playback: AttachmentPlayback) => Promise<void>): void => {
    const current = player.current;

    if (!current) {
      return;
    }

    void (async () => {
      try {
        await operation(current);
      } catch (cause) {
        setError(previewError(cause));
      }
    })();
  };
  const toggle = (): void => {
    setError('');

    if (!opened) {
      setState((value) => ({ ...value, status: 'loading' }));
      setOpened(true);

      return;
    }

    run((playback) => (playing ? playback.pause() : playback.play()));
  };
  const position = Math.min(duration, state.position);
  let status = '';

  if (!ready) {
    status = view.state === 'failed' ? 'Не удалось подготовить запись' : 'Подготавливаем запись…';
  }

  if (error || state.error) {
    status = error || state.error || '';
  }

  let playLabel = voice ? 'Воспроизвести голосовое сообщение' : 'Воспроизвести видеосообщение';
  let playIcon = <Play />;

  if (playing) {
    playLabel = 'Приостановить запись';
    playIcon = <Pause />;
  } else if (opened && state.status === 'loading') {
    playIcon = <LoaderCircle />;
  }

  return (
    <section
      className={'recorded-message' + (voice ? ' recorded-voice' : ' recorded-note')}
      aria-label={voice ? 'Голосовое сообщение' : 'Видеосообщение'}
    >
      <div className={voice ? 'recorded-audio-host' : 'recorded-video-host'}>
        {!voice && poster && !opened && <img src={poster} alt="Постер видеосообщения" />}
        <div ref={host} className={voice ? 'recorded-audio-player' : 'attachment-video-player'} />
        {!voice && (
          <svg className="recorded-progress" viewBox="0 0 100 100" aria-hidden="true">
            <circle
              cx="50"
              cy="50"
              r="48"
              pathLength="100"
              style={{ strokeDashoffset: 100 - (duration ? (position / duration) * 100 : 0) }}
            />
          </svg>
        )}
        <Button
          type="button"
          size="icon"
          className="recorded-toggle"
          disabled={!canRead || !ready || (opened && !player.current)}
          onClick={toggle}
          aria-label={playLabel}
        >
          {playIcon}
        </Button>
      </div>
      <div className="recorded-details">
        {voice && waveform && (
          <svg className="recorded-waveform" viewBox="0 0 256 32" aria-hidden="true">
            {waveform.map((value, index) => {
              const height = Math.max(2, (value / 255) * 32);

              return (
                <rect
                  key={index}
                  x={index * 4}
                  y={(32 - height) / 2}
                  width="2"
                  height={height}
                  rx="1"
                  className={duration && index / 64 <= position / duration ? 'played' : undefined}
                />
              );
            })}
          </svg>
        )}
        <input
          type="range"
          min="0"
          max={duration || 1}
          step="0.1"
          value={position}
          disabled={!canRead || !player.current}
          aria-label="Позиция записи"
          aria-valuetext={`${time(position)} из ${time(duration)}`}
          onChange={(event) => run((playback) => playback.seek(Number(event.target.value)))}
        />
        <div className="recorded-toolbar">
          <span>
            {position > 0 ? time(position) + ' / ' : ''}
            {duration ? time(duration) : '…'}
          </span>
          <Button
            type="button"
            variant="ghost"
            aria-label="Скорость воспроизведения"
            onClick={() => {
              const next = rate === 2 ? 1 : rate + 0.5;

              setRate(next);
              run((playback) => playback.setRate(next));
            }}
          >
            {rate.toLocaleString('ru')}×
          </Button>
          {!voice && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Увеличить видеосообщение"
              disabled={!ready || !canRead}
              onClick={() => {
                close();
                expand();
              }}
            >
              <Maximize2 />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Скачать оригинал записи"
            disabled={!canRead}
            onClick={save}
          >
            <Download />
          </Button>
        </div>
      </div>
      {status && (
        <p role={error || state.error || view.state === 'failed' ? 'alert' : 'status'}>{status}</p>
      )}
    </section>
  );
}
