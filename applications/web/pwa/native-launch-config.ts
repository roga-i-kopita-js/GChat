export interface NativeLaunchConfig {
  nativeLaunch: boolean;
  nativeLaunchSpike: boolean;
}

export function nativeLaunchConfig(env: Record<string, string | undefined>): NativeLaunchConfig {
  for (const name of ['VITE_GCHAT_NATIVE_LAUNCH', 'VITE_GCHAT_IOS_LAUNCH_SPIKE']) {
    const value = env[name];

    if (value !== undefined && value !== 'true' && value !== 'false') {
      throw new Error(`${name} must be true or false`);
    }
  }

  const nativeLaunch = env.VITE_GCHAT_NATIVE_LAUNCH === 'true';
  const nativeLaunchSpike = env.VITE_GCHAT_IOS_LAUNCH_SPIKE === 'true';

  if (nativeLaunch && nativeLaunchSpike) {
    throw new Error('Native launch and the launch spike cannot be enabled together');
  }

  return { nativeLaunch, nativeLaunchSpike };
}
