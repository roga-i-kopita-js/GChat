import { Camera, RefreshCw, Square, Video } from 'lucide-react';
import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';

import {
  CameraEvent,
  CameraFacing,
  type CameraSession,
  type CameraStreamRef,
  type DeviceCore,
  DeviceError,
  type FileMetadata,
  type FileRef,
  type RecordingSession,
} from '../../shared/device';
import { DeviceCameraPreview } from '../../shared/device/react';
import { type DraftPart, validateComposition } from '../../shared/dialogs/model';
import { dialogError } from '../../shared/dialogs/runtime';
import { Button, Modal } from '../../shared/ui';
import { attachmentSize } from './AttachmentDraft';

interface Capture {
  active: boolean;
  session?: CameraSession;
  recording?: RecordingSession;
  signal: AbortSignal;
  pending: boolean;
  received: Set<string>;
  accept(file: FileRef): Promise<void>;
}

const facingLabels: Record<CameraFacing, string> = {
  [CameraFacing.Default]: 'Камера устройства',
  [CameraFacing.Front]: 'Фронтальная камера',
  [CameraFacing.Back]: 'Основная камера',
};

export function AttachmentCapture({
  device,
  kind,
  parts,
  signal,
  add,
  close,
}: {
  device: DeviceCore;
  kind: 'photo' | 'video';
  parts: DraftPart[];
  signal: AbortSignal;
  add(file: FileMetadata): Promise<boolean>;
  close(): void;
}): JSX.Element {
  const [attempt, setAttempt] = useState(0);
  const [stage, setStage] = useState<
    'opening' | 'live' | 'working' | 'recording' | 'review' | 'error'
  >('opening');
  const [source, setSource] = useState<CameraStreamRef | null>(null);
  const [facing, setFacing] = useState(CameraFacing.Default);
  const [file, setFile] = useState<FileMetadata | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [previewReady, setPreviewReady] = useState(false);
  const [adding, setAdding] = useState(false);
  const cycle = useRef<Capture | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(parts);

  latest.current = parts;

  useEffect(() => {
    const controller = new AbortController();
    const owned = new Map<string, FileRef>();
    const remove = async (ref: FileRef): Promise<void> => {
      await device.files.remove(ref, { recursive: false });
      owned.delete(ref.id);
    };
    const capture: Capture = {
      active: true,
      signal: controller.signal,
      pending: false,
      received: new Set(),
      accept: async (ref): Promise<void> => {
        if (capture.received.has(ref.id)) {
          return;
        }

        capture.received.add(ref.id);
        owned.set(ref.id, ref);

        if (!capture.active) {
          await remove(ref);

          return;
        }

        try {
          const metadata = await device.files.stat(ref, { signal: controller.signal });

          if (!capture.active) {
            await remove(ref);

            return;
          }

          const { size } = metadata;
          const issue =
            size === null
              ? 'Не удалось определить размер файла.'
              : validateComposition([
                  ...latest.current,
                  { kind: 'file', ref, name: ref.name, size },
                ]);

          if (issue) {
            throw new Error(issue);
          }

          setSource(null);
          setFile(metadata);
          setStage('review');
          await capture.session?.release();
        } catch (cause) {
          if (capture.active) {
            setError(
              cause instanceof Error && cause.name === 'Error' ? cause.message : dialogError(cause),
            );
            setStage('error');
          }

          await remove(ref);
        }
      },
    };
    const abort = (): void => {
      capture.active = false;
      controller.abort();
    };

    cycle.current = capture;
    setStage('opening');
    setSource(null);
    setFile(null);
    setError('');
    setNotice('');
    setFacing(CameraFacing.Default);
    let subscriptions: (() => void)[] = [];

    void (async (): Promise<void> => {
      try {
        const session = await device.camera.open(
          { facing: CameraFacing.Default },
          { signal: controller.signal },
        );

        capture.session = session;
        const { release, on, getStream } = session;

        if (!capture.active) {
          await release.call(session);

          return;
        }

        subscriptions = [
          on.bind(session)(CameraEvent.RecordingSaved, ({ file }): void => {
            void (async (): Promise<void> => {
              try {
                await capture.accept(file);
              } catch {}
            })();
          }),
          on.bind(session)(CameraEvent.StreamInterrupted, ({ reason }): void => {
            if (capture.active) {
              setNotice(
                reason === 'resourceBusy'
                  ? 'Запись остановлена из-за звонка.'
                  : 'Съёмка прервана. Проверьте сохранённый результат.',
              );
            }
          }),
          on.bind(session)(CameraEvent.Error, ({ error }): void => {
            if (capture.active) {
              setError(dialogError(new DeviceError(error)));
              setStage('error');
            }
          }),
          on.bind(session)(CameraEvent.StateChanged, (state): void => {
            if (!capture.active || capture.received.size) {
              return;
            }

            if (state.status === 'released' && !capture.recording) {
              setSource(null);
              setError('Камера закрыта. Нажмите «Переснять», чтобы открыть её снова.');
              setStage('error');
            } else if (state.status === 'error' || state.status === 'interrupted') {
              setNotice('Камера недоступна. Можно переснять или отменить.');
            }
          }),
        ];
        const stream = await getStream.call(session, { signal: controller.signal });

        if (capture.active) {
          setSource(stream);
          setStage('live');
        }
      } catch (cause) {
        if (capture.active) {
          setError(dialogError(cause));
          setStage('error');
        }
      }
    })();

    const dispose = (): void => {
      if (!capture.active) {
        return;
      }

      abort();
      signal.removeEventListener('abort', dispose);
      subscriptions.forEach((unsubscribe): void => unsubscribe());
      void (async (): Promise<void> => {
        try {
          try {
            if (capture.recording) {
              const ref = await capture.recording.stop();

              const { id } = ref;

              if (!capture.received.has(id)) {
                owned.set(id, ref);
              }
            }
          } finally {
            await capture.session?.release();
            await Promise.allSettled([...owned.values()].map(remove));
          }
        } catch {}
      })();
    };

    signal.addEventListener('abort', dispose, { once: true });

    if (signal.aborted) {
      dispose();
    }

    return dispose;
  }, [device, signal, attempt]);

  useEffect(() => {
    setPreviewReady(false);

    if (!file || !host.current || !device.attachments) {
      return;
    }

    const controller = new AbortController();

    const previewHost = host.current;
    const service = device.attachments;

    void (async (): Promise<void> => {
      try {
        await service.preview(previewHost, file, controller.signal);

        if (!controller.signal.aborted) {
          setPreviewReady(true);
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(dialogError(cause));
        }
      }
    })();

    return (): void => controller.abort();
  }, [device, file]);

  async function shoot(): Promise<void> {
    const capture = cycle.current;

    if (
      !capture?.active ||
      capture.pending ||
      !capture.session ||
      (stage !== 'live' && stage !== 'recording')
    ) {
      return;
    }

    capture.pending = true;
    setStage('working');
    setError('');

    try {
      if (kind === 'photo') {
        await capture.accept(await capture.session.takePhoto({ signal: capture.signal }));
      } else if (capture.recording) {
        await capture.accept(await capture.recording.stop());
      } else {
        const recording = await capture.session.startRecording({
          audio: true,
          signal: capture.signal,
        });

        capture.recording = recording;

        const { stop } = recording;

        if (!capture.active) {
          await capture.accept(await stop.call(recording));
        } else {
          setStage('recording');
        }
      }
    } catch (cause) {
      if (capture.active) {
        setError(dialogError(cause));
        setStage(capture.recording ? 'error' : 'live');
      }
    } finally {
      capture.pending = false;
    }
  }

  async function switchCamera(): Promise<void> {
    const capture = cycle.current;

    if (!capture?.active || capture.pending || !capture.session || stage !== 'live') {
      return;
    }

    capture.pending = true;
    setStage('working');
    setError('');
    const next = facing === CameraFacing.Back ? CameraFacing.Front : CameraFacing.Back;

    try {
      await capture.session.setFacing(next);

      if (capture.active) {
        setFacing(next);
        setStage('live');
      }
    } catch (cause) {
      if (capture.active) {
        setError(dialogError(cause));
        setStage('error');
      }
    } finally {
      capture.pending = false;
    }
  }

  async function confirm(): Promise<void> {
    if (!file || !previewReady || adding) {
      return;
    }

    setAdding(true);

    try {
      if (await add(file)) {
        close();
      } else if (cycle.current?.active) {
        setError('Не удалось добавить файл. Проверьте черновик и повторите.');
      }
    } finally {
      if (cycle.current?.active) {
        setAdding(false);
      }
    }
  }

  let actionIcon = <Camera aria-hidden="true" />;
  let actionLabel = 'Сделать фото';

  if (kind === 'video') {
    actionIcon =
      stage === 'recording' ? <Square aria-hidden="true" /> : <Video aria-hidden="true" />;
    actionLabel = stage === 'recording' ? 'Остановить запись' : 'Начать запись';
  }

  return (
    <Modal
      title={kind === 'photo' ? 'Сфотографировать' : 'Записать видео'}
      close={() => {
        if (!adding) {
          close();
        }
      }}
    >
      <div
        className="attachment-capture"
        aria-busy={stage === 'opening' || stage === 'working' || adding}
      >
        {source && <DeviceCameraPreview device={device} source={source} />}
        {file && <div className="attachment-capture-result" ref={host} />}
        {stage === 'opening' && <p role="status">Открываем камеру…</p>}
        {stage === 'working' && <p role="status">Подготавливаем результат…</p>}
        {stage === 'recording' && <p role="status">Идёт запись со звуком</p>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
        {file && (
          <p>
            {kind === 'photo' ? 'Фото готово' : 'Видео готово'} · {attachmentSize(file.size ?? 0)}
          </p>
        )}
        {!file && <p>{facingLabels[facing]}</p>}
        {kind === 'video' && !file && (
          <p>Видео со звуком, до 5 минут. До 100 МБ вложений в сообщении.</p>
        )}
        <div className="attachment-capture-actions">
          {(stage === 'live' || stage === 'recording') && (
            <Button onClick={() => void shoot()}>
              {actionIcon}
              {actionLabel}
            </Button>
          )}
          {stage === 'live' && (
            <Button variant="secondary" onClick={() => void switchCamera()}>
              <RefreshCw aria-hidden="true" />
              Переключить камеру
            </Button>
          )}
          {stage === 'review' && (
            <Button disabled={adding || !previewReady} onClick={() => void confirm()}>
              {adding ? 'Добавляем…' : 'Добавить в сообщение'}
            </Button>
          )}
          {(stage === 'review' || stage === 'error') && (
            <Button
              variant="secondary"
              disabled={adding}
              onClick={() => setAttempt((value) => value + 1)}
            >
              Переснять
            </Button>
          )}
          <Button variant="ghost" disabled={adding} onClick={close}>
            Отмена
          </Button>
        </div>
      </div>
    </Modal>
  );
}
