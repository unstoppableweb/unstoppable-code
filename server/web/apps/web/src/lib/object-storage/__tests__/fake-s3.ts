// An in-memory S3 for the object storage goldens (CAN-7960, CAN-8115). It is
// a helper, not a test file. A test installs it with
//
//   jest.mock('@aws-sdk/client-s3', () =>
//     jest
//       .requireActual<typeof import('./fake-s3')>('./fake-s3')
//       .fakeS3Module(
//         jest.requireActual<typeof import('@aws-sdk/client-s3')>(
//           '@aws-sdk/client-s3',
//         ),
//       ),
//   );
//
// Only the SDK client is replaced; the command classes stay real, so a
// backend's requests are inspected exactly as it builds them. Everything
// from the SDK is imported as a type: loading the SDK here at runtime would
// re-enter the mock factory. Plain functions only, because `resetMocks`
// clears every `jest.fn` between tests.

import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type { S3ClientConfig, S3ServiceException } from '@aws-sdk/client-s3';

type S3Module = typeof import('@aws-sdk/client-s3');

export interface FakeObject {
  body: Buffer;
  etag: string;
  contentType: string | undefined;
  metadata: Record<string, string>;
  lastModified: Date;
}

export interface FakeS3State {
  objects: Map<string, FakeObject>;
  sent: unknown[];
  pageSize: number;
  ignoreIfNoneMatch: boolean;
  nextEtag: number;
}

const DEFAULT_PAGE_SIZE = 2;

export const fakeS3ClientConfigs: S3ClientConfig[] = [];
export const fakeS3State: FakeS3State = {
  objects: new Map(),
  sent: [],
  pageSize: DEFAULT_PAGE_SIZE,
  ignoreIfNoneMatch: false,
  nextEtag: 1,
};

let sdk: S3Module | undefined;

function actualSdk(): S3Module {
  if (sdk === undefined) {
    throw new Error('Install the fake with fakeS3Module first.');
  }
  return sdk;
}

/** Clears stored objects and sent commands and restores the defaults. */
export function resetFakeS3(): void {
  fakeS3State.objects.clear();
  fakeS3State.sent = [];
  fakeS3State.pageSize = DEFAULT_PAGE_SIZE;
  fakeS3State.ignoreIfNoneMatch = false;
}

export function s3Error(
  name: string,
  httpStatusCode: number,
): S3ServiceException {
  return new (actualSdk().S3ServiceException)({
    name,
    $fault: 'client',
    $metadata: { httpStatusCode },
    message: name,
  });
}

async function bodyBytes(body: unknown): Promise<Buffer> {
  if (body instanceof Readable) return buffer(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  throw new Error('Unexpected body type.');
}

/** The fake's map key for a bucket and object key. */
export function fakeS3ObjectKey(
  bucket: string | undefined,
  key: string | undefined,
): string {
  return `${bucket ?? ''}\0${key ?? ''}`;
}

function store(
  bucket: string | undefined,
  key: string | undefined,
  fields: Omit<FakeObject, 'etag' | 'lastModified'>,
): void {
  fakeS3State.objects.set(fakeS3ObjectKey(bucket, key), {
    ...fields,
    etag: `"etag-${fakeS3State.nextEtag++}"`,
    lastModified: new Date(),
  });
}

async function send(command: unknown): Promise<unknown> {
  const {
    CopyObjectCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
  } = actualSdk();
  const state = fakeS3State;
  state.sent.push(command);
  if (command instanceof PutObjectCommand) {
    const { Bucket, Key, IfNoneMatch, IfMatch } = command.input;
    // The body is read before the conditions are checked, so the check and
    // the store happen with no await between them, as S3 applies them
    // atomically to concurrent writes.
    const body = await bodyBytes(command.input.Body);
    const existing = state.objects.get(fakeS3ObjectKey(Bucket, Key));
    if (IfNoneMatch === '*' && existing && !state.ignoreIfNoneMatch) {
      throw s3Error('PreconditionFailed', 412);
    }
    if (IfMatch !== undefined && existing?.etag !== IfMatch) {
      throw existing
        ? s3Error('PreconditionFailed', 412)
        : s3Error('NoSuchKey', 404);
    }
    store(Bucket, Key, {
      body,
      contentType: command.input.ContentType,
      metadata: { ...command.input.Metadata },
    });
    return { $metadata: {} };
  }
  if (command instanceof GetObjectCommand) {
    const found = state.objects.get(
      fakeS3ObjectKey(command.input.Bucket, command.input.Key),
    );
    if (!found) throw s3Error('NoSuchKey', 404);
    return { $metadata: {}, Body: Readable.from([found.body]) };
  }
  if (command instanceof HeadObjectCommand) {
    const found = state.objects.get(
      fakeS3ObjectKey(command.input.Bucket, command.input.Key),
    );
    if (!found) throw s3Error('NotFound', 404);
    return {
      $metadata: {},
      ContentLength: found.body.length,
      ETag: found.etag,
      ContentType: found.contentType,
      Metadata: found.metadata,
      LastModified: found.lastModified,
    };
  }
  if (command instanceof ListObjectsV2Command) {
    const prefix = `${command.input.Bucket ?? ''}\0${command.input.Prefix ?? ''}`;
    const keys = [...state.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort();
    const start = Number(command.input.ContinuationToken ?? '0');
    const end = start + state.pageSize;
    const truncated = end < keys.length;
    return {
      $metadata: {},
      Contents: keys.slice(start, end).map((key) => {
        const found = state.objects.get(key);
        return {
          Key: key.slice(key.indexOf('\0') + 1),
          Size: found?.body.length,
          ETag: found?.etag,
          LastModified: found?.lastModified,
        };
      }),
      IsTruncated: truncated,
      ...(truncated ? { NextContinuationToken: String(end) } : {}),
    };
  }
  if (command instanceof DeleteObjectCommand) {
    const key = fakeS3ObjectKey(command.input.Bucket, command.input.Key);
    const found = state.objects.get(key);
    if (command.input.IfMatch !== undefined) {
      if (!found) throw s3Error('NoSuchKey', 404);
      if (found.etag !== command.input.IfMatch) {
        throw s3Error('PreconditionFailed', 412);
      }
    }
    state.objects.delete(key);
    return { $metadata: {} };
  }
  if (command instanceof CopyObjectCommand) {
    const source = command.input.CopySource ?? '';
    const separator = source.indexOf('/');
    const sourceBucket = decodeURIComponent(source.slice(0, separator));
    const sourceKey = source
      .slice(separator + 1)
      .split('/')
      .map(decodeURIComponent)
      .join('/');
    const found = state.objects.get(fakeS3ObjectKey(sourceBucket, sourceKey));
    if (!found) throw s3Error('NoSuchKey', 404);
    if (
      command.input.CopySourceIfMatch !== undefined &&
      found.etag !== command.input.CopySourceIfMatch
    ) {
      throw s3Error('PreconditionFailed', 412);
    }
    if (
      command.input.IfNoneMatch === '*' &&
      state.objects.has(
        fakeS3ObjectKey(command.input.Bucket, command.input.Key),
      )
    ) {
      throw s3Error('PreconditionFailed', 412);
    }
    store(command.input.Bucket, command.input.Key, {
      body: found.body,
      contentType: found.contentType,
      metadata: { ...found.metadata },
    });
    return { $metadata: {} };
  }
  throw new Error('Unexpected command.');
}

class FakeS3Client {
  constructor(config: S3ClientConfig) {
    fakeS3ClientConfigs.push(config);
  }

  send(command: unknown): Promise<unknown> {
    return send(command);
  }
}

/** The `@aws-sdk/client-s3` module with its client replaced by the fake. */
export function fakeS3Module(actual: S3Module) {
  sdk = actual;
  return { ...actual, S3Client: FakeS3Client };
}
