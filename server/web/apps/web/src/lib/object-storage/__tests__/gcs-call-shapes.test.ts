/**
 * The hosted GCS path through the object storage port (CAN-7960). The storage
 * modules moved off direct SDK calls; hosted must make exactly the calls it
 * made before. This table pins, for every operation, the SDK method and its
 * options: `resumable` flags, generation preconditions on write, delete and
 * copy, the `validation` option, signed URL `extensionHeaders` and
 * `responseDisposition`, and Vision SafeSearch on the `gs://` URI.
 */
import { createHash } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';

interface Call {
  readonly method: string;
  readonly bucket: string;
  readonly key?: string;
  readonly fileOptions?: unknown;
  readonly args: readonly unknown[];
}

const mockCalls: Call[] = [];
const mockMetadata = {
  size: '3',
  generation: '1700000000000001',
  contentType: 'application/octet-stream',
  timeCreated: '2026-01-01T00:00:00.000Z',
  updated: '2026-01-02T00:00:00.000Z',
  metadata: {
    'plaintext-sha256': 'sha256:plain',
    'transcript-content-sha256': 'unused',
  },
};
const mockSafeSearch = jest.fn();
// The bytes each `save` was handed, the next `save` failure, and the body the
// next `createReadStream` serves (`null` serves `abc`).
const mockSaved: unknown[] = [];
const mockState: { saveError: unknown; readBody: Buffer | Error | null } = {
  saveError: undefined,
  readBody: null,
};

function mockFile(bucket: string, key: string, fileOptions?: unknown) {
  const record = (method: string, args: unknown[]) =>
    mockCalls.push({
      method,
      bucket,
      key,
      ...(fileOptions === undefined ? {} : { fileOptions }),
      args,
    });
  return {
    name: key,
    bucketName: bucket,
    save: (...args: unknown[]) => {
      record('save', [args[1]]);
      mockSaved.push(args[0]);
      const error = mockState.saveError;
      if (error !== undefined) {
        mockState.saveError = undefined;
        return Promise.reject(error);
      }
      return Promise.resolve();
    },
    download: (...args: unknown[]) => {
      record('download', args);
      return Promise.resolve([Buffer.from('abc')]);
    },
    createReadStream: (...args: unknown[]) => {
      record('createReadStream', args);
      const body = mockState.readBody;
      if (body instanceof Error) {
        return new Readable({
          read() {
            this.destroy(body);
          },
        });
      }
      return Readable.from([body ?? Buffer.from('abc')]);
    },
    createWriteStream: (...args: unknown[]) => {
      record('createWriteStream', args);
      return new PassThrough();
    },
    getMetadata: (...args: unknown[]) => {
      record('getMetadata', args);
      return Promise.resolve([mockMetadata]);
    },
    delete: (...args: unknown[]) => {
      record('delete', args);
      return Promise.resolve();
    },
    copy: (
      destination: { bucketName: string; name: string },
      ...rest: unknown[]
    ) => {
      record('copy', [
        { bucket: destination.bucketName, key: destination.name },
        ...rest,
      ]);
      return Promise.resolve();
    },
    getSignedUrl: (...args: unknown[]) => {
      record('getSignedUrl', args);
      return Promise.resolve([
        `https://storage.googleapis.com/${bucket}/${key}?X-Goog-Signature=s`,
      ]);
    },
  };
}

jest.mock('@/lib/gcp/runtime-storage', () => ({
  ...jest.requireActual<typeof import('@/lib/gcp/runtime-storage')>(
    '@/lib/gcp/runtime-storage',
  ),
  getStorageClient: () =>
    Promise.resolve({
      bucket: (bucket: string) => ({
        file: (key: string, options?: unknown) =>
          mockFile(bucket, key, options),
        getFiles: (...args: unknown[]) => {
          mockCalls.push({ method: 'getFiles', bucket, args });
          return Promise.resolve([
            [
              {
                name: 'organization-transcript-exports/o/e-1.zip.enc',
                metadata: { ...mockMetadata, updated: undefined },
              },
            ],
          ]);
        },
      }),
    }),
}));

jest.mock('@google-cloud/vision', () => ({
  ImageAnnotatorClient: jest.fn().mockImplementation(() => ({
    safeSearchDetection: mockSafeSearch,
  })),
}));

const ENV_KEYS = [
  'CANOPY_WEB_PROFILE',
  'CANOPY_STORAGE_BACKEND',
  'CANOPY_IMAGE_MODERATION',
  'GCS_USER_IMAGES_QUARANTINE_BUCKET',
  'GCS_PUBLIC_ASSETS_BUCKET',
  'GCS_SHARED_CONTAINERS_BUCKET',
  'GCS_TRANSCRIPT_ARCHIVE_BUCKET',
  'LOCAL_GS_UPLOAD_KEY',
  'SECRET_ENCRYPTION_KEY_V1',
  'SECRET_ENCRYPTION_ACTIVE_VERSION',
] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of ENV_KEYS) saved.set(name, process.env[name]);
  delete process.env.CANOPY_WEB_PROFILE;
  delete process.env.CANOPY_STORAGE_BACKEND;
  delete process.env.CANOPY_IMAGE_MODERATION;
  process.env.GCS_USER_IMAGES_QUARANTINE_BUCKET = 'quarantine';
  process.env.GCS_PUBLIC_ASSETS_BUCKET = 'public-assets';
  process.env.GCS_SHARED_CONTAINERS_BUCKET = 'containers';
  process.env.GCS_TRANSCRIPT_ARCHIVE_BUCKET = 'transcripts';
  process.env.LOCAL_GS_UPLOAD_KEY = JSON.stringify({
    private_key: 'k',
    client_email: 'svc@example.iam.gserviceaccount.com',
    project_id: 'p',
  });
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = 'v1';
  mockCalls.length = 0;
  mockSaved.length = 0;
  mockState.saveError = undefined;
  mockState.readBody = null;
  mockSafeSearch.mockReset();
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function only(method: string): Call[] {
  return mockCalls.filter((call) => call.method === method);
}

describe('private store (quarantine bucket)', () => {
  it('writes with resumable false and the generation precondition', async () => {
    const { writePrivateObject } =
      await import('@/lib/uploads/private-object-storage');
    await writePrivateObject({
      filePath: 'a/b',
      bytes: new Uint8Array([1]),
      contentType: 'text/plain',
    });
    await writePrivateObject({
      filePath: 'a/b',
      bytes: new Uint8Array([1]),
      contentType: 'text/plain',
      ifAbsent: true,
    });
    await writePrivateObject({
      filePath: 'a/b',
      bytes: new Uint8Array([1]),
      contentType: 'text/plain',
      ifGeneration: '42',
    });
    expect(only('save')).toEqual([
      {
        method: 'save',
        bucket: 'quarantine',
        key: 'a/b',
        args: [{ contentType: 'text/plain', resumable: false }],
      },
      {
        method: 'save',
        bucket: 'quarantine',
        key: 'a/b',
        args: [
          {
            contentType: 'text/plain',
            resumable: false,
            preconditionOpts: { ifGenerationMatch: 0 },
          },
        ],
      },
      {
        method: 'save',
        bucket: 'quarantine',
        key: 'a/b',
        args: [
          {
            contentType: 'text/plain',
            resumable: false,
            preconditionOpts: { ifGenerationMatch: '42' },
          },
        ],
      },
    ]);
  });

  it('reads with download(), streams with default validation, lists by prefix and deletes by generation', async () => {
    const storage = await import('@/lib/uploads/private-object-storage');
    await expect(storage.readPrivateObject('a/b')).resolves.toEqual(
      Buffer.from('abc'),
    );
    const stream = await storage.streamPrivateObject('a/b');
    await expect(buffer(stream)).resolves.toEqual(Buffer.from('abc'));
    await expect(storage.listPrivateObjects('a/')).resolves.toEqual([
      {
        name: 'organization-transcript-exports/o/e-1.zip.enc',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        sizeBytes: 3,
        generation: '1700000000000001',
      },
    ]);
    await storage.deletePrivateObject('a/b');
    await storage.deletePrivateObject('a/b', '7');
    expect(only('download')[0]).toMatchObject({
      bucket: 'quarantine',
      args: [],
    });
    expect(only('createReadStream')[0]).toMatchObject({ args: [] });
    expect(only('getFiles')[0]).toEqual({
      method: 'getFiles',
      bucket: 'quarantine',
      args: [{ prefix: 'a/', autoPaginate: true }],
    });
    expect(only('delete').map((call) => call.args)).toEqual([
      [{ ignoreNotFound: true }],
      [{ ignoreNotFound: true, ifGenerationMatch: '7' }],
    ]);
  });
});

describe('avatar, logo and feedback uploads', () => {
  it('signs v4 write URLs bound to the content type and exact length', async () => {
    const uploads = await import('@/lib/uploads/gcs-storage');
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
    expect(avatar.uploadUrl).toMatch(
      /^https:\/\/storage\.googleapis\.com\/quarantine\//,
    );
    const signed = only('getSignedUrl');
    expect(signed[0]).toMatchObject({
      bucket: 'quarantine',
      key: avatar.filePath,
      args: [
        {
          version: 'v4',
          action: 'write',
          contentType: 'image/png',
          extensionHeaders: { 'Content-Length': '1234' },
        },
      ],
    });
    expect(signed[1]).toMatchObject({
      key: feedback.filePath,
      args: [
        {
          version: 'v4',
          action: 'write',
          contentType: 'application/zip',
          extensionHeaders: { 'Content-Length': '99' },
        },
      ],
    });
  });

  it('runs SafeSearch on the gs:// URI, copies to the public bucket and removes the quarantine copy', async () => {
    mockSafeSearch.mockResolvedValue([
      {
        safeSearchAnnotation: {
          adult: 'VERY_UNLIKELY',
          violence: 'VERY_UNLIKELY',
          medical: 'VERY_UNLIKELY',
          racy: 'VERY_UNLIKELY',
          spoof: 'VERY_UNLIKELY',
        },
      },
    ]);
    const { moderateAndPublish } = await import('@/lib/uploads/gcs-storage');
    const path = 'canopy/avatars/user/u1/x.png';
    await expect(moderateAndPublish(path)).resolves.toEqual({
      isSafe: true,
      url: `https://storage.googleapis.com/public-assets/${path}`,
    });
    expect(mockSafeSearch).toHaveBeenCalledWith(`gs://quarantine/${path}`);
    // Hosted with Vision makes no new read: no metadata read or download.
    expect(only('getMetadata')).toEqual([]);
    expect(only('download')).toEqual([]);
    expect(only('copy')).toEqual([
      {
        method: 'copy',
        bucket: 'quarantine',
        key: path,
        args: [{ bucket: 'public-assets', key: path }],
      },
    ]);
    expect(only('delete').map((call) => call.args)).toEqual([
      [{ ignoreNotFound: true }],
    ]);
  });

  it('fails closed on an unusable verdict and deletes the quarantine copy', async () => {
    mockSafeSearch.mockResolvedValue([{ safeSearchAnnotation: null }]);
    const { moderateAndPublish } = await import('@/lib/uploads/gcs-storage');
    await expect(
      moderateAndPublish('canopy/avatars/user/u1/x.png'),
    ).resolves.toEqual({ isSafe: false });
    expect(only('copy')).toEqual([]);
    expect(only('delete')).toHaveLength(1);
  });
});

describe('moderation off on GCS', () => {
  it('validates the upload server-side before publishing, with no Vision call', async () => {
    process.env.CANOPY_IMAGE_MODERATION = 'off';
    const { moderateAndPublish } = await import('@/lib/uploads/gcs-storage');
    // The stored bytes (`abc`) are not a PNG, so the upload is rejected.
    await expect(
      moderateAndPublish('canopy/avatars/user/u1/x.png'),
    ).resolves.toEqual({ isSafe: false });
    expect(only('getMetadata')).toHaveLength(1);
    expect(only('download')).toHaveLength(1);
    expect(only('copy')).toEqual([]);
    expect(only('delete')).toHaveLength(1);
    expect(mockSafeSearch).not.toHaveBeenCalled();
  });
});

describe('shared containers', () => {
  const U = '0123abcd-0123-4123-8123-0123456789ab';
  const objectKey = `staged/${U}/${U}/${U}/${U}`;
  const revisionKey = `revisions/${U}/${U}/${U}/${U}`;

  it('pins signing, metadata reads, the generation-pinned copy and deletes', async () => {
    const storage =
      await import('@/lib/shared-containers/storage/shared-container-storage');
    const [upload] = await storage.createSharedContainerUploadTargets([
      {
        artifactId: 'a1',
        objectKey,
        objectSizeBytes: BigInt(3),
        contentHash: 'sha256:plain',
      },
    ]);
    // Shipped desktops send exactly these two headers.
    expect(upload.target.headers).toEqual({
      'Content-Length': '3',
      'x-goog-meta-plaintext-sha256': 'sha256:plain',
    });
    await storage.createSharedContainerDownloadTargets([
      { artifactId: 'a1', objectKey },
    ]);
    const signed = only('getSignedUrl');
    expect(signed[0]).toMatchObject({
      bucket: 'containers',
      key: objectKey,
      args: [
        {
          version: 'v4',
          action: 'write',
          extensionHeaders: {
            'Content-Length': '3',
            'x-goog-meta-plaintext-sha256': 'sha256:plain',
          },
        },
      ],
    });
    expect(signed[0].args[0]).not.toHaveProperty('contentType');
    expect(signed[1].args[0]).toMatchObject({
      version: 'v4',
      action: 'read',
      responseDisposition: 'attachment',
    });
    await expect(
      storage.verifySharedContainerObject({
        objectKey,
        objectSizeBytes: BigInt(3),
        contentHash: 'sha256:plain',
      }),
    ).resolves.toEqual({ generation: '1700000000000001' });
    await storage.promoteSharedContainerObject({
      stagedObjectKey: objectKey,
      revisionObjectKey: revisionKey,
      generation: '1700000000000001',
      objectSizeBytes: BigInt(3),
      contentHash: 'sha256:plain',
    });
    expect(only('copy')).toEqual([
      {
        method: 'copy',
        bucket: 'containers',
        key: objectKey,
        fileOptions: { generation: '1700000000000001' },
        args: [
          { bucket: 'containers', key: revisionKey },
          { preconditionOpts: { ifGenerationMatch: 0 } },
        ],
      },
    ]);
    await storage.deleteSharedContainerObject(objectKey);
    expect(only('delete').map((call) => call.args)).toEqual([
      [{ ignoreNotFound: true }],
    ]);
  });

  it('writes the manifest create-only with resumable false and custom metadata', async () => {
    const storage =
      await import('@/lib/shared-containers/storage/shared-container-storage');
    await storage
      .writeSharedContainerManifest({
        objectKey,
        manifest: { a: 1 },
        dataKey: Buffer.alloc(32, 1),
        aad: 'aad',
        encryptedDataKey: 'edk',
        encryptionKeyVersion: 'v1',
      })
      .catch(() => undefined);
    const save = only('save').at(-1);
    expect(save?.bucket).toBe('containers');
    expect(save?.args[0]).toMatchObject({
      resumable: false,
      contentType: 'application/octet-stream',
      metadata: {
        metadata: {
          'plaintext-sha256': expect.stringMatching(/^sha256:/),
          'ciphertext-sha256': expect.stringMatching(/^sha256:/),
          'encrypted-data-key': 'edk',
          'encryption-key-version': 'v1',
        },
      },
      preconditionOpts: { ifGenerationMatch: 0 },
    });
  });
});

describe('shared artifacts', () => {
  const U = '0123abcd-0123-4123-8123-0123456789ab';
  const PLAINTEXT = Buffer.from('<!doctype html><p>Hello</p>');

  async function artifacts() {
    const storage = await import('@/lib/shared-artifacts/storage');
    const objectKey = storage.sharedArtifactObjectKey(U);
    const key = storage.createSharedArtifactDataKey(objectKey);
    const read = () =>
      storage.readSharedArtifactObject({
        objectKey,
        encryptedDataKey: key.encryptedDataKey,
        encryptionKeyVersion: key.encryptionKeyVersion,
        byteLength: PLAINTEXT.byteLength,
        sha256: createHash('sha256').update(PLAINTEXT).digest('hex'),
      });
    const write = () =>
      storage.writeSharedArtifactObject({
        objectKey,
        plaintext: PLAINTEXT,
        dataKey: key.dataKey,
      });
    return { storage, objectKey, key, read, write };
  }

  function stored(): Buffer {
    const bytes = mockSaved.at(-1);
    if (!Buffer.isBuffer(bytes)) throw new Error('Nothing was saved.');
    return bytes;
  }

  it('writes create-only, reads with default validation and deletes ignoring a missing object, in the artifact bucket and key', async () => {
    const { storage, objectKey, read, write } = await artifacts();
    await write();
    mockState.readBody = stored();
    await expect(read()).resolves.toEqual(PLAINTEXT);
    await storage.deleteSharedArtifactObject(objectKey);
    expect(mockCalls).toEqual([
      {
        method: 'save',
        bucket: 'containers',
        key: `artifacts/${U}`,
        args: [
          {
            contentType: 'application/octet-stream',
            resumable: false,
            preconditionOpts: { ifGenerationMatch: 0 },
          },
        ],
      },
      {
        method: 'createReadStream',
        bucket: 'containers',
        key: `artifacts/${U}`,
        args: [],
      },
      {
        method: 'delete',
        bucket: 'containers',
        key: `artifacts/${U}`,
        args: [{ ignoreNotFound: true }],
      },
    ]);
  });

  it('swallows only a precondition failure and reads a 404 as missing', async () => {
    const { storage, read, write } = await artifacts();
    mockState.saveError = Object.assign(new Error('precondition'), {
      code: 412,
    });
    await expect(write()).resolves.toBeUndefined();
    const serverError = Object.assign(new Error('server'), { code: 500 });
    mockState.saveError = serverError;
    await expect(write()).rejects.toBe(serverError);

    mockState.readBody = Object.assign(new Error('No such object'), {
      code: 404,
    });
    const missing = await read().catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(storage.SharedArtifactObjectUnreadableError);
    expect(missing).toMatchObject({ reason: 'missing' });

    const failure = Object.assign(new Error('read failed'), { code: 500 });
    mockState.readBody = failure;
    await expect(read()).rejects.toBe(failure);
  });

  it('refuses to write or read without the bucket and makes no SDK call', async () => {
    const { write, read } = await artifacts();
    delete process.env.GCS_SHARED_CONTAINERS_BUCKET;
    await expect(write()).rejects.toThrow();
    await expect(read()).rejects.toThrow();
    expect(mockCalls).toEqual([]);
  });

  it('refuses any key outside artifacts/<uuid> before any SDK call', async () => {
    const { storage, key } = await artifacts();
    for (const objectKey of ['staged/x', 'artifacts/../x']) {
      await expect(
        storage.writeSharedArtifactObject({
          objectKey,
          plaintext: PLAINTEXT,
          dataKey: key.dataKey,
        }),
      ).rejects.toThrow();
      await expect(
        storage.readSharedArtifactObject({
          objectKey,
          encryptedDataKey: key.encryptedDataKey,
          encryptionKeyVersion: key.encryptionKeyVersion,
          byteLength: PLAINTEXT.byteLength,
          sha256: 'x',
        }),
      ).rejects.toThrow();
      await expect(
        storage.deleteSharedArtifactObject(objectKey),
      ).rejects.toThrow();
    }
    expect(mockCalls).toEqual([]);
  });
});

describe('put bytes', () => {
  it('hands a Buffer to save without copying it and wraps a plain Uint8Array', async () => {
    const { getObjectStore } = await import('@/lib/object-storage');
    const store = await getObjectStore('shared-containers');
    const bytes = Buffer.from('abc');
    await store.put('k', bytes, { contentType: 'text/plain' });
    expect(mockSaved.at(-1)).toBe(bytes);
    const plain = new Uint8Array([1, 2, 3]);
    await store.put('k', plain, { contentType: 'text/plain' });
    const saved = mockSaved.at(-1);
    expect(Buffer.isBuffer(saved)).toBe(true);
    expect(saved).toEqual(Buffer.from(plain));
  });
});

describe('transcripts bucket', () => {
  it('pins archive and export call shapes', async () => {
    const archive = await import('@/lib/telemetry/transcript-archive-storage');
    const exportsStorage =
      await import('@/lib/telemetry/transcript-export-storage');
    await archive.writeTranscriptArchiveObject('transcripts/x', []);
    await archive.readTranscriptArchiveObject('transcripts/x').catch(() => []);
    await archive.deleteTranscriptArchiveObject('transcripts/x');
    const key = exportsStorage.transcriptExportObjectKey('o', 'e', 1);
    await exportsStorage.createTranscriptExportWriteStream(key);
    await exportsStorage.createTranscriptExportReadStream(key);
    await exportsStorage.deleteTranscriptExportObject(key);
    await expect(exportsStorage.listTranscriptExportObjects()).resolves.toEqual(
      [
        {
          objectKey: 'organization-transcript-exports/o/e-1.zip.enc',
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
    );

    expect(only('save')[0]).toMatchObject({
      bucket: 'transcripts',
      args: [
        {
          resumable: false,
          contentType: 'application/x-ndjson',
          metadata: {
            metadata: { 'transcript-content-sha256': expect.any(String) },
          },
          preconditionOpts: { ifGenerationMatch: 0 },
        },
      ],
    });
    expect(only('createWriteStream')[0].args).toEqual([
      {
        resumable: true,
        chunkSize: 8 * 1024 * 1024,
        contentType: 'application/octet-stream',
        preconditionOpts: { ifGenerationMatch: 0 },
      },
    ]);
    expect(only('createReadStream')[0].args).toEqual([{ validation: false }]);
    expect(only('getFiles')[0].args).toEqual([
      { prefix: 'organization-transcript-exports/', autoPaginate: true },
    ]);
    expect(exportsStorage.isTranscriptExportStorageConfigured()).toBe(true);
  });
});
