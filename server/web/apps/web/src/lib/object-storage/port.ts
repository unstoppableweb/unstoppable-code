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
  readonly sizeBytes: number;
  readonly version: string;
  readonly contentType: string | undefined;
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
  readonly ifAbsent?: boolean;
  readonly ifVersion?: string;
}

export interface ReadStreamOptions {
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
  readonly toStore?: ObjectStoreName;
  readonly toKey: string;
  readonly sourceVersion?: string;
  readonly ifAbsent?: boolean;
}

export interface UploadTargetOptions {
  readonly contentLength: number | bigint;
  readonly contentType?: string;
  readonly metadata?: ObjectMetadata;
  readonly expiresAt: Date;
}

export interface UploadTarget {
  readonly url: string;
  readonly method: 'PUT';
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
  createWriteStream(
    key: string,
    options: WriteStreamOptions,
  ): Promise<Writable>;
  head(key: string): Promise<ObjectHead>;
  list(prefix: string): Promise<ObjectListing[]>;
  delete(key: string, options?: DeleteObjectOptions): Promise<void>;
  copyTo(key: string, options: CopyObjectOptions): Promise<void>;
  createUploadTarget(
    key: string,
    options: UploadTargetOptions,
  ): Promise<UploadTarget>;
  createDownloadTarget(
    key: string,
    options: DownloadTargetOptions,
  ): Promise<DownloadTarget>;
  publicUrl(key: string): string;
  keyFromPublicUrl(url: string): string | null;
  nativeUri?(key: string): string;
}

export interface ObjectStoreBackendModule {
  openObjectStore(
    store: ObjectStoreName,
    env: Record<string, string | undefined>,
  ): ObjectStore;
}
