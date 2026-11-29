import {
  type CallOptions,
  CameraEvent,
  CameraFacing,
  CameraLifetime,
  type CameraSession,
  type CameraStreamRef,
  type DeviceFailure,
  type EventSource,
  type FilesService,
} from './api';
import { pauseAttachments } from './attachment-focus';
import type { BrowserCamera } from './camera-browser';
import type { CameraStore } from './camera-store';
import { DeviceError, type FileRef } from './contract';
import { cancellable, Events } from './events';
import { deviceFailure } from './failure';

export type RecordingKind = 'voice' | 'video_note';

export enum RecordingEvent {
  StateChanged = 'stateChanged',
}

export interface MessageRecordingState {
  revision: number;
  kind: RecordingKind;
  status:
    'opening' | 'ready' | 'recording' | 'paused' | 'stopping' | 'stopped' | 'cancelled' | 'error';
  elapsedMs: number;
  level: number;
  reason: 'user' | 'limit' | 'background' | 'call' | 'permissionLost' | null;
  error: DeviceFailure | null;
}

export interface RecordingResult {
  file: FileRef;
  duration: number;
}

export interface MessageRecordingSession extends EventSource<{
  [RecordingEvent.StateChanged]: MessageRecordingState;
}> {
  getState(): Promise<MessageRecordingState>;
  getStream(): Promise<CameraStreamRef>;
  setFacing(facing: CameraFacing): Promise<void>;
  start(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<RecordingResult>;
  cancel(): Promise<void>;
  release(): Promise<void>;
}

export interface RecordingsService {
  open(config: { kind: RecordingKind }, options?: CallOptions): Promise<MessageRecordingSession>;
}

class Recording
  extends Events<{ [RecordingEvent.StateChanged]: MessageRecordingState }>
  implements MessageRecordingSession
{
  state: MessageRecordingState;
  private microphone?: MediaStream;
  private camera?: CameraSession;
  private reservation?: { stream: MediaStream; release(): void };
  private recorder?: MediaRecorder;
  private audio?: AudioContext;
  private analyser?: AnalyserNode;
  private clock?: ReturnType<typeof setInterval>;
  private writer?: Awaited<ReturnType<CameraStore['begin']>>;
  private tail = Promise.resolve();
  private result?: Promise<RecordingResult>;
  private resolveResult?: (value: RecordingResult) => void;
  private rejectResult?: (cause: unknown) => void;
  private activeSince: number | null = null;
  private elapsed = 0;
  private bytes = 0;
  private saved?: FileRef;
  private failure: unknown;
  private disposed = false;
  private finishing = false;
  private offCamera?: () => void;
  private contextSignal?: AbortSignal;
  readonly lifetime = new AbortController();

  constructor(
    readonly kind: RecordingKind,
    private readonly store: CameraStore,
    private readonly files: FilesService,
    private readonly cameraProvider: BrowserCamera,
    private readonly hasCall: () => boolean,
    private readonly unlock: () => void,
  ) {
    super();
    this.state = {
      revision: 0,
      kind,
      status: 'opening',
      elapsedMs: 0,
      level: 0,
      reason: null,
      error: null,
    };
  }

  private update(patch: Partial<MessageRecordingState>): void {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    this.emit(RecordingEvent.StateChanged, this.state);
  }

  private guard(): void {
    if (this.disposed || this.lifetime.signal.aborted) {
      throw new DeviceError('CANCELLED');
    }

    if (this.hasCall()) {
      throw new DeviceError('BUSY');
    }
  }

  async initialize(signal: AbortSignal): Promise<void> {
    const combined = AbortSignal.any([signal, this.lifetime.signal]);

    try {
      this.guard();

      if (this.kind === 'video_note') {
        this.camera = await this.cameraProvider.open(
          { facing: CameraFacing.Default, lifetime: CameraLifetime.View },
          { signal: combined },
        );
        this.offCamera = this.camera.on(CameraEvent.StreamInterrupted, () =>
          this.interrupt('permissionLost'),
        );
      }

      this.microphone = await cancellable(
        async () => {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true },
            video: false,
          });
          const { getTracks: streamGetTracks } = stream;

          if (combined.aborted || this.hasCall()) {
            for (const track of streamGetTracks.bind(stream)()) {
              track.stop();
            }

            throw new DeviceError('CANCELLED');
          }

          return stream;
        },
        { signal: combined },
      );
      this.guard();
      combined.throwIfAborted();

      for (const track of this.microphone.getAudioTracks()) {
        track.addEventListener('ended', () => this.interrupt('permissionLost'), { once: true });
      }

      document.addEventListener('visibilitychange', this.visibility);
      this.contextSignal = signal;
      signal.addEventListener('abort', this.abort, { once: true });
      this.update({ status: 'ready' });
    } catch (cause) {
      await this.cancel();

      throw cause;
    }
  }

  private abort = (): void => {
    void this.cancel();
  };
  private visibility = (): void => {
    if (document.visibilityState !== 'visible') {
      this.interrupt('background');
    }
  };
  getState = async (): Promise<MessageRecordingState> => this.state;
  getStream = async (): Promise<CameraStreamRef> => {
    this.guard();

    if (!this.camera) {
      throw new DeviceError('UNSUPPORTED');
    }

    return this.camera.getStream();
  };
  setFacing = async (facing: CameraFacing): Promise<void> => {
    this.guard();

    if (!this.camera || this.state.status !== 'ready') {
      throw new DeviceError('INVALID_STATE');
    }

    await this.camera.setFacing(facing);
  };

  async start(): Promise<void> {
    this.guard();

    if (this.state.status !== 'ready' || !this.microphone) {
      throw new DeviceError('INVALID_STATE');
    }

    this.update({ status: 'opening' });

    try {
      const voice = this.kind === 'voice';
      const types = voice
        ? ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/mp4', 'audio/webm']
        : [
            'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
            'video/webm;codecs=vp8,opus',
            'video/webm;codecs=vp9,opus',
            'video/mp4',
          ];
      const mime = types.find((value) => MediaRecorder.isTypeSupported(value));

      if (!mime) {
        throw new DeviceError('UNSUPPORTED');
      }

      let stream = this.microphone;

      if (this.camera) {
        this.reservation = this.cameraProvider.reserveRecording(await this.camera.getStream());
        stream = new MediaStream([
          ...this.reservation.stream.getVideoTracks(),
          ...this.microphone.getAudioTracks(),
        ]);
      }

      let extension = 'webm';

      if (mime.includes('mp4')) {
        extension = voice ? 'm4a' : 'mp4';
      }

      this.writer = await this.store.begin(extension, mime);
      this.guard();
      this.result = new Promise((resolve, reject) => {
        this.resolveResult = resolve;
        this.rejectResult = reject;
      });
      // A recording can finish because of a limit before a consumer calls stop.
      void (async () => {
        try {
          await this.result;
        } catch {}
      })();
      const recorder = new MediaRecorder(stream, {
        mimeType: mime,
        audioBitsPerSecond: 64000,
        ...(voice ? {} : { videoBitsPerSecond: 1000000 }),
      });

      this.recorder = recorder;
      recorder.addEventListener('dataavailable', ({ data }) => {
        if (!data.size || this.disposed) {
          return;
        }

        this.bytes += data.size;

        if (this.bytes > (voice ? 16777216 : 33554432)) {
          this.failure = new DeviceError('IO_ERROR');
          this.interrupt('limit');

          return;
        }

        const prior = this.tail;

        this.tail = (async (): Promise<void> => {
          try {
            await prior;

            if (!this.failure && !this.disposed) {
              await this.writer?.write(data);
            }
          } catch (cause) {
            this.failure = cause;
            this.interrupt('limit');
          }
        })();
      });
      recorder.addEventListener('error', () => {
        this.failure = new DeviceError('DEVICE_UNAVAILABLE');
        this.interrupt('permissionLost');
      });
      recorder.addEventListener(
        'stop',
        () => {
          void this.finish();
        },
        { once: true },
      );

      try {
        this.audio = new AudioContext();
        const source = this.audio.createMediaStreamSource(this.microphone);

        this.analyser = this.audio.createAnalyser();
        this.analyser.fftSize = 256;
        source.connect(this.analyser);
        void (async () => {
          try {
            await this.audio?.resume();
          } catch {}
        })();
      } catch {
        /* Recording remains usable if the live level meter is unavailable. */
      }

      this.guard();
      pauseAttachments();
      recorder.start(250);
      this.activeSince = performance.now();
      this.update({ status: 'recording' });
      this.clock = setInterval(() => {
        if (this.hasCall()) {
          this.interrupt('call');

          return;
        }

        const elapsedMs =
          this.elapsed + (this.activeSince === null ? 0 : performance.now() - this.activeSince);
        let level = 0;

        if (this.analyser && this.state.status === 'recording') {
          const values = new Uint8Array(256);

          this.analyser.getByteTimeDomainData(values);

          for (const value of values) {
            level = Math.max(level, Math.abs(value - 128) / 128);
          }
        }

        this.update({ elapsedMs, level });

        if (elapsedMs >= (voice ? 600000 : 60000)) {
          this.interrupt('limit');
        }
      }, 100);
    } catch (cause) {
      this.failure = cause;
      this.rejectResult?.(cause);
      await this.writer?.abort();
      await this.cleanup();
      this.update({ status: 'error', error: deviceFailure(cause, 'recordings', 'start') });

      throw cause;
    }
  }

  private accountTime(): void {
    if (this.activeSince !== null) {
      this.elapsed += performance.now() - this.activeSince;
      this.activeSince = null;
    }
  }

  async pause(): Promise<void> {
    this.guard();

    if (this.state.status !== 'recording') {
      throw new DeviceError('INVALID_STATE');
    }

    this.recorder?.pause();
    this.accountTime();

    for (const track of this.microphone?.getAudioTracks() ?? []) {
      track.enabled = false;
    }

    this.update({ status: 'paused', elapsedMs: this.elapsed, level: 0 });
  }

  async resume(): Promise<void> {
    this.guard();

    if (this.state.status !== 'paused') {
      throw new DeviceError('INVALID_STATE');
    }

    for (const track of this.microphone?.getAudioTracks() ?? []) {
      track.enabled = true;
    }

    this.recorder?.resume();
    this.activeSince = performance.now();
    this.update({ status: 'recording' });
  }

  interrupt(reason: NonNullable<MessageRecordingState['reason']>): void {
    if (this.state.status === 'recording' || this.state.status === 'paused') {
      this.update({ reason });
      void (async () => {
        try {
          await this.stop();
        } catch {}
      })();
    } else if (['ready', 'opening'].includes(this.state.status)) {
      this.update({ reason });
      void this.cancel();
    }
  }

  async stop(): Promise<RecordingResult> {
    if (this.disposed) {
      throw new DeviceError('CANCELLED');
    }

    if (!this.result) {
      throw new DeviceError('INVALID_STATE');
    }

    if (this.recorder && ['recording', 'paused'].includes(this.recorder.state)) {
      this.accountTime();
      this.update({
        status: 'stopping',
        elapsedMs: this.elapsed,
        level: 0,
        reason: this.state.reason ?? 'user',
      });
      this.recorder.stop();

      for (const track of this.microphone?.getTracks() ?? []) {
        track.stop();
      }
    }

    return this.result;
  }

  private async finish(): Promise<void> {
    if (this.finishing) {
      return;
    }

    this.finishing = true;
    this.accountTime();

    try {
      await this.tail;

      if (this.failure) {
        throw this.failure;
      }

      if (this.disposed || this.elapsed < (this.kind === 'voice' ? 500 : 1000)) {
        throw new DeviceError('CANCELLED');
      }

      const file = await this.writer!.commit();

      this.saved = file;

      if (this.disposed) {
        await this.files.remove(file, { recursive: false });

        throw new DeviceError('CANCELLED');
      }

      await this.cleanup();
      const duration = Math.min(this.kind === 'voice' ? 600 : 60, this.elapsed / 1000);

      this.update({ status: 'stopped', elapsedMs: this.elapsed, level: 0 });
      this.resolveResult?.({ file, duration });
    } catch (cause) {
      await this.writer?.abort();
      await this.cleanup();
      this.update({
        status: this.disposed ? 'cancelled' : 'error',
        error: this.disposed ? null : deviceFailure(cause, 'recordings', 'stop'),
      });
      this.rejectResult?.(cause);
    }
  }

  private async cleanup(): Promise<void> {
    clearInterval(this.clock);
    document.removeEventListener('visibilitychange', this.visibility);
    this.offCamera?.();
    this.offCamera = undefined;

    for (const track of this.microphone?.getTracks() ?? []) {
      track.stop();
    }

    this.microphone = undefined;
    this.reservation?.release();
    this.reservation = undefined;
    await this.camera?.release();
    this.camera = undefined;

    if (this.audio && this.audio.state !== 'closed') {
      await this.audio.close();
    }

    this.audio = undefined;
    this.unlock();
  }

  async cancel(): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.contextSignal?.removeEventListener('abort', this.abort);
    this.lifetime.abort();

    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }

    for (const track of this.microphone?.getTracks() ?? []) {
      track.stop();
    }

    await this.tail;

    if (this.saved) {
      await this.files.remove(this.saved, { recursive: false });
      this.saved = undefined;
    } else {
      await this.writer?.abort();
    }

    await this.cleanup();
    this.rejectResult?.(new DeviceError('CANCELLED'));
    this.update({ status: 'cancelled', level: 0 });
  }

  release = async (): Promise<void> => this.cancel();
}

export class BrowserRecordings implements RecordingsService {
  private active?: Recording;

  constructor(
    private readonly store: CameraStore,
    private readonly files: FilesService,
    private readonly camera: BrowserCamera | undefined,
    private readonly context: () => AbortSignal,
    private readonly hasCall: () => boolean,
  ) {}

  async open(
    config: { kind: RecordingKind },
    options: CallOptions = {},
  ): Promise<MessageRecordingSession> {
    if (
      !this.camera ||
      !navigator.mediaDevices?.getUserMedia ||
      !globalThis.MediaRecorder ||
      !navigator.locks
    ) {
      throw new DeviceError('UNSUPPORTED');
    }

    if (this.active || this.hasCall()) {
      throw new DeviceError('BUSY');
    }

    if (config.kind !== 'voice' && config.kind !== 'video_note') {
      throw new DeviceError('INVALID_ARGUMENT');
    }

    const signal = AbortSignal.any([this.context(), ...(options.signal ? [options.signal] : [])]);

    signal.throwIfAborted();
    let unlock!: () => void;
    const held = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    let ready!: (value: boolean) => void;
    const acquired = new Promise<boolean>((resolve) => {
      ready = resolve;
    });
    const task = (async (): Promise<void> => {
      try {
        await navigator.locks.request(
          'gchat-recorded-message',
          { ifAvailable: true },
          async (lock) => {
            ready(!!lock);

            if (lock) {
              await held;
            }
          },
        );
      } catch {
        ready(false);
      }
    })();

    if (!(await acquired)) {
      throw new DeviceError('BUSY');
    }

    if (signal.aborted || this.active || this.hasCall()) {
      unlock();

      throw new DeviceError('CANCELLED');
    }

    const recording = new Recording(
      config.kind,
      this.store,
      this.files,
      this.camera,
      this.hasCall,
      () => {
        unlock();

        if (this.active === recording) {
          this.active = undefined;
        }
      },
    );

    this.active = recording;

    try {
      await recording.initialize(signal);

      return recording;
    } catch (cause) {
      await recording.cancel();
      await task;

      throw cause;
    }
  }

  sync(): void {
    if (this.hasCall()) {
      this.active?.interrupt('call');
    }
  }

  stop = async (): Promise<void> => {
    await this.active?.cancel();
  };
}
