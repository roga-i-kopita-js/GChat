import { describe, expect, it } from 'vitest';

import { nativeLaunchConfig } from './native-launch-config';

describe('native launch build mode', () => {
  it('enables the manual scheme link with a flag alone and keeps the spike separate', () => {
    expect(nativeLaunchConfig({})).toEqual({ nativeLaunch: false, nativeLaunchSpike: false });
    expect(nativeLaunchConfig({ VITE_GCHAT_NATIVE_LAUNCH: 'true' })).toEqual({
      nativeLaunch: true,
      nativeLaunchSpike: false,
    });
    expect(nativeLaunchConfig({ VITE_GCHAT_IOS_LAUNCH_SPIKE: 'true' })).toEqual({
      nativeLaunch: false,
      nativeLaunchSpike: true,
    });
  });

  it('rejects conflicting modes and invalid flags', () => {
    expect(() =>
      nativeLaunchConfig({
        VITE_GCHAT_NATIVE_LAUNCH: 'true',
        VITE_GCHAT_IOS_LAUNCH_SPIKE: 'true',
      }),
    ).toThrow('cannot be enabled together');

    for (const name of ['VITE_GCHAT_NATIVE_LAUNCH', 'VITE_GCHAT_IOS_LAUNCH_SPIKE']) {
      expect(() => nativeLaunchConfig({ [name]: 'yes' })).toThrow('must be true or false');
    }
  });
});
