import { focusAttachment } from './attachment-focus';
import type {
  AttachmentMedia,
  AttachmentPlayback,
  AttachmentPlaybackState,
  AttachmentTarget,
  MediaView,
} from './attachments';
import { DeviceError } from './contract';
import { Events } from './events';

export class BrowserAttachmentMedia implements AttachmentMedia {
  private replace?: () => void;

  constructor(
    readonly describe: (target: AttachmentTarget) => MediaView = () => ({ kind: 'file' }),
    readonly updates?: AttachmentMedia['updates'],
  ) {}

  async mount(
    host: HTMLElement,
    resource: Extract<MediaView, { state: 'ready'; source: string }>,
    signal: AbortSignal,
    replaced: () => void,
    failed?: (message: string) => void,
  ): Promise<void> {
    await this.openPlayer(host, resource, signal, replaced, failed, true);
  }

  async openPlayer(
    host: HTMLElement,
    resource: Extract<MediaView, { state: 'ready'; source: string }>,
    signal: AbortSignal,
    replaced: () => void,
    failed?: (message: string) => void,
    controls = false,
  ): Promise<AttachmentPlayback> {
    const { default: videojs } = await import('video.js');

    await import('video.js/dist/video-js.css');
    signal.throwIfAborted();

    if (resource.kind === 'image') {
      throw new DeviceError('INVALID_ARGUMENT');
    }

    this.replace?.();
    const element = document.createElement(resource.kind);

    element.className = 'video-js ' + (resource.kind === 'video' ? 'vjs-fill' : 'vjs-fluid');
    host.append(element);
    const player = videojs(element, {
      controls,
      playsinline: true,
      preload: 'metadata',
      poster: resource.poster,
      sources: [
        { src: resource.source, type: resource.kind === 'audio' ? 'audio/mpeg' : 'video/mp4' },
      ],
    });
    const error = document.createElement('p');
    let unfocus = (): void => {};
    const pauseForFocus = (): void => {
      if (!player.isDisposed()) {
        player.pause();
      }
    };

    player.on('play', () => {
      unfocus = focusAttachment(pauseForFocus);
    });
    player.on('pause', () => unfocus());
    const events = new Events<{ stateChanged: AttachmentPlaybackState }>();
    let state: AttachmentPlaybackState = {
      status: 'loading',
      duration: resource.duration ?? 0,
      position: 0,
      rate: 1,
      error: null,
    };
    const publish = (patch: Partial<AttachmentPlaybackState> = {}): void => {
      if (player.isDisposed()) {
        return;
      }

      const duration = player.duration();

      state = {
        ...state,
        duration: duration && Number.isFinite(duration) ? duration : (resource.duration ?? 0),
        position: player.currentTime() ?? 0,
        rate: player.playbackRate() ?? 1,
        ...patch,
      };
      events.emit('stateChanged', state);
    };

    player.on(['loadedmetadata', 'timeupdate', 'durationchange', 'ratechange'], () => publish());
    player.on('loadeddata', () => publish({ status: player.paused() ? 'paused' : 'playing' }));
    player.on('playing', () => publish({ status: 'playing' }));
    player.on('waiting', () => publish({ status: 'buffering' }));
    player.on('pause', () => publish({ status: 'paused' }));
    player.on('ended', () => publish({ status: 'ended' }));

    error.className = 'attachment-player-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    host.append(error);
    const report = (message: string): void => {
      error.textContent = message;
      error.hidden = false;
      failed?.(message);
      publish({ status: 'error', error: message });
    };
    const external = (event: Event): void => {
      if (event instanceof CustomEvent && typeof event.detail === 'string') {
        report(event.detail);
      }
    };

    host.addEventListener('gchat-attachment-error', external);
    player.on('error', () => {
      if (error.hidden) {
        report('Не удалось воспроизвести файл. Проверьте соединение и формат видео.');
      }
    });
    const release = (): void => {
      unfocus();
      host.removeEventListener('gchat-attachment-error', external);
      error.remove();
      signal.removeEventListener('abort', release);

      if (!player.isDisposed()) {
        player.dispose();
      }

      if (this.replace === replace) {
        this.replace = undefined;
      }

      events.clear();
    };

    const replace = (): void => {
      release();
      replaced();
    };

    this.replace = replace;
    signal.addEventListener('abort', release, { once: true });

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => done(new DeviceError('IO_ERROR')), 15000);
        const loaded = (): void => done();
        const abort = (): void => done(new DeviceError('CANCELLED'));
        const failed = (): void => done(new DeviceError('IO_ERROR'));
        const done = (cause?: unknown): void => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);

          if (!player.isDisposed()) {
            player.off('loadedmetadata', loaded);
            player.off('error', failed);
          }

          if (cause) {
            reject(cause);
          } else {
            resolve();
          }
        };

        signal.addEventListener('abort', abort, { once: true });
        player.one('loadedmetadata', loaded);
        player.one('error', failed);

        if (signal.aborted) {
          abort();
        } else if ((player.readyState() ?? 0) >= 1) {
          loaded();
        }
      });
    } catch (cause) {
      release();

      throw cause;
    }

    return {
      on: (event, handler) => events.on(event, handler),
      getState: async () => state,
      play: async () => {
        signal.throwIfAborted();
        unfocus = focusAttachment(pauseForFocus);

        try {
          await player.play();
        } catch (cause) {
          if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
            publish({ status: 'paused' });
          } else {
            report('Не удалось воспроизвести запись. Проверьте соединение.');

            throw cause;
          }
        }
      },
      pause: async () => {
        if (!player.isDisposed()) {
          player.pause();
        }
      },
      seek: async (position) => {
        signal.throwIfAborted();

        if (!Number.isFinite(position) || position < 0 || position > state.duration) {
          throw new DeviceError('INVALID_ARGUMENT');
        }

        player.currentTime(position);
      },
      setRate: async (rate) => {
        signal.throwIfAborted();

        if (![1, 1.5, 2].includes(rate)) {
          throw new DeviceError('INVALID_ARGUMENT');
        }

        player.playbackRate(rate);
        publish();
      },
      release: async () => release(),
    };
  }
}
