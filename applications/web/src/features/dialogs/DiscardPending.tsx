import type { JSX } from 'react';
import { useEffect, useRef, useState } from 'react';

import { dialogError, type DialogRuntime } from '../../shared/dialogs/runtime';
import { Button, Modal } from '../../shared/ui';

export function DiscardPending({
  runtime,
  id,
  clientId,
  anchor,
  close,
}: {
  runtime: DialogRuntime;
  id: string;
  clientId: string;
  anchor: HTMLElement;
  close(): void;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(true);
  const focus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    active.current = true;

    return () => {
      active.current = false;

      if (focus.current?.isConnected && document.hasFocus()) {
        focus.current.focus({ preventScroll: true });
      }
    };
  }, []);

  function cancel(): void {
    if (!busy) {
      focus.current = anchor;
      close();
    }
  }

  async function discard(): Promise<void> {
    if (busy) {
      return;
    }

    setBusy(true);
    setError('');
    const field = anchor
      .closest('.dialog-room')
      ?.querySelector<HTMLTextAreaElement>('.dialog-composer textarea');

    try {
      await runtime.discardPending(id, clientId);

      if (active.current && !runtime.signal.aborted) {
        focus.current = field ?? null;
        close();
      }
    } catch (cause) {
      if (active.current && !runtime.signal.aborted) {
        setError(dialogError(cause));
      }
    } finally {
      if (active.current) {
        setBusy(false);
      }
    }
  }

  return (
    <Modal title="Убрать с устройства?" close={cancel}>
      <p>Попытка отправки и её локальные файлы будут удалены с этого устройства.</p>
      <p>Если сообщение уже сохранилось на сервере, оно останется у участников переписки.</p>
      {error && <p role="alert">{error}</p>}
      <div className="modal-actions">
        <Button variant="secondary" disabled={busy} onClick={cancel}>
          Отмена
        </Button>
        <Button tone="danger" disabled={busy} onClick={() => void discard()}>
          Убрать
        </Button>
      </div>
    </Modal>
  );
}
