/**
 * Self-host object storage end to end (CAN-7960): the storage services, the
 * relay route and the public object route on the local filesystem backend in
 * a temporary directory, with no Google Cloud settings.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getObjectStore, isObjectStoreAvailable } from '@/lib/object-storage';
import {
  createRelayDownloadTarget,
  createRelayUploadTarget,
} from '@/lib/object-storage/transfer-token';
import { resolveImageModeration } from '@/lib/config/storage-settings';
import {
  GET as transferGet,
  PUT as transferPut,
} from '@/app/api/v1/storage/transfers/route';
import { GET as publicGet } from '@/app/api/v1/storage/public/[...key]/route';
import { ciphertextLengthFor } from '@canopy/artifact-crypto';
import { ObjectStoreError } from '@/lib/object-storage/errors';
import type { ObjectStoreName } from '@/lib/object-storage/port';
import {
  forgedGetUrl,
  forgedPutUrl,
  forgedTransferUrl,
} from './forged-transfer';

const mockSafeSearch = jest.fn();
jest.mock('@google-cloud/vision', () => ({
  ImageAnnotatorClient: jest.fn().mockImplementation(() => ({
    safeSearchDetection: mockSafeSearch,
  })),
}));

const ORIGIN = 'https://canopy.example';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('rest-of-a-png'),
]);
const U = '0123abcd-0123-4123-8123-0123456789ab';
const STAGED = `staged/${U}/${U}/${U}/${U}`;
const REVISION = `revisions/${U}/${U}/${U}/${U}`;
const OTHER_U = '89abcdef-89ab-489a-889a-89abcdef0123';
const ARTIFACT_KEY = `artifacts/${U}`;

const ENV_KEYS = [
  'CANOPY_WEB_PROFILE',
  'CANOPY_STORAGE_BACKEND',
  'CANOPY_STORAGE_LOCAL_DIR',
  'CANOPY_STORAGE_TRANSCRIPTS_ENABLED',
  'CANOPY_IMAGE_MODERATION',
  'BETTER_AUTH_URL',
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_SECRETS',
  'GCS_USER_IMAGES_QUARANTINE_BUCKET',
  'GCS_PUBLIC_ASSETS_BUCKET',
  'GCS_SHARED_CONTAINERS_BUCKET',
  'GCS_TRANSCRIPT_ARCHIVE_BUCKET',
  'LOCAL_GS_UPLOAD_KEY',
  'GCS_RUNTIME_SERVICE_ACCOUNT',
  'SECRET_ENCRYPTION_KEY_V1',
  'SECRET_ENCRYPTION_ACTIVE_VERSION',
] as const;
const saved = new Map<string, string | undefined>();
let dir: string;

beforeEach(() => {
  for (const name of ENV_KEYS) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  dir = mkdtempSync(join(tmpdir(), 'canopy-storage-'));
  process.env.CANOPY_WEB_PROFILE = 'selfhost';
  process.env.CANOPY_STORAGE_LOCAL_DIR = dir;
  process.env.BETTER_AUTH_URL = `${ORIGIN}/`;
  process.env.BETTER_AUTH_SECRET = 'a'.repeat(32);
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = 'v1';
  mockSafeSearch.mockReset();
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

function putRequest(
  url: string,
  body: string | Buffer | ReadableStream<Uint8Array>,
  headers: Record<string, string>,
): Request {
  // Node needs `duplex` for a streamed body; the DOM typings lack it.
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT',
    body: Buffer.isBuffer(body) ? new Uint8Array(body) : body,
    headers,
    duplex: 'half',
  };
  return new Request(url, init);
}

function put(
  url: string,
  body: string | Buffer | ReadableStream<Uint8Array>,
  headers: Record<string, string>,
): Promise<Response> {
  return transferPut(putRequest(url, body, headers));
}

/** A PUT body that counts every pull, so a test can prove it was never read. */
function countedBody(bytes: Uint8Array): {
  body: ReadableStream<Uint8Array>;
  pulls: () => number;
} {
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        controller.enqueue(bytes);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { body, pulls: () => pulls };
}

/** The same URL with the token's first character changed. */
function tamper(url: string): string {
  return url.replace(
    /token=(.)/,
    (_match, first: string) => `token=${first === 'A' ? 'B' : 'A'}`,
  );
}

/** A response reduced to what a client can observe. */
async function observed(response: Response): Promise<{
  status: number;
  headers: [string, string][];
  body: string;
}> {
  return {
    status: response.status,
    headers: [...response.headers.entries()],
    body: await response.text(),
  };
}

function settledStatus(response: Promise<Response>): Promise<number | string> {
  return response.then(
    (r) => r.status,
    () => 'rejected',
  );
}

function publicPath(url: string): string[] {
  const path = new URL(url).pathname.slice('/api/v1/storage/public/'.length);
  return path.split('/').map(decodeURIComponent);
}

function getPublic(segments: string[]): Promise<Response> {
  return publicGet(new Request(`${ORIGIN}/api/v1/storage/public/x`), {
    params: Promise.resolve({ key: segments }),
  });
}

function tempFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(path, entry.name));
      else if (entry.name.startsWith('t.')) found.push(entry.name);
    }
  };
  walk(root);
  return found;
}

async function uploadAvatar(bytes: Buffer): Promise<string> {
  const { createSignedUploadUrl } = await import('@/lib/uploads/gcs-storage');
  const { filePath, uploadUrl } = await createSignedUploadUrl({
    userExternalId: 'u1',
    mimeType: 'image/png',
    size: bytes.byteLength,
  });
  expect(
    uploadUrl.startsWith(`${ORIGIN}/api/v1/storage/transfers?token=`),
  ).toBe(true);
  const response = await put(uploadUrl, bytes, {
    'content-length': String(bytes.byteLength),
    'content-type': 'image/png',
  });
  expect(response.status).toBe(200);
  return filePath;
}

describe('avatar upload, commit and public read without Google Cloud', () => {
  it('relays the upload, publishes it on the app origin and serves it without a session', async () => {
    const { moderateAndPublish } = await import('@/lib/uploads/gcs-storage');
    const filePath = await uploadAvatar(PNG);
    const result = await moderateAndPublish(filePath);
    expect(result).toEqual({
      isSafe: true,
      url: `${ORIGIN}/api/v1/storage/public/${filePath}`,
    });
    if (!result.isSafe) throw new Error('unreachable');
    expect(await (await getObjectStore('private')).list('')).toEqual([]);
    const store = await getObjectStore('public');
    expect(store.keyFromPublicUrl(result.url)).toBe(filePath);

    const response = await getPublic(publicPath(result.url));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; sandbox",
    );
    expect(response.headers.get('cache-control')).toContain('immutable');
    expect(response.headers.get('cross-origin-resource-policy')).toBeNull();
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
    expect(mockSafeSearch).not.toHaveBeenCalled();
  });

  it('refuses a wrong length, a short or long body and a wrong type, storing nothing', async () => {
    const { createSignedUploadUrl } = await import('@/lib/uploads/gcs-storage');
    const { uploadUrl } = await createSignedUploadUrl({
      userExternalId: 'u1',
      mimeType: 'image/png',
      size: PNG.byteLength,
    });
    const length = String(PNG.byteLength);
    const attempts = [
      put(uploadUrl, PNG, {
        'content-length': String(PNG.byteLength + 1),
        'content-type': 'image/png',
      }),
      put(uploadUrl, PNG.subarray(1), {
        'content-length': length,
        'content-type': 'image/png',
      }),
      put(uploadUrl, Buffer.concat([PNG, Buffer.from('x')]), {
        'content-length': length,
        'content-type': 'image/png',
      }),
      put(uploadUrl, PNG, {
        'content-length': length,
        'content-type': 'text/html',
      }),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(400);
    }
    expect(await (await getObjectStore('private')).list('')).toEqual([]);
    expect(tempFiles(dir)).toEqual([]);
  });

  it('rejects bad magic bytes at commit and deletes the quarantine object', async () => {
    const { moderateAndPublish } = await import('@/lib/uploads/gcs-storage');
    const filePath = await uploadAvatar(Buffer.from('<svg onload=alert(1)>'));
    await expect(moderateAndPublish(filePath)).resolves.toEqual({
      isSafe: false,
    });
    expect(await (await getObjectStore('private')).list('')).toEqual([]);
    expect(await (await getObjectStore('public')).list('')).toEqual([]);
  });

  it('answers 404 for tampered, expired and cross-operation tokens', async () => {
    const upload = createRelayUploadTarget('shared-containers', STAGED, {
      contentLength: 3,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const download = createRelayDownloadTarget('shared-containers', REVISION, {
      expiresAt: new Date(Date.now() + 60_000),
      disposition: 'attachment',
    });
    const past = new Date(Date.now() - 120_000);
    const expired = createRelayUploadTarget(
      'shared-containers',
      STAGED,
      { contentLength: 3, expiresAt: new Date(past.getTime() + 1_000) },
      process.env,
      past,
    );
    const tampered = tamper(upload.url);
    const headers = { 'content-length': '3' };
    expect((await put(tampered, 'abc', headers)).status).toBe(404);
    expect((await put(expired.url, 'abc', headers)).status).toBe(404);
    expect((await put(download.url, 'abc', headers)).status).toBe(404);
    expect((await transferGet(new Request(upload.url))).status).toBe(404);
    const missingToken = await transferGet(
      new Request(`${ORIGIN}/api/v1/storage/transfers`),
    );
    expect(missingToken.status).toBe(404);
    expect(await missingToken.text()).toBe('');

    // Controls: the untampered tokens are served.
    expect((await put(upload.url, 'abc', headers)).status).toBe(200);
    await (
      await getObjectStore('shared-containers')
    ).put(REVISION, Buffer.from('rev'), {
      contentType: 'application/octet-stream',
    });
    const served = await transferGet(new Request(download.url));
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('rev');
  });

  it('verifies a token signed with a rotated-out secret still listed', async () => {
    process.env.BETTER_AUTH_SECRETS = 'k1:old-secret-old-secret-old-secret';
    const upload = createRelayUploadTarget('shared-containers', STAGED, {
      contentLength: 3,
      expiresAt: new Date(Date.now() + 60_000),
    });
    process.env.BETTER_AUTH_SECRETS =
      'k2:new-secret-new-secret-new-secret,k1:old-secret-old-secret-old-secret';
    expect(
      (await put(upload.url, 'abc', { 'content-length': '3' })).status,
    ).toBe(200);
  });

  it('serves only image objects under the avatar and logo prefixes, and never caches a 404', async () => {
    const store = await getObjectStore('public');
    await store.put('canopy/avatars/user/u1/a.png', PNG, {
      contentType: 'text/html',
    });
    await store.put('other/u1/b.png', PNG, { contentType: 'image/png' });
    for (const segments of [
      ['canopy', 'avatars', 'user', 'u1', 'a.png'],
      ['other', 'u1', 'b.png'],
      ['canopy', 'avatars', 'user', '..', 'u1', 'a.png'],
      ['canopy', 'avatars', 'user', 'u1', 'missing.png'],
      ['canopy', 'logos', 'organization', 'o1', 'x.svg'],
    ]) {
      const response = await getPublic(segments);
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });
});

describe('relay PUT failure', () => {
  it('leaves no temp file and keeps the object already stored under the key', async () => {
    const target = createRelayUploadTarget('shared-containers', STAGED, {
      contentLength: 6,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(
      (await put(target.url, 'first!', { 'content-length': '6' })).status,
    ).toBe(200);
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('sec'));
        controller.error(new Error('client went away'));
      },
    });
    const outcome = await put(target.url, failing, {
      'content-length': '6',
    }).then(
      (response) => response.status,
      () => 'rejected',
    );
    expect(outcome).not.toBe(200);
    expect(
      (
        await (await getObjectStore('shared-containers')).get(STAGED)
      ).toString(),
    ).toBe('first!');
    expect(tempFiles(dir)).toEqual([]);
  });
});

describe('shared containers without Google Cloud', () => {
  it('stages with the two shipped headers, verifies, promotes once and downloads as an attachment', async () => {
    const storage =
      await import('@/lib/shared-containers/storage/shared-container-storage');
    const stage = async (bytes: string) => {
      const [upload] = await storage.createSharedContainerUploadTargets([
        {
          artifactId: 'a1',
          objectKey: STAGED,
          objectSizeBytes: BigInt(bytes.length),
          contentHash: 'sha256:plain',
        },
      ]);
      expect(Object.keys(upload.target.headers).sort()).toEqual([
        'Content-Length',
        'x-goog-meta-plaintext-sha256',
      ]);
      const response = await put(
        upload.target.url,
        bytes,
        upload.target.headers,
      );
      expect(response.status).toBe(200);
      return storage.verifySharedContainerObject({
        objectKey: STAGED,
        objectSizeBytes: BigInt(bytes.length),
        contentHash: 'sha256:plain',
      });
    };
    const first = await stage('cipher-1');
    const second = await stage('cipher-2');
    expect(second.generation).not.toBe(first.generation);

    const promote = (generation: string) =>
      storage.promoteSharedContainerObject({
        stagedObjectKey: STAGED,
        revisionObjectKey: REVISION,
        generation,
        objectSizeBytes: BigInt(8),
        contentHash: 'sha256:plain',
      });
    await expect(promote(first.generation)).rejects.toMatchObject({
      code: 404,
    });
    await promote(second.generation);
    await promote(second.generation);

    const [download] = await storage.createSharedContainerDownloadTargets([
      { artifactId: 'a1', objectKey: REVISION },
    ]);
    const response = await transferGet(new Request(download.target.url));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(response.headers.get('content-type')).toBe(
      'application/octet-stream',
    );
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.text()).toBe('cipher-2');
  });

  it('writes the manifest create-only and accepts an identical retry', async () => {
    const storage =
      await import('@/lib/shared-containers/storage/shared-container-storage');
    const input = {
      objectKey: REVISION,
      manifest: { files: [] },
      dataKey: Buffer.alloc(32, 7),
      aad: 'aad',
      encryptedDataKey: 'edk',
      encryptionKeyVersion: 'v1',
    };
    const first = await storage.writeSharedContainerManifest(input);
    const retry = await storage.writeSharedContainerManifest(input);
    expect(retry).toEqual(first);
  });
});

describe('shared artifacts without Google Cloud', () => {
  const ARTIFACT = `artifacts/${U}`;

  async function writeArtifact(plaintext: Buffer) {
    const storage = await import('@/lib/shared-artifacts/storage');
    const key = storage.createSharedArtifactDataKey(ARTIFACT);
    await storage.writeSharedArtifactObject({
      objectKey: ARTIFACT,
      plaintext,
      dataKey: key.dataKey,
    });
    const read = () =>
      storage.readSharedArtifactObject({
        objectKey: ARTIFACT,
        encryptedDataKey: key.encryptedDataKey,
        encryptionKeyVersion: key.encryptionKeyVersion,
        byteLength: plaintext.byteLength,
        sha256: createHash('sha256').update(plaintext).digest('hex'),
      });
    return { storage, read };
  }

  it('stores only ciphertext under artifacts/ in the shared-containers store', async () => {
    const plaintext = Buffer.from('<!doctype html><p>secret words</p>');
    const { read } = await writeArtifact(plaintext);
    const store = await getObjectStore('shared-containers');
    const stored = await store.get(ARTIFACT);
    expect(stored.byteLength).toBe(ciphertextLengthFor(plaintext.byteLength));
    expect(stored.includes(plaintext)).toBe(false);
    expect(stored.includes(Buffer.from('secret words'))).toBe(false);
    await expect(read()).resolves.toEqual(plaintext);
  });

  it('is reachable by no public path, unsigned or foreign transfer token, or shared-container signer', async () => {
    const { read } = await writeArtifact(Buffer.from('artifact'));
    const store = await getObjectStore('shared-containers');
    const before = await store.head(ARTIFACT);
    const bytesBefore = await store.get(ARTIFACT);

    for (const segments of [
      ['artifacts', U],
      ['shared-containers', 'artifacts', U],
      ['..', 'shared-containers', 'artifacts', U],
    ]) {
      expect((await getPublic(segments)).status).toBe(404);
    }

    const foreignEnv = { ...process.env, BETTER_AUTH_SECRET: 'b'.repeat(32) };
    // Minting a target for an artifact key now throws, so the foreign tokens
    // are signed directly with the foreign secret.
    const foreignUpload = forgedPutUrl(
      'shared-containers',
      ARTIFACT,
      1,
      foreignEnv,
    );
    const foreignDownload = forgedGetUrl(
      'shared-containers',
      ARTIFACT,
      foreignEnv,
    );
    const transfers = `${ORIGIN}/api/v1/storage/transfers`;
    const urls = [
      transfers,
      `${transfers}?token=`,
      `${transfers}?store=shared-containers&key=${encodeURIComponent(ARTIFACT)}`,
      foreignUpload,
      foreignDownload,
    ];
    for (const url of urls) {
      expect((await transferGet(new Request(url))).status).toBe(404);
      expect(
        (await put(url, Buffer.from('x'), { 'content-length': '1' })).status,
      ).toBe(404);
    }
    expect((await store.head(ARTIFACT)).version).toBe(before.version);
    expect(await store.get(ARTIFACT)).toEqual(bytesBefore);

    const signers =
      await import('@/lib/shared-containers/storage/shared-container-storage');
    await expect(
      signers.createSharedContainerUploadTargets([
        {
          artifactId: 'a1',
          objectKey: ARTIFACT,
          objectSizeBytes: BigInt(1),
          contentHash: 'sha256:x',
        },
      ]),
    ).rejects.toThrow();
    await expect(
      signers.createSharedContainerDownloadTargets([
        { artifactId: 'a1', objectKey: ARTIFACT },
      ]),
    ).rejects.toThrow();
    await expect(read()).resolves.toEqual(Buffer.from('artifact'));
  });

  it('answers 404 to a validly signed artifact token, reading no body and leaving the object unchanged (CAN-8151)', async () => {
    const { read } = await writeArtifact(Buffer.from('artifact'));
    const store = await getObjectStore('shared-containers');
    const before = await store.head(ARTIFACT);
    const bytesBefore = await store.get(ARTIFACT);

    const replacement = new TextEncoder().encode('replaced');
    const { body, pulls } = countedBody(replacement);
    const request = putRequest(
      forgedPutUrl('shared-containers', ARTIFACT, replacement.byteLength),
      body,
      { 'content-length': String(replacement.byteLength) },
    );
    const putResponse = await transferPut(request);
    expect(putResponse.status).toBe(404);
    expect(await putResponse.text()).toBe('');
    expect(pulls()).toBe(0);
    expect(request.bodyUsed).toBe(false);
    expect(tempFiles(dir)).toEqual([]);

    const getResponse = await transferGet(
      new Request(forgedGetUrl('shared-containers', ARTIFACT)),
    );
    expect(getResponse.status).toBe(404);
    expect(await getResponse.text()).toBe('');

    expect((await store.head(ARTIFACT)).version).toBe(before.version);
    expect(await store.get(ARTIFACT)).toEqual(bytesBefore);
    await expect(read()).resolves.toEqual(Buffer.from('artifact'));
  });

  it('gives the same answer for an existing, a missing and a forged artifact (CAN-8151)', async () => {
    await writeArtifact(Buffer.from('artifact'));
    const answers = await Promise.all(
      [
        forgedGetUrl('shared-containers', ARTIFACT),
        forgedGetUrl('shared-containers', `artifacts/${OTHER_U}`),
        tamper(forgedGetUrl('shared-containers', ARTIFACT)),
      ].map(async (url) => observed(await transferGet(new Request(url)))),
    );
    expect(answers[0]).toMatchObject({ status: 404, body: '' });
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);

    // A length that differs from the signed one is 404 here, never 400.
    const mismatched = await put(
      forgedPutUrl('shared-containers', ARTIFACT, 8),
      'abc',
      { 'content-length': '3' },
    );
    expect(mismatched.status).toBe(404);
  });

  it('refuses an artifact key before the store is opened (CAN-8151)', async () => {
    await writeArtifact(Buffer.from('artifact'));
    const store = await getObjectStore('shared-containers');
    await store.put(REVISION, Buffer.from('rev'), {
      contentType: 'application/octet-stream',
    });
    const download = await store.createDownloadTarget(REVISION, {
      expiresAt: new Date(Date.now() + 60_000),
      disposition: 'attachment',
    });
    const forgedGet = forgedGetUrl('shared-containers', ARTIFACT);
    const forgedPut = forgedPutUrl('shared-containers', ARTIFACT, 1);

    // Every store operation fails with a relative directory.
    process.env.CANOPY_STORAGE_LOCAL_DIR = 'relative/dir';
    expect(await settledStatus(transferGet(new Request(forgedGet)))).toBe(404);
    expect(
      await settledStatus(put(forgedPut, 'x', { 'content-length': '1' })),
    ).toBe(404);
    // Control: a served key does reach the failing store.
    expect(
      await settledStatus(transferGet(new Request(download.url))),
    ).not.toBe(404);
  });

  it('reads back, then reads as missing after an idempotent delete', async () => {
    const { storage, read } = await writeArtifact(Buffer.from('artifact'));
    await expect(read()).resolves.toEqual(Buffer.from('artifact'));
    await storage.deleteSharedArtifactObject(ARTIFACT);
    await expect(read()).rejects.toMatchObject({ reason: 'missing' });
    await expect(
      storage.deleteSharedArtifactObject(ARTIFACT),
    ).resolves.toBeUndefined();
  });

  it('round trips an empty and a multi-chunk plaintext', async () => {
    for (const plaintext of [Buffer.alloc(0), randomBytes(200 * 1024)]) {
      const { storage, read } = await writeArtifact(plaintext);
      await expect(read()).resolves.toEqual(plaintext);
      await storage.deleteSharedArtifactObject(ARTIFACT);
    }
  });

  it('refuses a tampered object as unauthenticated and returns no plaintext', async () => {
    const plaintext = Buffer.from('<!doctype html><p>tamper me</p>');
    const { read } = await writeArtifact(plaintext);
    const store = await getObjectStore('shared-containers');
    const tampered = Buffer.from(await store.get(ARTIFACT));
    const last = tampered.byteLength - 1;
    tampered[last] = (tampered[last] ?? 0) ^ 0x01;
    await store.put(ARTIFACT, tampered, {
      contentType: 'application/octet-stream',
    });
    const error = await read().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    // The decrypt stream's authentication failure, which the content route
    // answers as unavailable; never `missing`, and never any plaintext.
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toMatchObject({ reason: 'missing' });
    expect(String(error)).toMatch(/Artifact crypto operation failed/);
  });
});

describe('the relay serves only keys its issuers produce (CAN-8151)', () => {
  const AVATAR = `canopy/avatars/user/u1/${OTHER_U}.png`;
  const TRANSCRIPT = `transcripts/${OTHER_U}.jsonl`;
  const expiresAt = (): Date => new Date(Date.now() + 60_000);

  async function seed(store: ObjectStoreName, key: string): Promise<void> {
    await (
      await getObjectStore(store)
    ).put(key, Buffer.from('seeded'), {
      contentType: 'application/octet-stream',
    });
  }

  async function listKeys(store: ObjectStoreName): Promise<string[]> {
    return (await (await getObjectStore(store)).list('')).map((o) => o.key);
  }

  it('answers 404 with an empty body for every key outside the rule', async () => {
    process.env.CANOPY_STORAGE_TRANSCRIPTS_ENABLED = 'true';
    const seeded: [ObjectStoreName, string][] = [
      ['private', AVATAR],
      ['public', AVATAR],
      ['transcripts', TRANSCRIPT],
      ['shared-containers', REVISION],
      ['shared-containers', STAGED],
    ];
    for (const [store, key] of seeded) await seed(store, key);

    const refusedGets: [ObjectStoreName, string][] = [
      ['private', AVATAR],
      ['public', AVATAR],
      ['transcripts', TRANSCRIPT],
      ['shared-containers', STAGED],
    ];
    const avatar = 'canopy/avatars/user/u1';
    const refusedPuts: [ObjectStoreName, string][] = [
      ['private', 'k/a.png'],
      ['private', `${avatar}/not-a-uuid.png`],
      ['private', `${avatar}/${OTHER_U}.svg`],
      ['private', `${avatar}/extra/${OTHER_U}.png`],
      ['private', `${avatar}/${OTHER_U}.png.zip`],
      ['private', `${avatar}/${OTHER_U.toUpperCase()}.png`],
      ['private', `${avatar}/${OTHER_U}`],
      ['private', `${avatar}/${OTHER_U}.`],
      // Image extensions no issuer emits.
      ['private', `${avatar}/${OTHER_U}.webp`],
      ['private', `${avatar}/${OTHER_U}.jpeg`],
      ['private', `${avatar}/${OTHER_U}.PNG`],
      ['private', `canopy/feedback/u1/${OTHER_U}.zip`],
      ['private', `canopy/feedback/u1/r1/${OTHER_U}.png`],
      ['public', AVATAR],
      ['transcripts', TRANSCRIPT],
      ['shared-containers', REVISION],
      ['shared-containers', `${STAGED}/extra`],
      ['shared-containers', `other/${U}/${U}/${U}/${U}`],
      ['shared-containers', `artifacts/${U}/extra`],
    ];

    const answers: unknown[] = [];
    for (const [store, key] of refusedGets) {
      const response = await transferGet(new Request(forgedGetUrl(store, key)));
      answers.push({
        op: 'get',
        store,
        key,
        status: response.status,
        body: await response.text(),
      });
    }
    for (const [store, key] of refusedPuts) {
      const body = Buffer.from('new');
      const response = await put(
        forgedPutUrl(store, key, body.byteLength),
        body,
        {
          'content-length': String(body.byteLength),
        },
      );
      answers.push({
        op: 'put',
        store,
        key,
        status: response.status,
        body: await response.text(),
      });
    }
    expect(answers).toEqual([
      ...refusedGets.map(([store, key]) => ({
        op: 'get',
        store,
        key,
        status: 404,
        body: '',
      })),
      ...refusedPuts.map(([store, key]) => ({
        op: 'put',
        store,
        key,
        status: 404,
        body: '',
      })),
    ]);

    for (const store of [
      'private',
      'public',
      'transcripts',
      'shared-containers',
    ] as const) {
      expect((await listKeys(store)).sort()).toEqual(
        seeded
          .filter(([name]) => name === store)
          .map(([, key]) => key)
          .sort(),
      );
    }
    const revision = await getObjectStore('shared-containers');
    expect((await revision.get(REVISION)).toString()).toBe('seeded');
  });

  it('refuses to sign the same keys, naming no key', () => {
    const attempts: [string, () => unknown][] = [
      [
        ARTIFACT_KEY,
        () =>
          createRelayUploadTarget('shared-containers', ARTIFACT_KEY, {
            contentLength: 1,
            expiresAt: expiresAt(),
          }),
      ],
      [
        ARTIFACT_KEY,
        () =>
          createRelayDownloadTarget('shared-containers', ARTIFACT_KEY, {
            expiresAt: expiresAt(),
            disposition: 'attachment',
          }),
      ],
      [
        AVATAR,
        () =>
          createRelayDownloadTarget('private', AVATAR, {
            expiresAt: expiresAt(),
            disposition: 'attachment',
          }),
      ],
      [
        AVATAR,
        () =>
          createRelayUploadTarget('public', AVATAR, {
            contentLength: 1,
            expiresAt: expiresAt(),
          }),
      ],
    ];
    for (const [key, attempt] of attempts) {
      let error: unknown;
      try {
        attempt();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ObjectStoreError);
      expect(error).toMatchObject({ code: 400 });
      const message = error instanceof Error ? error.message : key;
      expect(message).not.toContain(key);
      expect(message).not.toContain(OTHER_U);
      expect(message).not.toContain(U);
    }
  });

  it('keeps the invalid-key mint error', async () => {
    const store = await getObjectStore('shared-containers');
    const error = await (async () =>
      store.createUploadTarget('staged//x', {
        contentLength: 1,
        expiresAt: expiresAt(),
      }))().then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ObjectStoreError);
    expect(error).toMatchObject({ code: 400, message: 'Invalid object key.' });
  });

  it('serves every upload issuer, for production-shaped and short ids', async () => {
    const uploads = await import('@/lib/uploads/gcs-storage');
    const USER = '3f2a1b4c-5d6e-4f70-8a91-b2c3d4e5f607';
    const ORG = '7a8b9c0d-1e2f-4a3b-9c4d-5e6f7a8b9c0d';
    const REPORT = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f';
    const size = PNG.byteLength;
    const images = [
      {
        type: 'image/png',
        signed: await uploads.createSignedOrgLogoUploadUrl({
          orgExternalId: 'o1',
          mimeType: 'image/png',
          size,
        }),
      },
      {
        type: 'image/jpeg',
        signed: await uploads.createSignedOrgLogoUploadUrl({
          orgExternalId: ORG,
          mimeType: 'image/jpeg',
          size,
        }),
      },
      {
        type: 'image/gif',
        signed: await uploads.createSignedOrgMemberAvatarUploadUrl({
          orgExternalId: 'o1',
          userExternalId: 'u1',
          mimeType: 'image/gif',
          size,
        }),
      },
      {
        type: 'image/png',
        signed: await uploads.createSignedOrgMemberAvatarUploadUrl({
          orgExternalId: ORG,
          userExternalId: USER,
          mimeType: 'image/png',
          size,
        }),
      },
      {
        type: 'image/jpeg',
        signed: await uploads.createSignedUploadUrl({
          userExternalId: USER,
          mimeType: 'image/jpeg',
          size,
        }),
      },
    ];
    const zip = Buffer.from('PK-diagnostics');
    const archives = [
      await uploads.createSignedFeedbackUploadUrl({
        ownerExternalId: 'u1',
        reportId: 'r1',
        size: zip.byteLength,
      }),
      await uploads.createSignedFeedbackUploadUrl({
        ownerExternalId: USER,
        reportId: REPORT,
        size: zip.byteLength,
      }),
    ];
    const store = await getObjectStore('private');
    for (const { type, signed } of images) {
      const response = await put(signed.uploadUrl, PNG, {
        'content-length': String(size),
        'content-type': type,
      });
      expect({ filePath: signed.filePath, status: response.status }).toEqual({
        filePath: signed.filePath,
        status: 200,
      });
      expect(await store.get(signed.filePath)).toEqual(PNG);
    }
    for (const signed of archives) {
      const response = await put(signed.uploadUrl, zip, {
        'content-length': String(zip.byteLength),
        'content-type': 'application/zip',
      });
      expect({ filePath: signed.filePath, status: response.status }).toEqual({
        filePath: signed.filePath,
        status: 200,
      });
      expect(await store.get(signed.filePath)).toEqual(zip);
    }
  });

  it('serves a staged upload and a revision download under a personal anchor', async () => {
    const storage =
      await import('@/lib/shared-containers/storage/shared-container-storage');
    const personal = `personal:${OTHER_U}`;
    const staged = `staged/${personal}/${U}/${U}/${U}`;
    const revision = `revisions/${personal}/${U}/${U}/${U}`;
    const [upload] = await storage.createSharedContainerUploadTargets([
      {
        artifactId: 'a1',
        objectKey: staged,
        objectSizeBytes: BigInt(3),
        contentHash: 'sha256:plain',
      },
    ]);
    expect(
      (await put(upload.target.url, 'abc', upload.target.headers)).status,
    ).toBe(200);
    await seed('shared-containers', revision);
    const [download] = await storage.createSharedContainerDownloadTargets([
      { artifactId: 'a1', objectKey: revision },
    ]);
    const response = await transferGet(new Request(download.target.url));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('seeded');
  });

  it('answers 404 to malformed claims without reaching the rule table', async () => {
    const claimSets: Record<string, unknown>[] = [
      {
        op: 'put',
        store: 'nope',
        key: STAGED,
        length: '3',
        headers: {},
        metadata: {},
      },
      {
        op: 'get',
        store: '__proto__',
        key: REVISION,
        disposition: 'attachment',
      },
      { op: 'constructor', store: 'shared-containers', key: STAGED },
      {
        op: 'put',
        store: 'shared-containers',
        length: '3',
        headers: {},
        metadata: {},
      },
    ];
    for (const claims of claimSets) {
      const url = forgedTransferUrl(claims);
      expect(await settledStatus(transferGet(new Request(url)))).toBe(404);
      expect(
        await settledStatus(put(url, 'abc', { 'content-length': '3' })),
      ).toBe(404);
    }
  });
});

describe('moderation', () => {
  it('defaults to vision under hosted and off under selfhost', () => {
    expect(resolveImageModeration({ CANOPY_WEB_PROFILE: 'selfhost' })).toBe(
      'off',
    );
    expect(resolveImageModeration({})).toBe('vision');
    expect(
      resolveImageModeration({
        CANOPY_WEB_PROFILE: 'selfhost',
        CANOPY_IMAGE_MODERATION: 'vision',
      }),
    ).toBe('vision');
  });

  it('sends bytes to Vision off GCS and fails closed on a Vision error', async () => {
    process.env.CANOPY_IMAGE_MODERATION = 'vision';
    process.env.LOCAL_GS_UPLOAD_KEY = JSON.stringify({
      private_key: 'k',
      client_email: 'svc@example.iam.gserviceaccount.com',
    });
    const { moderateAndPublish } = await import('@/lib/uploads/gcs-storage');
    mockSafeSearch.mockResolvedValueOnce([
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
    const safe = await uploadAvatar(PNG);
    await expect(moderateAndPublish(safe)).resolves.toMatchObject({
      isSafe: true,
    });
    expect(mockSafeSearch).toHaveBeenCalledWith({ image: { content: PNG } });

    mockSafeSearch.mockRejectedValueOnce(new Error('vision down'));
    const failing = await uploadAvatar(PNG);
    await expect(moderateAndPublish(failing)).rejects.toThrow('vision down');
    expect(
      (await (await getObjectStore('public')).list('')).map((o) => o.key),
    ).toEqual([safe]);
  });
});

describe('the gcs backend', () => {
  it('answers 404 on both routes', async () => {
    const upload = createRelayUploadTarget('shared-containers', STAGED, {
      contentLength: 3,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(
      (await put(upload.url, 'abc', { 'content-length': '3' })).status,
    ).toBe(200);
    const store = await getObjectStore('public');
    await store.put('canopy/avatars/user/u1/a.png', PNG, {
      contentType: 'image/png',
    });
    process.env.CANOPY_STORAGE_BACKEND = 'gcs';
    expect(
      (await put(upload.url, 'abc', { 'content-length': '3' })).status,
    ).toBe(404);
    expect(
      (await getPublic(['canopy', 'avatars', 'user', 'u1', 'a.png'])).status,
    ).toBe(404);
  });
});

describe('transcript store availability', () => {
  it('is off on local without the flag, on with it, and unchanged on GCS', () => {
    const local = { CANOPY_WEB_PROFILE: 'selfhost' };
    expect(isObjectStoreAvailable('transcripts', local)).toBe(false);
    expect(
      isObjectStoreAvailable('transcripts', {
        ...local,
        CANOPY_STORAGE_TRANSCRIPTS_ENABLED: 'true',
      }),
    ).toBe(true);
    expect(isObjectStoreAvailable('shared-containers', local)).toBe(true);
    for (const flag of ['true', 'false', undefined]) {
      const gcs = { CANOPY_STORAGE_TRANSCRIPTS_ENABLED: flag };
      expect(isObjectStoreAvailable('transcripts', gcs)).toBe(false);
      expect(
        isObjectStoreAvailable('transcripts', {
          ...gcs,
          GCS_TRANSCRIPT_ARCHIVE_BUCKET: 'bucket',
        }),
      ).toBe(true);
    }
  });
});
