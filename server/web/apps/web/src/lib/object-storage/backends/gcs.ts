// The Google Cloud Storage backend (CAN-7960): the hosted deployment's
// storage, moved from the storage modules with their SDK call shapes intact.
// Native SDK errors pass through unwrapped (`errors.ts` reads their `code`).
//
// The web E2E GCS stub (`tests/e2e/harness/gcsStub.mjs`) serves only
// multipart uploads, media reads, metadata reads, prefix listing and deletes,
// so `put` stays `resumable: false` and `get` stays `download()`. The golden
// call-shape table in `object-storage/__tests__` pins every option here.

import type { File, FileMetadata } from '@google-cloud/storage';
import { getStorageClient } from '@/lib/gcp/runtime-storage';
import type { EnvSource } from '@/lib/config/env';
import { gcsBucketFor } from '../config';
import {
  assertValidObjectKey,
  assertValidObjectPrefix,
  lowercaseMetadata,
} from '../keys';
import type {
  ObjectHead,
  ObjectListing,
  ObjectStore,
  ObjectStoreName,
} from '../port';

const GCS_PUBLIC_ORIGIN = 'https://storage.googleapis.com';
/**
 * Resumable writes upload in chunks of this size (a multiple of 256 KiB). The
 * SDK buffers each chunk and sends it as a complete request with a known
 * length, instead of one request whose body streams from a slow producer for
 * the whole upload. It retries only transient failures (408, 429, 5xx,
 * connection resets) within its total retry window from the upload's start.
 * Costs up to one chunk of memory per open write stream, and the producer
 * waits one round trip per chunk.
 */
export const GCS_RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024;

/** Build the public HTTPS URL for an object in a public bucket. */
export function gcsPublicUrl(bucket: string, key: string): string {
  return `${GCS_PUBLIC_ORIGIN}/${bucket}/${key}`;
}

function parseSize(size: unknown): number {
  if (typeof size === 'number') return size;
  if (typeof size === 'string' && /^(?:0|[1-9]\d*)$/.test(size)) {
    return Number(size);
  }
  return Number.NaN;
}

function parseDate(value: unknown): Date | null {
  return typeof value === 'string' ? new Date(value) : null;
}

function versionOf(generation: unknown): string {
  if (typeof generation === 'string') return generation;
  if (typeof generation === 'number' || typeof generation === 'bigint') {
    return String(generation);
  }
  return '';
}

function customMetadata(metadata: FileMetadata): Record<string, string> {
  const raw = metadata.metadata;
  const result: Record<string, string> = {};
  if (typeof raw !== 'object' || raw === null) return result;
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) continue;
    result[key.toLowerCase()] = String(value);
  }
  return result;
}

function toHead(key: string, metadata: FileMetadata): ObjectHead {
  return {
    key,
    sizeBytes: parseSize(metadata.size),
    version: versionOf(metadata.generation),
    contentType:
      typeof metadata.contentType === 'string'
        ? metadata.contentType
        : undefined,
    metadata: customMetadata(metadata),
    createdAt: parseDate(metadata.timeCreated),
    updatedAt: parseDate(metadata.updated),
  };
}

function toListing(file: File): ObjectListing {
  return {
    key: file.name,
    sizeBytes: parseSize(file.metadata.size),
    version: versionOf(file.metadata.generation),
    createdAt: parseDate(file.metadata.timeCreated),
    updatedAt: parseDate(file.metadata.updated),
  };
}

export function openObjectStore(
  store: ObjectStoreName,
  env: EnvSource,
): ObjectStore {
  const bucketName = (): string => gcsBucketFor(store, env);
  async function file(key: string, generation?: string): Promise<File> {
    assertValidObjectKey(key);
    const bucket = (await getStorageClient()).bucket(bucketName());
    return generation === undefined
      ? bucket.file(key)
      : bucket.file(key, { generation });
  }

  return {
    name: store,
    backend: 'gcs',

    async put(key, bytes, options) {
      const ifGenerationMatch =
        options.ifAbsent === true ? 0 : options.ifVersion;
      const metadata =
        options.metadata === undefined
          ? undefined
          : lowercaseMetadata(options.metadata);
      // A Buffer goes to the SDK as is: `Buffer.from` would copy it, and
      // callers such as shared artifacts hold their bytes once on purpose.
      await (
        await file(key)
      ).save(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), {
        contentType: options.contentType,
        resumable: false,
        ...(metadata === undefined ? {} : { metadata: { metadata } }),
        ...(ifGenerationMatch === undefined
          ? {}
          : { preconditionOpts: { ifGenerationMatch } }),
      });
    },

    async get(key) {
      const [contents] = await (await file(key)).download();
      return contents;
    },

    async createReadStream(key, options) {
      const target = await file(key);
      return options?.validate === false
        ? target.createReadStream({ validation: false })
        : target.createReadStream();
    },

    async createWriteStream(key, options) {
      return (await file(key)).createWriteStream({
        resumable: true,
        chunkSize: GCS_RESUMABLE_CHUNK_BYTES,
        contentType: options.contentType,
        ...(options.metadata === undefined
          ? {}
          : { metadata: { metadata: lowercaseMetadata(options.metadata) } }),
        ...(options.ifAbsent === true
          ? { preconditionOpts: { ifGenerationMatch: 0 } }
          : {}),
      });
    },

    async head(key) {
      const [metadata] = await (await file(key)).getMetadata();
      return toHead(key, metadata);
    },

    async list(prefix) {
      assertValidObjectPrefix(prefix);
      const [files] = await (await getStorageClient())
        .bucket(bucketName())
        .getFiles({ prefix, autoPaginate: true });
      return files.map(toListing);
    },

    async delete(key, options) {
      await (
        await file(key)
      ).delete(
        options?.ifVersion === undefined
          ? { ignoreNotFound: true }
          : { ignoreNotFound: true, ifGenerationMatch: options.ifVersion },
      );
    },

    async copyTo(key, options) {
      assertValidObjectKey(options.toKey);
      const source = await file(key, options.sourceVersion);
      const storage = await getStorageClient();
      const destination = storage
        .bucket(gcsBucketFor(options.toStore ?? store, env))
        .file(options.toKey);
      if (options.ifAbsent === true) {
        await source.copy(destination, {
          preconditionOpts: { ifGenerationMatch: 0 },
        });
      } else {
        await source.copy(destination);
      }
    },

    async createUploadTarget(key, options) {
      const metadataHeaders: Record<string, string> = {};
      for (const [name, value] of Object.entries(
        lowercaseMetadata(options.metadata),
      )) {
        metadataHeaders[`x-goog-meta-${name}`] = value;
      }
      const headers = {
        'Content-Length': options.contentLength.toString(),
        ...metadataHeaders,
      };
      const [url] = await (
        await file(key)
      ).getSignedUrl({
        version: 'v4',
        action: 'write',
        expires: options.expiresAt,
        ...(options.contentType === undefined
          ? {}
          : { contentType: options.contentType }),
        // Bind the exact byte length (and any metadata) into the signed
        // request so GCS rejects a PUT whose body or headers differ.
        // Content-Length is CORS-safelisted, so the avatar flow needs no
        // custom bucket CORS entry.
        extensionHeaders: headers,
      });
      return { url, method: 'PUT', headers };
    },

    async createDownloadTarget(key, options) {
      const [url] = await (
        await file(key)
      ).getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: options.expiresAt,
        responseDisposition: options.disposition,
      });
      return { url };
    },

    publicUrl(key) {
      return gcsPublicUrl(bucketName(), key);
    },

    keyFromPublicUrl(url) {
      const prefix = `${GCS_PUBLIC_ORIGIN}/${bucketName()}/`;
      if (!url.startsWith(prefix)) return null;
      const key = url.slice(prefix.length);
      return key.length > 0 && !/[?#]/.test(key) ? key : null;
    },

    nativeUri(key) {
      return `gs://${bucketName()}/${key}`;
    },
  };
}
