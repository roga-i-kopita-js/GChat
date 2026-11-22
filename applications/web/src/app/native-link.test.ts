import { expect, it } from 'vitest';

import { nativeLaunchUrl } from './native-link';

it('sends only the source origin and normalized logical route to the registered scheme', () => {
  const url = new URL(nativeLaunchUrl('/admin/users?status=all&offset=25', 'https://gchat.test'));

  expect(url.protocol).toBe('gchat-launch-spike:');
  expect(url.hostname).toBe('open');
  expect(url.pathname).toBe('');
  expect([...url.searchParams]).toEqual([
    ['server', 'https://gchat.test'],
    ['to', '/admin/users?offset=25'],
  ]);
});

it('rejects untrusted targets and origins without adding session or arbitrary query data', () => {
  for (const to of [
    '/calls?token=secret',
    '//evil.test/calls',
    '/unknown',
    '/settings#fragment',
    '/settings/../calls',
  ]) {
    expect(() => nativeLaunchUrl(to, 'https://gchat.test')).toThrow();
  }

  for (const origin of [
    'http://gchat.test',
    'https://gchat.test/path',
    'https://user:password@gchat.test',
  ]) {
    expect(() => nativeLaunchUrl('/calls', origin)).toThrow();
  }

  expect(
    new URL(nativeLaunchUrl('/settings', 'https://gchat.test:8443')).searchParams.get('server'),
  ).toBe('https://gchat.test:8443');
});
