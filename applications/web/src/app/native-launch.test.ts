import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { nativeLaunchAvailable, nativeLaunchLocation } from './native-launch';

const location = {
  protocol: 'https:',
  origin: 'https://gchat.test',
  pathname: '/apps/client/settings/general/audio',
  search: '',
};
const navigator = { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 1, onLine: true };

beforeEach(() => {
  Object.assign(location, {
    protocol: 'https:',
    pathname: '/apps/client/settings/general/audio',
    search: '',
  });
  Object.assign(navigator, {
    userAgent: 'iPhone',
    platform: 'iPhone',
    maxTouchPoints: 1,
    onLine: true,
  });
  vi.stubGlobal('window', { location });
  vi.stubGlobal('navigator', navigator);
  vi.stubEnv('VITE_GCHAT_NATIVE_LAUNCH', 'true');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('maps both deployments and cold notification links to the existing logical routes', () => {
  expect(nativeLaunchLocation('/apps/client')).toBe('/settings/general/audio');
  location.pathname = '/settings';
  expect(nativeLaunchLocation('/')).toBe('/settings');
  expect(() => nativeLaunchLocation('/apps/client')).toThrow();
  location.pathname = '/apps/client/calls';
  location.search = '?dialog_id=00000000-0000-4000-8000-000000000001';
  expect(nativeLaunchLocation('/apps/client')).toBe(
    '/dialogs/00000000-0000-4000-8000-000000000001',
  );
  location.search = '?token=secret';
  expect(() => nativeLaunchLocation('/apps/client')).toThrow();
});

it('offers a manual link in iOS tabs and PWA without association settings', () => {
  expect(nativeLaunchAvailable()).toBe(true);
  Object.assign(navigator, { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 5 });
  expect(nativeLaunchAvailable()).toBe(true);
  navigator.maxTouchPoints = 0;
  expect(nativeLaunchAvailable()).toBe(false);
});

it('hides the link offline, on HTTP and when disabled', () => {
  navigator.onLine = false;
  expect(nativeLaunchAvailable()).toBe(false);
  navigator.onLine = true;
  location.protocol = 'http:';
  expect(nativeLaunchAvailable()).toBe(false);
  location.protocol = 'https:';
  vi.stubEnv('VITE_GCHAT_NATIVE_LAUNCH', 'false');
  expect(nativeLaunchAvailable()).toBe(false);
});
