import { afterEach, expect, it, vi } from 'vitest';

import { GChatClient } from './client';

vi.mock('../runtime/transport', () => ({
  browserTransport: { changed: vi.fn(), isUpdating: () => false },
}));

interface TestTrack {
  kind: string;
  readyState: MediaStreamTrackState;
  enabled: boolean;
  muted: boolean;
  stop: ReturnType<typeof vi.fn>;
}

interface TestStream {
  track: TestTrack;
  getTracks(): TestTrack[];
  getAudioTracks(): TestTrack[];
}

function audioStream(readyState: MediaStreamTrackState): TestStream {
  const track = { kind: 'audio', readyState, enabled: true, muted: false, stop: vi.fn() };

  return { track, getTracks: () => [track], getAudioTracks: () => [track] };
}

function fixture(): {
  client: any;
  previous: TestStream;
  next: TestStream;
  replaceTrack: ReturnType<typeof vi.fn<(track: object) => Promise<void>>>;
  getUserMedia: ReturnType<typeof vi.fn<() => Promise<TestStream>>>;
} {
  const client: any = new GChatClient();
  const previous = audioStream('ended');
  const next = audioStream('live');
  const replaceTrack = vi.fn(async (_track: object): Promise<void> => {});
  const getUserMedia = vi.fn(async () => next);

  client.state = {
    ...client.getSnapshot(),
    owner: true,
    selected: true,
    connection: 'online',
    call: { call_id: 'incoming', state: 'active' },
  };
  client.stream = previous;
  client.pc = { getSenders: () => [{ track: previous.track, replaceTrack }], close: vi.fn() };
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));

  return { client, previous, next, replaceTrack, getUserMedia };
}

afterEach(() => vi.unstubAllGlobals());

it('restores a single outgoing track on return and retains a mute changed during replacement', async () => {
  const { client, previous, next, replaceTrack, getUserMedia } = fixture();
  let installed!: () => void;

  replaceTrack.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        installed = resolve;
      }),
  );
  client.callVisibilityChanged(true);
  expect(getUserMedia).not.toHaveBeenCalled();
  client.callVisibilityChanged(false);
  const retry = client.recoverMicrophone();

  await vi.waitFor(() => expect(replaceTrack).toHaveBeenCalledOnce());
  expect(next.track.enabled).toBe(false);
  client.mute();
  installed();
  await retry;
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(next.track.enabled).toBe(false);
  expect(previous.track.stop).toHaveBeenCalledOnce();
  expect(next.track.stop).not.toHaveBeenCalled();
  expect(client.stream).toBe(next);
  expect(client.getSnapshot().microphoneWarning).toBeNull();
});

it('checks the microphone before accepting a ringing call reopened from the background', async () => {
  const { client, previous, next, getUserMedia } = fixture();

  client.pc = undefined;
  client.state.selected = false;
  client.state.call.state = 'ringing';
  next.track.readyState = 'ended';
  const send = vi.fn(async () => ({ call: null }));

  client.transport = { send, changed: vi.fn(), isUpdating: () => false };
  client.callVisibilityChanged(true);
  client.callVisibilityChanged(false);
  expect(getUserMedia).not.toHaveBeenCalled();
  await client.accept();
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalledWith('call.accept', expect.anything());
  expect(client.getSnapshot().error).toContain('Микрофон');
  expect(next.track.stop).toHaveBeenCalledOnce();
  expect(previous.track.stop).toHaveBeenCalledOnce();
});

it('preserves a live, temporarily muted microphone when returning to the call', async () => {
  const { client, previous, getUserMedia } = fixture();

  previous.track.readyState = 'live';
  previous.track.muted = true;
  await client.recoverMicrophone();
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(previous.track.stop).not.toHaveBeenCalled();
});

it.each(['ringing', 'observer', 'other device', 'hidden'])(
  'does not open a microphone for %s',
  async (reason) => {
    const { client, getUserMedia } = fixture();

    if (reason === 'ringing') {
      client.state.call.state = 'ringing';
    }

    if (reason === 'observer') {
      client.state.owner = false;
    }

    if (reason === 'other device') {
      client.state.selected = false;
    }

    if (reason === 'hidden') {
      vi.stubGlobal('document', { hidden: true });
    }

    await client.recoverMicrophone();
    expect(getUserMedia).not.toHaveBeenCalled();
  },
);

it('warns on denied capture and clears the warning after a successful retry', async () => {
  const { client, getUserMedia, replaceTrack } = fixture();

  getUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
  await client.recoverMicrophone();
  expect(client.getSnapshot().microphoneWarning).toContain('разрешения');
  expect(replaceTrack).not.toHaveBeenCalled();
  await client.recoverMicrophone();
  expect(replaceTrack).toHaveBeenCalledOnce();
  expect(client.getSnapshot().microphoneWarning).toBeNull();
});

it('stops a late grant after hangup without attaching it to a new call', async () => {
  const { client, getUserMedia, next, replaceTrack } = fixture();
  let grant!: (stream: typeof next) => void;

  getUserMedia.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        grant = resolve;
      }),
  );
  const pending = client.recoverMicrophone();

  client.disposeMedia();
  client.state.call = { call_id: 'other', state: 'active' };
  grant(next);
  await pending;
  expect(replaceTrack).not.toHaveBeenCalled();
  expect(next.track.stop).toHaveBeenCalledOnce();
  expect(client.getSnapshot().microphoneWarning).toBeNull();
});
