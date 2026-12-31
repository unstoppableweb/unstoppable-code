import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { ciphertextLengthFor } from '@canopy/artifact-crypto';
import { GET as publicGet } from '@/app/api/v1/storage/public/[...key]/route';
import {
  GET as transferGet,
  PUT as transferPut,
} from '@/app/api/v1/storage/transfers/route';
import { resolveImageModeration } from '@/lib/config/storage-settings';
import { getObjectStore, isObjectStoreAvailable } from '@/lib/object-storage';
import type { ObjectStoreName } from '@/lib/object-storage/port';
import {
  createRelayDownloadTarget,
  createRelayUploadTarget,
} from '@/lib/object-storage/transfer-token';
import * as artifacts from '@/lib/shared-artifacts/storage';
import * as containers from '@/lib/shared-containers/storage/shared-container-storage';
import * as uploads from '@/lib/uploads/gcs-storage';
import {
  forgedGetUrl,
  forgedPutUrl,
  forgedTransferUrl,
} from './forged-transfer';

const mockSafeSearch = jest.fn();
jest.mock('@google-cloud/vision', () => ({
  ImageAnnotatorClient: class {
    safeSearchDetection = mockSafeSearch;
  },
}));

const ORIGIN = 'https://canopy.example';
const TRANSFERS = `${ORIGIN}/api/v1/storage/transfers`;
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('rest-of-a-png'),
]);
const BINARY = { contentType: 'application/octet-stream' };
const U = '0123abcd-0123-4123-8123-0123456789ab';
const OTHER_U = '89abcdef-89ab-489a-889a-89abcdef0123';
const SHARED = 'shared-containers';
const STAGED = `staged/${U}/${U}/${U}/${U}`;
const REVISION = `revisions/${U}/${U}/${U}/${U}`;
const ARTIFACT = `artifacts/${U}`;
const AVATAR = `canopy/avatars/user/u1/${OTHER_U}.png`;
const TRANSCRIPT = `transcripts/${OTHER_U}.jsonl`;

const ENV = process.env;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'canopy-storage-'));
  const inherited = Object.entries(ENV).filter(
    ([name]) => !/^(CANOPY|BETTER_AUTH|GCS|LOCAL_GS|SECRET_ENC)_/.test(name),
  );
  process.env = {
    ...Object.fromEntries(inherited),
    NODE_ENV: 'test',
    CANOPY_WEB_PROFILE: 'selfhost',
    CANOPY_STORAGE_LOCAL_DIR: dir,
    BETTER_AUTH_URL: `${ORIGIN}/`,
    BETTER_AUTH_SECRET: 'a'.repeat(32),
    SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 7).toString('base64'),
    SECRET_ENCRYPTION_ACTIVE_VERSION: 'v1',
  };
  mockSafeSearch.mockReset();
});
afterEach(() => {
  process.env = ENV;
  rmSync(dir, { recursive: true, force: true });
});

function putRequest(
  url: string,
  body: string | Buffer | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): Request {
  const length = body instanceof ReadableStream ? 6 : Buffer.from(body).length;
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    body: Buffer.isBuffer(body) ? new Uint8Array(body) : body,
    headers: {
      'content-length': String(length),
      ...Object.fromEntries(new Headers(headers)),
    },
    duplex: 'half',
  };
  return new Request(url, init);
}
const put = async (...args: Parameters<typeof putRequest>) =>
  (await transferPut(putRequest(...args))).status;
const get = (url: string) => transferGet(new Request(url));
const getPublic = (key: string) =>
  publicGet(new Request(`${ORIGIN}/api/v1/storage/public/x`), {
    params: Promise.resolve({ key: key.split('/') }),
  });
const keysIn = async (name: ObjectStoreName) =>
  (await (await getObjectStore(name)).list('')).map(({ key }) => key).sort();
const seed = async (name: ObjectStoreName, key: string, text = 'seeded') =>
  (await getObjectStore(name)).put(key, Buffer.from(text), BINARY);
const stored = async (key: string) =>
  (await (await getObjectStore(SHARED)).get(key)).toString();
const partialFiles = () =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((path) =>
    basename(path).startsWith('t.'),
  );
const soon = () => new Date(Date.now() + 60_000);
const uploadUrl = (contentLength = 3, key = STAGED) =>
  createRelayUploadTarget(SHARED, key, { contentLength, expiresAt: soon() })
    .url;
const attachment = () => ({
  expiresAt: soon(),
  disposition: 'attachment' as const,
});
const PNG_TYPE = { 'content-type': 'image/png' };
const avatarTarget = (bytes: Buffer) =>
  uploads.createSignedUploadUrl({
    userExternalId: 'u1',
    mimeType: 'image/png',
    size: bytes.byteLength,
  });
async function uploadAvatar(bytes: Buffer): Promise<string> {
  const { filePath, uploadUrl: url } = await avatarTarget(bytes);
  expect(url.startsWith(`${TRANSFERS}?token=`)).toBe(true);
  expect(await put(url, bytes, PNG_TYPE)).toBe(200);
  return filePath;
}

describe('pictures without Google Cloud', () => {
  it('publishes an uploaded avatar on the app’s own origin, for anyone, and only as a picture', async () => {
    const filePath = await uploadAvatar(PNG);
    const url = `${ORIGIN}/api/v1/storage/public/${filePath}`;
    expect(await uploads.moderateAndPublish(filePath)).toEqual({
      isSafe: true,
      url,
    });
    expect(mockSafeSearch).not.toHaveBeenCalled();
    expect(await keysIn('private')).toEqual([]);
    expect((await getObjectStore('public')).keyFromPublicUrl(url)).toBe(
      filePath,
    );
    const response = await getPublic(filePath);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': expect.stringContaining('immutable'),
    });
    expect(response.headers.get('cross-origin-resource-policy')).toBeNull();
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);

    const store = await getObjectStore('public');
    await store.put(AVATAR, PNG, { contentType: 'text/html' });
    await store.put('other/u1/b.png', PNG, { contentType: 'image/png' });
    for (const key of [
      AVATAR,
      'other/u1/b.png',
      filePath.replace('/user/', '/user/../user/'),
      'canopy/avatars/user/u1/missing.png',
      'canopy/logos/organization/o1/x.svg',
    ]) {
      const refused = await getPublic(key);
      expect([key, refused.status]).toEqual([key, 404]);
      expect(refused.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('stores nothing for a wrong size or type, and deletes a file that is no picture', async () => {
    const { uploadUrl: url } = await avatarTarget(PNG);
    const length = { 'content-length': String(PNG.byteLength) };
    for (const [body, headers] of [
      [PNG, { ...PNG_TYPE, 'content-length': String(PNG.byteLength + 1) }],
      [PNG.subarray(1), { ...PNG_TYPE, ...length }],
      [Buffer.concat([PNG, PNG]), { ...PNG_TYPE, ...length }],
      [PNG, { 'content-type': 'text/html' }],
    ] as const)
      expect(await put(url, body, headers)).toBe(400);
    expect(await keysIn('private')).toEqual([]);
    expect(partialFiles()).toEqual([]);

    const script = await uploadAvatar(Buffer.from('<svg onload=alert(1)>'));
    expect(await uploads.moderateAndPublish(script)).toEqual({ isSafe: false });
    expect(await keysIn('private')).toEqual([]);
    expect(await keysIn('public')).toEqual([]);
  });

  it('asks Vision only when moderation is on, and publishes nothing when Vision fails', async () => {
    const selfhost = { CANOPY_WEB_PROFILE: 'selfhost' };
    expect(
      [{}, selfhost, { ...selfhost, CANOPY_IMAGE_MODERATION: 'vision' }].map(
        resolveImageModeration,
      ),
    ).toEqual(['vision', 'off', 'vision']);

    process.env.CANOPY_IMAGE_MODERATION = 'vision';
    process.env.LOCAL_GS_UPLOAD_KEY = JSON.stringify({
      private_key: 'k',
      client_email: 'svc@example.iam.gserviceaccount.com',
    });
    const [adult, violence, medical, racy, spoof] =
      Array<string>(5).fill('VERY_UNLIKELY');
    const safeSearchAnnotation = { adult, violence, medical, racy, spoof };
    mockSafeSearch
      .mockResolvedValueOnce([{ safeSearchAnnotation }])
      .mockRejectedValueOnce(new Error('vision down'));
    const safe = await uploadAvatar(PNG);
    expect(await uploads.moderateAndPublish(safe)).toMatchObject({
      isSafe: true,
    });
    expect(mockSafeSearch).toHaveBeenCalledWith({ image: { content: PNG } });
    const unchecked = await uploadAvatar(PNG);
    await expect(uploads.moderateAndPublish(unchecked)).rejects.toThrow(
      'vision down',
    );
    expect(await keysIn('public')).toEqual([safe]);
  });

  it('takes every kind of picture and diagnostics upload the app hands out', async () => {
    const user = '3f2a1b4c-5d6e-4f70-8a91-b2c3d4e5f607';
    const org = '7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d';
    const size = PNG.byteLength;
    const store = await getObjectStore('private');
    for (const [orgExternalId, userExternalId, mimeType] of [
      ['o1', 'u1', 'image/gif'],
      [org, user, 'image/jpeg'],
    ] as const) {
      const image = { orgExternalId, userExternalId, mimeType, size };
      const feedback = {
        ownerExternalId: userExternalId,
        reportId: orgExternalId,
        size,
      };
      for (const [target, type] of [
        [await uploads.createSignedOrgLogoUploadUrl(image), mimeType],
        [await uploads.createSignedOrgMemberAvatarUploadUrl(image), mimeType],
        [await uploads.createSignedUploadUrl(image), mimeType],
        [
          await uploads.createSignedFeedbackUploadUrl(feedback),
          'application/zip',
        ],
      ] as const) {
        const headers = { 'content-type': type };
        const status = await put(target.uploadUrl, PNG, headers);
        expect([target.filePath, status]).toEqual([target.filePath, 200]);
        expect(await store.get(target.filePath)).toEqual(PNG);
      }
    }
  });
});

describe('shared containers without Google Cloud', () => {
  const contentHash = 'sha256:plain';
  it.each([U, `personal:${OTHER_U}`])(
    'stages, promotes exactly the verified upload once, and downloads it as an attachment for %s',
    async (owner) => {
      const objectKey = `staged/${owner}/${U}/${U}/${U}`;
      const revisionObjectKey = `revisions/${owner}/${U}/${U}/${U}`;
      const object = { objectKey, objectSizeBytes: BigInt(8), contentHash };
      const stage = async (bytes: string) => {
        const [upload] = await containers.createSharedContainerUploadTargets([
          { artifactId: 'a1', ...object },
        ]);
        expect(Object.keys(upload.target.headers).sort()).toEqual([
          'Content-Length',
          'x-goog-meta-plaintext-sha256',
        ]);
        const { url, headers } = upload.target;
        expect(await put(url, bytes, headers)).toBe(200);
        return containers.verifySharedContainerObject(object);
      };
      const first = await stage('cipher-1');
      const second = await stage('cipher-2');
      const promote = ({ generation }: typeof first) =>
        containers.promoteSharedContainerObject({
          ...object,
          stagedObjectKey: objectKey,
          revisionObjectKey,
          generation,
        });
      await expect(promote(first)).rejects.toMatchObject({ code: 404 });
      await promote(second);
      await promote(second);

      const [download] = await containers.createSharedContainerDownloadTargets([
        { artifactId: 'a1', objectKey: revisionObjectKey },
      ]);
      const response = await get(download.target.url);
      expect(response.status).toBe(200);
      expect(Object.fromEntries(response.headers)).toMatchObject({
        'content-disposition': 'attachment',
        'content-type': 'application/octet-stream',
        'cache-control': 'private, no-store',
      });
      expect(await response.text()).toBe('cipher-2');
    },
  );

  it('accepts the same manifest twice', async () => {
    const manifest = {
      objectKey: REVISION,
      manifest: { files: [] },
      dataKey: Buffer.alloc(32, 7),
      aad: 'aad',
      encryptedDataKey: 'edk',
      encryptionKeyVersion: 'v1',
    };
    const first = await containers.writeSharedContainerManifest(manifest);
    expect(await containers.writeSharedContainerManifest(manifest)).toEqual(
      first,
    );
  });

  it('keeps the stored object, and no partial file, when an upload breaks off', async () => {
    expect(await put(uploadUrl(6), 'first!')).toBe(200);
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('sec'));
        controller.error(new Error('client went away'));
      },
    });
    expect(await put(uploadUrl(6), failing).catch(() => 'rejected')).not.toBe(
      200,
    );
    expect(await stored(STAGED)).toBe('first!');
    expect(partialFiles()).toEqual([]);
  });
});

describe('the transfer relay', () => {
  it('honours a link for its own direction until it expires, across a secret rotation', async () => {
    process.env.BETTER_AUTH_SECRETS = 'k1:old-secret-old-secret-old-secret';
    const upload = uploadUrl();
    const download = createRelayDownloadTarget(SHARED, REVISION, attachment());
    await seed(SHARED, REVISION);
    const past = new Date(Date.now() - 120_000);
    const { url: expired } = createRelayUploadTarget(
      SHARED,
      STAGED,
      { contentLength: 3, expiresAt: new Date(past.getTime() + 1_000) },
      process.env,
      past,
    );
    const tampered = upload.replace(/token=./, (start) =>
      start.endsWith('A') ? 'token=B' : 'token=A',
    );
    for (const url of [tampered, expired, download.url])
      expect(await put(url, 'abc')).toBe(404);
    expect((await get(upload)).status).toBe(404);
    expect(await keysIn(SHARED)).toEqual([REVISION]);

    process.env.BETTER_AUTH_SECRETS =
      'k2:new-secret-new-secret-new-secret,k1:old-secret-old-secret-old-secret';
    expect(await put(upload, 'abc')).toBe(200);
    expect(await (await get(download.url)).text()).toBe('seeded');

    await seed('public', AVATAR);
    process.env.CANOPY_STORAGE_BACKEND = 'gcs';
    expect(await put(upload, 'abc')).toBe(404);
    expect((await get(download.url)).status).toBe(404);
    expect((await getPublic(AVATAR)).status).toBe(404);
  });

  it('answers the same bare 404 to a validly signed link for any key the app never signs, and changes nothing', async () => {
    process.env.CANOPY_STORAGE_TRANSCRIPTS_ENABLED = 'true';
    const seeded: Array<[ObjectStoreName, string]> = [
      ['private', AVATAR],
      ['public', AVATAR],
      ['transcripts', TRANSCRIPT],
      [SHARED, ARTIFACT],
      [SHARED, REVISION],
      [SHARED, STAGED],
    ];
    for (const [store, key] of seeded) await seed(store, key);
    const avatars = 'canopy/avatars/user/u1';
    const refusedPuts: Array<[ObjectStoreName, string]> = [
      ...[
        'k/a.png',
        `${avatars}/not-a-uuid.png`,
        `${avatars}/extra/${OTHER_U}.png`,
        `${avatars}/${OTHER_U.toUpperCase()}.png`,
        ...['', '.', '.svg', '.png.zip', '.webp', '.jpeg', '.PNG'].map(
          (ending) => `${avatars}/${OTHER_U}${ending}`,
        ),
        `canopy/feedback/u1/${OTHER_U}.zip`,
        `canopy/feedback/u1/r1/${OTHER_U}.png`,
      ].map((key): [ObjectStoreName, string] => ['private', key]),
      ['public', AVATAR],
      ['transcripts', TRANSCRIPT],
      ...[
        ARTIFACT,
        `${ARTIFACT}/extra`,
        REVISION,
        `${STAGED}/extra`,
        `other/${U}/${U}/${U}/${U}`,
      ].map((key): [ObjectStoreName, string] => [SHARED, key]),
    ];
    const bare = async (response: Response) => ({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    });
    const noToken = await bare(await get(TRANSFERS));
    expect(noToken).toMatchObject({ status: 404, body: '' });

    for (const [store, key] of [
      ...seeded.filter(([, one]) => one !== REVISION),
      [SHARED, `artifacts/${OTHER_U}`] as const,
    ])
      expect([key, await bare(await get(forgedGetUrl(store, key)))]).toEqual([
        key,
        noToken,
      ]);
    for (const [store, key] of refusedPuts) {
      let reads = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            reads += 1;
            controller.enqueue(new Uint8Array(6));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const request = putRequest(forgedPutUrl(store, key, 6), body);
      expect([key, await bare(await transferPut(request)), reads]).toEqual([
        key,
        noToken,
        0,
      ]);
    }
    expect(await put(forgedPutUrl(SHARED, ARTIFACT, 8), 'abc')).toBe(404);

    const foreign = { ...process.env, BETTER_AUTH_SECRET: 'b'.repeat(32) };
    const upload = { op: 'put', length: '3', headers: {}, metadata: {} };
    for (const url of [
      `${TRANSFERS}?token=`,
      `${TRANSFERS}?store=${SHARED}&key=${encodeURIComponent(ARTIFACT)}`,
      forgedPutUrl(SHARED, STAGED, 3, foreign),
      forgedGetUrl(SHARED, REVISION, foreign),
      forgedTransferUrl({ ...upload, store: 'nope', key: STAGED }),
      forgedTransferUrl({ ...upload, store: SHARED }),
      forgedTransferUrl({
        op: 'get',
        store: '__proto__',
        key: REVISION,
        disposition: 'attachment',
      }),
      forgedTransferUrl({ op: 'constructor', store: SHARED, key: STAGED }),
    ]) {
      expect((await get(url)).status).toBe(404);
      expect(await put(url, 'abc')).toBe(404);
    }
    for (const store of ['private', 'public', 'transcripts', SHARED] as const) {
      expect(await keysIn(store)).toEqual(
        seeded.flatMap(([name, key]) => (name === store ? [key] : [])),
      );
    }
    for (const key of [ARTIFACT, REVISION, STAGED])
      expect(await stored(key)).toBe('seeded');

    const readable = createRelayDownloadTarget(SHARED, REVISION, attachment());
    process.env.CANOPY_STORAGE_LOCAL_DIR = 'relative/dir';
    expect((await get(forgedGetUrl(SHARED, ARTIFACT))).status).toBe(404);
    expect(await put(forgedPutUrl(SHARED, ARTIFACT, 1), 'x')).toBe(404);
    await expect(get(readable.url)).rejects.toThrow();
  });

  it('refuses to sign such a key, without naming it', async () => {
    const upload = { contentLength: 1, expiresAt: soon() };
    const container = { artifactId: 'a1', objectKey: ARTIFACT };
    const attempts: Array<() => unknown> = [
      () => createRelayUploadTarget(SHARED, ARTIFACT, upload),
      () => createRelayDownloadTarget(SHARED, ARTIFACT, attachment()),
      () => createRelayDownloadTarget('private', AVATAR, attachment()),
      () => createRelayUploadTarget('public', AVATAR, upload),
      async () =>
        (await getObjectStore(SHARED)).createUploadTarget('staged//x', upload),
    ];
    for (const attempt of attempts) {
      const error: unknown = await (async () => attempt())().catch(
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ code: 400 });
      expect(String(error)).not.toMatch(new RegExp(`${U}|${OTHER_U}|//x`));
    }
    await expect(
      containers.createSharedContainerUploadTargets([
        { ...container, objectSizeBytes: BigInt(1), contentHash: 'sha256:x' },
      ]),
    ).rejects.toThrow();
    await expect(
      containers.createSharedContainerDownloadTargets([container]),
    ).rejects.toThrow();
  });
});

describe('shared artifacts without Google Cloud', () => {
  const write = async (plaintext: Buffer) => {
    const { dataKey, ...key } = artifacts.createSharedArtifactDataKey(ARTIFACT);
    await artifacts.writeSharedArtifactObject({
      objectKey: ARTIFACT,
      plaintext,
      dataKey,
    });
    return () =>
      artifacts.readSharedArtifactObject({
        ...key,
        objectKey: ARTIFACT,
        byteLength: plaintext.byteLength,
        sha256: createHash('sha256').update(plaintext).digest('hex'),
      });
  };

  it('reads back what was stored, keeps only ciphertext, and forgets it once deleted', async () => {
    const store = await getObjectStore(SHARED);
    for (const plaintext of [
      Buffer.from('<!doctype html><p>secret words</p>'),
      Buffer.alloc(0),
      randomBytes(200 * 1024),
    ]) {
      const read = await write(plaintext);
      const kept = await store.get(ARTIFACT);
      expect(kept.byteLength).toBe(ciphertextLengthFor(plaintext.byteLength));
      expect(kept.includes('secret words')).toBe(false);
      expect(await read()).toEqual(plaintext);
      for (const key of [
        ARTIFACT,
        `shared-containers/${ARTIFACT}`,
        `../shared-containers/${ARTIFACT}`,
      ])
        expect((await getPublic(key)).status).toBe(404);
      await artifacts.deleteSharedArtifactObject(ARTIFACT);
      await expect(read()).rejects.toMatchObject({ reason: 'missing' });
      await artifacts.deleteSharedArtifactObject(ARTIFACT);
    }
  });

  it('refuses an object someone changed, as corrupt and not as missing', async () => {
    const read = await write(Buffer.from('<!doctype html><p>tamper me</p>'));
    const store = await getObjectStore(SHARED);
    const changed = Buffer.from(await store.get(ARTIFACT));
    changed.writeUInt8(
      changed.readUInt8(changed.length - 1) ^ 1,
      changed.length - 1,
    );
    await store.put(ARTIFACT, changed, BINARY);
    await expect(read()).rejects.toThrow('Artifact crypto operation failed');
  });
});

it('keeps transcripts only where they are turned on or have a bucket', () => {
  const local = { CANOPY_WEB_PROFILE: 'selfhost' };
  const flag = { CANOPY_STORAGE_TRANSCRIPTS_ENABLED: 'true' };
  const bucket = { GCS_TRANSCRIPT_ARCHIVE_BUCKET: 'bucket' };
  expect(
    [local, { ...local, ...flag }, {}, flag, bucket].map((env) =>
      isObjectStoreAvailable('transcripts', env),
    ),
  ).toEqual([false, true, false, false, true]);
  expect(isObjectStoreAvailable(SHARED, local)).toBe(true);
});
