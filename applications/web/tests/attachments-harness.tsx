import '../src/shared/ui/tokens.css';
import '../src/features/dialogs/dialogs.css';

import { BackendApi } from '@gchat/backend-api';
import { createRoot } from 'react-dom/client';

import { AttachmentContent } from '../src/features/dialogs/AttachmentContent';
import { BrowserAttachmentMedia } from '../src/shared/device/attachment-media';
import { BrowserAttachments, type MediaView } from '../src/shared/device/attachments';
import { DeviceFiles } from '../src/shared/device/files';
import { StorageArea } from '../src/shared/device/storage';
import { messageSchema } from '../src/shared/dialogs/model';
import { DialogRuntime } from '../src/shared/dialogs/runtime';
import { IndexedDialogStorage } from '../src/shared/dialogs/storage';
import { makeDevice } from './device-harness';
import { bridge, storage } from './storage-harness';

const id = (n: number): string => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const picture = '/tests/pixel.png';
const views: MediaView[] = [
  { kind: 'image', state: 'ready', source: picture },
  { kind: 'video', state: 'ready', source: '/fixture/video.mp4', poster: picture },
  { kind: 'audio', state: 'ready', source: '/fixture/audio.mp3' },
  { kind: 'image', state: 'processing' },
  { kind: 'video', state: 'failed' },
  { kind: 'audio', state: 'unsupported' },
  { kind: 'file' },
];
const device = makeDevice();
const media = new BrowserAttachmentMedia(
  (target) => views[Number(target.attachment_id.slice(-2)) - 10],
);
const files = new DeviceFiles(bridge, storage, () => new AbortController().signal);
const testDevice = {
  ...device,
  files,
  storage,
  attachments: new BrowserAttachments(files, storage, media),
};
const scope = {
  serverOrigin: location.origin,
  accountId: id(1),
  deviceId: id(2),
  sessionId: id(3),
};
const dialogId = id(4);
const message = messageSchema.parse({
  message_id: id(5),
  client_message_id: id(6),
  dialog_id: dialogId,
  sender_id: scope.accountId,
  sequence: 1,
  created_at: 'now',
  content: { kind: 'text', text: 'fixture' },
  status: 'sent',
  parts: views.map((_, index) => ({ kind: 'attachment', index })),
  attachments: views.map((v, index) => ({
    id: id(index + 10),
    size: 12,
    name: v.kind + '-' + index,
  })),
});
const api = new BackendApi({
  baseUrl: location.origin + '/fixture',
  getAccessToken: () => 'fixture',
});

interface Harness {
  recover(): void;
  discard(): Promise<void>;
  copies(): Promise<number>;
  counts(): Promise<[number, number]>;
  pick(): Promise<void>;
  send(): Promise<void>;
  names(): Promise<string[] | undefined>;
  download(size: number): Promise<void>;
}

export async function start(): Promise<Harness> {
  const store = await IndexedDialogStorage.open(scope);
  const runtime = new DialogRuntime(
    scope,
    store,
    async (operation) => {
      const { data } = await operation(api);

      return data;
    },
    testDevice,
  );

  await runtime.storage.change(dialogId, 'permissions', ({ record }) => {
    record.permissions = { can_send: true, can_read: true };
  });
  const root = createRoot(document.querySelector('main')!);

  root.render(
    <AttachmentContent
      runtime={runtime}
      message={message}
      canRead
      content={(p) => (p.kind === 'text' ? p.text : null)}
    />,
  );

  return {
    recover: () => runtime.select(dialogId, false),
    discard: async () => {
      const { record } = await runtime.storage.read(dialogId);
      const pending = record.outbox[0];

      if (pending) {
        await runtime.discardPending(dialogId, pending.client_message_id);
      }
    },
    copies: async () => {
      const root = await storage.getRoot(StorageArea.Data);
      const { entries } = await files.list(root, { cursor: null, limit: 200 });
      let count = 0;

      for (const entry of entries.filter((item) => item.ref.name.startsWith('dialog-files-'))) {
        const { entries: children } = await files.list(entry.ref, { cursor: null, limit: 200 });

        count += children.length;
      }

      return count;
    },
    counts: async () => {
      const { record, messages } = await runtime.storage.read(dialogId);

      return [record.outbox.length, messages.length];
    },
    pick: async () => {
      const selected = await files.pick({ multiple: true, accept: [], access: 'import' });
      const { record } = await runtime.storage.read(dialogId);

      if ('value' in selected) {
        const { value } = selected;

        try {
          await runtime.changeComposition(
            dialogId,
            record.draft.revision,
            record.draft.composition ?? [],
            value,
          );
        } finally {
          await Promise.all(value.map((item) => files.forgetAccess(item.ref)));
        }
      }
    },
    send: async () => {
      const { record } = await runtime.storage.read(dialogId);

      await runtime.sendComposition(dialogId, record.draft.revision, () => {});
    },
    download: (size: number) =>
      runtime.download(
        { ...message, attachments: [{ id: id(10), name: 'export.bin', size }] },
        0,
        new AbortController().signal,
      ),
    names: async () => {
      const { record } = await runtime.storage.read(dialogId);

      return record.draft.composition?.map((p) => (p.kind === 'file' ? p.name : p.kind));
    },
  };
}
