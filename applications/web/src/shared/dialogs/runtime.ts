import type { MessageDto, SetReactionDto } from '@gchat/backend-api';
import { ApiError, type ApiResult, type BackendApi } from '@gchat/backend-api';
import { normalizeReaction } from '@gchat/dialog-assets';
import { z } from 'zod';

import { retryAfter } from '../api/client';
import type { DeviceCore } from '../device/api';
import type { AttachmentReader } from '../device/attachment-preview';
import { DeviceError, type Metadata } from '../device/contract';
import { deviceErrorMessage } from '../device/messages';
import { prepareUpdate, updateChannel, updateLock, updateRequested } from '../pwa-update';
import { DialogModels } from './live-models';
import type { DialogMessage, DialogRecord, RecordedDraft, ReplyInfo } from './model';
import { type DraftPart, validateComposition } from './model';
import {
  commitEdits,
  commitPage,
  commitReactions,
  dialogSchema,
  type DialogSummary,
  eventSchema,
  isStickerId,
  mergeMessages,
  mergeMetadata,
  type MessageInput,
  networkMessage,
  outboxSchema,
  type PendingMessage,
  type Scope,
  StorageError,
  type StoredDialog,
  visibleMessages,
} from './model';
import { type DialogStorage, readDeadline } from './storage';

function isReactionEmoji(value: string): value is SetReactionDto['emoji'] {
  return normalizeReaction(value) === value;
}

export interface DialogSnapshot {
  revision: number;
  status: 'starting' | 'ready' | 'error' | 'stopped';
  error: string | null;
  storageWarning: string | null;
}

export interface DialogView extends StoredDialog {
  error: string | null;
  syncing: boolean;
}

export class CompositionError extends Error {}

export class ForwardFailure extends Error {
  constructor(
    readonly targetId: string,
    readonly clientId: string,
    readonly reason: unknown,
  ) {
    super('FORWARD_PENDING');
  }
}

type Request = <T>(operation: (api: BackendApi) => Promise<ApiResult<T>>) => Promise<T>;
interface Selection {
  id: string;
  atBottom: boolean;
  openRead: boolean;
  shown: number;
}

export function dialogError(error: unknown): string {
  if (error instanceof DeviceError) {
    return deviceErrorMessage(error);
  }

  if (error instanceof CompositionError) {
    return error.message;
  }

  if (error instanceof StorageError) {
    if (error.code === 'STORAGE_CONFLICT') {
      return 'Данные изменились в другой вкладке. Обновите и повторите.';
    }

    if (error.code === 'STORAGE_VERSION_UNSUPPORTED') {
      return 'Обновите приложение для доступа к переписке.';
    }

    return 'Не удалось сохранить переписку на устройстве. Повторите попытку.';
  }

  if (error instanceof ApiError) {
    if (error.code === 'REACTION_VERSION_CONFLICT') {
      return 'Эта реакция уже изменена на другом устройстве. Проверьте её и нажмите снова.';
    }

    if (error.code === 'MESSAGE_OPERATION_CONFLICT') {
      return 'Этот идентификатор уже использован другой отправкой.';
    }

    if (error.code === 'MESSAGE_VERSION_CONFLICT') {
      return 'Сообщение уже изменено на другом устройстве.';
    }

    if (error.code === 'DIALOG_NOT_ALLOWED') {
      return 'Действие недоступно по текущим правам.';
    }

    if (error.code === 'NOT_FOUND') {
      return 'Диалог недоступен.';
    }

    if (error.status === 413) {
      return 'Слишком большое вложение. Допускается до 100 МБ на сообщение.';
    }

    if (error.code === 'DIALOGS_UPLOAD_IN_PROGRESS') {
      return 'Сервер ещё принимает эту отправку. Проверьте результат позднее.';
    }

    if (error.status === 503) {
      return 'Сервис временно недоступен. Повторите попытку позже.';
    }

    if (error.status === 429) {
      return 'Слишком много запросов. Повторите после паузы.';
    }

    if (error.code === 'VALIDATION_ERROR') {
      return 'Проверьте сообщение: до 4000 символов.';
    }
  }

  return 'Не удалось обновить переписку. Проверьте соединение и повторите.';
}

export function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();

  return new Promise((resolve, reject): void => {
    const abort = (): void => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(
      (): void => {
        signal.removeEventListener('abort', abort);
        resolve();
      },
      Math.max(0, ms),
    );

    signal.addEventListener('abort', abort, { once: true });
  });
}

/** One session cycle, independent of route mounting. No socket or refresh-token ownership. */
export class DialogRuntime {
  private readonly models = new DialogModels(this);

  listModel(): DialogModels['list'] {
    return this.models.list;
  }

  conversationModel(id: string): ReturnType<DialogModels['conversation']> {
    return this.models.conversation(id);
  }

  private state: DialogSnapshot = {
    revision: 0,
    status: 'starting',
    error: null,
    storageWarning: null,
  };
  private listeners = new Set<() => void>();
  private controller = new AbortController();
  private networkController = new AbortController();
  private attachmentScopes = new Map<
    string,
    { controller: AbortController; signal: AbortSignal }
  >();
  private selected: Selection | null = null;
  private visibleSection = false;
  private channel?: BroadcastChannel;
  private busy = new Set<string>();
  private dirty = new Set<string>();
  private errors = new Map<string, string>();
  private metadataVersions = new Map<string, number>();
  private opening = new Map<string, Promise<string>>();
  private updating = false;
  private draftFlushers = new Map<() => Promise<void>, { held: boolean; release?: () => void }>();
  private listTask?: Promise<void>;
  private tasks = new Set<Promise<unknown>>();
  private nextGet = 0;
  private activeGets = 0;
  private getFinished = new Set<() => void>();
  private getQueue: Promise<void> = Promise.resolve();
  private nextRead = 0;
  private reading = false;
  private sendUntil = 0;
  private createUntil = 0;
  private getUntil = 0;
  private timer?: ReturnType<typeof setInterval>;
  private updateMonitor?: ReturnType<typeof setInterval>;
  private updates?: BroadcastChannel;
  private retries = new Map<string, ReturnType<typeof setTimeout>>();
  private retryCounts = new Map<string, number>();
  private stops: (() => void)[] = [];
  readonly positions = new Map<string, { index: number; offset: number; messageId?: string }>();
  listScroll = 0;

  constructor(
    readonly scope: Scope,
    readonly storage: DialogStorage,
    private readonly request: Request,
    readonly device?: DeviceCore,
  ) {}

  private get networkSignal(): AbortSignal {
    return AbortSignal.any([this.controller.signal, this.networkController.signal]);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  getSnapshot = (): DialogSnapshot => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);

    return (): void => {
      this.listeners.delete(listener);
    };
  };

  private changed(error?: string | null): void {
    if (this.signal.aborted) {
      return;
    }

    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      storageWarning: this.storage.warning ?? null,
      ...(error !== undefined ? { error } : {}),
    };

    for (const listener of this.listeners) {
      listener();
    }
  }

  isUpdating(): boolean {
    return this.updating;
  }

  protectDraft(flush: () => Promise<void>): () => void {
    const lease: { held: boolean; release?: () => void } = { held: false };

    this.draftFlushers.set(flush, lease);
    this.acquireDraftLease(flush, lease);

    return (): void => {
      this.draftFlushers.delete(flush);
      lease.release?.();
    };
  }

  private acquireDraftLease(
    flush: () => Promise<void>,
    lease: { held: boolean; release?: () => void },
  ): void {
    void (async () => {
      try {
        return await navigator.locks.request(
          updateLock,
          { mode: 'shared', signal: this.signal },
          async (): Promise<void> => {
            if (!this.draftFlushers.has(flush)) {
              return;
            }

            lease.held = true;
            await new Promise<void>((resolve): void => {
              lease.release = resolve;
            });
            lease.held = false;
          },
        );
      } catch (cause) {}
    })();
  }

  private prepareUpdate = (): void => {
    this.updating = true;
    this.networkController.abort();
    this.changed();

    for (const [flush, lease] of this.draftFlushers) {
      if (!lease.held) {
        continue;
      }

      void (async () => {
        try {
          await flush();

          lease.release?.();
        } catch (cause) {
          this.changed('Не удалось сохранить черновик перед обновлением. Повторите сохранение.');
        }
      })();
    }
  };

  private active(): boolean {
    return document.visibilityState === 'visible' && document.hasFocus();
  }

  private publish(id?: string): void {
    this.models.committed(id);
    this.changed();
    this.channel?.postMessage({
      type: 'changed',
      scope: this.scope,
      epoch: this.storage.epoch,
      id,
    });
  }

  private async tracked<T>(operation: () => Promise<T>): Promise<T> {
    const task = navigator.locks.request(
      updateLock,
      { mode: 'shared', signal: this.signal },
      async (): Promise<T> => {
        this.signal.throwIfAborted();

        if (this.updating) {
          throw new DOMException('Updating', 'AbortError');
        }

        return operation();
      },
    );

    this.tasks.add(task);
    void (async () => {
      try {
        try {
          return await task;
        } finally {
          this.tasks.delete(task);
        }
      } catch (cause) {}
    })();

    return task;
  }

  start(
    subscribe: (listener: (type: string, payload: unknown) => void) => () => void,
    refresh = true,
  ): void {
    this.channel = new BroadcastChannel('gchat-dialog-events');
    this.channel.onmessage = (event: MessageEvent<unknown>): void => {
      const envelope = z
        .object({
          type: z.string(),
          scope: z.object({
            serverOrigin: z.string(),
            accountId: z.string(),
            sessionId: z.string(),
            deviceId: z.string(),
          }),
          epoch: z.number(),
          id: z.string().optional(),
          until: z.number().optional(),
          group: z.string().optional(),
          event: z.unknown().optional(),
        })
        .safeParse(event.data);

      if (!envelope.success) {
        return;
      }

      const message = envelope.data;
      const scope = message.scope;

      if (
        scope.serverOrigin !== this.scope.serverOrigin ||
        scope.accountId !== this.scope.accountId ||
        scope.sessionId !== this.scope.sessionId ||
        scope.deviceId !== this.scope.deviceId ||
        message.epoch !== this.storage.epoch
      ) {
        return;
      }

      if (message.type === 'event') {
        this.event(message.event);
      } else if (message.type === 'cooldown' && message.until) {
        if (message.group === 'get') {
          this.getUntil = Math.max(this.getUntil, message.until);
        }

        if (message.group === 'read') {
          this.nextRead = Math.max(this.nextRead, message.until);
        }
      } else {
        this.models.committed(message.id);
        this.changed();
      }
    };
    this.stops.push(
      subscribe((type, payload): void => {
        const event = eventSchema.safeParse({ type, payload });

        if (!event.success) {
          return;
        }

        this.channel?.postMessage({
          type: 'event',
          scope: this.scope,
          epoch: this.storage.epoch,
          event: event.data,
        });
        this.event(event.data);
      }),
    );
    const foreground = (): void => {
      if (document.visibilityState === 'visible') {
        this.refresh();
      }

      if (!this.active() && this.selected) {
        this.selected.openRead = false;
      }

      if (this.active()) {
        void this.flushRead();
      }
    };
    const prepare = this.prepareUpdate;
    const finished = (): void => {
      this.updating = false;
      this.networkController = new AbortController();

      for (const [flush, lease] of this.draftFlushers) {
        if (!lease.held) {
          this.acquireDraftLease(flush, lease);
        }
      }

      this.refresh();
    };

    this.updates = new BroadcastChannel(updateChannel);
    this.updates.onmessage = (event: MessageEvent<unknown>): void => {
      if (event.data === 'prepare') {
        this.prepareUpdate();
      }
    };
    this.updateMonitor = setInterval((): void => {
      if (this.updating) {
        void (async () => {
          try {
            const pending = await updateRequested();

            if (!pending) {
              finished();
            }
          } catch (cause) {}
        })();
      }
    }, 1000);

    document.addEventListener('visibilitychange', foreground);
    window.addEventListener('focus', foreground);
    window.addEventListener('blur', foreground);
    window.addEventListener(prepareUpdate, prepare);
    window.addEventListener('gchat-update-finished', finished);
    this.stops.push((): void => {
      document.removeEventListener('visibilitychange', foreground);
      window.removeEventListener('focus', foreground);
      window.removeEventListener('blur', foreground);
      window.removeEventListener(prepareUpdate, prepare);
      window.removeEventListener('gchat-update-finished', finished);
    });
    this.timer = setInterval((): void => {
      if (this.visibleSection && document.visibilityState === 'visible') {
        this.refresh();
      }
    }, 30000);
    this.state = { ...this.state, status: 'ready', storageWarning: this.storage.warning ?? null };

    if (refresh) {
      this.refresh();
    }
  }

  refresh(): void {
    if (this.signal.aborted || this.updating) {
      return;
    }

    void (async () => {
      try {
        return await this.refreshList();
      } catch (cause) {}
    })();

    const selected = this.selected;

    if (selected) {
      if (this.device?.attachments) {
        void this.maintainAttachments(selected.id, true);
      }

      void (async () => {
        try {
          return await this.sync(selected.id);
        } catch (cause) {}
      })();
    }
  }

  section(visible: boolean, refresh = true): void {
    this.visibleSection = visible;

    if (visible && refresh) {
      this.refresh();
    }
  }

  select(id: string | null, refresh = true): void {
    if (this.selected?.id === id) {
      return;
    }

    this.selected = id ? { id, atBottom: true, openRead: true, shown: 0 } : null;

    if (id && this.device?.attachments) {
      void this.maintainAttachments(id, true);
    }

    if (id && refresh) {
      void (async () => {
        try {
          return await this.sync(id, true);
        } catch (cause) {}
      })();
    }
  }

  shown(id: string, sequence: number, atBottom: boolean): void {
    if (this.selected?.id !== id) {
      return;
    }

    this.selected.atBottom = atBottom;
    this.selected.shown = sequence;
    void this.flushRead();
  }

  private event(value: unknown): void {
    const parsed = eventSchema.safeParse(value);

    if (!parsed.success || this.signal.aborted) {
      return;
    }

    const event = parsed.data;
    const id = event.payload.dialog_id;

    this.metadataVersions.set(id, (this.metadataVersions.get(id) ?? 0) + 1);

    if (event.type === 'dialog.read_updated') {
      void (async () => {
        try {
          return await this.tracked(async (): Promise<void> => {
            await this.storage.change(id, 'confirmRead', ({ record }): void => {
              if (event.payload.reader_id === this.scope.accountId) {
                record.read = Math.max(record.read, event.payload.last_read_sequence);
              } else if (record.dialog?.peer_id === event.payload.reader_id) {
                record.peer_read = Math.max(record.peer_read, event.payload.last_read_sequence);
              }
            });
            this.publish(id);
          });
        } catch (cause) {}
      })();
    }

    if (this.selected?.id === id) {
      void (async () => {
        try {
          return await this.sync(id);
        } catch (cause) {}
      })();
    } else {
      void (async () => {
        try {
          return await this.metadata(id);
        } catch (cause) {}
      })();
    }

    void (async () => {
      try {
        return await this.refreshList();
      } catch (cause) {}
    })();
  }

  private async get<T>(operation: (api: BackendApi) => Promise<ApiResult<T>>): Promise<T> {
    const previous = this.getQueue;
    let release!: () => void;

    this.getQueue = new Promise<void>((resolve): void => {
      release = resolve;
    });
    await previous;

    try {
      while (this.activeGets >= 2) {
        await new Promise<void>((resolve): void => {
          this.getFinished.add(resolve);
        });
      }

      await wait(Math.max(this.nextGet, this.getUntil) - Date.now(), this.networkSignal);
      this.activeGets++;
      this.nextGet = Date.now() + 250;
    } finally {
      release();
    }

    this.signal.throwIfAborted();

    try {
      return await this.request(operation);
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        this.getUntil = Date.now() + Math.max(1, retryAfter(error)) * 1000;
        this.channel?.postMessage({
          type: 'cooldown',
          scope: this.scope,
          epoch: this.storage.epoch,
          group: 'get',
          until: this.getUntil,
        });
      }

      throw error;
    } finally {
      this.activeGets--;

      for (const finished of this.getFinished) {
        finished();
      }

      this.getFinished.clear();
    }
  }

  async list(): Promise<DialogSummary[]> {
    const list = await this.storage.list();

    this.signal.throwIfAborted();

    const { sort: listSort } = list;

    return listSort.bind(list)(
      (a, b): number =>
        (b.last_message_at ?? b.created_at).localeCompare(a.last_message_at ?? a.created_at) ||
        b.dialog_id.localeCompare(a.dialog_id),
    );
  }

  async view(id: string): Promise<DialogView> {
    const value = await this.storage.read(id);

    this.signal.throwIfAborted();

    const { record: valueRecord } = value;

    if (!valueRecord.permissions?.can_read) {
      this.revokeAttachmentAccess(id);
    }

    return {
      ...value,
      messages: visibleMessages(value),
      syncing: this.busy.has(id),
      error: this.errors.get(id) ?? null,
    };
  }

  private async storeMetadata(dialog: DialogSummary, version: number): Promise<void> {
    const { record: valueRecord } = await this.storage.change(
      dialog.dialog_id,
      'commitMetadata',
      ({ record }): void => {
        const stale =
          record.read > dialog.last_read_sequence ||
          version !== (this.metadataVersions.get(dialog.dialog_id) ?? 0);
        const previous = record.dialog;

        mergeMetadata(record, dialog);

        if (stale && previous && record.dialog) {
          record.dialog.has_unread_messages = previous.has_unread_messages;
        }
      },
    );

    if (valueRecord.read > dialog.last_read_sequence) {
      this.dirty.add(dialog.dialog_id);
    }
  }

  async refreshList(offset = 0): Promise<void> {
    if (this.listTask) {
      return this.listTask;
    }

    this.listTask = (async () => {
      try {
        return await this.tracked(async (): Promise<void> => {
          const versions = new Map(this.metadataVersions);
          const page = await this.get((api): ReturnType<typeof api.dialogsList> =>
            api.dialogsList({ query: { limit: 30, offset }, signal: this.networkSignal }),
          );

          const { dialogs: pageDialogs } = page;

          for (const input of pageDialogs) {
            const dialog = this.networkDialog(input);

            await this.storeMetadata(dialog, versions.get(dialog.dialog_id) ?? 0);
          }

          const { has_more: pageHasMore } = page;

          this.listHasMore = pageHasMore;

          this.listOffset = offset + pageDialogs.length;
          this.changed(null);
          this.publish();
        });
      } catch (cause) {
        const error = cause;

        this.changed(dialogError(error));
        this.retry('list', (): void => {
          void (async () => {
            try {
              return await this.refreshList();
            } catch (cause) {}
          })();
        });

        throw error;
      } finally {
        this.listTask = undefined;
      }
    })();

    return this.listTask;
  }

  listHasMore = false;
  listOffset = 0;

  async metadata(id: string): Promise<void> {
    return this.tracked((): Promise<void> => this.metadataWork(id));
  }

  private async metadataWork(id: string): Promise<void> {
    const version = this.metadataVersions.get(id) ?? 0;
    const { dialog: resultDialog } = await this.get((api): ReturnType<typeof api.dialogsGet> =>
      api.dialogsGet({ path: { dialog_id: id }, signal: this.networkSignal }),
    );

    await this.storeMetadata(this.networkDialog(resultDialog), version);
    this.publish(id);
  }

  private retry(key: string, callback: () => void): void {
    if (
      this.retries.has(key) ||
      this.signal.aborted ||
      !this.visibleSection ||
      document.visibilityState !== 'visible'
    ) {
      return;
    }

    const attempt = this.retryCounts.get(key) ?? 0;

    this.retryCounts.set(key, attempt + 1);
    this.retries.set(
      key,
      setTimeout(
        (): void => {
          this.retries.delete(key);

          if (
            !this.signal.aborted &&
            this.visibleSection &&
            document.visibilityState === 'visible'
          ) {
            callback();
          }
        },
        [1000, 2000, 5000, 10000][attempt] ?? 30000,
      ),
    );
  }

  async sync(id: string, tail = false): Promise<void> {
    if (this.busy.has(id)) {
      this.dirty.add(id);

      return;
    }

    this.busy.add(id);
    this.models.conversationChanged(id);
    this.changed();

    try {
      await this.tracked(async (): Promise<void> => {
        await this.metadataWork(id);
        const rights = await this.get((api): ReturnType<typeof api.dialogsPermissions> =>
          api.dialogsPermissions({ path: { dialog_id: id }, signal: this.networkSignal }),
        );

        await this.storage.change(id, 'commitMetadata', ({ record }): void => {
          const { dialogs: rightsDialogs } = rights;

          record.permissions = rightsDialogs;
        });

        const { dialogs: rightsDialogs2 } = rights ?? {};

        if (!rightsDialogs2.can_read) {
          this.revokeAttachmentAccess(id);

          return;
        }

        await navigator.locks.request(
          'gchat-dialog-sync:' + JSON.stringify(this.scope) + ':' + id,
          { signal: this.signal },
          async (): Promise<void> => {
            let value = await this.storage.read(id);

            if (!value.record.initialized || tail) {
              const page = await this.history(id);

              await this.savePage(id, page, value.record.initialized ? 'tail' : 'initial');
            }

            do {
              this.dirty.delete(id);
              value = await this.storage.read(id);
              const cursor = value.record.sync_sequence;
              const page = await this.history(id, { after_sequence: cursor });
              const { has_more: pageHas_more3 } = page;

              await this.savePage(id, page, 'after', cursor);

              const { record: recordResult1 } = await this.storage.read(id);
              const editCursor = recordResult1.edit_sync_sequence;
              const edits = await this.get((api): ReturnType<typeof api.dialogsMessageEdits> =>
                api.dialogsMessageEdits({
                  path: { dialog_id: id },
                  query: { after_edit_sequence: editCursor, limit: 30 },
                  signal: this.networkSignal,
                }),
              );
              const { messages: editsMessages2 } = edits;

              const editPage = {
                ...edits,
                messages: editsMessages2.map((message): DialogMessage =>
                  this.clientMessage(message),
                ),
              };

              if (editPage.messages.some((message): boolean => message.dialog_id !== id)) {
                throw new StorageError('INVALID_PAGE');
              }

              await this.storage.change(id, 'commitEdits', (value): void =>
                commitEdits(value, editPage, editCursor),
              );
              this.publish(id);
              const { record: reactionRecord } = await this.storage.read(id);
              const reactions = await this.get((api) =>
                api.dialogsMessageReactions({
                  path: { dialog_id: id },
                  query: {
                    after_reaction_sequence: reactionRecord.reaction_sync_sequence,
                    limit: 30,
                  },
                  signal: this.networkSignal,
                }),
              );
              const { messages: reactionsMessages136 } = reactions;

              const reactionPage = {
                ...reactions,
                messages: reactionsMessages136.map(this.clientMessage),
              };

              if (reactionPage.messages.some((message) => message.dialog_id !== id)) {
                throw new StorageError('INVALID_PAGE');
              }

              await this.storage.change(id, 'commitReactions', (value) =>
                commitReactions(value, reactionPage, reactionRecord.reaction_sync_sequence),
              );
              this.publish(id);
              const pageHasMore2 = pageHas_more3 || editPage.has_more || reactionPage.has_more;

              if (this.updating || (!pageHasMore2 && !this.dirty.has(id))) {
                break;
              }
            } while (!this.signal.aborted);
          },
        );
      });
      this.errors.delete(id);
      this.retryCounts.delete(id);
    } catch (error) {
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        this.revokeAttachmentAccess(id);
      }

      if (!this.signal.aborted) {
        this.errors.set(id, dialogError(error));

        if (error instanceof ApiError && error.code === 'DIALOG_NOT_ALLOWED') {
          await (async () => {
            try {
              return await this.storage.change(id, 'commitMetadata', ({ record }): void => {
                record.permissions = null;
              });
            } catch (cause) {}
          })();
        } else if (!(error instanceof ApiError && error.code === 'NOT_FOUND')) {
          this.retry(id, (): void => {
            void (async () => {
              try {
                return await this.sync(id);
              } catch (cause) {}
            })();
          });
        }
      }
    } finally {
      this.busy.delete(id);
      this.models.conversationChanged(id);
      this.changed();
    }
  }

  private async history(
    id: string,
    query?: { before_sequence?: number; after_sequence?: number },
  ): Promise<{ messages: DialogMessage[]; has_more: boolean }> {
    const { messages: pageMessages, has_more: pageHasMore3 } = await this.get(
      (api): ReturnType<typeof api.dialogsHistory> =>
        api.dialogsHistory({
          path: { dialog_id: id },
          query: { limit: 30, ...query },
          signal: this.networkSignal,
        }),
    );

    return {
      messages: pageMessages.map((message): DialogMessage => this.clientMessage(message)),
      has_more: pageHasMore3,
    };
  }

  private async savePage(
    id: string,
    page: { messages: DialogMessage[]; has_more: boolean },
    direction: 'initial' | 'tail' | 'before' | 'after',
    cursor?: number,
  ): Promise<void> {
    let hadCopies = false;

    await this.storage.change(id, 'commitPage', (value): void => {
      hadCopies = value.record.outbox.some((p) => p.composition);
      value.messages = commitPage(
        value.record,
        value.messages,
        page,
        direction,
        cursor,
        this.scope.accountId,
      );
    });

    if (hadCopies) {
      void this.maintainAttachments(id);
    }

    this.publish(id);
  }

  async older(id: string): Promise<void> {
    return this.tracked(async (): Promise<void> => {
      const value = await this.storage.read(id);

      const { record: valueRecord2 } = value ?? {};

      if (
        !valueRecord2.permissions?.can_read ||
        !valueRecord2.has_older ||
        valueRecord2.before_sequence === null
      ) {
        return;
      }

      const { record: valueRecord3 } = value;
      const page = await this.history(id, { before_sequence: valueRecord2.before_sequence });

      await this.savePage(id, page, 'before', valueRecord2.before_sequence);
    });
  }

  async openPeer(peer: string): Promise<string> {
    const existing = this.opening.get(peer);

    if (existing) {
      return existing;
    }

    const task = this.tracked(async (): Promise<string> => {
      if (Date.now() < this.createUntil) {
        throw new Error('RATE_LIMITED');
      }

      try {
        const { dialog: resultDialog2 } = await this.request(
          (api): ReturnType<typeof api.dialogsCreate> =>
            api.dialogsCreate({ body: { peer_id: peer }, signal: this.networkSignal }),
        );
        const dialog = this.networkDialog(resultDialog2);

        await this.storeMetadata(dialog, 0);
        this.publish();

        return dialog.dialog_id;
      } catch (error) {
        this.createUntil = Date.now() + retryAfter(error) * 1000;

        throw error;
      }
    });

    this.opening.set(peer, task);
    void (async () => {
      try {
        try {
          return await task;
        } finally {
          this.opening.delete(peer);
        }
      } catch (cause) {}
    })();

    return task;
  }

  private bucket(id: string): string {
    return ['gchat-dialog', this.scope.accountId, this.scope.deviceId, this.storage.epoch, id].join(
      '-',
    );
  }

  private async maintainAttachments(id: string, recover = false): Promise<void> {
    try {
      if (recover) {
        await this.recoverAttachments(id);
      } else {
        await this.collectCopies(id);
      }
    } catch {
      /* Retry maintenance after reconnect or when the dialog is reopened. */
    }
  }

  private clientMessage = (input: unknown): DialogMessage => {
    const result = networkMessage(input);

    if (this.device && !this.device.attachments) {
      delete result.parts;
      delete result.attachments;
    }

    return result;
  };

  private async recoverAttachments(id: string): Promise<void> {
    const { record } = await this.storage.read(id);
    const service = this.device?.attachments;

    if (!service) {
      return;
    }

    for (const pending of record.outbox.filter((p) => p.composition && p.state !== 'rejected')) {
      await service.withCopies('upload-' + pending.client_message_id, async () => {
        const { record: latest } = await this.storage.read(id);
        const row = latest.outbox.find((p) => p.client_message_id === pending.client_message_id);

        if (!row || row.state === 'rejected') {
          return;
        }

        await this.storage.change(id, 'markAttempt', ({ record }) => {
          const item = record.outbox.find((p) => p.client_message_id === row.client_message_id);

          if (item) {
            item.state = 'unknown';
          }
        });
        this.publish(id);
        await this.resolveForward(id, row);
      });
    }

    await this.collectCopies(id);
  }

  private readonly uploadAttempts = new Map<string, AbortController>();

  stopUpload(clientId: string): void {
    this.uploadAttempts.get(clientId)?.abort();
  }

  private async collectCopies(id: string): Promise<void> {
    const service = this.device?.attachments;

    if (!service) {
      return;
    }

    const bucket = this.bucket(id);

    await service.withCopies(bucket, async () => {
      const { record } = await this.storage.read(id);
      const parts = [
        ...(record.draft.composition ?? []),
        ...(record.draft.recording ? [{ kind: 'file' as const, ...record.draft.recording }] : []),
        ...record.outbox.flatMap((p) => p.composition ?? []),
      ];

      await service.collect(
        bucket,
        new Set(parts.filter((p) => p.kind === 'file').map((p) => p.ref.name)),
      );
    });
  }

  async changeComposition(
    id: string,
    revision: number,
    parts: DraftPart[],
    picked: Metadata[] = [],
    text?: string,
    originalParts?: DraftPart[],
  ): Promise<number> {
    const service = this.device?.attachments;

    if (!service) {
      throw new DeviceError('UNSUPPORTED');
    }

    const bucket = this.bucket(id);

    try {
      return await this.tracked(() =>
        service.withCopies(bucket, async () => {
          const { record: current } = await this.storage.read(id);

          if (
            !current.permissions?.can_send ||
            current.draft.revision !== revision ||
            (originalParts &&
              JSON.stringify(current.draft.composition ?? []) !== JSON.stringify(originalParts))
          ) {
            throw new StorageError('STORAGE_CONFLICT');
          }

          if (picked.some((f) => f.ref.kind !== 'file' || f.size === null)) {
            throw new DeviceError('INVALID_ARGUMENT');
          }

          const issue = validateComposition([
            ...parts,
            ...picked.map((f) => ({
              kind: 'file' as const,
              ref: f.ref,
              name: f.ref.name,
              size: f.size!,
            })),
          ]);

          if (issue) {
            throw new CompositionError(issue);
          }

          const next = [...parts];

          for (const entry of picked) {
            const retained = await service.retain(bucket, entry, this.signal);

            next.push({ kind: 'file', ...retained });
          }

          await this.storage.change(id, 'saveDraft', ({ record }) => {
            if (!record.permissions?.can_send || record.draft.revision !== revision) {
              throw new StorageError('STORAGE_CONFLICT');
            }

            record.draft = {
              ...record.draft,
              composition: next,
              text: text ?? record.draft.text,
              revision: revision + 1,
            };
          });
          this.publish(id);

          return revision + 1;
        }),
      );
    } finally {
      void this.maintainAttachments(id);
    }
  }

  async saveRecording(
    id: string,
    entry: Metadata,
    presentation: 'voice' | 'video_note',
    duration: number,
    reply: ReplyInfo | null,
  ): Promise<RecordedDraft> {
    const service = this.device?.attachments;

    if (!service || this.signal.aborted) {
      throw new DeviceError('CANCELLED');
    }

    const bucket = this.bucket(id);
    let saved!: RecordedDraft;

    try {
      await service.withCopies(bucket, async () => {
        const retained = await service.retain(bucket, entry, this.signal);

        saved = {
          ...retained,
          presentation,
          duration,
          reply,
          mimeType: entry.mimeType ?? (presentation === 'voice' ? 'audio/webm' : 'video/webm'),
        };

        await this.storage.change(id, 'saveRecording', ({ record }) => {
          if (!record.permissions?.can_send || this.signal.aborted) {
            throw new DeviceError('CANCELLED');
          }

          record.draft = { ...record.draft, revision: record.draft.revision + 1, recording: saved };
        });
      });
      this.publish(id);

      return saved;
    } finally {
      void this.maintainAttachments(id);
    }
  }

  async discardRecording(id: string): Promise<void> {
    await this.storage.change(id, 'discardRecording', ({ record }) => {
      const { recording: _recording, ...draft } = record.draft;

      record.draft = { ...draft, revision: record.draft.revision + 1 };
    });
    this.publish(id);
    void this.maintainAttachments(id);
  }

  async sendRecording(id: string, onPrepared: (id: string) => void): Promise<void> {
    await this.tracked(async () => {
      const service = this.device?.attachments;

      if (!service) {
        throw new DeviceError('UNSUPPORTED');
      }

      const clientId = service.createMessageId();
      let pending: PendingMessage | undefined;

      await this.storage.change(id, 'prepareRecording', ({ record }) => {
        const recording = record.draft.recording;

        if (!record.permissions?.can_send || !recording) {
          throw new DeviceError('INVALID_STATE');
        }

        const { ref, name, size, presentation, reply } = recording;

        pending = {
          format_version: 2,
          client_message_id: clientId,
          operation: 'send',
          content: {
            kind: 'text',
            text: presentation === 'voice' ? 'Голосовое сообщение' : 'Видеосообщение',
          },
          composition: [{ kind: 'file', ref, name, size, presentation }],
          reply,
          created_at: new Date().toISOString(),
          state: 'prepared',
          error: null,
        };
        record.outbox.push(pending);
        const { recording: _recording, ...draft } = record.draft;

        record.draft = {
          ...draft,
          revision: draft.revision + 1,
          reply_to:
            JSON.stringify(draft.reply_to) === JSON.stringify(reply) ? null : draft.reply_to,
        };
      });
      this.publish(id);
      this.sendPrepared(clientId, onPrepared);
      await this.attempt(id, pending!);
    });
  }

  async sendComposition(
    id: string,
    revision: number,
    onPrepared: (id: string) => void,
  ): Promise<void> {
    await this.tracked(async () => {
      const service = this.device?.attachments;

      if (!service) {
        throw new DeviceError('UNSUPPORTED');
      }

      const clientId = service.createMessageId();
      let pending: PendingMessage | undefined;

      await this.storage.change(id, 'prepareSend', ({ record }) => {
        if (!record.permissions?.can_send || record.draft.revision !== revision) {
          throw new StorageError('STORAGE_CONFLICT');
        }

        const parts = [...(record.draft.composition ?? [])];

        if (record.draft.text.trim()) {
          parts.push({ kind: 'text', text: record.draft.text });
        }

        const issue = validateComposition(parts);

        if (issue || !parts.length) {
          throw new CompositionError(issue ?? 'Пустое сообщение');
        }

        const texts = parts.filter((p) => p.kind === 'text').map((p) => p.text);
        const content: MessageInput = texts.length
          ? { kind: 'text', text: Array.from(texts.join('\n')).slice(0, 4000).join('') }
          : (parts.find((p) => p.kind === 'sticker') ?? {
              kind: 'text',
              text: parts.length === 1 ? 'Файл' : 'Вложения: ' + parts.length,
            });

        pending = {
          client_message_id: clientId,
          operation: 'send',
          content,
          composition: parts,
          reply: record.draft.reply_to,
          created_at: new Date().toISOString(),
          state: 'prepared',
          error: null,
        };
        record.outbox.push(pending);
        record.draft = { text: '', revision: revision + 1, reply_to: null };
      });
      this.publish(id);
      this.sendPrepared(clientId, onPrepared);
      await this.attempt(id, pending!);
    });
  }

  private async sendParts(
    id: string,
    pending: PendingMessage,
    signal: AbortSignal,
  ): Promise<{ message: MessageDto }> {
    const service = this.device?.attachments;

    if (!service) {
      throw new DeviceError('UNSUPPORTED');
    }

    const local = pending.composition!;
    let index = 0;
    const message = {
      client_message_id: pending.client_message_id,
      reply_to: pending.reply
        ? { message_id: pending.reply.message_id, expected_version: pending.reply.version }
        : null,
      parts: local.map((p) =>
        p.kind === 'file'
          ? {
              kind: 'attachment' as const,
              index: index++,
              ...(p.presentation ? { presentation: p.presentation } : {}),
            }
          : p,
      ),
    };
    const files = local.filter((p) => p.kind === 'file');

    return this.request((api) =>
      files.length
        ? service.send(api, id, message, files, signal)
        : api.dialogsSendMessage({ path: { dialog_id: id }, body: message, signal }),
    );
  }

  private revokeAttachmentAccess(id: string): void {
    this.attachmentScopes.get(id)?.controller.abort();
    this.attachmentScopes.delete(id);
  }

  attachmentReader(message: DialogMessage, index: number): AttachmentReader {
    const file = message.attachments?.[index];

    if (!file) {
      throw new DeviceError('INVALID_ARGUMENT');
    }

    let scope = this.attachmentScopes.get(message.dialog_id);

    if (!scope || scope.signal.aborted) {
      const controller = new AbortController();

      scope = { controller, signal: AbortSignal.any([controller.signal, this.networkSignal]) };
      this.attachmentScopes.set(message.dialog_id, scope);
    }

    const scopeSignal = scope.signal;
    const path = {
      dialog_id: message.dialog_id,
      message_id: message.message_id,
      attachment_id: file.id,
    };
    const combine = (signal: AbortSignal): AbortSignal => AbortSignal.any([signal, scopeSignal]);

    return {
      scope: scopeSignal,
      playbackRange: (start, end, signal) =>
        this.request(async (api) => {
          const result = await api.dialogsAttachmentPlayback({
            path,
            headers: { Range: `bytes=${start}-${end}` },
            signal: combine(signal),
          });

          return { ...result, data: result };
        }),
      metadata: (signal) =>
        this.request((api) => api.dialogsAttachmentMedia({ path, signal: combine(signal) })),
      image: (variant, signal) =>
        this.request(async (api) => {
          const result = await (variant === 'thumbnail'
            ? api.dialogsAttachmentPreview({ path, signal: combine(signal) })
            : api.dialogsAttachmentDisplay({ path, signal: combine(signal) }));

          return { ...result, data: result };
        }),
      range: (start, end, signal) =>
        this.request(async (api) => {
          const result = await api.dialogsAttachmentDownload({
            path,
            headers: { Range: `bytes=${start}-${end}` },
            signal: combine(signal),
          });

          return { ...result, data: result };
        }),
    };
  }

  async download(message: DialogMessage, index: number, signal: AbortSignal): Promise<void> {
    const service = this.device?.attachments;
    const file = message.attachments?.[index];

    if (!file || !service) {
      throw new DeviceError('UNSUPPORTED');
    }

    const combined = AbortSignal.any([signal, this.networkSignal]);
    const path = {
      dialog_id: message.dialog_id,
      message_id: message.message_id,
      attachment_id: file.id,
    };

    await service.download(
      (range) =>
        this.request(async (api) => {
          const result = await api.dialogsAttachmentDownload({
            path,
            headers: range ? { Range: range } : {},
            signal: combined,
          });

          return { ...result, data: result };
        }),
      file,
      combined,
    );
  }

  async draft(id: string, text: string, expectedRevision: number): Promise<number> {
    const operation = (): Promise<StoredDialog> =>
      this.storage.change(id, 'saveDraft', ({ record }): void => {
        if (record.draft.revision !== expectedRevision) {
          throw new StorageError('STORAGE_CONFLICT');
        }

        record.draft = { ...record.draft, text, revision: expectedRevision + 1 };
      });

    this.signal.throwIfAborted();
    const hasLease = [...this.draftFlushers.values()].some((lease): boolean => lease.held);
    const value = await (hasLease ? operation() : this.tracked(operation));

    this.publish(id);

    const { record: valueRecord5 } = value;

    return valueRecord5.draft.revision;
  }

  async chooseReply(
    id: string,
    reply: DialogRecord['draft']['reply_to'],
    expectedRevision?: number,
  ): Promise<void> {
    await this.tracked(async () => {
      for (const flush of this.draftFlushers.keys()) {
        await flush();
      }

      const { record: savedRecord } = await this.storage.read(id);
      const expected = expectedRevision ?? savedRecord.draft.revision;

      await this.storage.change(id, 'chooseReply', ({ record }) => {
        if (!record.permissions?.can_send || record.draft.revision !== expected) {
          throw new StorageError('STORAGE_CONFLICT');
        }

        record.draft = { ...record.draft, reply_to: reply, revision: record.draft.revision + 1 };
      });
      this.publish(id);
    });
  }

  async revealMessage(id: string, messageId: string): Promise<DialogMessage> {
    return this.tracked(async () => {
      const source = await this.messageGet(id, messageId);
      const { sequence: sourceSequence } = source;
      const { messages: pageMessages, has_more: pageHasMore } = await this.history(id, {
        before_sequence: sourceSequence + 1,
      });

      await this.storage.change(id, 'revealMessage', (value) => {
        value.messages = mergeMessages(value.messages, pageMessages);
        const first = pageMessages.length
          ? Math.min(...pageMessages.map((message) => message.sequence))
          : undefined;

        if (first) {
          value.record.ranges.push([first, sourceSequence]);

          if (value.record.before_sequence === null || first < value.record.before_sequence) {
            value.record.before_sequence = first;
            value.record.has_older = pageHasMore;
          }
        }
      });
      this.publish(id);

      return source;
    });
  }

  async replaceRejectedReply(
    id: string,
    clientId: string,
    reply: ReplyInfo,
    onPrepared?: (clientId: string) => void,
  ): Promise<void> {
    return this.tracked(async () => {
      const { record: savedRecord } = await this.storage.read(id);
      const previous = savedRecord.outbox.find((item) => item.client_message_id === clientId);

      if (!previous?.reply || previous.state !== 'rejected' || !previous.reply_conflict) {
        throw new StorageError('STORAGE_CONFLICT');
      }

      if (await this.resolveForward(id, previous)) {
        return;
      }

      const pending = {
        ...previous,
        reply,
        client_message_id: crypto.randomUUID(),
        state: 'prepared' as const,
        error: null,
        reply_conflict: false,
      };

      await this.storage.change(id, 'replaceRejectedReply', ({ record }) => {
        const current = record.outbox.find((item) => item.client_message_id === clientId);

        if (JSON.stringify(current) !== JSON.stringify(previous) || !record.permissions?.can_send) {
          throw new StorageError('STORAGE_CONFLICT');
        }

        record.outbox = record.outbox.filter((item) => item.client_message_id !== clientId);
        record.outbox.push(pending);
      });
      this.publish(id);
      this.sendPrepared(pending.client_message_id, onPrepared);
      await this.attempt(id, pending);
    });
  }

  async send(
    id: string,
    content: MessageInput,
    draftRevision?: number,
    onPrepared?: (clientId: string) => void,
  ): Promise<void> {
    await this.tracked(async (): Promise<void> => {
      const pending: PendingMessage = {
        client_message_id: crypto.randomUUID(),
        operation: 'send',
        reply: null,
        content,
        state: 'prepared',
        error: null,
        created_at: new Date().toISOString(),
      };

      await this.storage.change(id, 'prepareSend', ({ record }): void => {
        const prepared = record.outbox.find(
          (item): boolean => item.client_message_id === pending.client_message_id,
        );

        if (prepared) {
          if (JSON.stringify(prepared.content) !== JSON.stringify(pending.content)) {
            throw new StorageError('STORAGE_CONFLICT');
          }

          return;
        }

        if (!record.permissions?.can_send) {
          throw new Error('FORBIDDEN');
        }

        pending.reply = record.draft.reply_to;

        if (content.kind === 'text' || pending.reply) {
          if (draftRevision !== undefined && record.draft.revision !== draftRevision) {
            throw new StorageError('STORAGE_CONFLICT');
          }

          record.draft = {
            text: content.kind === 'text' ? '' : record.draft.text,
            revision: record.draft.revision + 1,
            reply_to: null,
          };
        }

        record.outbox.push(pending);
      });
      this.publish(id);
      this.sendPrepared(pending.client_message_id, onPrepared);
      await this.attempt(id, pending);
    });
  }

  async resend(
    id: string,
    clientId: string,
    onPrepared?: (clientId: string) => void,
  ): Promise<void> {
    await this.tracked(async (): Promise<void> => {
      const { record } = await this.storage.read(id);
      const pending = record.outbox.find((value): boolean => value.client_message_id === clientId);

      if (pending) {
        if (
          (pending.composition || pending.operation === 'forward' || pending.reply) &&
          pending.state !== 'rejected'
        ) {
          const resolved = await this.resolveForward(id, pending);

          if (resolved) {
            return;
          }
        }

        this.sendPrepared(clientId, onPrepared);
        await this.attempt(id, pending);
      }
    });
  }

  private sendPrepared(clientId: string, onPrepared?: (clientId: string) => void): void {
    if (this.signal.aborted) {
      return;
    }

    try {
      onPrepared?.(clientId);
    } catch {
      /* A UI observer cannot cancel a durable send. */
    }
  }

  async messageGet(id: string, messageId: string): Promise<DialogMessage> {
    return this.tracked(async (): Promise<DialogMessage> => {
      const result = await this.get((api): ReturnType<typeof api.dialogsMessageGet> =>
        api.dialogsMessageGet({
          path: { dialog_id: id, message_id: messageId },
          signal: this.networkSignal,
        }),
      );
      const { message: resultMessage4 } = result;

      const message = this.clientMessage(resultMessage4);

      if (message.dialog_id !== id || message.message_id !== messageId) {
        throw new StorageError('INVALID_PAGE');
      }

      await this.storage.change(id, 'commitEdits', (value): void =>
        commitEdits(value, { messages: [message], next_edit_sequence: 0, has_more: false }),
      );
      this.publish(id);

      return message;
    });
  }

  private networkDialog(value: unknown): DialogSummary {
    const dialog = dialogSchema.parse(value);

    if (dialog.last_message && value && typeof value === 'object' && 'last_message' in value) {
      dialog.last_message = this.clientMessage(value.last_message);
    }

    return dialog;
  }

  private verifying = new Map<string, Promise<DialogMessage>>();

  verifyMessage(id: string, messageId: string): Promise<DialogMessage> {
    const key = id + ':' + messageId;
    const current = this.verifying.get(key);

    if (current) {
      return current;
    }

    const work = this.messageGet(id, messageId);

    this.verifying.set(key, work);
    void (async () => {
      try {
        await work;
      } catch {
        /* The caller owns the error. */
      } finally {
        this.verifying.delete(key);
      }
    })();

    return work;
  }

  async forward(id: string, message: DialogMessage, peerId: string): Promise<string> {
    return this.tracked(async () => {
      const verified = await this.messageGet(id, message.message_id);
      const { version: verifiedVersion137 } = verified;

      if (verifiedVersion137 !== message.version) {
        throw new Error('SOURCE_CHANGED');
      }

      if (message.content.kind === 'sticker' && !isStickerId(message.content.sticker_id)) {
        throw new StorageError('INVALID_PAGE');
      }

      const target = await this.openPeer(peerId);
      const pending = outboxSchema.parse({
        operation: 'forward',
        client_message_id: crypto.randomUUID(),
        source_dialog_id: id,
        source_message_id: message.message_id,
        expected_source_version: message.version,
        content: message.content,
        created_at: new Date().toISOString(),
        state: 'prepared',
        error: null,
      });

      await this.storage.change(target, 'prepareForward', ({ record }) => {
        record.outbox.push(pending);
      });
      this.publish(target);

      try {
        await this.attempt(target, pending);
      } catch (error) {
        throw new ForwardFailure(target, pending.client_message_id, error);
      }

      return target;
    });
  }

  async discardPending(id: string, clientId: string): Promise<void> {
    return this.tracked(async () => {
      const remove = async (): Promise<void> => {
        this.signal.throwIfAborted();

        await this.storage.change(id, 'markAttempt', ({ record }) => {
          const pending = record.outbox.find((item) => item.client_message_id === clientId);

          if (
            pending &&
            (this.sending.has(clientId) ||
              (pending.state !== 'unknown' && pending.state !== 'rejected'))
          ) {
            throw new StorageError('STORAGE_CONFLICT');
          }

          record.outbox = record.outbox.filter((item) => item.client_message_id !== clientId);
        });
        this.publish(id);
      };
      const { record } = await this.storage.read(id);
      const pending = record.outbox.find((item) => item.client_message_id === clientId);

      if (this.sending.has(clientId)) {
        throw new StorageError('STORAGE_CONFLICT');
      }

      if (pending?.composition && this.device?.attachments) {
        await this.device.attachments.withCopies('upload-' + clientId, remove);
      } else {
        await remove();
      }

      await this.maintainAttachments(id);
    });
  }

  async discardRejectedForward(id: string, clientId: string): Promise<void> {
    await this.storage.change(id, 'discardForward', ({ record }) => {
      const pending = record.outbox.find((item) => item.client_message_id === clientId);

      if (pending && pending.state !== 'rejected') {
        throw new StorageError('STORAGE_CONFLICT');
      }

      record.outbox = record.outbox.filter((item) => item.client_message_id !== clientId);
    });
    this.publish(id);
  }

  private async resolveForward(id: string, pending: PendingMessage): Promise<boolean> {
    try {
      const { message: input } = await this.get((api) =>
        api.dialogsMessageGetByClientId({
          path: { dialog_id: id, client_message_id: pending.client_message_id },
          signal: this.networkSignal,
        }),
      );
      const message = this.clientMessage(input);

      if (
        message.dialog_id !== id ||
        message.sender_id !== this.scope.accountId ||
        message.client_message_id !== pending.client_message_id
      ) {
        throw new StorageError('INVALID_PAGE');
      }

      await this.storage.change(id, 'commitSent', (value) => {
        value.messages = mergeMessages(value.messages, [message]);
        value.record.ranges.push([message.sequence, message.sequence]);
        value.record.outbox = value.record.outbox.filter(
          (item) => item.client_message_id !== pending.client_message_id,
        );
      });
      this.publish(id);

      if (pending.composition) {
        void this.maintainAttachments(id);
      }

      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        return false;
      }

      throw error;
    }
  }

  private reacting = new Set<string>();

  async setReaction(id: string, message: DialogMessage, emoji: string): Promise<void> {
    const normalized = normalizeReaction(emoji);

    if (!normalized || !isReactionEmoji(normalized)) {
      throw new StorageError('INVALID_REACTION');
    }

    const emojiKey = normalized;

    emoji = emojiKey;
    const key = id + ':' + message.message_id + ':' + emoji;

    if (this.reacting.has(key)) {
      return;
    }

    this.reacting.add(key);

    try {
      await this.tracked(async () => {
        const own = message.own_reaction_states.find((cell) => cell.emoji === emoji);
        const operationId = crypto.randomUUID();
        const selected = !(own?.selected ?? false);

        try {
          const { message: result } = await this.request((api) =>
            api.dialogsMessageReactionSet({
              path: { dialog_id: id, message_id: message.message_id },
              body: {
                client_reaction_id: operationId,
                emoji: emojiKey,
                selected,
                expected_version: own?.version ?? 0,
              },
              signal: this.networkSignal,
            }),
          );
          const updated = this.clientMessage(result);

          if (updated.dialog_id !== id || updated.message_id !== message.message_id) {
            throw new StorageError('INVALID_PAGE');
          }

          await this.storage.change(id, 'commitReactions', (value) =>
            commitReactions(value, {
              messages: [updated],
              next_reaction_sequence: 0,
              has_more: false,
            }),
          );
          this.publish(id);
        } catch (error) {
          try {
            const fresh = await this.messageGet(id, message.message_id);
            const { own_reaction_states: freshOwn_reaction_states138 } = fresh;

            const cell = freshOwn_reaction_states138.find((value) => value.emoji === emoji);

            if (cell?.last_operation_id === operationId || (cell?.selected ?? false) === selected) {
              return;
            }
          } catch {
            /* Preserve the mutation error if reconciliation is unavailable. */
          }

          throw error;
        }
      });
    } finally {
      this.reacting.delete(key);
    }
  }

  async edit(
    id: string,
    message: DialogMessage,
    text: string,
    clientEditId: string,
  ): Promise<DialogMessage> {
    return this.tracked(async (): Promise<DialogMessage> => {
      if (Date.now() < this.sendUntil) {
        throw new Error('RATE_LIMITED');
      }

      try {
        const result = await this.request((api): ReturnType<typeof api.dialogsMessageEdit> =>
          api.dialogsMessageEdit({
            path: { dialog_id: id, message_id: message.message_id },
            body: {
              client_edit_id: clientEditId,
              expected_version: message.version,
              content: { kind: 'text', text },
            },
            signal: this.networkSignal,
          }),
        );
        const { message: resultMessage5 } = result;

        const updated = this.clientMessage(resultMessage5);

        if (updated.dialog_id !== id || updated.message_id !== message.message_id) {
          throw new StorageError('INVALID_PAGE');
        }

        await this.storage.change(id, 'commitEdits', (value): void =>
          commitEdits(value, { messages: [updated], has_more: false, next_edit_sequence: 0 }),
        );
        this.publish(id);

        return updated;
      } catch (cause) {
        this.sendUntil = Date.now() + retryAfter(cause) * 1000;

        throw cause;
      }
    });
  }

  private sending = new Set<string>();

  private async attempt(id: string, pending: PendingMessage): Promise<void> {
    if (pending.composition && this.device?.attachments) {
      return this.device.attachments.withCopies('upload-' + pending.client_message_id, async () => {
        const { record: latest } = await this.storage.read(id);
        const row = latest.outbox.find((p) => p.client_message_id === pending.client_message_id);

        if (row) {
          await this.performAttempt(id, row);
        }
      });
    }

    return this.performAttempt(id, pending);
  }

  private async performAttempt(id: string, pending: PendingMessage): Promise<void> {
    if (this.sending.has(pending.client_message_id)) {
      return;
    }

    this.sending.add(pending.client_message_id);
    const upload = new AbortController();

    if (pending.composition) {
      this.uploadAttempts.set(pending.client_message_id, upload);
    }

    try {
      if (Date.now() < this.sendUntil) {
        throw new Error('RATE_LIMITED');
      }

      await this.storage.change(id, 'markAttempt', ({ record }): void => {
        const stored = record.outbox.find(
          (value): boolean => value.client_message_id === pending.client_message_id,
        );

        if (!stored) {
          throw new StorageError('STORAGE_CONFLICT');
        }

        stored.state = 'sending';
        stored.error = null;
      });
      this.publish(id);
      let result: { message: MessageDto };

      if (pending.operation === 'forward') {
        result = await this.request((api) =>
          api.dialogsMessageForward({
            path: { dialog_id: id },
            body: {
              client_message_id: pending.client_message_id,
              source_dialog_id: pending.source_dialog_id!,
              source_message_id: pending.source_message_id!,
              expected_source_version: pending.expected_source_version!,
            },
            signal: this.networkSignal,
          }),
        );
      } else if (pending.composition) {
        result = await this.sendParts(
          id,
          pending,
          AbortSignal.any([upload.signal, this.networkSignal]),
        );
      } else {
        result = await this.request((api): ReturnType<typeof api.dialogsSendMessage> =>
          api.dialogsSendMessage({
            path: { dialog_id: id },
            body: {
              client_message_id: pending.client_message_id,
              content: pending.content,
              reply_to: pending.reply
                ? {
                    message_id: pending.reply.message_id,
                    expected_version: pending.reply.version,
                  }
                : null,
            },
            signal: this.networkSignal,
          }),
        );
      }

      const { message: resultMessage } = result;
      const message = this.clientMessage(resultMessage);

      if (
        pending.composition &&
        (message.dialog_id !== id ||
          message.sender_id !== this.scope.accountId ||
          message.client_message_id !== pending.client_message_id)
      ) {
        throw new StorageError('INVALID_PAGE');
      }

      await this.storage.change(id, 'commitSent', (value): void => {
        value.messages = mergeMessages(value.messages, [message]);
        value.record.ranges.push([message.sequence, message.sequence]);
        value.record.outbox = value.record.outbox.filter(
          (item): boolean => item.client_message_id !== message.client_message_id,
        );
      });
      this.publish(id);
      void (async () => {
        try {
          return await this.sync(id);
        } catch (cause) {}
      })();
    } catch (error) {
      this.sendUntil = Date.now() + retryAfter(error) * 1000;
      await (async () => {
        try {
          return await this.storage.change(id, 'markAttempt', ({ record }): void => {
            const stored = record.outbox.find(
              (value): boolean => value.client_message_id === pending.client_message_id,
            );

            if (stored) {
              stored.state =
                error instanceof ApiError &&
                error.status < 500 &&
                error.code !== 'DIALOGS_UPLOAD_IN_PROGRESS'
                  ? 'rejected'
                  : 'unknown';
              stored.error = dialogError(error);
              stored.reply_conflict =
                error instanceof ApiError &&
                error.code === 'MESSAGE_VERSION_CONFLICT' &&
                !!stored.reply;
            }
          });
        } catch (cause) {}
      })();
      this.publish(id);

      throw error;
    } finally {
      this.sending.delete(pending.client_message_id);
      this.uploadAttempts.delete(pending.client_message_id);

      if (pending.composition) {
        void this.maintainAttachments(id, upload.signal.aborted);
      }
    }
  }

  private async flushRead(): Promise<void> {
    if (this.reading || !this.selected || !this.active() || this.updating || this.signal.aborted) {
      return;
    }

    const selected = this.selected;

    if (!(selected.atBottom || selected.openRead) || !selected.shown) {
      return;
    }

    this.reading = true;
    let confirmed = 0;

    try {
      await this.tracked(async (): Promise<void> => {
        await navigator.locks.request(
          'gchat-dialog-read:' +
            JSON.stringify([this.scope.serverOrigin, this.scope.accountId, this.scope.deviceId]),
          { signal: this.signal },
          async (): Promise<void> => {
            const deadline =
              this.storage.adapter === 'indexeddb'
                ? await readDeadline(this.storage)
                : this.nextRead;

            await wait(Math.max(this.nextRead, deadline) - Date.now(), this.networkSignal);

            if (
              this.selected !== selected ||
              !this.active() ||
              !(selected.atBottom || selected.openRead)
            ) {
              return;
            }

            const { record } = await this.storage.read(selected.id);

            if (!record.permissions?.can_read || record.read >= selected.shown) {
              selected.openRead = false;

              return;
            }

            const sequence = selected.shown;

            this.nextRead = Date.now() + 250;

            if (this.storage.adapter === 'indexeddb') {
              await readDeadline(this.storage, this.nextRead);
            }

            const result = await this.request((api): ReturnType<typeof api.dialogsRead> =>
              api.dialogsRead({
                path: { dialog_id: selected.id },
                body: { sequence },
                signal: this.networkSignal,
              }),
            );

            const { last_read_sequence: resultLastReadSequence } = result;

            await this.storage.change(selected.id, 'confirmRead', ({ record: next }): void => {
              next.read = Math.max(next.read, resultLastReadSequence);
            });
            selected.openRead = false;

            confirmed = resultLastReadSequence;
            this.metadataVersions.set(
              selected.id,
              (this.metadataVersions.get(selected.id) ?? 0) + 1,
            );
            this.publish(selected.id);
            await this.metadataWork(selected.id);
          },
        );
      });
    } catch (error) {
      if (!this.signal.aborted) {
        this.nextRead = Date.now() + Math.max(1, retryAfter(error)) * 1000;
        this.channel?.postMessage({
          type: 'cooldown',
          scope: this.scope,
          epoch: this.storage.epoch,
          group: 'read',
          until: this.nextRead,
        });
        this.retry('read', (): void => {
          void this.flushRead();
        });
      }
    } finally {
      this.reading = false;

      if (confirmed && selected === this.selected && selected.shown > confirmed) {
        void this.flushRead();
      }
    }
  }

  stop(): void {
    this.models.stop();

    if (this.signal.aborted) {
      return;
    }

    this.controller.abort();
    this.attachmentScopes.clear();

    for (const finished of this.getFinished) {
      finished();
    }

    this.getFinished.clear();

    for (const lease of this.draftFlushers.values()) {
      lease.release?.();
    }

    this.draftFlushers.clear();
    this.storage.close();
    this.channel?.close();
    clearInterval(this.timer);
    clearInterval(this.updateMonitor);
    this.updates?.close();

    for (const timer of this.retries.values()) {
      clearTimeout(timer);
    }

    for (const stop of this.stops) {
      stop();
    }

    this.state = { ...this.state, status: 'stopped' };
  }
}
