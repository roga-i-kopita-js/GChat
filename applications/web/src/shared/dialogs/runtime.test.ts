import type { ApiResult, BackendApi } from '@gchat/backend-api';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeviceCore } from '../device';
import {
  type DialogMessage,
  type DraftPart,
  emptyRecord,
  type ReplyInfo,
  type StoredDialog,
} from './model';
import { DialogRuntime } from './runtime';
import type { DialogStorage } from './storage';

function fixture(device?: DeviceCore): {
  runtime: DialogRuntime;
  store: any;
  api: any;
  saved(): StoredDialog;
} {
  let saved: StoredDialog = { record: emptyRecord(), messages: [] };

  saved.record.permissions = { can_send: true, can_read: true };
  saved.record.draft = { text: 'Original', revision: 1, reply_to: null };
  const store: DialogStorage = {
    scope: {
      serverOrigin: 'https://test.invalid',
      accountId: 'account',
      deviceId: 'device',
      sessionId: 'session',
    },
    epoch: 1,
    adapter: 'sqlite',
    read: async (): Promise<StoredDialog> => structuredClone(saved),
    list: async () => (saved.record.dialog ? [structuredClone(saved.record.dialog)] : []),
    change: vi.fn(async (_id, _command, update): Promise<StoredDialog> => {
      const next = structuredClone(saved);

      update(next);
      saved = next;

      return structuredClone(saved);
    }),
    close: (): void => {},
    purge: async (): Promise<void> => {},
  };
  const api = { dialogsSendMessage: vi.fn() };
  const request = async <T>(
    operation: (client: BackendApi) => Promise<ApiResult<T>>,
  ): Promise<T> => {
    const { data: resultData } = await operation(api as unknown as BackendApi);

    return resultData;
  };
  const runtime = new DialogRuntime(store.scope, store, request, device);

  vi.spyOn(runtime, 'sync').mockResolvedValue();
  vi.stubGlobal('navigator', {
    locks: {
      request: async (
        _name: unknown,
        _options: unknown,
        operation: () => Promise<unknown>,
      ): Promise<unknown> => operation(),
    },
  });

  return { runtime, store, api, saved: (): StoredDialog => saved };
}
afterEach((): void => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('attachment cache access scope', () => {
  const message = {
    dialog_id: 'dialog',
    message_id: 'message',
    attachments: [{ id: 'attachment', name: 'photo.webp', size: 4 }],
  } as DialogMessage;

  it('shares a scope across readers and invalidates it when the runtime stops', () => {
    const { runtime } = fixture();
    const first = runtime.attachmentReader(message, 0);
    const next = runtime.attachmentReader(message, 0);

    expect(first.scope).toBe(next.scope);
    expect(first.scope.aborted).toBe(false);
    runtime.stop();
    expect(first.scope.aborted).toBe(true);
  });
  it('invalidates hidden attachments when a committed view loses read access', async () => {
    const { runtime, store } = fixture();
    const first = runtime.attachmentReader(message, 0);

    await store.change('dialog', 'commitMetadata', ({ record }: StoredDialog) => {
      record.permissions = { can_read: false, can_send: false };
    });
    await runtime.view('dialog');
    expect(first.scope.aborted).toBe(true);
    await store.change('dialog', 'commitMetadata', ({ record }: StoredDialog) => {
      record.permissions = { can_read: true, can_send: true };
    });
    const next = runtime.attachmentReader(message, 0);

    expect(next.scope).not.toBe(first.scope);
    expect(next.scope.aborted).toBe(false);
    runtime.stop();
  });
});

describe('durable dialog sends', (): void => {
  it('saves immutable UUID/content before HTTP and manually retries the same logical send', async (): Promise<void> => {
    const f = fixture();
    const prepared = vi.fn();

    f.api.dialogsSendMessage.mockImplementationOnce(async ({ body }: any): Promise<never> => {
      expect(prepared).toHaveBeenCalledWith(body.client_message_id);
      expect(f.saved().record.outbox[0]).toMatchObject({
        client_message_id: body.client_message_id,
        content: body.content,
        state: 'sending',
      });

      throw new TypeError('network');
    });

    await expect(
      f.runtime.send('dialog', { kind: 'text', text: 'Original' }, 1, prepared),
    ).rejects.toThrow('network');
    const pending = f.saved().record.outbox[0]!;

    expect(pending.state).toBe('unknown');
    expect(f.saved().record.draft.text).toBe('');
    expect(f.api.dialogsSendMessage).toHaveBeenCalledOnce();
    f.api.dialogsSendMessage.mockResolvedValueOnce({
      data: {
        message: {
          message_id: crypto.randomUUID(),
          dialog_id: crypto.randomUUID(),
          client_message_id: pending.client_message_id,
          sender_id: crypto.randomUUID(),
          sequence: 1,
          created_at: new Date().toISOString(),
          content: pending.content,
          status: 'sent',
          version: 1,
          edited_at: null,
          edit_sequence: 0,
          last_edit_id: null,
          forward: null,
          reply: null,
          reaction_version: 0,
          reaction_sequence: 0,
          reactions: [],
          own_reaction_states: [],
          actions_verified: true,
        },
      },
    });
    await f.runtime.resend('dialog', pending.client_message_id);
    expect(f.api.dialogsSendMessage.mock.calls[1][0].body).toEqual(
      f.api.dialogsSendMessage.mock.calls[0][0].body,
    );
    expect(f.saved().record.outbox).toHaveLength(0);
    expect(f.saved().messages).toHaveLength(1);
    expect(f.saved().record.sync_sequence).toBe(0);
    f.runtime.stop();
  });
  it('flushes a dirty draft under its existing update lease without requesting a lock behind an updater', async (): Promise<void> => {
    const f = fixture();
    const internal: any = f.runtime;
    const flush = vi.fn(async (): Promise<void> => {
      await f.runtime.draft('dialog', 'Saved before update', 1);
    });
    const remove = f.runtime.protectDraft(flush);

    internal.prepareUpdate();
    await vi.waitFor((): void => {
      expect(f.saved().record.draft.text).toBe('Saved before update');
    });
    expect(flush).toHaveBeenCalledOnce();
    remove();
    f.runtime.stop();
  });
  it('does not duplicate a prepared send when a storage fallback repeats its mutation after an unknown local commit', async (): Promise<void> => {
    const f = fixture();
    const original = f.store.change.getMockImplementation();

    f.store.change.mockImplementationOnce(
      async (
        id: string,
        command: string,
        update: (value: StoredDialog) => void,
      ): Promise<StoredDialog> =>
        original(id, command, (value: StoredDialog): void => {
          update(value);
          update(value);
        }),
    );
    f.api.dialogsSendMessage.mockRejectedValueOnce(new TypeError('network'));

    await expect(f.runtime.send('dialog', { kind: 'text', text: 'Original' }, 1)).rejects.toThrow(
      'network',
    );
    expect(f.saved().record.outbox).toHaveLength(1);
    expect(f.saved().record.draft.revision).toBe(2);
    f.runtime.stop();
  });
  it('never sends when durable preparation fails and preserves a sticker draft', async (): Promise<void> => {
    const f = fixture();

    f.store.change.mockRejectedValueOnce(new Error('disk full'));

    await expect(f.runtime.send('dialog', { kind: 'text', text: 'Original' }, 1)).rejects.toThrow(
      'disk full',
    );
    expect(f.api.dialogsSendMessage).not.toHaveBeenCalled();
    expect(f.saved().record.draft.text).toBe('Original');
    f.api.dialogsSendMessage.mockRejectedValueOnce(new TypeError('network'));

    await expect(
      f.runtime.send('dialog', { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' }),
    ).rejects.toThrow();
    expect(f.saved().record.draft).toEqual({ text: 'Original', revision: 1, reply_to: null });
    f.runtime.stop();
  });
});

describe('dialog list previews', (): void => {
  it('loads content with list metadata, clears denied previews and never fetches history or sends read', async (): Promise<void> => {
    const f = fixture();
    const id = crypto.randomUUID();
    const last = {
      message_id: crypto.randomUUID(),
      dialog_id: id,
      client_message_id: crypto.randomUUID(),
      sender_id: crypto.randomUUID(),
      sequence: 1,
      created_at: new Date().toISOString(),
      content: { kind: 'text', text: 'Полный текст\n😀 ' + 'т'.repeat(1000) },
      status: 'sent',
      version: 1,
      edited_at: null,
      edit_sequence: 0,
      last_edit_id: null,
      forward: null,
      reply: null,
      reaction_version: 0,
      reaction_sequence: 0,
      reactions: [],
      own_reaction_states: [],
      actions_verified: true,
    };
    const dialog = {
      dialog_id: id,
      peer_id: last.sender_id,
      peer_display_name: 'Peer',
      created_at: last.created_at,
      last_message_at: last.created_at,
      last_message: last,
      last_sequence: 1,
      last_read_sequence: 0,
      peer_last_read_sequence: 0,
      has_unread_messages: true,
    };

    f.api.dialogsList = vi.fn().mockResolvedValue({ data: { dialogs: [dialog], has_more: false } });
    f.api.dialogsHistory = vi.fn();
    f.api.dialogsRead = vi.fn();

    try {
      await f.runtime.refreshList();
      const [preview] = await f.runtime.list();

      expect(preview?.last_message).toEqual(last);
      expect(f.saved().record.sync_sequence).toBe(0);
      f.api.dialogsList.mockResolvedValue({
        data: { dialogs: [{ ...dialog, last_message: null }], has_more: false },
      });
      await f.runtime.refreshList();
      const [cleared] = await f.runtime.list();

      expect(cleared?.last_message).toBeNull();
      expect(f.api.dialogsHistory).not.toHaveBeenCalled();
      expect(f.api.dialogsRead).not.toHaveBeenCalled();
      expect(f.saved().record.read).toBe(0);
    } finally {
      f.runtime.stop();
    }
  });
});

it('does not request a scroll or start HTTP when the outbox cannot be saved', async (): Promise<void> => {
  const f = fixture();
  const prepared = vi.fn();

  f.store.change.mockRejectedValueOnce(new Error('storage unavailable'));

  await expect(
    f.runtime.send('dialog', { kind: 'text', text: 'Original' }, 1, prepared),
  ).rejects.toThrow('storage unavailable');
  expect(prepared).not.toHaveBeenCalled();
  expect(f.api.dialogsSendMessage).not.toHaveBeenCalled();
});

describe('reply drafts and durable sends', () => {
  const reply = (): ReplyInfo => ({
    message_id: crypto.randomUUID(),
    sequence: 1,
    version: 1,
    sender_id: crypto.randomUUID(),
    sender_display_name: 'Peer',
    content: { kind: 'text' as const, text: 'source' },
  });

  it('flushes typed text before selecting a reply and cancels only the selection', async () => {
    const f = fixture();
    const remove = f.runtime.protectDraft(async () => {
      await f.runtime.draft('dialog', 'unsaved text', 1);
    });
    const target = reply();

    await f.runtime.chooseReply('dialog', target);
    remove();
    expect(f.saved().record.draft).toMatchObject({ text: 'unsaved text', reply_to: target });
    await f.runtime.chooseReply('dialog', null);
    expect(f.saved().record.draft).toMatchObject({ text: 'unsaved text', reply_to: null });
    f.runtime.stop();
  });
  it('prepares the quote with the text before HTTP and preserves it after an unknown result', async () => {
    const f = fixture();
    const target = reply();

    await f.runtime.chooseReply('dialog', target);
    f.api.dialogsSendMessage.mockRejectedValueOnce(new TypeError('network'));
    await expect(f.runtime.send('dialog', { kind: 'text', text: 'Original' }, 2)).rejects.toThrow(
      'network',
    );
    expect(f.saved().record.draft).toMatchObject({ text: '', reply_to: null });
    expect(f.saved().record.outbox[0]).toMatchObject({ reply: target, state: 'unknown' });
    expect(f.api.dialogsSendMessage.mock.calls[0][0].body.reply_to).toEqual({
      message_id: target.message_id,
      expected_version: 1,
    });
    f.runtime.stop();
  });
  it('consumes the reply for a sticker while retaining the text and does not clear it when prepare fails', async () => {
    const f = fixture();
    const target = reply();

    await f.runtime.chooseReply('dialog', target);
    f.store.change.mockRejectedValueOnce(new Error('disk full'));
    await expect(
      f.runtime.send('dialog', { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' }, 2),
    ).rejects.toThrow('disk full');
    expect(f.saved().record.draft.reply_to).toEqual(target);
    f.api.dialogsSendMessage.mockRejectedValueOnce(new TypeError('network'));
    await expect(
      f.runtime.send('dialog', { kind: 'sticker', sticker_id: 'animal-pals-v1-cat' }, 2),
    ).rejects.toThrow('network');
    expect(f.saved().record.draft).toMatchObject({ text: 'Original', reply_to: null });
    expect(f.saved().record.outbox[0].reply).toEqual(target);
    f.runtime.stop();
  });
});

describe('discarding local pending messages', () => {
  for (const state of ['unknown', 'rejected'] as const) {
    it('discards a ' + state + ' attempt without retrying or losing the next draft', async () => {
      const f = fixture();
      const firstId = crypto.randomUUID();
      const secondId = crypto.randomUUID();
      const pending = {
        client_message_id: firstId,
        operation: 'send' as const,
        content: { kind: 'text' as const, text: 'Old attempt' },
        reply: null,
        created_at: new Date().toISOString(),
        state,
        error: 'old failure',
      };

      await f.store.change('dialog', 'markAttempt', ({ record }: StoredDialog) => {
        record.outbox = [pending, { ...pending, client_message_id: secondId }];
      });
      const before = structuredClone(f.saved());

      await f.runtime.discardPending('dialog', firstId);
      expect(f.saved().record.outbox).toEqual([before.record.outbox[1]]);
      expect(f.saved().record.draft).toEqual(before.record.draft);
      expect(f.saved().messages).toEqual(before.messages);
      expect(f.api.dialogsSendMessage).not.toHaveBeenCalled();
      await f.runtime.discardPending('dialog', firstId);
      await f.runtime.resend('dialog', firstId);
      expect(f.api.dialogsSendMessage).not.toHaveBeenCalled();
      f.runtime.stop();
    });
  }

  it('keeps an active send until it finishes instead of discarding it', async () => {
    const f = fixture();
    let rejectSend: ((error: Error) => void) | undefined;

    f.api.dialogsSendMessage.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    const send = f.runtime.send('dialog', { kind: 'text', text: 'Original' }, 1);
    const failedSend = expect(send).rejects.toThrow('network');

    await vi.waitFor(() => expect(f.saved().record.outbox[0]?.state).toBe('sending'));
    const id = f.saved().record.outbox[0]!.client_message_id;

    await expect(f.runtime.discardPending('dialog', id)).rejects.toMatchObject({
      code: 'STORAGE_CONFLICT',
    });
    expect(f.saved().record.outbox).toHaveLength(1);
    rejectSend!(new TypeError('network'));
    await failedSend;
    await f.runtime.discardPending('dialog', id);
    expect(f.saved().record.outbox).toHaveLength(0);
    expect(f.api.dialogsSendMessage).toHaveBeenCalledOnce();
    f.runtime.stop();
  });

  it('collects discarded attachment copies while keeping files referenced by the new draft', async () => {
    const collect = vi.fn(async () => {});
    const withCopies = vi.fn(async (_bucket: string, task: () => Promise<void>) => task());
    const device = { attachments: { collect, withCopies } } as unknown as DeviceCore;
    const f = fixture(device);
    const clientId = crypto.randomUUID();
    const local = (name: string): Extract<DraftPart, { kind: 'file' }> => ({
      kind: 'file' as const,
      name,
      size: 4,
      ref: {
        id: crypto.randomUUID(),
        name,
        kind: 'file' as const,
        persistence: 'persistent' as const,
      },
    });
    const shared = local('shared-copy');
    const removed = local('old-copy');

    await f.store.change('dialog', 'markAttempt', ({ record }: StoredDialog) => {
      record.draft.composition = [shared];
      record.outbox = [
        {
          client_message_id: clientId,
          operation: 'send',
          content: { kind: 'text', text: 'Files' },
          reply: null,
          composition: [shared, removed],
          created_at: new Date().toISOString(),
          state: 'unknown',
          error: null,
        },
      ];
    });
    await f.runtime.discardPending('dialog', clientId);
    expect(f.saved().record.outbox).toHaveLength(0);
    expect(f.saved().record.draft.composition).toEqual([shared]);
    expect(withCopies).toHaveBeenCalledWith('upload-' + clientId, expect.any(Function));
    expect(collect).toHaveBeenCalledWith(expect.any(String), new Set(['shared-copy']));
    expect(f.api.dialogsSendMessage).not.toHaveBeenCalled();
    f.runtime.stop();
  });
});
