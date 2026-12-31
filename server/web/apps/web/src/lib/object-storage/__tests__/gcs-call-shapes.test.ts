import { createHash } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';
import * as artifacts from '@/lib/shared-artifacts/storage';
import * as containers from '@/lib/shared-containers/storage/shared-container-storage';
import * as archive from '@/lib/telemetry/transcript-archive-storage';
import * as transcripts from '@/lib/telemetry/transcript-export-storage';
import * as uploads from '@/lib/uploads/gcs-storage';
import * as privateObjects from '@/lib/uploads/private-object-storage';

interface Stored {
  bytes: Buffer;
  generation: string;
  contentType?: string;
  metadata?: Record<string, string>;
}
interface Precondition {
  ifGenerationMatch?: string | number;
}
interface Write {
  contentType?: string;
  metadata?: { metadata: Record<string, string> };
  preconditionOpts?: Precondition;
}

const CREATED = '2026-01-01T00:00:00.000Z';
const mockObjects = new Map<string, Stored>();
const mockSafeSearch = jest.fn();
let mockOutage: Error | undefined;
let generation: number;

const failure = (code: number) =>
  Object.assign(new Error(`storage answered ${code}`), { code });

function mockFile(bucket: string, name: string, pinned?: string) {
  const path = `${bucket}/${name}`;
  const require = ({ ifGenerationMatch }: Precondition = {}) => {
    if (mockOutage) throw mockOutage;
    const current = mockObjects.get(path)?.generation ?? '0';
    if (ifGenerationMatch !== undefined && `${ifGenerationMatch}` !== current)
      throw failure(412);
  };
  const current = () => {
    require();
    const found = mockObjects.get(path);
    if (!found || (pinned !== undefined && pinned !== found.generation))
      throw failure(404);
    return found;
  };
  const save = async (bytes: Buffer, options: Write) => {
    require(options.preconditionOpts);
    generation += 1;
    mockObjects.set(path, {
      bytes: Buffer.from(bytes),
      generation: String(generation),
      contentType: options.contentType,
      metadata: options.metadata?.metadata,
    });
  };
  const describe = ({ bytes, ...rest }: Stored) => ({
    ...rest,
    size: String(bytes.byteLength),
    timeCreated: CREATED,
  });
  return {
    name,
    path,
    save,
    get metadata() {
      return describe(current());
    },
    download: async () => [current().bytes],
    getMetadata: async () => [describe(current())],
    createReadStream: () =>
      Readable.from(
        (async function* () {
          yield current().bytes;
        })(),
      ),
    createWriteStream: (options: Write) => {
      const body = new PassThrough();
      const bytes = buffer(body);
      body.on('finish', () => {
        bytes
          .then((all) => save(all, options))
          .catch((error: Error) => body.destroy(error));
      });
      return body;
    },
    delete: async (options: Precondition & { ignoreNotFound?: boolean }) => {
      if (!mockObjects.has(path) && !options.ignoreNotFound) throw failure(404);
      if (mockObjects.has(path)) require(options);
      mockObjects.delete(path);
    },
    copy: async (
      to: { save: typeof save },
      options: { preconditionOpts?: Precondition } = {},
    ) => {
      const { bytes, contentType, metadata = {} } = current();
      await to.save(bytes, { ...options, contentType, metadata: { metadata } });
    },
    getSignedUrl: async (options: object) => [
      `https://storage.googleapis.com/${path}?${encodeURIComponent(JSON.stringify(options))}`,
    ],
  };
}

jest.mock('@/lib/gcp/runtime-storage', () => ({
  ...jest.requireActual<object>('@/lib/gcp/runtime-storage'),
  getStorageClient: async () => ({
    bucket: (bucket: string) => ({
      file: (key: string, options?: { generation?: string }) =>
        mockFile(bucket, key, options?.generation),
      getFiles: async ({ prefix }: { prefix: string }) => [
        [...mockObjects.keys()]
          .filter((path) => path.startsWith(`${bucket}/${prefix}`))
          .map((path) => mockFile(bucket, path.slice(bucket.length + 1))),
      ],
    }),
  }),
}));
jest.mock('@google-cloud/vision', () => ({
  ImageAnnotatorClient: jest.fn(() => ({
    safeSearchDetection: mockSafeSearch,
  })),
}));

const ID = '0123abcd-0123-4123-8123-0123456789ab';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const paths = () => [...mockObjects.keys()];
const text = (path: string) => mockObjects.get(path)?.bytes.toString();
const seed = (path: string, bytes: string | Buffer, metadata = {}) => {
  generation += 1;
  mockObjects.set(path, {
    bytes: Buffer.from(bytes),
    generation: String(generation),
    metadata,
  });
};
const signed = (url: string) => {
  const [address, options] = url.split('?');
  return { address, options: JSON.parse(decodeURIComponent(options)) };
};

const realEnv = process.env;
beforeEach(() => {
  process.env = {
    ...realEnv,
    GCS_USER_IMAGES_QUARANTINE_BUCKET: 'quarantine',
    GCS_PUBLIC_ASSETS_BUCKET: 'public-assets',
    GCS_SHARED_CONTAINERS_BUCKET: 'containers',
    GCS_TRANSCRIPT_ARCHIVE_BUCKET: 'transcripts',
    LOCAL_GS_UPLOAD_KEY: JSON.stringify({
      private_key: 'k',
      client_email: 'svc@example.iam.gserviceaccount.com',
      project_id: 'p',
    }),
    SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 7).toString('base64'),
    SECRET_ENCRYPTION_ACTIVE_VERSION: 'v1',
  };
  delete process.env.CANOPY_WEB_PROFILE;
  delete process.env.CANOPY_STORAGE_BACKEND;
  delete process.env.CANOPY_IMAGE_MODERATION;
  mockObjects.clear();
  mockOutage = undefined;
  generation = 0;
});
afterEach(() => {
  process.env = realEnv;
});

it('private objects are never replaced or deleted from a stale copy', async () => {
  const write = (content: string, condition = {}) =>
    privateObjects.writePrivateObject({
      filePath: 'a/b',
      bytes: new TextEncoder().encode(content),
      contentType: 'text/plain',
      ...condition,
    });
  expect(await write('one', { ifAbsent: true })).toBe(true);
  expect(await write('two', { ifAbsent: true })).toBe(false);
  expect(await write('two', { ifGeneration: '9' })).toBe(false);
  expect(text('quarantine/a/b')).toBe('one');
  expect(await write('two', { ifGeneration: '1' })).toBe(true);
  expect(await write('three')).toBe(true);
  const read = await privateObjects.readPrivateObject('a/b');
  expect(read.toString()).toBe('three');
  const stream = await privateObjects.streamPrivateObject('a/b');
  expect(await new Response(stream).text()).toBe('three');

  seed('quarantine/other', 'x');
  expect(await privateObjects.listPrivateObjects('a/')).toEqual([
    {
      name: 'a/b',
      createdAt: new Date(CREATED),
      sizeBytes: 5,
      generation: '3',
    },
  ]);
  await privateObjects.deletePrivateObject('a/b', '1');
  expect(paths()).toContain('quarantine/a/b');
  await privateObjects.deletePrivateObject('a/b', '3');
  await privateObjects.deletePrivateObject('a/b');
  expect(paths()).toEqual(['quarantine/other']);
  mockOutage = failure(500);
  await expect(write('four', { ifAbsent: true })).rejects.toBe(mockOutage);
  await expect(privateObjects.deletePrivateObject('other', '4')).rejects.toBe(
    mockOutage,
  );
});

it('avatar and feedback upload links accept one type and exact size, into quarantine', async () => {
  const avatar = await uploads.createSignedUploadUrl({
    userExternalId: 'u1',
    mimeType: 'image/png',
    size: 1234,
  });
  const feedback = await uploads.createSignedFeedbackUploadUrl({
    ownerExternalId: 'u1',
    reportId: 'r1',
    size: 99,
  });
  expect(avatar.filePath).toMatch(
    /^canopy\/avatars\/user\/u1\/[0-9a-f-]+\.png$/,
  );
  expect(feedback.filePath).toMatch(/\/u1\/r1\/[0-9a-f-]+\.zip$/);
  for (const [link, contentType, length] of [
    [avatar, 'image/png', '1234'],
    [feedback, 'application/zip', '99'],
  ] as const)
    expect(signed(link.uploadUrl)).toMatchObject({
      address: `https://storage.googleapis.com/quarantine/${link.filePath}`,
      options: {
        version: 'v4',
        action: 'write',
        contentType,
        extensionHeaders: { 'Content-Length': length },
      },
    });
});

describe('an uploaded image', () => {
  const path = 'canopy/avatars/user/u1/x.png';
  const rated = (adult: string) => ({
    adult,
    violence: 'VERY_UNLIKELY',
    medical: 'VERY_UNLIKELY',
    racy: 'VERY_UNLIKELY',
    spoof: 'VERY_UNLIKELY',
  });

  it.each([
    ['published once SafeSearch clears it', 'vision', PNG, 'VERY_UNLIKELY'],
    ['dropped when SafeSearch flags it', 'vision', PNG, 'VERY_LIKELY'],
    ['dropped without a usable verdict', 'vision', PNG, null],
    ['published when it is an image and moderation is off', 'off', PNG, null],
    ['dropped when it is no image and moderation is off', 'off', 'abc', null],
  ])('is %s', async (name, moderation, bytes, adult) => {
    process.env.CANOPY_IMAGE_MODERATION = moderation;
    mockSafeSearch.mockReset().mockImplementation(async (uri: string) => [
      {
        safeSearchAnnotation:
          uri === `gs://quarantine/${path}` && adult ? rated(adult) : null,
      },
    ]);
    seed(`quarantine/${path}`, bytes);
    const published = name.startsWith('published');
    expect(await uploads.moderateAndPublish(path)).toEqual(
      published
        ? {
            isSafe: true,
            url: `https://storage.googleapis.com/public-assets/${path}`,
          }
        : { isSafe: false },
    );
    expect(paths()).toEqual(published ? [`public-assets/${path}`] : []);
    expect(mockSafeSearch).toHaveBeenCalledTimes(moderation === 'off' ? 0 : 1);
  });
});

describe('shared containers', () => {
  const objectKey = `staged/${ID}/${ID}/${ID}/${ID}`;
  const revisionObjectKey = `revisions/${ID}/${ID}/${ID}/${ID}`;
  const contentHash = 'sha256:plain';
  const upload = { objectKey, objectSizeBytes: BigInt(3), contentHash };
  const stage = (bytes = 'abc', hash = contentHash, key = objectKey) =>
    seed(`containers/${key}`, bytes, { 'plaintext-sha256': hash });

  it('sign uploads bound to size and hash, and downloads as attachments', async () => {
    const [{ target }] = await containers.createSharedContainerUploadTargets([
      { artifactId: 'a1', ...upload },
    ]);
    const headers = {
      'Content-Length': '3',
      'x-goog-meta-plaintext-sha256': contentHash,
    };
    expect(target.headers).toEqual(headers);
    const put = signed(target.url);
    expect(put).toMatchObject({
      address: `https://storage.googleapis.com/containers/${objectKey}`,
      options: { version: 'v4', action: 'write', extensionHeaders: headers },
    });
    expect(put.options).not.toHaveProperty('contentType');
    const [download] = await containers.createSharedContainerDownloadTargets([
      { artifactId: 'a1', objectKey },
    ]);
    expect(signed(download.target.url).options).toMatchObject({
      version: 'v4',
      action: 'read',
      responseDisposition: 'attachment',
    });
  });

  it('publish exactly the upload that was verified, and never over another', async () => {
    const promote = (sourceGeneration: string) =>
      containers.promoteSharedContainerObject({
        ...upload,
        stagedObjectKey: objectKey,
        revisionObjectKey,
        generation: sourceGeneration,
      });
    for (const [bytes, hash] of [
      ['abcd', contentHash],
      ['abc', 'sha256:other'],
    ]) {
      stage(bytes, hash);
      await expect(
        containers.verifySharedContainerObject(upload),
      ).rejects.toThrow(containers.SharedContainerObjectVerificationError);
    }
    stage();
    const verified = await containers.verifySharedContainerObject(upload);
    stage('xyz');
    await expect(promote(verified.generation)).rejects.toMatchObject({
      code: 404,
    });
    expect(paths()).toEqual([`containers/${objectKey}`]);

    stage();
    const latest = await containers.verifySharedContainerObject(upload);
    await promote(latest.generation);
    await promote(latest.generation);
    expect(text(`containers/${revisionObjectKey}`)).toBe('abc');
    stage('xyz', 'sha256:other', revisionObjectKey);
    await expect(promote(latest.generation)).rejects.toThrow(
      containers.SharedContainerObjectVerificationError,
    );
    expect(text(`containers/${revisionObjectKey}`)).toBe('xyz');
    await containers.deleteSharedContainerObject(objectKey);
    await containers.deleteSharedContainerObject(objectKey);
    expect(paths()).toEqual([`containers/${revisionObjectKey}`]);
  });

  it('refuse a key outside their own folders', async () => {
    seed('containers/staged/x', 'x');
    const outside = { ...upload, artifactId: 'a1', objectKey: 'staged/x' };
    for (const attempt of [
      () => containers.createSharedContainerUploadTargets([outside]),
      () => containers.createSharedContainerDownloadTargets([outside]),
      () => containers.deleteSharedContainerObject('staged/x'),
    ])
      await expect(attempt()).rejects.toThrow('object key');
    expect(paths()).toEqual(['containers/staged/x']);
  });

  it('store an encrypted manifest once, and return the stored keys to a retry', async () => {
    const write = (encryptedDataKey: string, manifest = { secret: 'plan' }) =>
      containers.writeSharedContainerManifest({
        objectKey,
        manifest,
        dataKey: Buffer.alloc(32, 1),
        aad: 'aad',
        encryptedDataKey,
        encryptionKeyVersion: 'v1',
      });
    const first = await write('edk');
    expect(mockObjects.get(`containers/${objectKey}`)).toMatchObject({
      contentType: 'application/octet-stream',
      metadata: {
        'plaintext-sha256': first.plaintextHash,
        'ciphertext-sha256': first.hash,
        'encrypted-data-key': 'edk',
        'encryption-key-version': 'v1',
      },
    });
    expect(text(`containers/${objectKey}`)).not.toContain('plan');
    expect(await write('another')).toEqual(first);
    await expect(write('edk', { secret: 'other' })).rejects.toThrow(
      containers.SharedContainerObjectVerificationError,
    );
  });
});

describe('shared artifacts', () => {
  const PLAINTEXT = Buffer.from('<!doctype html><p>Hello</p>');
  const own = `artifacts/${ID}`;
  const open = () => {
    const { dataKey, ...wrapped } = artifacts.createSharedArtifactDataKey(own);
    return {
      write: (objectKey = own, plaintext = PLAINTEXT) =>
        artifacts.writeSharedArtifactObject({ objectKey, plaintext, dataKey }),
      read: (objectKey = own) =>
        artifacts.readSharedArtifactObject({
          objectKey,
          ...wrapped,
          byteLength: PLAINTEXT.byteLength,
          sha256: createHash('sha256').update(PLAINTEXT).digest('hex'),
        }),
    };
  };

  it('are stored encrypted, never overwritten, and read back until deleted', async () => {
    expect(artifacts.sharedArtifactObjectKey(ID)).toBe(own);
    const { write, read } = open();
    await write();
    await write(own, Buffer.from('replacement'));
    expect(paths()).toEqual([`containers/${own}`]);
    expect(text(`containers/${own}`)).not.toContain('Hello');
    expect(await read()).toEqual(PLAINTEXT);
    await artifacts.deleteSharedArtifactObject(own);
    await artifacts.deleteSharedArtifactObject(own);
    const missing = read();
    await expect(missing).rejects.toBeInstanceOf(
      artifacts.SharedArtifactObjectUnreadableError,
    );
    await expect(missing).rejects.toMatchObject({ reason: 'missing' });
  });

  it('report a storage outage or a missing bucket instead of a lost artifact', async () => {
    const { write, read } = open();
    mockOutage = failure(500);
    await expect(write()).rejects.toBe(mockOutage);
    await expect(read()).rejects.toBe(mockOutage);
    mockOutage = undefined;
    delete process.env.GCS_SHARED_CONTAINERS_BUCKET;
    await expect(write()).rejects.toThrow('GCS_SHARED_CONTAINERS_BUCKET');
    await expect(read()).rejects.toThrow('GCS_SHARED_CONTAINERS_BUCKET');
    expect(paths()).toEqual([]);
  });

  it.each(['staged/x', 'artifacts/../x'])(
    'refuse the key %s, outside their own folder',
    async (key) => {
      seed(`containers/${key}`, 'x');
      const { write, read } = open();
      const refused = 'Invalid shared artifact object key';
      await expect(write(key)).rejects.toThrow(refused);
      await expect(read(key)).rejects.toThrow(refused);
      await expect(artifacts.deleteSharedArtifactObject(key)).rejects.toThrow(
        refused,
      );
      expect(text(`containers/${key}`)).toBe('x');
    },
  );
});

it('archived transcripts are written once, and a different one never replaces them', async () => {
  const key = 'transcripts/x';
  const records = [{ externalId: 'e1', encryptedBody: 'sealed' }];
  const written = await archive.writeTranscriptArchiveObject(key, records);
  expect(await archive.writeTranscriptArchiveObject(key, records)).toEqual(
    written,
  );
  await expect(archive.writeTranscriptArchiveObject(key, [])).rejects.toThrow(
    'verification failed',
  );
  expect(await archive.readTranscriptArchiveObject(key)).toEqual(records);
  await archive.deleteTranscriptArchiveObject(key);
  expect(paths()).toEqual([]);
});

it('transcript exports are written once, listed apart from archives, read and deleted', async () => {
  expect(transcripts.isTranscriptExportStorageConfigured()).toBe(true);
  seed('transcripts/transcripts/x', 'archive');
  const key = transcripts.transcriptExportObjectKey('o', 'e', 1);
  const write = async (content: string) => {
    const stream = await transcripts.createTranscriptExportWriteStream(key);
    stream.end(content);
    await finished(stream);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await write('zip');
  await write('other');
  expect(await transcripts.listTranscriptExportObjects()).toEqual([
    {
      objectKey: 'organization-transcript-exports/o/e-1.zip.enc',
      updatedAt: new Date(CREATED),
    },
  ]);
  const read = await transcripts.createTranscriptExportReadStream(key);
  expect((await buffer(read)).toString()).toBe('zip');
  await expect(
    transcripts.deleteTranscriptExportObject('transcripts/x'),
  ).rejects.toThrow('Not a transcript export');
  await transcripts.deleteTranscriptExportObject(key);
  expect(paths()).toEqual(['transcripts/transcripts/x']);
});
