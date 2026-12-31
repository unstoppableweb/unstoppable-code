import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { openObjectStore, toObjectStoreError } from '../backends/s3';
import { ObjectStoreError } from '../errors';
import {
  handleStorageTransferGet,
  handleStorageTransferPut,
} from '../transfer-service';
import {
  fakeS3ClientConfigs,
  fakeS3State,
  resetFakeS3,
  s3Error,
} from './fake-s3';
import { forgedGetUrl, forgedPutUrl } from './forged-transfer';

jest.mock('@aws-sdk/client-s3', () =>
  jest
    .requireActual<typeof import('./fake-s3')>('./fake-s3')
    .fakeS3Module(
      jest.requireActual<typeof import('@aws-sdk/client-s3')>(
        '@aws-sdk/client-s3',
      ),
    ),
);

const ENV = {
  CANOPY_STORAGE_BACKEND: 's3',
  CANOPY_STORAGE_S3_BUCKET: 'b',
  CANOPY_STORAGE_S3_ACCESS_KEY_ID: 'id',
  CANOPY_STORAGE_S3_SECRET_ACCESS_KEY: 'secret',
  BETTER_AUTH_URL: 'https://canopy.example',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
};
const TEXT = { contentType: 'text/plain' };
const MISSING = { code: 404 };
const CHANGED = { code: 412 };
const INVALID = { code: 400 };
const open = (store: Parameters<typeof openObjectStore>[0] = 'private') =>
  openObjectStore(store, ENV);
const text = async (body: Promise<Buffer>) => (await body).toString();
const keysOf = async (listed: Promise<readonly { key: string }[]>) =>
  (await listed).map((entry) => entry.key);

beforeEach(resetFakeS3);

it('keeps an object with its type and metadata, in its own store', async () => {
  const files = open();
  await files.put('dir/a.txt', Buffer.from('hello'), {
    ...TEXT,
    metadata: { 'Owner-Id': 'u1' },
  });
  expect([...fakeS3State.objects.keys()]).toEqual(['b\0private/dir/a.txt']);
  expect(await files.head('dir/a.txt')).toEqual({
    key: 'dir/a.txt',
    sizeBytes: 5,
    version: expect.stringMatching(/^"etag-\d+"$/),
    contentType: 'text/plain',
    metadata: { 'owner-id': 'u1' },
    createdAt: expect.any(Date),
    updatedAt: expect.any(Date),
  });
  const stream = await files.createReadStream('dir/a.txt', { validate: false });
  expect((await buffer(stream)).toString()).toBe('hello');
  const other = open('public');
  for (const read of [
    () => other.get('dir/a.txt'),
    () => other.head('dir/a.txt'),
    () => other.createReadStream('dir/a.txt'),
  ])
    await expect(read()).rejects.toMatchObject(MISSING);
});

it('replaces or deletes an object only as the caller last saw it', async () => {
  const files = open();
  const put = (body: string, condition = {}) =>
    files.put('a', Buffer.from(body), { ...TEXT, ...condition });
  await put('one');
  const { version: ifVersion } = await files.head('a');
  await expect(put('two', { ifAbsent: true })).rejects.toMatchObject({
    ...CHANGED,
    statusCode: 412,
  });
  await put('two', { ifVersion });
  await expect(put('three', { ifVersion })).rejects.toMatchObject(CHANGED);
  await expect(files.delete('a', { ifVersion })).rejects.toMatchObject(CHANGED);
  expect(await text(files.get('a'))).toBe('two');
  const { version } = await files.head('a');
  for (let time = 0; time < 2; time += 1)
    await files.delete('a', { ifVersion: version });
  await expect(files.head('a')).rejects.toMatchObject(MISSING);
  await files.delete('a');
});

it('copies the version it was given, and never over another object', async () => {
  const from = 'a dir/ä+b.png';
  const files = open();
  await files.put(from, Buffer.from('png'), {
    contentType: 'image/png',
    metadata: { Scan: 'clean' },
  });
  const { version: sourceVersion } = await files.head(from);
  const copy = (toKey: string, over = {}) =>
    files.copyTo(from, {
      toStore: 'public',
      toKey,
      sourceVersion,
      ifAbsent: true,
      ...over,
    });
  await copy('u/a.png');
  expect(await open('public').head('u/a.png')).toMatchObject({
    contentType: 'image/png',
    metadata: { scan: 'clean' },
    sizeBytes: 3,
  });
  await expect(copy('u/a.png')).rejects.toMatchObject(CHANGED);
  const stale = { sourceVersion: '"stale"' };
  await expect(copy('u/a.png', stale)).rejects.toMatchObject(MISSING);
  await expect(copy('u/b.png', stale)).rejects.toMatchObject(MISSING);
  await expect(
    copy('u/b.png', { ...stale, ifAbsent: false }),
  ).rejects.toMatchObject(MISSING);
  await expect(files.copyTo('gone', { toKey: 'x' })).rejects.toMatchObject(
    MISSING,
  );
  await files.copyTo(from, { toKey: 'here.png' });
  expect(await text(files.get('here.png'))).toBe('png');
});

it('lists every object of its store in order, over many pages', async () => {
  const files = open();
  for (const key of ['c/2', 'a/1', 'c/1', 'b', 'cc', 'c/3', 'd'])
    await files.put(key, Buffer.from(key), TEXT);
  await open('public').put('c/9', Buffer.from('x'), TEXT);
  expect(await keysOf(files.list(''))).toEqual([
    'a/1',
    'b',
    'c/1',
    'c/2',
    'c/3',
    'cc',
    'd',
  ]);
  const [first, ...rest] = await files.list('c');
  expect(first).toMatchObject({
    key: 'c/1',
    sizeBytes: 3,
    version: expect.stringMatching(/etag/),
  });
  expect(rest.map((entry) => entry.key)).toEqual(['c/2', 'c/3', 'cc']);
});

it.each(['', 'a//b', './a', 'a/..', 'a\0b'])(
  'refuses the unsafe key %j before it reaches storage',
  async (key) => {
    const files = open();
    for (const attempt of [
      () => files.get(key),
      () => files.put(key, Buffer.from('x'), TEXT),
      () => files.head(key),
      () => files.delete(key),
      () => files.copyTo('a', { toKey: key }),
      () => files.copyTo(key, { toKey: 'a' }),
      () => files.createWriteStream(key, TEXT),
      () => files.list('a\0'),
    ])
      await expect(attempt()).rejects.toMatchObject(INVALID);
    expect(() => files.publicUrl(key)).toThrow(ObjectStoreError);
    expect(fakeS3State.sent).toEqual([]);
  },
);

describe('on a server that cannot promise to create only', () => {
  const IGNORES = /ignores If-None-Match/;

  it('refuses every create-only write, and still takes the others', async () => {
    const files = openObjectStore('private', {
      ...ENV,
      CANOPY_STORAGE_S3_BUCKET: 'b-ignores',
    });
    fakeS3State.ignoreIfNoneMatch = true;
    const once = { ...TEXT, ifAbsent: true };
    await files.put('a', Buffer.from('x'), TEXT);
    for (const attempt of [
      () => files.put('a', Buffer.from('y'), once),
      () => files.copyTo('a', { toKey: 'b', ifAbsent: true }),
      () => files.createWriteStream('a', once),
    ]) {
      const refused = attempt();
      await expect(refused).rejects.toThrow(IGNORES);
      await expect(refused).rejects.toMatchObject({ code: undefined });
    }
    expect([...fakeS3State.objects.keys()]).toEqual(['b-ignores\0private/a']);
    expect(await text(files.get('a'))).toBe('x');
  });

  it('never replaces a shared artifact', async () => {
    const env = { ...ENV, CANOPY_STORAGE_S3_BUCKET: 'b-artifacts' };
    const before = { ...process.env };
    Object.assign(process.env, env, {
      SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 7).toString('base64'),
      SECRET_ENCRYPTION_ACTIVE_VERSION: 'v1',
    });
    try {
      const artifacts = await import('@/lib/shared-artifacts/storage');
      const objectKey = artifacts.sharedArtifactObjectKey(U);
      const files = openObjectStore('shared-containers', env);
      await files.put(objectKey, Buffer.from('existing'), TEXT);
      fakeS3State.ignoreIfNoneMatch = true;
      await expect(
        artifacts.writeSharedArtifactObject({
          objectKey,
          plaintext: Buffer.from('replacement'),
          dataKey: artifacts.createSharedArtifactDataKey(objectKey).dataKey,
        }),
      ).rejects.toThrow(IGNORES);
      expect(await text(files.get(objectKey))).toBe('existing');
    } finally {
      process.env = before;
    }
  });
});

it.each([
  ['NoSuchKey', 404, 404, /./],
  ['NotFound', 404, 404, /./],
  ['PreconditionFailed', 412, 412, /./],
  ['NoSuchBucket', 404, undefined, /bucket does not exist/],
  ['AccessDenied', 403, undefined, /^S3 request failed \(AccessDenied, HTTP/],
])(
  'reports %s without taking a setup problem for a missing object',
  (name, status, code, message) => {
    const error = toObjectStoreError(s3Error(name, status));
    expect(error).toBeInstanceOf(ObjectStoreError);
    expect(error).toMatchObject({ code });
    expect(error.message).toMatch(message);
  },
);

it('connects with the configured server and credentials only, and names a missing setting', async () => {
  const env = { ...ENV, CANOPY_STORAGE_S3_BUCKET: 'b-config' };
  await openObjectStore('private', env).list('');
  const config = {
    region: 'us-east-1',
    forcePathStyle: false,
    credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
    ignoreConfiguredEndpointUrls: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  };
  expect(fakeS3ClientConfigs.at(-1)).toEqual(config);
  await openObjectStore('private', {
    ...env,
    CANOPY_STORAGE_S3_ENDPOINT: 'http://minio:9000',
    CANOPY_STORAGE_S3_REGION: 'auto',
    CANOPY_STORAGE_S3_FORCE_PATH_STYLE: 'true',
  }).list('');
  expect(fakeS3ClientConfigs.at(-1)).toEqual({
    ...config,
    endpoint: 'http://minio:9000',
    region: 'auto',
    forcePathStyle: true,
  });
  await expect(
    openObjectStore('private', {
      ...ENV,
      CANOPY_STORAGE_S3_SECRET_ACCESS_KEY: undefined,
    }).get('a'),
  ).rejects.toThrow('CANOPY_STORAGE_S3_SECRET_ACCESS_KEY');
});

it('stores a streamed upload whole or not at all, leaving no temporary file', async () => {
  const spools = () =>
    readdirSync(tmpdir()).filter((name) => name.startsWith('canopy-s3-upload'));
  const before = new Set(spools());
  const left = () => spools().filter((name) => !before.has(name));
  const files = open('transcripts');
  const upload = () =>
    files.createWriteStream('a.jsonl', { ...TEXT, ifAbsent: true });
  await pipeline(
    Readable.from([Buffer.from('one\n'), 'two\n']),
    await upload(),
  );
  expect(await text(files.get('a.jsonl'))).toBe('one\ntwo\n');
  expect(
    fakeS3State.sent.find(
      (sent) =>
        sent instanceof PutObjectCommand &&
        sent.input.Key === 'transcripts/a.jsonl',
    ),
  ).toMatchObject({ input: { ContentLength: 8, ContentType: 'text/plain' } });
  await expect(
    pipeline(Readable.from([Buffer.from('x')]), await upload()),
  ).rejects.toMatchObject(CHANGED);

  const dropped = await files.createWriteStream('partial', TEXT);
  expect(left()).toHaveLength(1);
  dropped.write('partial data');
  dropped.destroy();
  await new Promise((resolve) => dropped.once('close', resolve));
  expect(left()).toEqual([]);
  expect(await keysOf(files.list(''))).toEqual(['a.jsonl']);
});

const U = '0123abcd-0123-4123-8123-0123456789ab';
const FOUR = [U, U, U, U].join('/');
const inAMinute = () => ({ expiresAt: new Date(Date.now() + 60_000) });
const putRequest = (url: string, body: string) =>
  new Request(url, {
    method: 'PUT',
    body,
    headers: { 'content-length': String(body.length) },
  });

describe('transfer links through this server', () => {
  it('upload and download only what they were made for', async () => {
    const files = open('shared-containers');
    const upload = await files.createUploadTarget(`staged/${FOUR}`, {
      contentLength: 3,
      ...inAMinute(),
    });
    expect(upload.headers).toEqual({ 'Content-Length': '3' });
    const link =
      /^https:\/\/canopy\.example\/api\/v1\/storage\/transfers\?token=/;
    expect(upload.url).toMatch(link);
    const sent = await handleStorageTransferPut(
      putRequest(upload.url, 'abc'),
      ENV,
    );
    expect(sent.status).toBe(200);
    expect(await text(files.get(`staged/${FOUR}`))).toBe('abc');

    await files.put(`revisions/${FOUR}`, Buffer.from('revision'), TEXT);
    const { url } = await files.createDownloadTarget(`revisions/${FOUR}`, {
      disposition: 'attachment',
      ...inAMinute(),
    });
    expect(url).toMatch(link);
    const served = await handleStorageTransferGet(new Request(url), ENV);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('revision');
  });

  it('never reach a shared artifact, even with a validly signed token', async () => {
    const key = `artifacts/${U}`;
    const files = open('shared-containers');
    const size = { contentLength: 1, ...inAMinute() };
    await expect(files.createUploadTarget(key, size)).rejects.toMatchObject(
      INVALID,
    );
    await expect(
      files.createDownloadTarget(key, {
        disposition: 'attachment',
        ...inAMinute(),
      }),
    ).rejects.toMatchObject(INVALID);
    await expect(
      open('public').createUploadTarget('u/a.png', size),
    ).rejects.toMatchObject(INVALID);

    await files.put(key, Buffer.from('ciphertext'), TEXT);
    fakeS3State.sent = [];
    const put = putRequest(
      forgedPutUrl('shared-containers', key, 8, ENV),
      'replaced',
    );
    const get = new Request(forgedGetUrl('shared-containers', key, ENV));
    for (const response of [
      await handleStorageTransferPut(put, ENV),
      await handleStorageTransferGet(get, ENV),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('');
    }
    expect(put.bodyUsed).toBe(false);
    expect(fakeS3State.sent).toEqual([]);
  });

  it('are plain addresses on this server for public files', () => {
    const files = open('public');
    const url = 'https://canopy.example/api/v1/storage/public/u/a%20b.png';
    expect(files.publicUrl('u/a b.png')).toBe(url);
    expect(files.keyFromPublicUrl(url)).toBe('u/a b.png');
    expect(files.keyFromPublicUrl('https://elsewhere.example/x')).toBeNull();
  });
});
