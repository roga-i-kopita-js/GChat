import { ApiError } from '@gchat/backend-api';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AttachmentPreviews, type AttachmentReader } from './attachment-preview';

const target = { dialog_id: 'dialog', message_id: 'message', attachment_id: 'attachment' };
const file = { id: 'attachment', name: 'photo.webp', size: 4 };
const controllers: AbortController[] = [];

function lifetime(): AbortController {
  const ctrl = new AbortController();

  controllers.push(ctrl);

  return ctrl;
}
function reader(): AttachmentReader {
  return {
    scope: lifetime().signal,
    metadata: vi.fn<AttachmentReader['metadata']>(async () => ({
      kind: 'image',
      state: 'ready',
      width: 2,
      height: 2,
      thumbnail_size: 4,
      display_size: 4,
    })),
    image: vi.fn(async () => ({
      data: new Blob(['webp'], { type: 'image/webp' }),
      status: 200,
      headers: new Headers(),
    })),
    range: vi.fn(),
  };
}
afterEach(() => {
  for (const ctrl of controllers.splice(0)) {
    ctrl.abort();
  }

  vi.restoreAllMocks();
});

describe('attachment preview lifetime', () => {
  it('shares requests and reuses a ready thumbnail after all consumers leave the viewport', async () => {
    const service = new AttachmentPreviews();
    const transport = reader();
    const revoked = vi.spyOn(URL, 'revokeObjectURL');
    const first = lifetime();
    const second = lifetime();

    service.watch(target, file, transport, first.signal);
    service.watch(target, file, transport, second.signal);
    await vi.waitFor(() =>
      expect(service.describe(target)).toMatchObject({ kind: 'image', state: 'ready' }),
    );
    expect(transport.metadata).toHaveBeenCalledTimes(1);
    expect(transport.image).toHaveBeenCalledTimes(1);
    first.abort();
    expect(revoked).not.toHaveBeenCalled();
    second.abort();
    expect(revoked).not.toHaveBeenCalled();
    const ready = service.describe(target);

    for (let i = 0; i < 3; i++) {
      const visible = lifetime();

      service.watch(target, file, transport, visible.signal);
      expect(service.describe(target)).toBe(ready);
      visible.abort();
    }

    expect(transport.metadata).toHaveBeenCalledTimes(1);
    expect(transport.image).toHaveBeenCalledTimes(1);
    expect(revoked).not.toHaveBeenCalled();
  });
  it('clears cached URLs on scope invalidation and isolates a new session with the same target', async () => {
    const service = new AttachmentPreviews();
    const scope = lifetime();
    const transport = { ...reader(), scope: scope.signal };
    const visible = lifetime();
    const revoked = vi.spyOn(URL, 'revokeObjectURL');

    service.watch(target, file, transport, visible.signal);
    await vi.waitFor(() => expect(service.describe(target)).toHaveProperty('state', 'ready'));
    visible.abort();
    scope.abort();
    expect(service.describe(target)).toEqual({ kind: 'file' });
    expect(revoked).toHaveBeenCalledTimes(1);
    const next = reader();

    service.watch(target, file, next, lifetime().signal);
    await vi.waitFor(() => expect(service.describe(target)).toHaveProperty('state', 'ready'));
    expect(next.image).toHaveBeenCalledTimes(1);
  });
  it('evicts the least recently used idle thumbnail at the entry limit while retaining visible ones', async () => {
    const service = new AttachmentPreviews();
    const transport = reader();
    const revoked = vi.spyOn(URL, 'revokeObjectURL');
    const targets = Array.from({ length: 33 }, (_, i) => ({ ...target, attachment_id: String(i) }));

    for (const [index, item] of targets.slice(0, 32).entries()) {
      const visible = lifetime();

      service.watch(item, file, transport, visible.signal);
      await vi.waitFor(() => expect(service.describe(item)).toHaveProperty('state', 'ready'));

      if (index !== 0) {
        visible.abort();
      }
    }

    const revisit = lifetime();

    service.watch(targets[1]!, file, transport, revisit.signal);
    revisit.abort();
    service.watch(targets[32]!, file, transport, lifetime().signal);
    await vi.waitFor(() => expect(service.describe(targets[32]!)).toHaveProperty('state', 'ready'));
    expect(service.describe(targets[0]!)).toHaveProperty('state', 'ready');
    expect(service.describe(targets[1]!)).toHaveProperty('state', 'ready');
    expect(service.describe(targets[2]!)).toEqual({ kind: 'file' });
    expect(revoked).toHaveBeenCalledTimes(1);
  });
  it('waits at the byte budget and evicts only an idle thumbnail when space becomes available', async () => {
    const service = new AttachmentPreviews();
    const transport = reader();
    const size = 4_194_304;

    transport.metadata = vi.fn<AttachmentReader['metadata']>(async () => ({
      kind: 'image',
      state: 'ready',
      thumbnail_size: size,
    }));
    transport.image = vi.fn(async () => ({
      data: new Blob([new Uint8Array(size)], { type: 'image/webp' }),
      status: 200,
      headers: new Headers(),
    }));
    const targets = Array.from({ length: 5 }, (_, i) => ({ ...target, attachment_id: String(i) }));
    const visible = targets.map(() => lifetime());

    for (const [index, item] of targets.slice(0, 4).entries()) {
      service.watch(item, file, transport, visible[index]!.signal);
      await vi.waitFor(() => expect(service.describe(item)).toHaveProperty('state', 'ready'));
    }

    service.watch(targets[4]!, file, transport, visible[4]!.signal);
    await vi.waitFor(() => expect(transport.metadata).toHaveBeenCalledTimes(5));
    expect(transport.image).toHaveBeenCalledTimes(4);
    expect(service.describe(targets[4]!)).toHaveProperty('state', 'processing');
    visible[2]!.abort();
    await vi.waitFor(() => expect(service.describe(targets[4]!)).toHaveProperty('state', 'ready'));
    expect(service.describe(targets[2]!)).toEqual({ kind: 'file' });
    expect(transport.image).toHaveBeenCalledTimes(5);
  });
  it('ignores a late response after the message leaves the viewport', async () => {
    const service = new AttachmentPreviews();
    const transport = reader();
    let finish!: (result: Awaited<ReturnType<AttachmentReader['image']>>) => void;

    transport.image = vi.fn<AttachmentReader['image']>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const create = vi.spyOn(URL, 'createObjectURL');
    const ctrl = lifetime();

    service.watch(target, file, transport, ctrl.signal);
    await vi.waitFor(() => expect(transport.image).toHaveBeenCalledTimes(1));
    ctrl.abort();
    finish({
      data: new Blob(['webp'], { type: 'image/webp' }),
      status: 200,
      headers: new Headers(),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(create).not.toHaveBeenCalled();
    expect(service.describe(target)).toEqual({ kind: 'file' });
  });
  it('reports loss of access and never fetches image data after denial', async () => {
    const service = new AttachmentPreviews();
    const transport = reader();

    transport.metadata = vi.fn(async () => {
      throw new ApiError(new Response(null, { status: 403 }), null);
    });
    service.watch(target, file, transport, lifetime().signal);
    await vi.waitFor(() =>
      expect(service.describe(target)).toMatchObject({
        kind: 'file',
        state: 'failed',
        error: 'Нет доступа к вложению',
      }),
    );
    expect(transport.image).not.toHaveBeenCalled();
  });
});
