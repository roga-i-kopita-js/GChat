import { Camera, CirclePlay, FileText, Images, Mic, Video } from 'lucide-react';
import type { JSX } from 'react';

import { Button, Modal } from '../../shared/ui';

export function AttachmentPicker({
  choose,
  close,
}: {
  choose(kind: 'media' | 'files' | 'photo' | 'video' | 'voice' | 'video_note'): void;
  close(): void;
}): JSX.Element {
  return (
    <Modal title="Прикрепить" close={close}>
      <div className="attachment-picker">
        <Button variant="ghost" onClick={() => choose('media')}>
          <span className="attachment-choice-icon" aria-hidden="true">
            <Images />
          </span>
          Фото и видео
        </Button>
        <Button variant="ghost" onClick={() => choose('files')}>
          <span className="attachment-choice-icon" aria-hidden="true">
            <FileText />
          </span>
          Файлы
        </Button>
        <Button variant="ghost" onClick={() => choose('photo')}>
          <span className="attachment-choice-icon" aria-hidden="true">
            <Camera />
          </span>
          Сфотографировать
        </Button>
        <Button variant="ghost" onClick={() => choose('video')}>
          <span className="attachment-choice-icon" aria-hidden="true">
            <Video />
          </span>
          Записать видео
        </Button>
        <Button variant="ghost" onClick={() => choose('voice')}>
          <span className="attachment-choice-icon" aria-hidden="true">
            <Mic />
          </span>
          Голосовое сообщение
        </Button>
        <Button variant="ghost" onClick={() => choose('video_note')}>
          <span className="attachment-choice-icon" aria-hidden="true">
            <CirclePlay />
          </span>
          Видеокружочек
        </Button>
        <p>До 100 МБ вложений в одном сообщении</p>
      </div>
    </Modal>
  );
}
