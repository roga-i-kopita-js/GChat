import { ArrowDown, ArrowUp, FileText, ListOrdered, TextQuote, X } from 'lucide-react';
import type { JSX } from 'react';
import { useState } from 'react';

import type { DraftPart } from '../../shared/dialogs/model';
import { Button } from '../../shared/ui';
import { stickers } from './stickers';

export function attachmentSize(bytes: number): string {
  let value = bytes;
  let unit = 'Б';

  if (bytes >= 1_000_000) {
    value = bytes / 1_000_000;
    unit = 'МБ';
  } else if (bytes >= 1_000) {
    value = bytes / 1_000;
    unit = 'КБ';
  }

  return value.toLocaleString('ru', { maximumFractionDigits: 1 }) + ' ' + unit;
}

export function DraftAttachment({ part }: { part: DraftPart }): JSX.Element {
  let label = 'Стикер';
  let detail = 'Стикер';

  if (part.kind === 'file') {
    label = part.name;

    if (part.presentation) {
      label = part.presentation === 'voice' ? 'Голосовое сообщение' : 'Видеосообщение';
    }

    detail = attachmentSize(part.size);
  } else if (part.kind === 'text') {
    label = part.text;
    detail = 'Текст';
  }

  return (
    <>
      <span className="attachment-draft-icon" aria-hidden="true">
        {part.kind === 'file' && <FileText />}
        {part.kind === 'text' && <TextQuote />}
        {part.kind === 'sticker' && <img src={stickers[part.sticker_id].url} alt="" />}
      </span>
      <span className="attachment-draft-copy">
        <span className="attachment-draft-name" title={label}>
          {label}
        </span>
        <small>{detail}</small>
      </span>
    </>
  );
}

export function AttachmentDraft({
  parts,
  busy,
  hasText,
  change,
  appendText,
}: {
  parts: DraftPart[];
  busy: boolean;
  hasText: boolean;
  change(parts: DraftPart[], focus?: boolean): void;
  appendText(): void;
}): JSX.Element {
  const [ordering, setOrdering] = useState(false);
  const files = parts.filter((p) => p.kind === 'file');
  const size = files.reduce((n, file) => n + file.size, 0);

  function move(index: number, direction: number): void {
    const next = [...parts];

    [next[index], next[index + direction]] = [next[index + direction], next[index]];
    change(next);
  }

  return (
    <section className="attachment-draft" aria-label="Части сообщения" aria-busy={busy}>
      <div className="attachment-draft-header">
        <div className="attachment-draft-summary" role="status">
          <strong>Выбрано файлов: {files.length}</strong>
          <small>{attachmentSize(size)} / 100 МБ</small>
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Изменить порядок"
          aria-pressed={ordering}
          disabled={busy}
          onClick={() => setOrdering(!ordering)}
        >
          <ListOrdered aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Убрать все части"
          disabled={busy}
          onClick={() => change([], true)}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      <ol className="attachment-draft-list">
        {parts.map((part, i) => (
          <li key={part.kind === 'file' ? part.ref.id : i}>
            <div className="attachment-draft-row">
              <DraftAttachment part={part} />
              <Button
                variant="ghost"
                size="icon"
                aria-label={
                  part.kind === 'file' ? 'Убрать ' + part.name : 'Удалить часть ' + (i + 1)
                }
                disabled={busy}
                onClick={() =>
                  change(
                    parts.filter((_, n) => n !== i),
                    true,
                  )
                }
              >
                <X aria-hidden="true" />
              </Button>
            </div>
            {ordering && (
              <div className="attachment-draft-order">
                <span>Часть {i + 1}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={'Передвинуть часть ' + (i + 1) + ' выше'}
                  disabled={busy || i === 0}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp aria-hidden="true" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={'Передвинуть часть ' + (i + 1) + ' ниже'}
                  disabled={busy || i === parts.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown aria-hidden="true" />
                </Button>
              </div>
            )}
          </li>
        ))}
      </ol>
      {ordering && hasText && (
        <Button variant="ghost" disabled={busy} onClick={appendText}>
          Добавить текст в список
        </Button>
      )}
    </section>
  );
}
