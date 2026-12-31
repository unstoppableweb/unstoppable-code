import { randomUUID } from 'node:crypto';
import { createReadStream as createFileReadStream } from 'node:fs';
import { mkdtemp, open, rm, stat, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import type { EnvSource } from '@/lib/config/env';
import { readS3StorageSettings } from '@/lib/config/storage-settings';
import {
  encodeKeyPath,
  keyFromRelayPublicUrl,
  relayPublicUrl,
} from '../config';
import {
  ObjectStoreError,
  isNotFound,
  isPreconditionFailure,
  objectNotFound,
  preconditionFailed,
} from '../errors';
import {
  assertValidObjectKey,
  assertValidObjectPrefix,
  lowercaseMetadata,
} from '../keys';
import type { ObjectListing, ObjectStore, ObjectStoreName } from '../port';
import {
  createRelayDownloadTarget,
  createRelayUploadTarget,
} from '../transfer-token';

export const S3_PROBE_PREFIX = '.canopy-probe/';

interface S3Context {
  readonly client: S3Client;
  readonly bucket: string;
  readonly cacheKey: string;
}

const clients = new Map<string, S3Client>();
const conditionalWriteProbes = new Map<string, Promise<boolean>>();

function resolveContext(env: EnvSource): S3Context {
  const settings = readS3StorageSettings(env);
  const { bucket, accessKeyId, secretAccessKey } = settings;
  if (
    bucket === undefined ||
    accessKeyId === undefined ||
    secretAccessKey === undefined
  ) {
    const missing = [
      bucket === undefined ? 'CANOPY_STORAGE_S3_BUCKET' : null,
      accessKeyId === undefined ? 'CANOPY_STORAGE_S3_ACCESS_KEY_ID' : null,
      secretAccessKey === undefined
        ? 'CANOPY_STORAGE_S3_SECRET_ACCESS_KEY'
        : null,
    ].filter((name) => name !== null);
    throw new ObjectStoreError(
      `S3 storage is not configured: set ${missing.join(', ')}.`,
    );
  }
  const cacheKey = JSON.stringify([
    settings.endpoint ?? null,
    settings.region,
    bucket,
    accessKeyId,
    secretAccessKey,
    settings.forcePathStyle,
  ]);
  let client = clients.get(cacheKey);
  if (client === undefined) {
    const config: S3ClientConfig = {
      region: settings.region,
      ...(settings.endpoint === undefined
        ? {}
        : { endpoint: settings.endpoint }),
      forcePathStyle: settings.forcePathStyle,
      credentials: { accessKeyId, secretAccessKey },
      ignoreConfiguredEndpointUrls: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };
    client = new S3Client(config);
    clients.set(cacheKey, client);
  }
  return { client, bucket, cacheKey };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSdkServiceError(
  error: unknown,
): error is Error & { $metadata: Record<string, unknown> } {
  return error instanceof Error && isRecord(Reflect.get(error, '$metadata'));
}

export function toObjectStoreError(error: unknown): Error {
  if (error instanceof ObjectStoreError) return error;
  if (!isSdkServiceError(error)) {
    return error instanceof Error
      ? error
      : new ObjectStoreError('S3 request failed.', { cause: error });
  }
  const status = error.$metadata.httpStatusCode;
  if (error.name === 'NoSuchBucket') {
    return new ObjectStoreError('The configured S3 bucket does not exist.', {
      cause: error,
    });
  }
  if (
    status === 404 ||
    error.name === 'NoSuchKey' ||
    error.name === 'NotFound'
  ) {
    return objectNotFound(error);
  }
  if (status === 412 || error.name === 'PreconditionFailed') {
    return preconditionFailed(error);
  }
  const detail = typeof status === 'number' ? `, HTTP ${status}` : '';
  return new ObjectStoreError(`S3 request failed (${error.name}${detail}).`, {
    cause: error,
  });
}

async function call<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw toObjectStoreError(error);
  }
}

async function probeConditionalWrites(context: S3Context): Promise<boolean> {
  const key = `${S3_PROBE_PREFIX}${randomUUID()}`;
  const write = (): Promise<unknown> =>
    context.client.send(
      new PutObjectCommand({
        Bucket: context.bucket,
        Key: key,
        Body: new Uint8Array(0),
        IfNoneMatch: '*',
      }),
    );
  try {
    await call(write());
    try {
      await write();
      return false;
    } catch (error) {
      const mapped = toObjectStoreError(error);
      if (isPreconditionFailure(mapped)) return true;
      throw mapped;
    }
  } finally {
    await context.client
      .send(new DeleteObjectCommand({ Bucket: context.bucket, Key: key }))
      .catch(() => undefined);
  }
}

async function assertConditionalWrites(context: S3Context): Promise<void> {
  let pending = conditionalWriteProbes.get(context.cacheKey);
  if (pending === undefined) {
    pending = probeConditionalWrites(context);
    conditionalWriteProbes.set(context.cacheKey, pending);
    const probe = pending;
    void probe.catch(() => {
      if (conditionalWriteProbes.get(context.cacheKey) === probe) {
        conditionalWriteProbes.delete(context.cacheKey);
      }
    });
  }
  if (!(await pending)) {
    throw new ObjectStoreError(
      'The S3-compatible store ignores If-None-Match, so it cannot guarantee ' +
        'create-only writes. Use a store that supports conditional writes.',
    );
  }
}

function bodyStream(body: unknown): Readable {
  if (body === undefined) return Readable.from([]);
  if (body instanceof Readable) return body;
  throw new ObjectStoreError('S3 returned an unreadable object body.');
}

function compareKeys(a: ObjectListing, b: ObjectListing): number {
  return Buffer.compare(Buffer.from(a.key), Buffer.from(b.key));
}

async function spoolingWriteStream(
  store: (path: string, sizeBytes: number) => Promise<void>,
): Promise<Writable> {
  const directory = await mkdtemp(join(tmpdir(), 'canopy-s3-upload-'));
  const path = join(directory, 'body');
  let handle: FileHandle | null;
  try {
    handle = await open(path, 'w');
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const closeHandle = async (): Promise<void> => {
    const current = handle;
    handle = null;
    if (current !== null) await current.close();
  };
  let removed = false;
  const cleanup = async (): Promise<void> => {
    await closeHandle().catch(() => undefined);
    if (removed) return;
    removed = true;
    await rm(directory, { recursive: true, force: true });
  };

  return new Writable({
    write(chunk: unknown, encoding, callback): void {
      const current = handle;
      if (current === null) {
        callback(new ObjectStoreError('The upload spool is closed.'));
        return;
      }
      const bytes =
        typeof chunk === 'string'
          ? Buffer.from(chunk, encoding)
          : chunk instanceof Uint8Array
            ? chunk
            : null;
      if (bytes === null) {
        callback(new ObjectStoreError('Upload chunks must be bytes.'));
        return;
      }
      current.write(bytes).then(
        () => callback(),
        (error: unknown) => callback(toObjectStoreError(error)),
      );
    },
    final(callback): void {
      const finish = async (): Promise<void> => {
        await closeHandle();
        const { size } = await stat(path);
        await store(path, size);
        await cleanup();
      };
      finish().then(
        () => callback(),
        (error: unknown) => callback(toObjectStoreError(error)),
      );
    },
    destroy(error, callback): void {
      cleanup().then(
        () => callback(error),
        () => callback(error),
      );
    },
  });
}

export function openObjectStore(
  store: ObjectStoreName,
  env: EnvSource,
): ObjectStore {
  const context = (): S3Context => resolveContext(env);
  const objectKey = (key: string, inStore: ObjectStoreName = store): string => {
    assertValidObjectKey(key);
    return `${inStore}/${key}`;
  };
  const storePrefix = `${store}/`;

  async function getBody(key: string): Promise<Readable> {
    const fullKey = objectKey(key);
    const { client, bucket } = context();
    const output = await call(
      client.send(new GetObjectCommand({ Bucket: bucket, Key: fullKey })),
    );
    return bodyStream(output.Body);
  }

  async function hasVersion(
    { client, bucket }: S3Context,
    fullKey: string,
    version: string,
  ): Promise<boolean> {
    try {
      const head = await call(
        client.send(new HeadObjectCommand({ Bucket: bucket, Key: fullKey })),
      );
      return head.ETag === version;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  return {
    name: store,
    backend: 's3',

    async put(key, bytes, options) {
      const fullKey = objectKey(key);
      const resolved = context();
      if (options.ifAbsent === true) await assertConditionalWrites(resolved);
      const condition =
        options.ifAbsent === true
          ? { IfNoneMatch: '*' }
          : options.ifVersion === undefined
            ? {}
            : { IfMatch: options.ifVersion };
      await call(
        resolved.client.send(
          new PutObjectCommand({
            Bucket: resolved.bucket,
            Key: fullKey,
            Body: bytes,
            ContentType: options.contentType,
            Metadata: lowercaseMetadata(options.metadata),
            ...condition,
          }),
        ),
      );
    },

    async get(key) {
      return buffer(await getBody(key));
    },

    async createReadStream(key) {
      return getBody(key);
    },

    async createWriteStream(key, options) {
      const fullKey = objectKey(key);
      const resolved = context();
      if (options.ifAbsent === true) await assertConditionalWrites(resolved);
      return spoolingWriteStream(async (path, sizeBytes) => {
        await call(
          resolved.client.send(
            new PutObjectCommand({
              Bucket: resolved.bucket,
              Key: fullKey,
              Body: createFileReadStream(path),
              ContentLength: sizeBytes,
              ContentType: options.contentType,
              Metadata: lowercaseMetadata(options.metadata),
              ...(options.ifAbsent === true ? { IfNoneMatch: '*' } : {}),
            }),
          ),
        );
      });
    },

    async head(key) {
      const fullKey = objectKey(key);
      const { client, bucket } = context();
      const output = await call(
        client.send(new HeadObjectCommand({ Bucket: bucket, Key: fullKey })),
      );
      const modified = output.LastModified ?? null;
      return {
        key,
        sizeBytes: output.ContentLength ?? Number.NaN,
        version: output.ETag ?? '',
        contentType: output.ContentType,
        metadata: lowercaseMetadata(output.Metadata),
        createdAt: modified,
        updatedAt: modified,
      };
    },

    async list(prefix) {
      assertValidObjectPrefix(prefix);
      const { client, bucket } = context();
      const listings: ObjectListing[] = [];
      let continuationToken: string | undefined;
      do {
        const page = await call(
          client.send(
            new ListObjectsV2Command({
              Bucket: bucket,
              Prefix: `${storePrefix}${prefix}`,
              ...(continuationToken === undefined
                ? {}
                : { ContinuationToken: continuationToken }),
            }),
          ),
        );
        for (const entry of page.Contents ?? []) {
          const fullKey = entry.Key;
          if (fullKey === undefined || !fullKey.startsWith(storePrefix)) {
            continue;
          }
          const modified = entry.LastModified ?? null;
          listings.push({
            key: fullKey.slice(storePrefix.length),
            sizeBytes: entry.Size ?? Number.NaN,
            version: entry.ETag ?? '',
            createdAt: modified,
            updatedAt: modified,
          });
        }
        continuationToken =
          page.IsTruncated === true ? page.NextContinuationToken : undefined;
        if (page.IsTruncated === true && continuationToken === undefined) {
          throw new ObjectStoreError(
            'S3 returned a truncated listing without a continuation token.',
          );
        }
      } while (continuationToken !== undefined);
      return listings.sort(compareKeys);
    },

    async delete(key, options) {
      const fullKey = objectKey(key);
      const { client, bucket } = context();
      try {
        await call(
          client.send(
            new DeleteObjectCommand({
              Bucket: bucket,
              Key: fullKey,
              ...(options?.ifVersion === undefined
                ? {}
                : { IfMatch: options.ifVersion }),
            }),
          ),
        );
      } catch (error) {
        if (isNotFound(error)) return;
        throw error;
      }
    },

    async copyTo(key, options) {
      const sourceKey = objectKey(key);
      const destinationKey = objectKey(options.toKey, options.toStore ?? store);
      const resolved = context();
      if (options.ifAbsent === true) await assertConditionalWrites(resolved);
      try {
        await call(
          resolved.client.send(
            new CopyObjectCommand({
              Bucket: resolved.bucket,
              Key: destinationKey,
              CopySource: `${encodeURIComponent(resolved.bucket)}/${encodeKeyPath(sourceKey)}`,
              MetadataDirective: 'COPY',
              ...(options.sourceVersion === undefined
                ? {}
                : { CopySourceIfMatch: options.sourceVersion }),
              ...(options.ifAbsent === true ? { IfNoneMatch: '*' } : {}),
            }),
          ),
        );
      } catch (error) {
        if (
          options.sourceVersion !== undefined &&
          isPreconditionFailure(error) &&
          (options.ifAbsent !== true ||
            !(await hasVersion(resolved, sourceKey, options.sourceVersion)))
        ) {
          throw objectNotFound(error);
        }
        throw error;
      }
    },

    async createUploadTarget(key, options) {
      assertValidObjectKey(key);
      return createRelayUploadTarget(store, key, options, env);
    },

    async createDownloadTarget(key, options) {
      assertValidObjectKey(key);
      return createRelayDownloadTarget(store, key, options, env);
    },

    publicUrl(key) {
      assertValidObjectKey(key);
      return relayPublicUrl(key, env);
    },

    keyFromPublicUrl(url) {
      return keyFromRelayPublicUrl(url, env);
    },
  };
}
