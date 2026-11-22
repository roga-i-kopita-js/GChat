import './NativeLaunchAction.css';

import { type JSX, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';

import { useCalls } from '../../features/calls/CallsProvider';
import { useDevicePresentation } from '../../shared/device/react';
import { useExternalNavigationProtection } from '../../shared/navigation-protection';
import { Card, Text } from '../../shared/ui';
import {
  nativeLaunchAvailable,
  nativeLaunchLocation,
  nativeLaunchUrl,
  subscribeNativeLaunchAvailability,
} from '../native-launch';

export function NativeLaunchAction(): JSX.Element | null {
  const available = useSyncExternalStore(subscribeNativeLaunchAvailability, nativeLaunchAvailable);
  const { ongoing } = useCalls();
  const { loginNavigation } = useDevicePresentation();
  const protection = useExternalNavigationProtection();
  const busy = useRef(ongoing);
  const [message, setMessage] = useState('');
  const [preparing, setPreparing] = useState(false);

  useLocation();
  busy.current = ongoing;

  if (loginNavigation === 'host' || ongoing || !available) {
    return null;
  }

  let href: string;

  try {
    const basename = import.meta.env.BASE_URL === '/apps/' ? '/apps/client' : '/';

    href = nativeLaunchUrl(nativeLaunchLocation(basename), window.location.origin);
  } catch {
    return null;
  }

  return (
    <Card padding="small" className="native-launch-action">
      <a
        className="secondary"
        href={href}
        onClick={(event): void => {
          if (busy.current || preparing) {
            event.preventDefault();

            return;
          }

          if (!protection.dirty()) {
            return;
          }

          event.preventDefault();
          setPreparing(true);
          void (async (): Promise<void> => {
            try {
              const ready = await protection.prepare();

              setMessage(
                ready
                  ? 'Черновик сохранён. Нажмите «Открыть приложение» ещё раз.'
                  : 'Не удалось подготовить переход. Сохраните изменения и попробуйте снова.',
              );
            } finally {
              setPreparing(false);
            }
          })();
        }}
      >
        Открыть приложение
      </a>
      <Text as="p" variant="caption" tone="muted">
        Если приложение не открылось, продолжите в Web.
      </Text>
      {message && <p role="status">{message}</p>}
    </Card>
  );
}

export function NativeLoginLaunchAction(): JSX.Element | null {
  const location = useLocation();

  return location.pathname === '/login' ? <NativeLaunchAction /> : null;
}
