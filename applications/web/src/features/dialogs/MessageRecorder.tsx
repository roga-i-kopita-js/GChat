import {
  Camera,
  LoaderCircle,
  Mic,
  Pause,
  Play,
  RefreshCw,
  Square,
  Trash2,
  Video,
} from 'lucide-react';
import type { JSX } from 'react';
import { useEffect, useId, useRef, useState } from 'react';

import {
  CallEvent,
  CameraFacing,
  type CameraStreamRef,
  LifecycleEvent,
  type MessageRecordingSession,
  type MessageRecordingState,
  RecordingEvent,
  type RecordingKind,
} from '../../shared/device';
import { DeviceCameraPreview } from '../../shared/device/react';
import type { DialogRecord, RecordedDraft, ReplyInfo } from '../../shared/dialogs/model';
import { dialogError, type DialogRuntime } from '../../shared/dialogs/runtime';
import { Button } from '../../shared/ui';

interface Capture {
  controller: AbortController;
  kind: RecordingKind;
  reply: ReplyInfo | null;
  session?: MessageRecordingSession;
  state?: MessageRecordingState;
  off?: () => void;
  pending?: Promise<void>;
  cancelled: boolean;
  send: boolean;
}
const timestamp = (ms: number): string =>
  `${Math.floor(ms / 60000)}:${Math.floor((ms / 1000) % 60)
    .toString()
    .padStart(2, '0')}`;

export function MessageRecorder({
  runtime,
  id,
  draft,
  disabled,
  showTrigger,
  request,
  beforeOpen,
  onPrepared,
}: {
  runtime: DialogRuntime;
  id: string;
  draft: DialogRecord['draft'];
  disabled: boolean;
  showTrigger: boolean;
  request: { kind: RecordingKind; nonce: number } | null;
  beforeOpen(): Promise<void>;
  onPrepared(id: string): void;
}): JSX.Element {
  const help = useId();
  const [mode, setMode] = useState<RecordingKind>('voice');
  const [opened, setOpened] = useState(false);
  const [state, setState] = useState<MessageRecordingState | null>(null);
  const [source, setSource] = useState<CameraStreamRef | null>(null);
  const [saved, setSaved] = useState<RecordedDraft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [previewStopped, setPreviewStopped] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [levels, setLevels] = useState<number[]>([]);
  const [facing, setFacing] = useState(CameraFacing.Default);
  const capture = useRef<Capture | null>(null);
  const mounted = useRef(true);
  const preview = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const startControl = useRef<HTMLButtonElement>(null);
  const seen = useRef<number | null>(null);
  const latest = useRef(draft);

  latest.current = draft;

  const restore = (): void => {
    if (mounted.current) {
      setOpened(false);
      setSource(null);
      setState(null);
      trigger.current?.focus({ preventScroll: true });
    }
  };

  const prepared = (clientId: string): void => {
    onPrepared(clientId);

    if (mounted.current) {
      setSaved(null);
      restore();
    }
  };

  async function persist(token: Capture, send: boolean): Promise<void> {
    if (send && (!token.state?.reason || token.state.reason === 'user')) {
      token.send = true;
    }

    if (token.pending) {
      return token.pending;
    }

    token.pending = (async () => {
      try {
        const result = await token.session!.stop();
        const { file, duration } = result;

        if (token.cancelled || token.controller.signal.aborted || runtime.signal.aborted) {
          return;
        }

        const metadata = await runtime.device!.files.stat(file, {
          signal: token.controller.signal,
        });
        const recorded = await runtime.saveRecording(
          id,
          metadata,
          token.kind,
          duration,
          token.reply,
        );

        await token.session!.release();
        token.off?.();

        if (capture.current === token) {
          capture.current = null;
        }

        if (mounted.current) {
          setSaved(recorded);
          setSource(null);
          setState(null);
        }

        if (token.send && !token.cancelled && !runtime.signal.aborted) {
          await runtime.sendRecording(id, prepared);

          if (mounted.current) {
            setSaved(null);
            restore();
          }
        }
      } catch (cause) {
        if (mounted.current && !token.cancelled) {
          setError(
            (token.state?.elapsedMs ?? 0) < (token.kind === 'voice' ? 500 : 1000)
              ? 'Запись слишком короткая. Начните ещё раз.'
              : dialogError(cause),
          );
        }

        token.pending = undefined;
      } finally {
        if (mounted.current) {
          setBusy(false);
        }
      }
    })();

    return token.pending;
  }

  async function begin(
    kind: RecordingKind,
    startImmediately = false,
    ignoreSaved = false,
  ): Promise<void> {
    if (disabled || capture.current || !runtime.device) {
      return;
    }

    setMode(kind);
    setLevels([]);
    setError('');
    setSaved(null);
    setSource(null);
    setState(null);
    setOpened(true);
    setConfirm(false);

    if (latest.current.recording && !ignoreSaved) {
      setSaved(latest.current.recording);

      return;
    }

    const token: Capture = {
      controller: new AbortController(),
      kind,
      reply: latest.current.reply_to,
      cancelled: false,
      send: false,
    };

    capture.current = token;

    try {
      await beforeOpen();

      if (token.cancelled) {
        return;
      }

      const session = await runtime.device.recordings.open(
        { kind },
        { signal: AbortSignal.any([token.controller.signal, runtime.signal]) },
      );
      const {
        release: sessionRelease,
        on: sessionOn,
        getState: sessionGetState,
        getStream: sessionGetStream,
        start: sessionStart,
      } = session;

      token.session = session;

      if (token.cancelled || !mounted.current) {
        await sessionRelease.bind(session)();

        return;
      }

      const update = (value: MessageRecordingState): void => {
        token.state = value;

        if (mounted.current) {
          setState(value);
        }

        if (value.reason && value.reason !== 'user') {
          token.send = false;
        }

        if (value.status === 'stopped') {
          void persist(token, false);
        }

        if (value.error && mounted.current) {
          setError(value.error.message);
        }
      };

      token.off = sessionOn.bind(session)(RecordingEvent.StateChanged, update);
      update(await sessionGetState.bind(session)());

      if (kind === 'video_note') {
        setSource(await sessionGetStream.bind(session)());
      }

      if (startImmediately && !token.cancelled && token.state?.status === 'ready') {
        await sessionStart.bind(session)();
      }
    } catch (cause) {
      if (!token.cancelled && mounted.current && !runtime.signal.aborted) {
        setError(dialogError(cause));
      }

      await token.session?.release();
      token.off?.();

      if (capture.current === token) {
        capture.current = null;
      }
    }
  }

  async function cancel(discard: boolean): Promise<void> {
    const token = capture.current;

    if (token) {
      token.cancelled = true;
      token.send = false;
      token.controller.abort();
      token.off?.();
      await token.session?.cancel();

      if (capture.current === token) {
        capture.current = null;
      }
    }

    if (discard && latest.current.recording && !runtime.signal.aborted) {
      await runtime.discardRecording(id);
    }

    if (mounted.current) {
      setSaved(null);
      setConfirm(false);
      restore();
    }
  }

  useEffect(() => {
    mounted.current = true;
    const blurred = (): void => {
      const token = capture.current;

      if (
        token?.session &&
        token.state &&
        ['recording', 'paused', 'stopping'].includes(token.state.status)
      ) {
        token.send = false;
        void persist(token, false);
      }
    };

    window.addEventListener('blur', blurred);

    return () => {
      window.removeEventListener('blur', blurred);
      mounted.current = false;
      const token = capture.current;

      if (!token) {
        return;
      }

      if (
        token.session &&
        token.state &&
        ['recording', 'paused', 'stopping', 'stopped'].includes(token.state.status) &&
        !runtime.signal.aborted
      ) {
        token.send = false;
        void persist(token, false);
      } else {
        token.cancelled = true;
        token.controller.abort();
        void token.session?.release();
      }
    };
  }, [runtime, id]);
  useEffect(
    () =>
      runtime.protectDraft(async () => {
        const token = capture.current;

        if (!token) {
          return;
        }

        token.send = false;

        if (
          token.session &&
          token.state &&
          ['recording', 'paused', 'stopping', 'stopped'].includes(token.state.status)
        ) {
          await persist(token, false);
        } else {
          await cancel(false);
        }
      }),
    [runtime, id],
  );
  useEffect(() => {
    if (request && seen.current !== request.nonce) {
      seen.current = request.nonce;
      void begin(request.kind, false);
    }
  }, [request]);
  useEffect(() => {
    if (!opened || !saved || !preview.current || !runtime.device?.attachments) {
      return;
    }

    const ctrl = new AbortController();
    const stop = (): void => {
      ctrl.abort();

      if (mounted.current) {
        setPreviewStopped(true);
      }
    };
    const offCall = runtime.device.calls.on(CallEvent.StateChanged, (value) => {
      if (value.call && value.call.state !== 'ended') {
        stop();
      }
    });
    const offLife = runtime.device.lifecycle.on(LifecycleEvent.VisibilityChanged, (value) => {
      if (value.visibility === 'background') {
        stop();
      }
    });

    setPreviewStopped(false);
    void (async () => {
      try {
        const signal = AbortSignal.any([ctrl.signal, runtime.signal]);
        const [call, life] = await Promise.all([
          runtime.device!.calls.getState(),
          runtime.device!.lifecycle.getState(),
        ]);

        if ((call.call && call.call.state !== 'ended') || life.visibility === 'background') {
          stop();

          return;
        }

        signal.throwIfAborted();
        const metadata = await runtime.device!.files.stat(saved.ref, { signal });

        await runtime.device!.attachments!.preview(
          preview.current!,
          { ...metadata, mimeType: saved.mimeType },
          signal,
        );
      } catch (cause) {
        if (!ctrl.signal.aborted && mounted.current) {
          setError(dialogError(cause));
        }
      }
    })();

    return () => {
      ctrl.abort();
      offCall();
      offLife();
    };
  }, [opened, saved?.ref.id, runtime, previewAttempt]);

  const action = (run: (session: MessageRecordingSession) => Promise<void>): void => {
    const session = capture.current?.session;

    if (!session) {
      return;
    }

    void (async () => {
      try {
        await run(session);
      } catch (cause) {
        if (mounted.current) {
          setError(dialogError(cause));
        }
      }
    })();
  };
  const toggle = (): void => {
    action((session) => {
      if (state?.status === 'ready') {
        return session.start();
      }

      if (state?.status === 'paused') {
        return session.resume();
      }

      return session.pause();
    });
  };
  const send = async (): Promise<void> => {
    if (busy || disabled) {
      return;
    }

    setBusy(true);
    setError('');

    try {
      const token = capture.current;

      if (token?.session) {
        await persist(token, true);
      } else if (saved) {
        await runtime.sendRecording(id, prepared);
        setSaved(null);
        restore();
      }
    } catch (cause) {
      if (mounted.current) {
        setError(dialogError(cause));
      }
    } finally {
      if (mounted.current) {
        setBusy(false);
      }
    }
  };
  const close = (): void => {
    if (state && ['recording', 'paused', 'stopping'].includes(state.status)) {
      if (capture.current) {
        capture.current.send = false;
      }

      setConfirm(true);

      return;
    }

    if (saved) {
      restore();

      return;
    }

    void cancel(false);
  };

  useEffect(() => {
    if (state?.status === 'recording') {
      setLevels((values) => [...values.slice(-27), state.level]);
    }
  }, [state?.revision]);
  useEffect(() => {
    if (!opened) {
      return;
    }

    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();

        if (confirm) {
          setConfirm(false);
        } else {
          close();
        }
      }
    };

    window.addEventListener('keydown', escape, true);

    return () => window.removeEventListener('keydown', escape, true);
  }, [opened, state?.status, saved, confirm]);
  const recording = state?.status === 'recording' || state?.status === 'paused';
  const waiting = !saved && (!state || state.status === 'opening' || state.status === 'stopping');
  const wave = Array.from({ length: 28 }, (_, index) => levels[index] ?? 0);
  let toggleLabel = 'Начать запись';

  if (state?.status === 'recording') {
    toggleLabel = 'Пауза';
  } else if (state?.status === 'paused') {
    toggleLabel = 'Продолжить';
  }

  let primaryIcon = mode === 'voice' ? <Mic /> : <Video />;

  if (waiting || busy) {
    primaryIcon = <LoaderCircle />;
  }

  useEffect(() => {
    if (opened && (state?.status === 'ready' || saved)) {
      (saved ? primary : startControl).current?.focus({ preventScroll: true });
    }
  }, [opened, state?.status, saved]);
  const panel = opened && (
    <section
      className="message-recording-inline"
      aria-label={mode === 'voice' ? 'Запись голосового сообщения' : 'Запись видеосообщения'}
      data-review={!!saved || undefined}
    >
      {mode === 'video_note' && source && !saved && runtime.device && (
        <div className="message-recording-camera">
          <DeviceCameraPreview device={runtime.device} source={source} />
        </div>
      )}
      {error && (
        <p className="message-recording-feedback" role="alert">
          {error}
        </p>
      )}
      {!state && !saved && !error && (
        <p className="message-recording-feedback" role="status">
          Подключаем {mode === 'voice' ? 'микрофон' : 'камеру и микрофон'}…
        </p>
      )}
      {confirm ? (
        <div className="message-recording-confirm" role="alertdialog" aria-label="Удалить запись?">
          <span>Удалить запись?</span>
          <Button type="button" variant="ghost" onClick={() => setConfirm(false)}>
            Продолжить
          </Button>
          <Button type="button" tone="danger" onClick={() => void cancel(false)}>
            Удалить запись
          </Button>
        </div>
      ) : (
        <div className="message-recording-bar">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Удалить"
            title="Удалить запись"
            disabled={busy}
            onClick={() => void cancel(!!saved)}
          >
            <Trash2 />
          </Button>
          {!saved && (
            <>
              <span
                className="message-recording-time"
                role="timer"
                aria-label="Длительность записи"
              >
                <span
                  className={
                    'message-recording-dot' + (state?.status === 'paused' ? ' paused' : '')
                  }
                  aria-hidden="true"
                />
                {timestamp(state?.elapsedMs ?? 0)}
              </span>
              <svg
                className="message-recording-wave"
                viewBox="0 0 112 24"
                aria-label="Уровень микрофона"
                role="img"
              >
                {wave.map((level, index) => {
                  const height = Math.max(2, level * 24);

                  return (
                    <rect
                      key={index}
                      x={index * 4}
                      y={(24 - height) / 2}
                      width="2"
                      height={height}
                      rx="1"
                    />
                  );
                })}
              </svg>
            </>
          )}
          {saved && (
            <div
              className={
                'message-recording-review' +
                (saved.presentation === 'video_note' ? ' message-recording-video-review' : '')
              }
              ref={preview}
            />
          )}
          {saved && previewStopped && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Включить предпросмотр"
              onClick={() => setPreviewAttempt((value) => value + 1)}
            >
              <Play />
            </Button>
          )}
          {state?.status === 'ready' && mode === 'video_note' && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Сменить камеру"
              onClick={() =>
                action(async (session) => {
                  const next =
                    facing === CameraFacing.Back ? CameraFacing.Front : CameraFacing.Back;

                  await session.setFacing(next);
                  setFacing(next);
                  setSource(await session.getStream());
                })
              }
            >
              <Camera />
            </Button>
          )}
          {!saved && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={toggleLabel}
              title={toggleLabel}
              className="message-recording-toggle"
              ref={startControl}
              disabled={disabled || busy || waiting || (!recording && state?.status !== 'ready')}
              onClick={toggle}
            >
              {state?.status === 'recording' ? <Pause /> : <Play />}
            </Button>
          )}
          {recording && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Остановить"
              title="Прослушать перед отправкой"
              disabled={disabled || busy}
              onClick={() => {
                const token = capture.current;

                if (token) {
                  setBusy(true);
                  void persist(token, false);
                }
              }}
            >
              <Square />
            </Button>
          )}
          {saved && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Записать заново"
              title="Записать заново"
              disabled={busy}
              onClick={() => {
                void (async () => {
                  await runtime.discardRecording(id);
                  setSaved(null);
                  await begin(mode, false, true);
                })();
              }}
            >
              <RefreshCw />
            </Button>
          )}
          <Button
            type="button"
            size="icon"
            className="message-recording-send"
            ref={primary}
            aria-label="Отправить запись"
            title="Отправить запись"
            disabled={disabled || busy || waiting || (!saved && !recording)}
            onClick={() => void send()}
          >
            {primaryIcon}
          </Button>
        </div>
      )}
    </section>
  );

  return (
    <div className="message-recorder" data-open={opened || undefined}>
      {showTrigger && (
        <>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="message-recording-toggle"
            disabled={disabled || opened}
            aria-label="Начать запись"
            title="Начать запись"
            aria-describedby={help}
            onClick={() => void begin(mode, true)}
          >
            <Play />
          </Button>
          <Button
            type="button"
            size="icon"
            className="dialog-record"
            ref={trigger}
            disabled={disabled || opened}
            aria-label={
              mode === 'voice'
                ? 'Голосовое сообщение: переключить на видеокружочек'
                : 'Видеокружочек: переключить на голосовое сообщение'
            }
            aria-describedby={help}
            onClick={() => setMode(mode === 'voice' ? 'video_note' : 'voice')}
          >
            {mode === 'voice' ? <Mic /> : <Video />}
          </Button>
        </>
      )}
      <span className="recording-controls-help" id={help}>
        Микрофон и камера переключают режим до записи. Начните запись отдельной кнопкой, затем
        используйте паузу или нажмите микрофон/камеру для отправки.
      </span>
      {panel}
    </div>
  );
}
