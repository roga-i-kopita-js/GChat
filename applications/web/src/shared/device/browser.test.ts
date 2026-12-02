import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as pwa from '../pwa';
import { vapidKey, WebPushRegistration } from '../web-push';
import { BrowserDevice, type BrowserDeviceHost } from './browser';

let listeners: Record<string, () => void>;
let host: BrowserDeviceHost;
let stops: ReturnType<typeof vi.fn>;
let current = true;

function pendingAck(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });

  return { promise, resolve };
}

function environment(permission: string): void {
  vi.stubGlobal('navigator', {
    permissions: {
      query: vi.fn(async (): Promise<unknown> => ({
        state: permission,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    },
    mediaDevices: {
      addEventListener: vi.fn(),
      getUserMedia: vi.fn(async (): Promise<unknown> => ({
        getTracks: (): unknown[] => [{ stop: stops }],
      })),
    },
  });
}
beforeEach((): void => {
  listeners = {};
  current = true;
  stops = vi.fn();
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: (name: string, handler: () => void): void => {
      listeners[name] = handler;
    },
  });
  vi.stubGlobal('window', { addEventListener: vi.fn() });
  environment('granted');
  host = {
    current: (): boolean => current,
    audioAllowed: (): boolean => true,
    stopAudio: vi.fn(),
    testMicrophone: vi.fn(async (): Promise<void> => {}),
    testSound: vi.fn(async (): Promise<void> => {}),
    setOutput: vi.fn(async (): Promise<void> => {}),
    pushRegistration: new WebPushRegistration(),
    pushOnline: (): boolean => false,
    push: vi.fn(async (): Promise<unknown> => ({})),
  };
});
afterEach((): void => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe('browser device adapter', (): void => {
  it('shows delivery only for the local subscription acknowledged on this connection', async (): Promise<void> => {
    const key = btoa('key');
    const endpoint = 'https://push.example/device';
    const getSubscription = vi.fn().mockResolvedValue(null);

    vi.spyOn(pwa, 'pwaSupported').mockReturnValue(true);
    vi.spyOn(pwa, 'readyPwa').mockResolvedValue({
      pushManager: { getSubscription },
    } as unknown as ServiceWorkerRegistration);
    vi.stubGlobal('Notification', { permission: 'granted' });
    vi.stubGlobal('window', { PushManager: {}, addEventListener: vi.fn() });
    host.pushOnline = (): boolean => true;
    host.push = vi.fn().mockResolvedValue({ public_key: key });
    const device = new BrowserDevice(host);
    const read = (): Promise<unknown> => device.execute('device.state.read', {});
    const expectDelivery = async (delivery: string): Promise<void> => {
      await expect(read()).resolves.toMatchObject({ push: { delivery } });
    };

    await expectDelivery('disabled');
    getSubscription.mockResolvedValue({
      endpoint,
      options: { applicationServerKey: vapidKey(key).buffer },
    });
    await expectDelivery('disabled');

    const ack = pendingAck();
    const pending = host.pushRegistration.update(endpoint, () => ack.promise);

    await expectDelivery('enabling');
    ack.resolve();
    await pending;
    await expectDelivery('enabled');
    host.pushRegistration.reset();
    await expectDelivery('disabled');

    await expect(
      host.pushRegistration.update(endpoint, () =>
        Promise.reject(new Error('registration failed')),
      ),
    ).rejects.toThrow('registration failed');
    await expectDelivery('error');
    const late = pendingAck();
    const old = host.pushRegistration.update(endpoint, () => late.promise);

    host.pushRegistration.reset();
    await host.pushRegistration.update('https://push.example/another', () => Promise.resolve({}));
    late.resolve();
    await old;
    await expectDelivery('disabled');
  });
  it('a permission query does not open microphone, camera or location', async (): Promise<void> => {
    const device = new BrowserDevice(host);

    await device.execute('permission.read', { resource: 'camera' });
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });
  it.each(['granted', 'denied'] as const)(
    'rereads microphone permission changed to %s without a change event',
    async (permission): Promise<void> => {
      environment('prompt');
      const device = new BrowserDevice(host);

      expect(await device.execute('permission.read', { resource: 'microphone' })).toEqual({
        permission: 'prompt',
        settingsHint: 'siteSettings',
      });
      environment(permission);
      expect(await device.execute('permission.read', { resource: 'microphone' })).toEqual({
        permission,
        settingsHint: 'siteSettings',
      });
      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    },
  );
  it('rereads microphone permission after granting access', async (): Promise<void> => {
    environment('prompt');
    const device = new BrowserDevice(host);

    await device.execute('permission.read', { resource: 'microphone' });
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementationOnce(
      async (): Promise<MediaStream> => {
        environment('granted');

        return { getTracks: (): unknown[] => [{ stop: stops }] } as unknown as MediaStream;
      },
    );
    await device.execute('permission.request', { resource: 'microphone' });
    expect(await device.execute('permission.read', { resource: 'microphone' })).toEqual({
      permission: 'granted',
      settingsHint: 'siteSettings',
    });
    expect(stops).toHaveBeenCalledOnce();
  });
  it('closes every camera track and returns only permission, not media', async (): Promise<void> => {
    const device = new BrowserDevice(host);

    expect(await device.execute('permission.request', { resource: 'camera' })).toEqual({
      outcome: 'completed',
      state: { permission: 'granted', settingsHint: 'siteSettings' },
    });
    expect(stops).toHaveBeenCalledOnce();
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: false, video: true });
  });
  it('disposes a late camera grant after logout without applying the result', async (): Promise<void> => {
    let release: (value: MediaStream) => void = (): void => {};

    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementation(
      (): Promise<MediaStream> =>
        new Promise((resolve): void => {
          release = resolve;
        }),
    );
    const device = new BrowserDevice(host);
    const pending = device.execute('permission.request', { resource: 'camera' });

    device.reset();
    current = false;
    release({ getTracks: (): unknown[] => [{ stop: stops }] } as unknown as MediaStream);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(stops).toHaveBeenCalledOnce();
  });
  it('does not prepare an outgoing call when permission was denied', async (): Promise<void> => {
    environment('denied');
    const device = new BrowserDevice(host);

    await expect(device.execute('call.prepareOutgoing', {})).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });
  it('refuses audio during a call without touching the microphone', async (): Promise<void> => {
    host.audioAllowed = (): boolean => false;
    const device = new BrowserDevice(host);

    await expect(device.execute('audio.test.start', { kind: 'sound' })).rejects.toMatchObject({
      code: 'BUSY',
    });
    expect(host.testSound).not.toHaveBeenCalled();
  });
});
