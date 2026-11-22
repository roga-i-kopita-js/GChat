import { resolveNativeLocation } from './native-location';

/** External navigation carries only a source origin and an existing logical route. */
export function nativeLaunchUrl(to: string, origin: string): string {
  const server = new URL(origin);

  if (server.protocol !== 'https:' || server.origin !== origin) {
    throw new Error('Invalid native launch origin');
  }

  const target = resolveNativeLocation(to, origin);
  const link = new URL('gchat-launch-spike://open');

  link.searchParams.set('server', origin);
  link.searchParams.set('to', target);

  return link.href;
}
