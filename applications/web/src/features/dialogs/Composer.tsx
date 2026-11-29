import { stickerIds } from '@gchat/dialog-assets';
import { ArrowUp, LoaderCircle, Paperclip, Reply, Smile, X } from 'lucide-react';
import type { JSX } from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { FileMetadata, FileRef } from '../../shared/device';
import type { RecordingKind } from '../../shared/device/recordings';
import {
  checkText,
  type DialogRecord,
  type DraftPart,
  isStickerId,
  StorageError,
} from '../../shared/dialogs/model';
import { dialogError, type DialogRuntime } from '../../shared/dialogs/runtime';
import { useNavigationProtection } from '../../shared/navigation-protection';
import { Button } from '../../shared/ui';
import { AttachmentCapture } from './AttachmentCapture';
import { AttachmentDraft } from './AttachmentDraft';
import { AttachmentPicker } from './AttachmentPicker';
import { MessageRecorder } from './MessageRecorder';
import { ReplyQuote } from './ReplyQuote';
import { stickers } from './stickers';

export function Composer({
  runtime,
  id,
  draft,
  editLast,
  onPrepared,
}: {
  runtime: DialogRuntime;
  id: string;
  draft: DialogRecord['draft'];
  editLast(): boolean;
  onPrepared(clientId: string): void;
}): JSX.Element {
  const [text, setText] = useState(draft.text);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState(false);
  const [recordRequest, setRecordRequest] = useState<{ kind: RecordingKind; nonce: number } | null>(
    null,
  );
  const [capture, setCapture] = useState<'photo' | 'video' | null>(null);
  const [preparingFiles, setPreparingFiles] = useState(false);
  const attachmentToggle = useRef<HTMLButtonElement>(null);
  const restoreAttachmentFocus = useRef(false);
  const parts = draft.composition ?? [];
  const [panel, setPanel] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const current = useRef(draft.text);
  const revision = useRef(draft.revision);
  const dirty = useRef(false);
  const tail = useRef(Promise.resolve());
  const conflictRef = useRef(false);
  const mounted = useRef(true);
  const sending = useRef(false);
  const returnFocus = useRef(false);

  useLayoutEffect((): void => {
    const textarea = field.current;

    if (
      !busy &&
      returnFocus.current &&
      !runtime.signal.aborted &&
      textarea?.isConnected &&
      !textarea.closest('[hidden]') &&
      document.hasFocus()
    ) {
      textarea.focus({ preventScroll: true });
      returnFocus.current = false;
    }
  }, [busy, runtime]);

  function prepared(clientId: string): void {
    if (mounted.current && !runtime.signal.aborted && !field.current?.closest('[hidden]')) {
      onPrepared(clientId);
    }
  }

  const save = useCallback(async (): Promise<void> => {
    const run = async (): Promise<void> => {
      if (!dirty.current) {
        return;
      }

      if (conflictRef.current) {
        throw new StorageError('STORAGE_CONFLICT');
      }

      const value = current.current;

      try {
        const next = await runtime.draft(id, value, revision.current);

        revision.current = next;

        if (current.current === value) {
          dirty.current = false;
        }
      } catch (cause) {
        if (cause instanceof StorageError && cause.code === 'STORAGE_CONFLICT') {
          conflictRef.current = true;

          if (mounted.current) {
            setConflict(true);
          }
        }

        if (mounted.current) {
          setError(dialogError(cause));
        }

        throw cause;
      }
    };
    const task = (async () => {
      try {
        await tail.current;
      } catch {
        // A failed save must not prevent the next draft from being saved.
      }

      return run();
    })();

    tail.current = task;

    return task;
  }, [runtime, id]);

  useNavigationProtection({
    dirty: (): boolean => dirty.current,
    flush: save,
    discard: (): void => {
      dirty.current = false;
      conflictRef.current = false;
    },
  });
  useEffect((): (() => void) => runtime.protectDraft(save), [runtime, save]);
  useLayoutEffect((): void => {
    if (draft.revision > revision.current && !dirty.current) {
      revision.current = draft.revision;
      current.current = draft.text;
      setText(draft.text);
    }
  }, [draft.text, draft.revision]);
  useEffect((): (() => void) => {
    if (!dirty.current) {
      return (): void => {};
    }

    const timer = setTimeout((): void => {
      void (async () => {
        try {
          return await save();
        } catch (cause) {}
      })();
    }, 300);

    return (): void => clearTimeout(timer);
  }, [text, save]);
  useEffect((): (() => void) => {
    mounted.current = true;
    const visibility = (): void => {
      if (document.visibilityState !== 'visible') {
        void (async () => {
          try {
            return await save();
          } catch (cause) {}
        })();
      }
    };
    const prepare = (): void => {
      void (async () => {
        try {
          return await save();
        } catch (cause) {}
      })();
    };

    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('gchat-prepare-update', prepare);

    return (): void => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('gchat-prepare-update', prepare);
      void (async () => {
        try {
          return await save();
        } catch (cause) {}
      })();
    };
  }, [save]);
  useLayoutEffect((): void => {
    const textarea = field.current;

    if (textarea) {
      textarea.style.height = 'auto';
      const style = getComputedStyle(textarea);
      const maxHeight = Number.parseFloat(style.maxHeight);
      const borderHeight =
        Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.borderBottomWidth);

      textarea.style.height = Math.min(maxHeight, textarea.scrollHeight + borderHeight) + 'px';
    }
  }, [text]);
  async function resolveConflict(keepMine: boolean): Promise<void> {
    try {
      const saved = await runtime.view(id);

      const { record: savedRecord } = saved;

      revision.current = savedRecord.draft.revision;
      conflictRef.current = false;
      setConflict(false);
      setError('');

      if (keepMine) {
        await save();
      } else {
        const { record: savedRecord2 } = saved;

        current.current = savedRecord2.draft.text;
        setText(current.current);
        dirty.current = false;
      }
    } catch (cause) {
      setError(dialogError(cause));
    }
  }
  useEffect(() => {
    if (draft.reply_to && !field.current?.closest('[hidden]')) {
      field.current?.focus({ preventScroll: true });
    }
  }, [draft.reply_to?.message_id]);

  async function cancelReply(): Promise<void> {
    try {
      await runtime.chooseReply(id, null);
      field.current?.focus({ preventScroll: true });
    } catch (cause) {
      setError(dialogError(cause));
    }
  }

  async function changeParts(
    next: DraftPart[],
    pick?: 'files' | 'media',
    appendText = false,
    captured?: FileMetadata[],
  ): Promise<boolean> {
    if (sending.current || conflict || !runtime.device?.attachments) {
      return false;
    }

    sending.current = true;
    setBusy(true);
    setError('');

    const files = runtime.device.files;
    let importedRefs: FileRef[] = [];

    try {
      const chosen = pick
        ? await files.pick(
            {
              multiple: true,
              accept: pick === 'media' ? ['image/*', 'video/*'] : [],
              access: 'import',
            },
            { signal: runtime.signal },
          )
        : undefined;
      const selection =
        chosen ?? (captured ? { outcome: 'completed' as const, value: captured } : undefined);

      if (selection?.outcome === 'completed') {
        importedRefs = pick ? selection.value.map((entry) => entry.ref) : [];

        if (mounted.current) {
          setPreparingFiles(selection.value.length > 0);
        }
      }

      if (pick && mounted.current) {
        returnFocus.current = true;
      }

      if (selection?.outcome === 'cancelled' || !mounted.current) {
        return false;
      }

      await save();
      const textPart = current.current;

      if (appendText) {
        next = [...next, { kind: 'text', text: textPart }];
      }

      const rev = await runtime.changeComposition(
        id,
        revision.current,
        next,
        selection?.value,
        appendText ? '' : undefined,
        parts,
      );

      if (!mounted.current) {
        return false;
      }

      revision.current = rev;

      if (appendText) {
        current.current = '';
        setText('');
      }

      setPicker(false);
      setPanel(false);

      return true;
    } catch (cause) {
      if (mounted.current) {
        setError(dialogError(cause));
      }

      return false;
    } finally {
      await Promise.allSettled(importedRefs.map((ref) => files.forgetAccess(ref)));
      sending.current = false;

      if (mounted.current) {
        setPreparingFiles(false);
        setBusy(false);
      }
    }
  }
  useLayoutEffect(() => {
    if (!picker && !capture && restoreAttachmentFocus.current) {
      restoreAttachmentFocus.current = false;
      attachmentToggle.current?.focus({ preventScroll: true });
    }
  }, [picker, capture]);

  function closePicker(): void {
    restoreAttachmentFocus.current = true;
    setPicker(false);
  }

  function chooseFiles(kind: 'files' | 'media' | 'photo' | 'video' | 'voice' | 'video_note'): void {
    setPicker(false);
    setPanel(false);

    if (kind === 'voice' || kind === 'video_note') {
      setRecordRequest({ kind, nonce: Date.now() });

      return;
    }

    if (kind === 'photo' || kind === 'video') {
      setCapture(kind);

      return;
    }

    void changeParts(parts, kind);
  }

  async function send(sticker?: string): Promise<void> {
    if (busy || sending.current || conflict) {
      return;
    }

    const value = current.current;

    if (sticker && parts.length && isStickerId(sticker)) {
      await changeParts([...parts, { kind: 'sticker', sticker_id: sticker }]);

      return;
    }

    const validation = sticker || (parts.length && !value.trim()) ? null : checkText(value);

    if (validation) {
      setError(validation);

      return;
    }

    if (sticker && !isStickerId(sticker)) {
      return;
    }

    let compositionPrepared = false;

    sending.current = true;
    returnFocus.current = true;
    field.current?.focus({ preventScroll: true });
    setBusy(true);
    setError('');

    try {
      await save();

      if (parts.length) {
        const sentRevision = revision.current;

        await runtime.sendComposition(id, sentRevision, (clientId) => {
          compositionPrepared = true;
          prepared(clientId);

          if (mounted.current) {
            revision.current = Math.max(revision.current, sentRevision + 1);
            current.current = '';
            setText('');
            dirty.current = false;
            setBusy(false);
            sending.current = false;
          }
        });

        return;
      }

      if (sticker && isStickerId(sticker)) {
        await runtime.send(
          id,
          { kind: 'sticker', sticker_id: sticker },
          revision.current,
          prepared,
        );
      } else {
        await runtime.send(id, { kind: 'text', text: value }, revision.current, prepared);
      }
    } catch (cause) {
      if (mounted.current) {
        setError(dialogError(cause));
      }
    } finally {
      if (compositionPrepared) {
        return;
      }

      sending.current = false;
      const saved = await (async () => {
        try {
          return await runtime.view(id);
        } catch (cause) {
          return null;
        }
      })();

      if (mounted.current && !runtime.signal.aborted) {
        if (saved) {
          const { record: savedRecord3 } = saved;

          revision.current = savedRecord3.draft.revision;
          const { record: savedRecord4 } = saved;

          current.current = savedRecord4.draft.text;
          dirty.current = false;
          setText(current.current);
        }

        setBusy(false);
        setPanel(false);
      }
    }
  }
  function closePanel(): void {
    setPanel(false);
    toggle.current?.focus();
  }

  return (
    <div className="dialog-composer-area">
      {draft.reply_to && (
        <div className="dialog-reply-preview" aria-label="Ответ на сообщение">
          <span className="dialog-reply-symbol" aria-hidden="true">
            <Reply size={22} />
          </span>
          <ReplyQuote reply={draft.reply_to} variant="composer" />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Отменить ответ"
            disabled={busy || conflict}
            onClick={() => void cancelReply()}
          >
            <X size={20} />
          </Button>
        </div>
      )}
      {error && (
        <p className="dialog-error" role="alert">
          {error}
        </p>
      )}
      {conflict && (
        <div className="draft-conflict">
          <p>Черновик изменён в другой вкладке.</p>
          <button
            onClick={(): void => {
              void resolveConflict(false);
            }}
          >
            Загрузить сохранённый
          </button>
          <button
            onClick={(): void => {
              void resolveConflict(true);
            }}
          >
            Сохранить мой вариант
          </button>
        </div>
      )}
      {panel && (
        <section
          className="dialog-stickers"
          aria-label="Стикеры"
          onKeyDown={(event): void => {
            if (event.key === 'Escape') {
              closePanel();
            }
          }}
        >
          <div>
            <strong>Стикеры</strong>
            <button
              type="button"
              className="dialog-icon"
              onClick={closePanel}
              aria-label="Закрыть стикеры"
            >
              <X size={20} />
            </button>
          </div>
          <div className="dialog-sticker-grid">
            {stickerIds.filter(isStickerId).map((id): JSX.Element => (
              <button
                key={id}
                type="button"
                disabled={busy || conflict}
                aria-label={'Отправить стикер: ' + stickers[id].label}
                onClick={(): void => {
                  void send(id);
                }}
              >
                <img src={stickers[id].url} width="70" height="70" alt="" />
              </button>
            ))}
          </div>
        </section>
      )}
      {parts.length > 0 && (
        <AttachmentDraft
          parts={parts}
          busy={busy || conflict}
          hasText={!!text.trim()}
          change={(next, focus) => {
            if (focus) {
              returnFocus.current = true;
            }

            void changeParts(next);
          }}
          appendText={() => void changeParts(parts, undefined, true)}
        />
      )}
      {preparingFiles && (
        <div className="attachment-preparing" role="status">
          <LoaderCircle aria-hidden="true" />
          Подготавливаем файлы…
        </div>
      )}
      {picker && <AttachmentPicker choose={chooseFiles} close={closePicker} />}
      {capture && runtime.device && (
        <AttachmentCapture
          device={runtime.device}
          kind={capture}
          parts={parts}
          signal={runtime.signal}
          add={(file) => changeParts(parts, undefined, false, [file])}
          close={() => {
            restoreAttachmentFocus.current = true;
            setCapture(null);
          }}
        />
      )}
      {draft.recording && (
        <div className="message-recording-draft" aria-label="Запись в черновике">
          <Button
            type="button"
            variant="ghost"
            onClick={() =>
              setRecordRequest({ kind: draft.recording!.presentation, nonce: Date.now() })
            }
          >
            {draft.recording.presentation === 'voice' ? 'Голосовое сообщение' : 'Видеокружочек'} ·{' '}
            {Math.floor(draft.recording.duration)} с
          </Button>
          <Button
            type="button"
            variant="ghost"
            aria-label="Удалить запись из черновика"
            onClick={() => void runtime.discardRecording(id)}
          >
            <X />
          </Button>
        </div>
      )}
      <form
        className="dialog-composer"
        onSubmit={(event): void => {
          event.preventDefault();
          void send();
        }}
      >
        {runtime.device?.attachments && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            ref={attachmentToggle}
            aria-label="Прикрепить файлы"
            aria-haspopup="dialog"
            aria-expanded={picker}
            disabled={busy || conflict}
            onClick={() => {
              setPanel(false);
              setPicker(true);
            }}
          >
            <Paperclip />
          </Button>
        )}
        <textarea
          ref={field}
          value={text}
          rows={1}
          placeholder={parts.length ? 'Добавить подпись…' : 'Сообщение'}
          aria-label="Сообщение"
          disabled={runtime.isUpdating()}
          readOnly={busy}
          aria-busy={busy}
          onBlur={(): void => {
            returnFocus.current = false;
          }}
          onChange={(event): void => {
            current.current = event.target.value;
            dirty.current = true;
            setText(current.current);
            setError('');
          }}
          onKeyDown={(event): void => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }

            if (
              event.key === 'ArrowUp' &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey &&
              !event.repeat &&
              !current.current.length &&
              !panel &&
              !busy &&
              !conflict &&
              !runtime.isUpdating() &&
              editLast()
            ) {
              event.preventDefault();

              return;
            }

            if (
              event.key === 'Enter' &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey &&
              (event.shiftKey || matchMedia('(min-width: 801px)').matches)
            ) {
              event.preventDefault();

              if (!event.repeat) {
                void send();
              }
            }
          }}
        />
        <Button
          variant="ghost"
          size="icon"
          type="button"
          ref={toggle}
          className="dialog-icon"
          aria-label="Открыть стикеры"
          aria-expanded={panel}
          onClick={(): void => setPanel(!panel)}
        >
          <Smile size={23} />
        </Button>
        {runtime.device?.attachments && (
          <MessageRecorder
            key={id}
            runtime={runtime}
            id={id}
            draft={draft}
            disabled={busy || conflict || runtime.isUpdating()}
            showTrigger={!text.trim() && !parts.length}
            request={recordRequest}
            beforeOpen={save}
            onPrepared={prepared}
          />
        )}
        {(!!text.trim() || !!parts.length) && (
          <Button
            size="icon"
            type="submit"
            className="dialog-send"
            disabled={busy || conflict || (!text.trim() && !parts.length)}
            aria-label="Отправить сообщение"
            onMouseDown={(event): void => event.preventDefault()}
          >
            <ArrowUp size={23} />
          </Button>
        )}
      </form>
    </div>
  );
}
