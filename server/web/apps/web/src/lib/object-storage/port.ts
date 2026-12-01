// ---------------------------------------------------------------------------
// The object storage port (CAN-7960).
//
// One `ObjectStore` is bound to one logical store. The GCS backend serves the
// hosted deployment exactly as the storage modules did before the port; the
// local filesystem and S3-compatible backends let a self-hosted server store
// files without Google Cloud. See docs/web-object-storage.md.
//
// Rules every backend keeps:
// - `version` is an opaque token. Callers only compare it for equality and
//   pass it back exactly as received.
// - Custom metadata keys are lowercase on write and on read.
// - An invalid key (empty, NUL byte, empty / `.` / `..` segment) is rejected
//   before any I/O (`keys.ts`).
// - A missing object is an error whose numeric `code` is 404; a failed
//   precondition is 412 (`errors.ts`). I/O failures carry no 4xx status.
// ---------------------------------------------------------------------------

import type { Readable, Writable } from 'node:stream';
import type { StorageBackend } from '@/lib/config/storage-settings';

export const OBJECT_STORE_NAMES = [
  'private',
  'public',
  'shared-containers',
  'transcripts',
] as const;
export type ObjectStoreName = (typeof OBJECT_STORE_NAMES)[number];

export type ObjectMetadata = Readonly<Record<string, string>>;

export interface ObjectHead {
  readonly key: string;
  /** NaN when the backend reported no usable size. */
  readonly sizeBytes: number;
  /** Empty when the backend reported none. */
  readonly version: string;
  readonly contentType: string | undefined;
  /** Custom metadata, keys lowercase. */
  readonly metadata: Readonly<Record<string, string | undefined>>;
  readonly createdAt: Date | null;
  readonly updatedAt: Date | null;
}

export interface ObjectListing {
  readonly key: string;
  readonly sizeBytes: number;
  readonly version: string;
  readonly createdAt: Date | null;
  readonly updatedAt: Date | null;
}

export interface PutObjectOptions {
  readonly contentType: string;
  readonly metadata?: ObjectMetadata;
  /** Write only when no object exists under the key (412 otherwise). */
  readonly ifAbsent?: boolean;
  /** Write only over this version (412 otherwise). */
  readonly ifVersion?: string;
}

export interface ReadStreamOptions {
  /** GCS download validation. False skips it; a no-op on local and S3. */
  readonly validate?: boolean;
}

export interface WriteStreamOptions {
  readonly contentType: string;
  readonly metadata?: ObjectMetadata;
  readonly ifAbsent?: boolean;
}

export interface DeleteObjectOptions {
  readonly ifVersion?: string;
}

export interface CopyObjectOptions {
  /** Defaults to this store. */
  readonly toStore?: ObjectStoreName;
  readonly toKey: string;
  /** Copy only this source version (404 otherwise). */
  readonly sourceVersion?: string;
  /** Copy only when the destination does not exist (412 otherwise). */
  readonly ifAbsent?: boolean;
}

export interface UploadTargetOptions {
  readonly contentLength: number | bigint;
  /** The `Content-Type` the client must send, when one is signed. */
  readonly contentType?: string;
  /** Custom metadata stored with the object; travels as `x-goog-meta-*`. */
  readonly metadata?: ObjectMetadata;
  readonly expiresAt: Date;
}

export interface UploadTarget {
  readonly url: string;
  readonly method: 'PUT';
  /** The headers the client must send verbatim. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface DownloadTargetOptions {
  readonly expiresAt: Date;
  readonly disposition: 'attachment';
}

export interface DownloadTarget {
  readonly url: string;
}

export interface ObjectStore {
  readonly name: ObjectStoreName;
  readonly backend: StorageBackend;
  put(key: string, bytes: Uint8Array, options: PutObjectOptions): Promise<void>;
  get(key: string): Promise<Buffer>;
  createReadStream(key: string, options?: ReadStreamOptions): Promise<Readable>;
  /** `finish` means stored. */
  createWriteStream(
    key: string,
    options: WriteStreamOptions,
  ): Promise<Writable>;
  head(key: string): Promise<ObjectHead>;
  /** Raw string prefix match; complete and sorted by key. */
  list(prefix: string): Promise<ObjectListing[]>;
  /** A missing object is success. */
  delete(key: string, options?: DeleteObjectOptions): Promise<void>;
  /** Carries metadata and content type; the copy gets a new version. */
  copyTo(key: string, options: CopyObjectOptions): Promise<void>;
  /** On `local` and `s3`, fails with 400 for a key the relay does not serve. */
  createUploadTarget(
    key: string,
    options: UploadTargetOptions,
  ): Promise<UploadTarget>;
  /** On `local` and `s3`, fails with 400 for a key the relay does not serve. */
  createDownloadTarget(
    key: string,
    options: DownloadTargetOptions,
  ): Promise<DownloadTarget>;
  /** The absolute URL a `public` object is served at. */
  publicUrl(key: string): string;
  /** The key behind a URL `publicUrl` issued; null for any other URL. */
  keyFromPublicUrl(url: string): string | null;
  /** A backend-native URI (`gs://…` on GCS). */
  nativeUri?(key: string): string;
}

/** What each backend module exports. */
export interface ObjectStoreBackendModule {
  openObjectStore(
    store: ObjectStoreName,
    env: Record<string, string | undefined>,
  ): ObjectStore;
}
