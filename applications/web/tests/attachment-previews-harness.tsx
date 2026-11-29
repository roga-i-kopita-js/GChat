import '../src/shared/ui/tokens.css';
import '../src/features/dialogs/dialogs.css';

import { BackendApi } from '@gchat/backend-api';
import { createRoot } from 'react-dom/client';

import { AttachmentContent } from '../src/features/dialogs/AttachmentContent';
import { AttachmentPreviews } from '../src/shared/device/attachment-preview';
import { BrowserAttachments } from '../src/shared/device/attachments';
import { messageSchema } from '../src/shared/dialogs/model';
import { DialogRuntime } from '../src/shared/dialogs/runtime';
import { IndexedDialogStorage } from '../src/shared/dialogs/storage';
import { makeDevice } from './device-harness';
import { storage } from './storage-harness';

const id = (n: number): string => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

export async function start(
  size: number,
  album = 0,
  video = false,
  presentation?: 'voice' | 'video_note',
  apiOrigin = location.origin,
): Promise<{ stop(): void; deny(): Promise<void>; hide(): void; show(): void }> {
  const device = makeDevice();
  const media = new AttachmentPreviews();
  const scope = {
    serverOrigin: location.origin,
    accountId: id(1),
    deviceId: id(2),
    sessionId: id(3),
  };
  const api = new BackendApi({
    baseUrl: apiOrigin + '/fixture',
    getAccessToken: () => 'fixture',
  });
  const testDevice = {
    ...device,
    attachments: new BrowserAttachments(device.files, storage, media),
  };
  const runtime = new DialogRuntime(
    scope,
    await IndexedDialogStorage.open(scope),
    async (operation) => {
      const { data } = await operation(api);

      return data;
    },
    testDevice,
  );
  let attachments = album
    ? Array.from({ length: album }, (_, index) => ({
        id: id(index === 0 ? 10 : index + 11),
        name: index === 0 ? 'Фото.webp' : `Фото ${index + 1}.webp`,
        size: 128000,
      }))
    : [
        { id: id(10), name: 'Фото.webp', size: 80000 },
        { id: id(11), name: 'Две страницы.pdf', size },
        { id: id(12), name: 'Другое фото.webp', size: 80000 },
      ];

  if (video) {
    attachments = [{ id: id(10), name: 'Ролик.mp4', size }];
  }

  const message = messageSchema.parse({
    message_id: id(5),
    client_message_id: id(6),
    dialog_id: id(4),
    sender_id: id(1),
    sequence: 1,
    created_at: 'now',
    content: { kind: 'text', text: 'fixture' },
    status: 'sent',
    parts: attachments.map((_, index) => ({
      kind: 'attachment',
      index,
      ...(presentation ? { presentation } : {}),
    })),
    attachments,
  });

  document.body.style.margin = '0';
  document.body.style.background = 'var(--ui-canvas-background)';
  document.body.style.fontFamily = 'var(--ui-font-family)';
  const root = createRoot(document.querySelector('main')!);
  const render = (canRead: boolean): void =>
    root.render(
      <div className="dialog-message-row own">
        <div className="dialog-message-container">
          <article className="dialog-message">
            <AttachmentContent
              runtime={runtime}
              message={message}
              canRead={canRead}
              content={() => null}
            />
            <div className="dialog-message-meta">12:42 · ✓✓</div>
          </article>
        </div>
      </div>,
    );

  render(true);

  return {
    stop: () => {
      root.unmount();
      runtime.stop();
    },
    deny: async () => {
      await runtime.storage.change(id(4), 'commitMetadata', ({ record }) => {
        record.permissions = { can_read: false, can_send: false };
      });
      await runtime.view(id(4));
      render(false);
    },
    hide: () => root.render(null),
    show: () => render(true),
  };
}
