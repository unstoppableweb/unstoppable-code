import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { ObjectStoreError } from '../errors';
import { openObjectStore, toObjectStoreError } from '../backends/s3';
import {
  handleStorageTransferGet,
  handleStorageTransferPut,
} from '../transfer-service';
import { fakeS3ClientConfigs, fakeS3State, s3Error } from './fake-s3';
import { forgedGetUrl, forgedPutUrl } from './forged-transfer';

// The SDK client is replaced by an in-memory S3 (`fake-s3.ts`); the command
// classes stay real, so the backend's requests are inspected exactly as it
// builds them.
jest.mock('@aws-sdk/client-s3', () =>
  jest
    .requireActual<typeof import('./fake-s3')>('./fake-s3')
    .fakeS3Module(
      jest.requireActual<typeof import('@aws-sdk/client-s3')>(
        '@aws-sdk/client-s3',
      ),
    ),
);

const mockState = fakeS3State;
const mockClientConfigs = fakeS3ClientConfigs;

const ENV = {
  CANOPY_STORAGE_BACKEND: 's3',
  CANOPY_STORAGE_S3_BUCKET: 'b',
  CANOPY_STORAGE_S3_ACCESS_KEY_ID: 'id',
  CANOPY_STORAGE_S3_SECRET_ACCESS_KEY: 'secret',
  BETTER_AUTH_URL: 'https://canopy.example',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
};

function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected a rejection.');
    },
    (error: unknown) => error,
  );
}

function sentOf<T>(type: abstract new (...args: never[]) => T): T[] {
  return mockState.sent.filter(
    (command): command is T => command instanceof type,
  );
}

function uploadDirectories(): string[] {
  return readdirSync(tmpdir()).filter((name) =>
    name.startsWith('canopy-s3-upload-'),
  );
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const U = '0123abcd-0123-4123-8123-0123456789ab';
const STAGED = `staged/${U}/${U}/${U}/${U}`;
const REVISION = `revisions/${U}/${U}/${U}/${U}`;
const ARTIFACT = `artifacts/${U}`;

/** A PUT whose body counts every pull, so a test can prove it was never read. */
function countedPut(
  url: string,
  body: Uint8Array,
): { request: Request; pulls: () => number } {
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        controller.enqueue(body);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  // Node needs `duplex` for a streamed body; the DOM typings lack it.
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    body: stream,
    headers: { 'content-length': String(body.byteLength) },
    duplex: 'half',
  };
  return { request: new Request(url, init), pulls: () => pulls };
}

beforeEach(() => {
  mockState.objects.clear();
  mockState.sent = [];
  mockState.pageSize = 2;
  mockState.ignoreIfNoneMatch = false;
});

describe('S3 object store', () => {
  it('reports a missing object as 404 and a failed precondition as 412', async () => {
    const files = openObjectStore('private', ENV);
    await expect(files.get('missing')).rejects.toMatchObject({ code: 404 });
    await expect(files.head('missing')).rejects.toMatchObject({ code: 404 });
    await expect(files.createReadStream('missing')).rejects.toMatchObject({
      code: 404,
    });
    await files.put('a', bytes('one'), { contentType: 'text/plain' });
    await expect(
      files.put('a', bytes('two'), {
        contentType: 'text/plain',
        ifAbsent: true,
      }),
    ).rejects.toMatchObject({ code: 412, statusCode: 412 });
    await expect(files.get('a')).resolves.toEqual(Buffer.from('one'));
  });

  it('stores under the store prefix and reads objects back', async () => {
    const files = openObjectStore('shared-containers', ENV);
    await files.put('dir/a.txt', bytes('hello'), {
      contentType: 'text/plain',
      metadata: { 'Owner-Id': 'u1' },
    });
    const put = sentOf(PutObjectCommand).at(-1);
    expect(put?.input).toMatchObject({
      Bucket: 'b',
      Key: 'shared-containers/dir/a.txt',
      ContentType: 'text/plain',
      Metadata: { 'owner-id': 'u1' },
    });
    const head = await files.head('dir/a.txt');
    expect(head).toMatchObject({
      key: 'dir/a.txt',
      sizeBytes: 5,
      contentType: 'text/plain',
      metadata: { 'owner-id': 'u1' },
    });
    expect(head.version).toMatch(/^"etag-\d+"$/);
    expect(head.createdAt).toBeInstanceOf(Date);
    const stream = await files.createReadStream('dir/a.txt', {
      validate: false,
    });
    await expect(buffer(stream)).resolves.toEqual(Buffer.from('hello'));
  });

  it('writes conditionally on a version', async () => {
    const files = openObjectStore('private', ENV);
    await files.put('a', bytes('one'), { contentType: 'text/plain' });
    const { version } = await files.head('a');
    await files.put('a', bytes('two'), {
      contentType: 'text/plain',
      ifVersion: version,
    });
    const updated = await files.head('a');
    expect(updated.version).not.toBe(version);
    await expect(
      files.put('a', bytes('three'), {
        contentType: 'text/plain',
        ifVersion: version,
      }),
    ).rejects.toMatchObject({ code: 412 });
    await expect(files.get('a')).resolves.toEqual(Buffer.from('two'));
  });

  it('deletes conditionally and treats a missing key as success', async () => {
    const files = openObjectStore('private', ENV);
    await files.put('a', bytes('one'), { contentType: 'text/plain' });
    const { version } = await files.head('a');
    await files.put('a', bytes('two'), { contentType: 'text/plain' });
    await expect(
      files.delete('a', { ifVersion: version }),
    ).rejects.toMatchObject({
      code: 412,
    });
    const current = await files.head('a');
    await files.delete('a', { ifVersion: current.version });
    await expect(files.head('a')).rejects.toMatchObject({ code: 404 });
    await expect(files.delete('a')).resolves.toBeUndefined();
    await expect(
      files.delete('a', { ifVersion: current.version }),
    ).resolves.toBeUndefined();
  });

  it('copies with metadata to a new version, keeping 404 and 412 distinct', async () => {
    const quarantine = openObjectStore('private', ENV);
    const assets = openObjectStore('public', ENV);
    await quarantine.put('avatar.png', bytes('png'), {
      contentType: 'image/png',
      metadata: { Scan: 'clean' },
    });
    const source = await quarantine.head('avatar.png');

    await quarantine.copyTo('avatar.png', {
      toStore: 'public',
      toKey: 'u/avatar.png',
      sourceVersion: source.version,
      ifAbsent: true,
    });
    const copy = await assets.head('u/avatar.png');
    expect(copy).toMatchObject({
      contentType: 'image/png',
      metadata: { scan: 'clean' },
      sizeBytes: 3,
    });
    expect(copy.version).not.toBe(source.version);
    const sent = sentOf(CopyObjectCommand).at(-1);
    expect(sent?.input).toMatchObject({
      Bucket: 'b',
      Key: 'public/u/avatar.png',
      CopySource: 'b/private/avatar.png',
      MetadataDirective: 'COPY',
      CopySourceIfMatch: source.version,
      IfNoneMatch: '*',
    });

    // Destination exists, source version matches: 412.
    await expect(
      quarantine.copyTo('avatar.png', {
        toStore: 'public',
        toKey: 'u/avatar.png',
        sourceVersion: source.version,
        ifAbsent: true,
      }),
    ).rejects.toMatchObject({ code: 412 });
    // Source version mismatch: 404, with or without a destination condition.
    await expect(
      quarantine.copyTo('avatar.png', {
        toStore: 'public',
        toKey: 'u/other.png',
        sourceVersion: '"stale"',
        ifAbsent: true,
      }),
    ).rejects.toMatchObject({ code: 404 });
    await expect(
      quarantine.copyTo('avatar.png', {
        toStore: 'public',
        toKey: 'u/avatar.png',
        sourceVersion: '"stale"',
        ifAbsent: true,
      }),
    ).rejects.toMatchObject({ code: 404 });
    await expect(
      quarantine.copyTo('avatar.png', {
        toKey: 'other.png',
        sourceVersion: '"stale"',
      }),
    ).rejects.toMatchObject({ code: 404 });
    // Missing source: 404.
    await expect(
      quarantine.copyTo('gone.png', { toKey: 'x.png' }),
    ).rejects.toMatchObject({ code: 404 });
  });

  it('URL-encodes each copy source segment', async () => {
    const files = openObjectStore('private', ENV);
    await files.put('a dir/ä+b.txt', bytes('x'), { contentType: 'text/plain' });
    await files.copyTo('a dir/ä+b.txt', { toKey: 'copy.txt' });
    expect(sentOf(CopyObjectCommand).at(-1)?.input.CopySource).toBe(
      'b/private/a%20dir/%C3%A4%2Bb.txt',
    );
    await expect(files.get('copy.txt')).resolves.toEqual(Buffer.from('x'));
  });

  it('lists completely and sorted across pages, with the store prefix stripped', async () => {
    const files = openObjectStore('private', ENV);
    const other = openObjectStore('public', ENV);
    for (const key of ['c/2', 'a/1', 'c/1', 'b', 'cc', 'c/3', 'd']) {
      await files.put(key, bytes(key), { contentType: 'text/plain' });
    }
    await other.put('c/9', bytes('x'), { contentType: 'text/plain' });
    mockState.sent = [];

    const all = await files.list('');
    expect(all.map((entry) => entry.key)).toEqual([
      'a/1',
      'b',
      'c/1',
      'c/2',
      'c/3',
      'cc',
      'd',
    ]);
    expect(all[0]).toMatchObject({ sizeBytes: 3 });
    expect(all[0]?.version).toMatch(/^"etag-\d+"$/);
    // Seven keys at two per page: four requests, following each token.
    const requests = sentOf(ListObjectsV2Command);
    expect(requests).toHaveLength(4);
    expect(requests.map((request) => request.input.ContinuationToken)).toEqual([
      undefined,
      '2',
      '4',
      '6',
    ]);
    expect(requests[0]?.input.Prefix).toBe('private/');

    // A prefix that ends inside a segment.
    const partial = await files.list('c');
    expect(partial.map((entry) => entry.key)).toEqual([
      'c/1',
      'c/2',
      'c/3',
      'cc',
    ]);
    await expect(other.list('c')).resolves.toEqual([
      expect.objectContaining({ key: 'c/9' }),
    ]);
  });

  it('rejects invalid keys before any SDK call', async () => {
    const files = openObjectStore('private', ENV);
    const invalid = ['', 'a//b', './a', 'a/..', 'a\0b'];
    for (const key of invalid) {
      await expect(files.get(key)).rejects.toMatchObject({ code: 400 });
      await expect(
        files.put(key, bytes('x'), { contentType: 'text/plain' }),
      ).rejects.toMatchObject({ code: 400 });
      await expect(files.head(key)).rejects.toMatchObject({ code: 400 });
      await expect(files.delete(key)).rejects.toMatchObject({ code: 400 });
      await expect(files.copyTo('a', { toKey: key })).rejects.toMatchObject({
        code: 400,
      });
      await expect(
        files.createWriteStream(key, { contentType: 'text/plain' }),
      ).rejects.toMatchObject({ code: 400 });
      expect(() => files.publicUrl(key)).toThrow(ObjectStoreError);
    }
    await expect(files.list('a\0')).rejects.toMatchObject({ code: 400 });
    expect(mockState.sent).toHaveLength(0);
  });

  it('refuses create-only writes when the store ignores If-None-Match', async () => {
    const env = { ...ENV, CANOPY_STORAGE_S3_BUCKET: 'b-no-conditional' };
    const files = openObjectStore('private', env);
    mockState.ignoreIfNoneMatch = true;

    const error = await rejection(
      files.put('a', bytes('x'), { contentType: 'text/plain', ifAbsent: true }),
    );
    expect(error).toBeInstanceOf(ObjectStoreError);
    expect(error).toMatchObject({ code: undefined, statusCode: undefined });
    expect(String(error)).toMatch(/If-None-Match/);

    const probes = sentOf(PutObjectCommand);
    expect(probes).toHaveLength(2);
    expect(probes[0]?.input.Key).toMatch(/^\.canopy-probe\/[0-9a-f-]{36}$/);
    expect(probes[1]?.input.Key).toBe(probes[0]?.input.Key);
    expect(probes[0]?.input.IfNoneMatch).toBe('*');
    expect(sentOf(DeleteObjectCommand)[0]?.input.Key).toBe(
      probes[0]?.input.Key,
    );
    expect(mockState.objects.size).toBe(0);

    // Cached: later create-only operations fail without probing again.
    mockState.sent = [];
    await expect(
      files.copyTo('a', { toKey: 'b', ifAbsent: true }),
    ).rejects.toMatchObject({ code: undefined });
    await expect(
      files.createWriteStream('a', {
        contentType: 'text/plain',
        ifAbsent: true,
      }),
    ).rejects.toBeInstanceOf(ObjectStoreError);
    expect(mockState.sent).toHaveLength(0);
    // Unconditional writes still work.
    await files.put('a', bytes('x'), { contentType: 'text/plain' });
  });

  it('never lets a shared artifact write replace an object when the store ignores If-None-Match', async () => {
    const env = { ...ENV, CANOPY_STORAGE_S3_BUCKET: 'b-artifacts' };
    const names = [
      ...Object.keys(env),
      'SECRET_ENCRYPTION_KEY_V1',
      'SECRET_ENCRYPTION_ACTIVE_VERSION',
    ];
    const saved = new Map(names.map((name) => [name, process.env[name]]));
    Object.assign(process.env, env, {
      SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 7).toString('base64'),
      SECRET_ENCRYPTION_ACTIVE_VERSION: 'v1',
    });
    try {
      const artifacts = await import('@/lib/shared-artifacts/storage');
      const objectKey = artifacts.sharedArtifactObjectKey(
        '0123abcd-0123-4123-8123-0123456789ab',
      );
      const files = openObjectStore('shared-containers', env);
      await files.put(objectKey, bytes('existing'), {
        contentType: 'application/octet-stream',
      });
      mockState.ignoreIfNoneMatch = true;
      const error = await rejection(
        artifacts.writeSharedArtifactObject({
          objectKey,
          plaintext: Buffer.from('replacement'),
          dataKey: artifacts.createSharedArtifactDataKey(objectKey).dataKey,
        }),
      );
      expect(error).toBeInstanceOf(ObjectStoreError);
      expect(String(error)).toMatch(/If-None-Match/);
      await expect(files.get(objectKey)).resolves.toEqual(
        Buffer.from('existing'),
      );
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('probes once per settings and keeps the probe out of every store', async () => {
    const env = { ...ENV, CANOPY_STORAGE_S3_BUCKET: 'b-probe-once' };
    const files = openObjectStore('private', env);
    await files.put('a', bytes('x'), {
      contentType: 'text/plain',
      ifAbsent: true,
    });
    await files.put('b', bytes('x'), {
      contentType: 'text/plain',
      ifAbsent: true,
    });
    const probeWrites = sentOf(PutObjectCommand).filter((command) =>
      command.input.Key?.startsWith('.canopy-probe/'),
    );
    expect(probeWrites).toHaveLength(2);
    expect((await files.list('')).map((entry) => entry.key)).toEqual([
      'a',
      'b',
    ]);
  });

  it('maps SDK errors to the port error shape without leaking details', () => {
    expect(toObjectStoreError(s3Error('NoSuchKey', 404))).toMatchObject({
      code: 404,
    });
    expect(toObjectStoreError(s3Error('NotFound', 404))).toMatchObject({
      code: 404,
    });
    expect(
      toObjectStoreError(s3Error('PreconditionFailed', 412)),
    ).toMatchObject({
      code: 412,
    });
    const denied = toObjectStoreError(s3Error('AccessDenied', 403));
    expect(denied).toBeInstanceOf(ObjectStoreError);
    expect(denied).toMatchObject({ code: undefined });
    expect(denied.message).toBe('S3 request failed (AccessDenied, HTTP 403).');
    expect(denied.message).not.toMatch(/secret/);
    const bucket = toObjectStoreError(s3Error('NoSuchBucket', 404));
    expect(bucket).toMatchObject({ code: undefined });
    const network = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });
    expect(toObjectStoreError(network)).toBe(network);
  });

  it('passes explicit credentials and checksum settings to the client', async () => {
    const env = {
      ...ENV,
      CANOPY_STORAGE_S3_BUCKET: 'b-config',
      CANOPY_STORAGE_S3_ACCESS_KEY_ID: 'config-id',
    };
    const before = mockClientConfigs.length;
    await openObjectStore('private', env).list('');
    await openObjectStore('public', env).list('');
    expect(mockClientConfigs).toHaveLength(before + 1);
    const config = mockClientConfigs.at(-1);
    expect(config).toEqual({
      region: 'us-east-1',
      forcePathStyle: false,
      credentials: { accessKeyId: 'config-id', secretAccessKey: 'secret' },
      ignoreConfiguredEndpointUrls: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });

    await openObjectStore('private', {
      ...env,
      CANOPY_STORAGE_S3_ENDPOINT: 'http://minio:9000',
      CANOPY_STORAGE_S3_REGION: 'auto',
      CANOPY_STORAGE_S3_FORCE_PATH_STYLE: 'true',
    }).list('');
    expect(mockClientConfigs.at(-1)).toMatchObject({
      endpoint: 'http://minio:9000',
      region: 'auto',
      forcePathStyle: true,
    });
  });

  it('fails with a configuration error when a required setting is missing', async () => {
    const files = openObjectStore('private', {
      ...ENV,
      CANOPY_STORAGE_S3_SECRET_ACCESS_KEY: undefined,
    });
    const error = await rejection(files.get('a'));
    expect(error).toBeInstanceOf(ObjectStoreError);
    expect(error).toMatchObject({ code: undefined });
    expect(String(error)).toMatch(/CANOPY_STORAGE_S3_SECRET_ACCESS_KEY/);
  });

  it('spools a write stream, stores it on finish and removes the temp file', async () => {
    const files = openObjectStore('transcripts', ENV);
    const writable = await files.createWriteStream('archive.jsonl', {
      contentType: 'application/x-ndjson',
      ifAbsent: true,
    });
    await pipeline(
      Readable.from([Buffer.from('line 1\n'), 'line 2\n']),
      writable,
    );

    const put = sentOf(PutObjectCommand).find(
      (command) => command.input.Key === 'transcripts/archive.jsonl',
    );
    expect(put?.input).toMatchObject({
      ContentLength: 14,
      ContentType: 'application/x-ndjson',
      IfNoneMatch: '*',
    });
    const body = put?.input.Body;
    const path =
      body !== null && typeof body === 'object' && 'path' in body
        ? String(body.path)
        : '';
    expect(path).not.toBe('');
    expect(existsSync(dirname(path))).toBe(false);
    await expect(files.get('archive.jsonl')).resolves.toEqual(
      Buffer.from('line 1\nline 2\n'),
    );

    const again = await files.createWriteStream('archive.jsonl', {
      contentType: 'application/x-ndjson',
      ifAbsent: true,
    });
    await expect(
      pipeline(Readable.from([Buffer.from('x')]), again),
    ).rejects.toMatchObject({ code: 412 });
  });

  it('removes the temp file when a write stream is destroyed', async () => {
    const before = new Set(uploadDirectories());
    const files = openObjectStore('private', ENV);
    const writable = await files.createWriteStream('partial', {
      contentType: 'text/plain',
    });
    const created = uploadDirectories().filter((name) => !before.has(name));
    expect(created).toHaveLength(1);
    writable.write('partial data');
    writable.destroy();
    await new Promise((resolve) => writable.once('close', resolve));
    expect(uploadDirectories().filter((name) => !before.has(name))).toEqual([]);
    expect(sentOf(PutObjectCommand)).toHaveLength(0);
  });

  it('refuses a validly signed relay token for an artifact key before any store call (CAN-8151)', async () => {
    const containers = openObjectStore('shared-containers', ENV);
    await containers.put(ARTIFACT, bytes('ciphertext'), {
      contentType: 'application/octet-stream',
    });
    mockState.sent = [];

    const replacement = bytes('replaced!!');
    const { request, pulls } = countedPut(
      forgedPutUrl('shared-containers', ARTIFACT, replacement.byteLength, ENV),
      replacement,
    );
    const putResponse = await handleStorageTransferPut(request, ENV);
    expect(putResponse.status).toBe(404);
    expect(await putResponse.text()).toBe('');
    expect(pulls()).toBe(0);
    expect(request.bodyUsed).toBe(false);
    const getResponse = await handleStorageTransferGet(
      new Request(forgedGetUrl('shared-containers', ARTIFACT, ENV)),
      ENV,
    );
    expect(getResponse.status).toBe(404);
    expect(await getResponse.text()).toBe('');
    expect(mockState.sent).toHaveLength(0);
    expect(Buffer.from(await containers.get(ARTIFACT)).toString()).toBe(
      'ciphertext',
    );

    // Control: the keys the issuers produce are still served.
    const upload = await containers.createUploadTarget(STAGED, {
      contentLength: 3,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const staged = countedPut(upload.url, bytes('abc'));
    expect((await handleStorageTransferPut(staged.request, ENV)).status).toBe(
      200,
    );
    await containers.put(REVISION, bytes('revision'), {
      contentType: 'application/octet-stream',
    });
    const download = await containers.createDownloadTarget(REVISION, {
      expiresAt: new Date(Date.now() + 60_000),
      disposition: 'attachment',
    });
    const served = await handleStorageTransferGet(
      new Request(download.url),
      ENV,
    );
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('revision');
  });

  it('refuses to mint a relay target for an artifact key (CAN-8151)', async () => {
    const containers = openObjectStore('shared-containers', ENV);
    const expiresAt = new Date(Date.now() + 60_000);
    await expect(
      containers.createUploadTarget(ARTIFACT, { contentLength: 1, expiresAt }),
    ).rejects.toMatchObject({ code: 400 });
    await expect(
      containers.createDownloadTarget(ARTIFACT, {
        expiresAt,
        disposition: 'attachment',
      }),
    ).rejects.toMatchObject({ code: 400 });
    expect(mockState.sent).toHaveLength(0);
  });

  it('issues relay URLs on the server origin', async () => {
    const files = openObjectStore('public', ENV);
    expect(files.publicUrl('u/a b.png')).toBe(
      'https://canopy.example/api/v1/storage/public/u/a%20b.png',
    );
    expect(
      files.keyFromPublicUrl(
        'https://canopy.example/api/v1/storage/public/u/a%20b.png',
      ),
    ).toBe('u/a b.png');
    expect(files.keyFromPublicUrl('https://elsewhere.example/x')).toBeNull();
    expect(files.nativeUri).toBeUndefined();
    // The relay serves no upload into `public` (CAN-8151).
    await expect(
      files.createUploadTarget('u/a.png', {
        contentLength: 3,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    ).rejects.toMatchObject({ code: 400 });
    const containers = openObjectStore('shared-containers', ENV);
    const upload = await containers.createUploadTarget(STAGED, {
      contentLength: 3,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(upload.url).toMatch(
      /^https:\/\/canopy\.example\/api\/v1\/storage\/transfers\?token=/,
    );
    expect(upload.headers).toEqual({ 'Content-Length': '3' });
    const download = await containers.createDownloadTarget(REVISION, {
      expiresAt: new Date(Date.now() + 60_000),
      disposition: 'attachment',
    });
    expect(download.url).toMatch(/\/api\/v1\/storage\/transfers\?token=/);
    expect(mockState.sent).toHaveLength(0);
  });
});
