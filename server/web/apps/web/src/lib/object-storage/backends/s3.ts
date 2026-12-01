// The S3-compatible backend (CAN-7960): AWS S3, MinIO, Cloudflare R2 and
// other stores that speak the S3 API. One bucket holds every logical store
// under a key prefix (`private/`, `public/`, `shared-containers/`,
// `transcripts/`); keys this backend returns never carry that prefix.
//
// Uploads and downloads go through the server relay (`transfer-token.ts`),
// so the store needs no public access, no CORS and no presigner.
//
// - `version` is the ETag exactly as S3 returns it (quotes included). A
//   re-PUT of identical bytes can keep the same ETag; callers compare
//   versions only to detect changed content, so that is harmless.
// - Single-request PutObject and CopyObject cap at 5 GiB. The largest objects
//   the app writes (25 MiB artifacts, 64 MiB transcript archives) are far
//   below that, so neither multipart upload nor multipart copy is used.
// - Create-only writes rely on `If-None-Match: *`, which some S3-compatible
//   stores ignore. A probe checks once per settings tuple before the first
//   create-only write and refuses create-only writes on a store that ignores
//   it, rather than silently overwriting.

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

/** Where the conditional-write probe writes: outside every store prefix. */
export const S3_PROBE_PREFIX = '.canopy-probe/';

interface S3Context {
  readonly client: S3Client;
  readonly bucket: string;
  /** Identifies the settings tuple for the client and probe caches. */
  readonly cacheKey: string;
}

// Keyed by the exact settings tuple, so a changed environment (and every test
// that changes it between cases) gets its own client and its own probe.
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
      // Always explicit, so ambient AWS_* credentials and profiles are never
      // used, and AWS_ENDPOINT_URL* cannot redirect requests elsewhere.
      credentials: { accessKeyId, secretAccessKey },
      ignoreConfiguredEndpointUrls: true,
      // Many S3-compatible stores reject the SDK's default CRC checksums.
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

/** An SDK service error carries `$metadata`; network errors do not. */
function isSdkServiceError(
  error: unknown,
): error is Error & { $metadata: Record<string, unknown> } {
  return error instanceof Error && isRecord(Reflect.get(error, '$metadata'));
}

/**
 * The port's error shape for an SDK error: 404 and 412 keep their status,
 * anything else is an I/O failure with no status. Messages carry only the
 * error name and HTTP status, never request details or credentials.
 */
export function toObjectStoreError(error: unknown): Error {
  if (error instanceof ObjectStoreError) return error;
  if (!isSdkServiceError(error)) {
    return error instanceof Error
      ? error
      : new ObjectStoreError('S3 request failed.', { cause: error });
  }
  const status = error.$metadata.httpStatusCode;
  // A missing bucket is a configuration failure, not a missing object.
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

/** Await an SDK call and map its failure to the port's error shape. */
async function call<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw toObjectStoreError(error);
  }
}

/**
 * Writes a unique key under {@link S3_PROBE_PREFIX} twice with
 * `If-None-Match: *`. True when the second write is refused with 412.
 * Any other failure rejects, so a transient error is retried next time.
 */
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

/** Throws a configuration error when the store ignores `If-None-Match`. */
async function assertConditionalWrites(context: S3Context): Promise<void> {
  let pending = conditionalWriteProbes.get(context.cacheKey);
  if (pending === undefined) {
    pending = probeConditionalWrites(context);
    conditionalWriteProbes.set(context.cacheKey, pending);
    // Only a definite outcome is cached; a failed probe runs again.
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

/** The response body as a stream; an absent body is empty. */
function bodyStream(body: unknown): Readable {
  if (body === undefined) return Readable.from([]);
  if (body instanceof Readable) return body;
  throw new ObjectStoreError('S3 returned an unreadable object body.');
}

function compareKeys(a: ObjectListing, b: ObjectListing): number {
  // Byte order of the UTF-8 keys, as GCS and S3 list.
  return Buffer.compare(Buffer.from(a.key), Buffer.from(b.key));
}

/**
 * A writable that spools to a temp file, then stores it with one PutObject in
 * `final`, so `finish` means stored. S3 needs the length up front, which a
 * stream of unknown length cannot give. The temp directory is removed on
 * success, failure and destroy.
 */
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
  // Resolved per operation, so URL helpers work without S3 settings.
  const context = (): S3Context => resolveContext(env);
  /** The bucket key for `key` in `inStore`, validated before any I/O. */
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

  /** Whether `fullKey` exists with ETag `version`. */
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
      // `validate` is GCS download validation; a no-op here.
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
      // One response holds at most 1,000 keys; follow every page.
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
        // A missing key is success. With If-Match on a missing object a
        // store may answer 404 (success) or 412 (a precondition failure).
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
        // Same-bucket copy; S3 gives the copy a new ETag and timestamps.
        await call(
          resolved.client.send(
            new CopyObjectCommand({
              Bucket: resolved.bucket,
              Key: destinationKey,
              // The header must be URL-encoded; keep the `/` separators.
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
        // S3 answers 412 both for a failed `CopySourceIfMatch` and for an
        // existing destination under `If-None-Match`. The port reports a
        // source version mismatch as 404 and an existing destination as 412,
        // so a 412 with a source version is disambiguated by reading the
        // source: if it is gone or its ETag differs, the source condition
        // failed (404); otherwise the destination exists (412). If the source
        // changes between the copy and this read, the answer may name the
        // wrong condition, but the copy was refused either way.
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
