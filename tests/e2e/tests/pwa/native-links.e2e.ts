import { expect, test } from '@playwright/test';

for (const server of [false, true]) {
  for (const standalone of [false, true]) {
    test(`manual native link preserves the route without automatic launch in ${standalone ? 'PWA' : 'Safari'} (${server ? 'server' : 'root'})`, async ({
      page,
      request,
      context,
    }) => {
      test.skip(
        process.env.VITE_GCHAT_NATIVE_LAUNCH !== 'true',
        'Requires the manual native link build flag',
      );
      const source = 'https://gchat.test';
      const basename = server ? '/apps/client' : '';
      const target = '/login?returnTo=%2Fsettings%2Fgeneral%2Faudio';
      const url = source + basename + target;

      await page.addInitScript((standalone): void => {
        Object.defineProperty(navigator, 'userAgent', { value: 'iPhone' });
        Object.defineProperty(navigator, 'standalone', { value: standalone });
        const attempts: { href: string; blocked: boolean }[] = [];

        Reflect.set(window, 'nativeLinkAttempts', attempts);
        document.addEventListener('click', (event): void => {
          const anchor = event.target instanceof Element ? event.target.closest('a') : null;

          if (anchor?.protocol === 'gchat-launch-spike:') {
            attempts.push({ href: anchor.href, blocked: event.defaultPrevented });
            event.preventDefault();
          }
        });
      }, standalone);
      await page.route(source + '/**', async (route): Promise<void> => {
        const requested = new URL(route.request().url());
        const response = await request.get(requested.pathname + requested.search);

        await route.fulfill({ response });
      });
      await page.goto(url);
      const manual = page.getByRole('link', { name: 'Открыть приложение', exact: true });
      const attempts = (): Promise<{ href: string; blocked: boolean }[]> =>
        page.evaluate(() => Reflect.get(window, 'nativeLinkAttempts'));

      await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
      await expect(manual).toBeVisible();
      const link = new URL((await manual.getAttribute('href'))!);

      expect(link.protocol).toBe('gchat-launch-spike:');
      expect(link.host).toBe('open');
      expect([...link.searchParams]).toEqual([
        ['server', source],
        ['to', target],
      ]);
      expect(await attempts()).toEqual([]);
      await page.evaluate((): void => {
        window.dispatchEvent(new Event('pageshow'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(await attempts()).toEqual([]);
      await manual.click();
      expect(await attempts()).toEqual([{ href: link.href, blocked: false }]);
      await expect(page).toHaveURL(url);
      await expect(page.getByRole('button', { name: 'Войти', exact: true })).toBeVisible();
      await page.reload();
      await expect(manual).toBeVisible();
      expect(await attempts()).toEqual([]);
      await context.setOffline(true);
      await expect(manual).toHaveCount(0);
      await context.setOffline(false);
      await expect(manual).toBeVisible();
    });
  }
}
