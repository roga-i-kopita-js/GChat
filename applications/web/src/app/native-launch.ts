import { resolveNativeLocation } from './native-location';

export { nativeLaunchUrl } from './native-link';

export function nativeLaunchLocation(basename: string): string {
  const { pathname, search } = window.location;
  const path = basename === '/' ? pathname : pathname.slice(basename.length);

  if (basename !== '/' && pathname !== basename && !pathname.startsWith(basename + '/')) {
    throw new Error('Invalid native launch location');
  }

  // The existing worker uses this safe call-page query for cold dialog notifications.
  const query = new URLSearchParams(search);
  const dialog = query.get('dialog_id');

  if (path === '/calls' && query.size === 1 && dialog !== null) {
    return resolveNativeLocation('/dialogs/' + dialog, window.location.origin);
  }

  return resolveNativeLocation((path || '/') + search, window.location.origin);
}

/** Manual links are available in iOS tabs and PWA; bootstrap never opens them. */
export function nativeLaunchAvailable(): boolean {
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  return (
    ios &&
    navigator.onLine !== false &&
    window.location.protocol === 'https:' &&
    import.meta.env.VITE_GCHAT_NATIVE_LAUNCH === 'true'
  );
}

export function subscribeNativeLaunchAvailability(listener: () => void): () => void {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);

  return (): void => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}
