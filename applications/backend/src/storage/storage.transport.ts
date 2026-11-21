import { createHash } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { Injectable } from '@nestjs/common';

import { StorageSettings } from './storage.config.js';
import { STORAGE_MAX_CONTAINER_SIZE, StorageIntegrityError } from './storage.types.js';

export interface StorageObjectPage {
  keys: string[];
  cursor?: string;
}

export abstract class StorageTransport {
  abstract probe(prefix: string): Promise<void>;
  abstract get(key: string): Promise<Buffer | undefined>;
  abstract put(key: string, body: Buffer): Promise<boolean>;
  abstract delete(key: string): Promise<void>;
  abstract list(prefix: string, cursor?: string): Promise<StorageObjectPage>;
  abstract close(): void;
}

@Injectable()
export class S3StorageTransport extends StorageTransport {
  private readonly client?: S3Client;
  private readonly bucket: string;
  private readonly shutdown = new AbortController();

  constructor(settings: StorageSettings) {
    super();
    const config = settings.value;

    this.bucket = config.enabled ? config.bucket : '';

    if (config.enabled) {
      this.client = new S3Client({
        region: config.region,
        ignoreConfiguredEndpointUrls: true,
        authSchemePreference: ['aws.auth#sigv4'],
        disableS3ExpressSessionAuth: true,
        useFipsEndpoint: false,
        useDualstackEndpoint: false,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
          sessionToken: config.sessionToken,
        },
        maxAttempts: 1,
        requestHandler: { connectionTimeout: 3000, requestTimeout: 30000 },
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
    }
  }

  private options(): { abortSignal: AbortSignal } {
    return { abortSignal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(30000)]) };
  }

  private requireClient(): S3Client {
    if (!this.client || this.shutdown.signal.aborted) {
      throw new Error('Storage transport unavailable');
    }

    return this.client;
  }

  async probe(prefix: string): Promise<void> {
    await this.requireClient().send(
      new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, MaxKeys: 1 }),
      this.options(),
    );
  }

  async get(key: string): Promise<Buffer | undefined> {
    try {
      const options = this.options();
      const { Body: stream, ContentLength } = await this.requireClient().send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
        options,
      );

      if (!(stream instanceof Readable)) {
        throw new StorageIntegrityError();
      }

      addAbortSignal(options.abortSignal, stream);

      try {
        if (ContentLength !== undefined && ContentLength > STORAGE_MAX_CONTAINER_SIZE) {
          throw new StorageIntegrityError();
        }

        const chunks: Buffer[] = [];
        let size = 0;

        for await (const chunk of stream) {
          if (!(chunk instanceof Uint8Array)) {
            throw new StorageIntegrityError();
          }

          size += chunk.byteLength;

          if (size > STORAGE_MAX_CONTAINER_SIZE) {
            throw new StorageIntegrityError();
          }

          chunks.push(Buffer.from(chunk));
        }

        return Buffer.concat(chunks, size);
      } finally {
        stream.destroy();
      }
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
        return undefined;
      }

      // With prefix-scoped ListBucket, a missing key can produce 403 instead of 404.
      // Confirm absence using an authorized exact-prefix listing; never hide denied reads.
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 403) {
        const { Contents } = await this.requireClient().send(
          new ListObjectsV2Command({ Bucket: this.bucket, Prefix: key, MaxKeys: 1 }),
          this.options(),
        );

        if (!(Contents ?? []).some((item): boolean => item.Key === key)) {
          return undefined;
        }
      }

      throw error;
    }
  }

  async put(key: string, body: Buffer): Promise<boolean> {
    try {
      await this.requireClient().send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
          ContentType: 'application/octet-stream',
          ChecksumAlgorithm: 'SHA256',
          ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
          IfNoneMatch: '*',
        }),
        this.options(),
      );

      return true;
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412) {
        return false;
      }

      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.requireClient().send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      this.options(),
    );
  }

  async list(prefix: string, cursor?: string): Promise<StorageObjectPage> {
    const { IsTruncated, NextContinuationToken, Contents } = await this.requireClient().send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ContinuationToken: cursor,
        MaxKeys: 100,
      }),
      this.options(),
    );

    if (IsTruncated && !NextContinuationToken) {
      throw new Error('Storage listing missing continuation');
    }

    return {
      keys: (Contents ?? []).flatMap((item): string[] =>
        item.Key === undefined ? [] : [item.Key],
      ),
      cursor: IsTruncated ? NextContinuationToken : undefined,
    };
  }

  close(): void {
    this.shutdown.abort();
    this.client?.destroy();
  }
}
