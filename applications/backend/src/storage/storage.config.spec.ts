import { randomBytes } from 'node:crypto';

import { ConfigService } from '@nestjs/config';

import { storageSettings } from '../../test/storage.fixture.js';
import { parseStorageConfig } from './storage.config.js';

describe('Storage configuration', (): void => {
  it('defaults to disabled without loading credentials or malformed key material', (): void => {
    expect(parseStorageConfig(new ConfigService())).toEqual({ enabled: false });
    expect(
      storageSettings({ STORAGE_ENABLED: 'false', STORAGE_ENCRYPTION_KEYS: 'broken' }).value,
    ).toEqual({ enabled: false });
  });

  it.each([true, false, 1, '', 'yes'])('rejects a non-string boolean %p', (value): void => {
    expect((): unknown => storageSettings({ STORAGE_ENABLED: value })).toThrow();
  });

  it.each([
    'STORAGE_S3_BUCKET',
    'STORAGE_S3_REGION',
    'STORAGE_NAMESPACE',
    'STORAGE_ACTIVE_KEY_ID',
    'STORAGE_AWS_ACCESS_KEY_ID',
    'STORAGE_AWS_SECRET_ACCESS_KEY',
  ])('requires %s without printing secrets', (name): void => {
    expect((): unknown => storageSettings({ [name]: '' })).toThrow(`Invalid ${name}`);
  });

  it('rejects bad key sizes, unknown active keys, aliases and noncanonical base64', (): void => {
    const key = randomBytes(32).toString('base64');

    for (const ring of [
      { first: randomBytes(31).toString('base64') },
      { other: key },
      { first: key, alias: key },
      { first: key + '\n' },
    ]) {
      expect((): unknown =>
        storageSettings({ STORAGE_ENCRYPTION_KEYS: JSON.stringify(ring) }),
      ).toThrow('Invalid Storage keyring');
    }
  });
});
