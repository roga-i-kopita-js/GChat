/* Ephemeral media transport. Only the owning controlled client can supply bytes. */
const mediaLeases = new Map();
const mediaUuid = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const mediaPrefix = () =>
  new URL('__gchat_media/', self.registration.scope.replace(/\/?$/, '/')).pathname;

function closeMedia(lease) {
  if (lease.closed) {
    return;
  }

  lease.closed = true;
  mediaLeases.delete(lease.id);

  for (const [requestId, pending] of lease.pending) {
    clearTimeout(pending.timer);
    lease.port.postMessage({ type: 'cancel', requestId });
    pending.reject(new Error('Media closed'));
  }

  lease.pending.clear();

  for (const close of [...lease.streams]) {
    close();
  }

  lease.port.close();
}

self.addEventListener('message', (event) => {
  const data = event.data;
  const port = event.ports?.[0];

  if (data?.type !== 'GCHAT_MEDIA_OPEN' || !port) {
    return;
  }

  event.waitUntil(
    (async () => {
      const client = event.source;

      if (
        !client ||
        client.type !== 'window' ||
        !client.url.startsWith(self.registration.scope) ||
        !mediaUuid(data.id) ||
        !Number.isSafeInteger(data.size) ||
        data.size < 1 ||
        data.size > 100000000 ||
        (data.contentType !== undefined && !['audio/mpeg', 'video/mp4'].includes(data.contentType))
      ) {
        port.postMessage({ type: 'error' });
        port.close();

        return;
      }

      for (const lease of [...mediaLeases.values()]) {
        if (lease.clientId === client.id || !(await self.clients.get(lease.clientId))) {
          closeMedia(lease);
        }
      }

      if (mediaLeases.size >= 32 || mediaLeases.has(data.id)) {
        port.postMessage({ type: 'error' });
        port.close();

        return;
      }

      const lease = {
        id: data.id,
        size: data.size,
        contentType: data.contentType ?? 'video/mp4',
        clientId: client.id,
        port,
        pending: new Map(),
        streams: new Set(),
        active: 0,
        closed: false,
      };

      mediaLeases.set(data.id, lease);
      port.onmessage = (message) => {
        const reply = message.data;

        if (reply?.type === 'GCHAT_MEDIA_CLOSE' && reply.id === lease.id) {
          closeMedia(lease);

          return;
        }

        const pending = lease.pending.get(reply?.requestId);

        if (!pending) {
          return;
        }

        lease.pending.delete(reply.requestId);
        clearTimeout(pending.timer);

        if (
          reply.type === 'chunk' &&
          reply.data instanceof ArrayBuffer &&
          reply.data.byteLength === pending.length
        ) {
          pending.resolve(new Uint8Array(reply.data));
        } else {
          pending.reject(new Error('Media read failed'));
        }
      };
      port.onmessageerror = () => closeMedia(lease);
      port.start();
      port.postMessage({ type: 'ready' });
    })(),
  );
});

function mediaRange(range, size) {
  if (!range) {
    return { start: 0, end: size - 1, status: 200 };
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);

  if (!match || (!match[1] && !match[2])) {
    return { status: 400 };
  }

  let start;
  let end;

  if (!match[1]) {
    const suffix = Number(match[2]);

    if (!Number.isSafeInteger(suffix) || suffix < 1) {
      return { status: 416 };
    }

    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= size ||
    end < start
  ) {
    return { status: 416 };
  }

  return { start, end: Math.min(end, size - 1), status: 206 };
}

function serveAttachmentMedia(event) {
  const url = new URL(event.request.url);
  const prefix = mediaPrefix();

  if (url.origin !== self.location.origin || !url.pathname.startsWith(prefix)) {
    return false;
  }

  const lease = mediaLeases.get(url.pathname.slice(prefix.length));
  const headers = {
    'Content-Type': lease?.contentType ?? 'video/mp4',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
  };
  let response;

  if (!lease || lease.closed) {
    response = new Response(null, { status: 410, headers });
  } else if (event.clientId !== lease.clientId) {
    response = new Response(null, { status: 403, headers });
  } else if (!['GET', 'HEAD'].includes(event.request.method)) {
    response = new Response(null, { status: 405, headers });
  } else {
    const range = mediaRange(event.request.headers.get('Range'), lease.size);

    if (range.status >= 400) {
      headers['Content-Range'] = 'bytes */' + lease.size;
      response = new Response(null, { status: range.status, headers });
    } else {
      headers['Content-Length'] = String(range.end - range.start + 1);

      if (range.status === 206) {
        headers['Content-Range'] = `bytes ${range.start}-${range.end}/${lease.size}`;
      }

      if (event.request.method === 'HEAD') {
        response = new Response(null, { status: range.status, headers });
      } else if (lease.active >= 2) {
        delete headers['Content-Length'];
        response = new Response(null, { status: 503, headers });
      } else {
        lease.active++;
        let position = range.start;
        let closed = false;
        let requestId;
        let streamController;
        const finish = () => {
          if (closed) {
            return;
          }

          closed = true;
          lease.active--;
          lease.streams.delete(close);

          if (requestId) {
            const pending = lease.pending.get(requestId);

            if (pending) {
              clearTimeout(pending.timer);
              lease.pending.delete(requestId);
              lease.port.postMessage({ type: 'cancel', requestId });
              pending.reject(new Error('Media cancelled'));
            }
          }
        };
        const close = () => {
          if (closed) {
            return;
          }

          finish();
          streamController?.error(new Error('Media closed'));
        };

        lease.streams.add(close);
        const stream = new ReadableStream(
          {
            start(controller) {
              streamController = controller;
            },
            async pull(controller) {
              if (closed) {
                return;
              }

              try {
                const length = Math.min(1048576, range.end - position + 1);

                requestId = crypto.randomUUID();
                const data = await new Promise((resolve, reject) => {
                  const id = requestId;
                  const timer = setTimeout(() => {
                    lease.pending.delete(id);
                    lease.port.postMessage({ type: 'cancel', requestId: id });
                    reject(new Error('Media timeout'));
                  }, 15000);

                  lease.pending.set(id, { resolve, reject, timer, length });
                  lease.port.postMessage({ type: 'read', requestId: id, offset: position, length });
                });
                const { byteLength: dataByteLength } = data;

                requestId = undefined;

                if (closed) {
                  return;
                }

                position += dataByteLength;
                controller.enqueue(data);

                if (position > range.end) {
                  finish();
                  controller.close();
                }
              } catch {
                if (!closed) {
                  finish();
                  controller.error(new Error('Media read failed'));
                }
              }
            },
            cancel() {
              finish();
            },
          },
          { highWaterMark: 0 },
        );

        response = new Response(stream, { status: range.status, headers });
      }
    }
  }

  event.respondWith(response);

  return true;
}
