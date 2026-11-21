import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { jest } from '@jest/globals';

import { storageSettings } from '../../test/storage.fixture.js';
import { S3StorageTransport } from './storage.transport.js';
import { STORAGE_MAX_CONTAINER_SIZE, StorageIntegrityError } from './storage.types.js';

describe('S3 transport without a network', (): void => {
  let transport: S3StorageTransport;

  beforeEach((): void => {
    transport = new S3StorageTransport(storageSettings());
  });
  afterEach((): void => {
    transport.close();
    jest.restoreAllMocks();
  });

  it('uses immutable PUT and a native SHA-256 checksum', async (): Promise<void> => {
    const send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValueOnce({} as never);
    const body = Buffer.from('ciphertext');

    await expect(transport.put('gchat/test/dialogs/id', body)).resolves.toBe(true);
    const command = send.mock.calls[0][0];

    expect(command).toBeInstanceOf(PutObjectCommand);
    expect((command as PutObjectCommand).input).toMatchObject({
      IfNoneMatch: '*',
      ContentType: 'application/octet-stream',
      ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
    });
  });

  it('distinguishes absence, conditional collision and dependency failure', async (): Promise<void> => {
    const send = jest.spyOn(S3Client.prototype, 'send');

    send.mockRejectedValueOnce(
      new S3ServiceException({
        name: 'NoSuchKey',
        $fault: 'client',
        $metadata: { httpStatusCode: 404 },
      }) as never,
    );
    await expect(transport.get('missing')).resolves.toBeUndefined();
    send.mockRejectedValueOnce(
      new S3ServiceException({
        name: 'PreconditionFailed',
        $fault: 'client',
        $metadata: { httpStatusCode: 412 },
      }) as never,
    );
    await expect(transport.put('existing', Buffer.alloc(0))).resolves.toBe(false);
    send.mockRejectedValueOnce(new Error('offline') as never);
    await expect(transport.get('offline')).rejects.toThrow('offline');
  });

  it('bounds actual response bytes regardless of Content-Length', async (): Promise<void> => {
    const stream = Readable.from([Buffer.alloc(STORAGE_MAX_CONTAINER_SIZE), Buffer.from([1])]);

    jest
      .spyOn(S3Client.prototype, 'send')
      .mockResolvedValueOnce({ Body: stream, ContentLength: 1 } as never);
    await expect(transport.get('oversized')).rejects.toThrow(StorageIntegrityError);
    expect(stream.destroyed).toBe(true);
  });

  it('resolves missing-key 403 with a bounded listing without hiding access denied', async (): Promise<void> => {
    const denied = (): S3ServiceException =>
      new S3ServiceException({
        name: 'AccessDenied',
        $fault: 'client',
        $metadata: { httpStatusCode: 403 },
      });
    const send = jest.spyOn(S3Client.prototype, 'send');

    send.mockRejectedValueOnce(denied() as never).mockResolvedValueOnce({ Contents: [] } as never);
    await expect(transport.get('gchat/test/dialogs/missing')).resolves.toBeUndefined();
    send
      .mockRejectedValueOnce(denied() as never)
      .mockResolvedValueOnce({ Contents: [{ Key: 'gchat/test/dialogs/existing' }] } as never);
    await expect(transport.get('gchat/test/dialogs/existing')).rejects.toMatchObject({
      name: 'AccessDenied',
    });
    send.mockRejectedValueOnce(denied() as never).mockRejectedValueOnce(denied() as never);
    await expect(transport.get('gchat/test/dialogs/unknown')).rejects.toMatchObject({
      name: 'AccessDenied',
    });
  });

  it('applies the deadline to a hanging response body and aborts shutdown', async (): Promise<void> => {
    const controller = new AbortController();

    jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const stream = new Readable({ read(): void {} });

    jest.spyOn(S3Client.prototype, 'send').mockResolvedValueOnce({ Body: stream } as never);
    const operation = transport.get('hanging');

    controller.abort();
    await expect(operation).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
    transport.close();
    await expect(transport.get('closed')).rejects.toThrow('unavailable');
  });

  it('uses the regional AWS endpoint and explicit credentials through the real SDK signer', async (): Promise<void> => {
    const previous = process.env.AWS_ENDPOINT_URL_S3;

    process.env.AWS_ENDPOINT_URL_S3 = 'http://untrusted.invalid';
    transport.close();
    transport = new S3StorageTransport(storageSettings());
    const requests: { hostname: string; protocol: string; headers: Record<string, string> }[] = [];
    const client: S3Client = (transport as any).client;

    client.config.requestHandler = {
      handle: async (request: any): Promise<any> => {
        requests.push(request);

        return {
          response: {
            statusCode: 200,
            headers: {},
            body: Readable.from([
              '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated><KeyCount>0</KeyCount></ListBucketResult>',
            ]),
          },
        };
      },
      destroy(): void {},
    };

    try {
      await transport.probe('gchat/test/');
      expect(requests).toHaveLength(1);
      expect(requests[0].hostname).toBe('gchat-storage-test.s3.eu-north-1.amazonaws.com');
      expect(requests[0].protocol).toBe('https:');
      expect(requests[0].headers.authorization).toContain('Credential=test-only/');
    } finally {
      if (previous === undefined) {
        delete process.env.AWS_ENDPOINT_URL_S3;
      } else {
        process.env.AWS_ENDPOINT_URL_S3 = previous;
      }
    }
  });
});
