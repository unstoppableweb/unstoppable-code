import {
  serializeCanonicalCapabilityBundle,
  type CapabilityBundleV1,
} from '@canopy/protocol/capability-bundle';
import {
  canonicalBundleDigest,
  openCapabilityBundle,
  CapabilityBundleStorageError,
} from '../sealed-capability-bundle';

type BundleRow = {
  digest: string;
  payload: unknown;
  version: number;
  createdByUserId: number;
};
type Snapshot = {
  id: number;
  digest: string;
  ownerUserId: number;
  chatExternalId: string;
  payloadEncrypted: string;
  keyVersion: string;
  storageVersion: number;
};
const rows = new Map<string, BundleRow>();
const snapshots = new Map<string, Snapshot>();
const identity = {
  ownerUserId: 1,
  chatExternalId: '11111111-1111-4111-8111-111111111111',
};
const snapshotKey = (key: typeof identity & { digest: string }): string =>
  JSON.stringify([key.digest, key.ownerUserId, key.chatExternalId]);
const db = {
  $transaction: jest.fn(),
  $queryRaw: jest.fn(),
  capabilityBlob: { findMany: jest.fn() },
  cloudChat: { findUnique: jest.fn() },
  capabilityBundle: {
    createMany: jest.fn(),
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
  },
  sealedCapabilityBundle: {
    createMany: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
  },
};
jest.mock('@/lib/prisma', () => ({
  get prisma() {
    return db;
  },
}));
import { rewrapSealedCapabilityBundles } from '../capability-bundle-maintenance';
import {
  getOrCreateCapabilityBundle,
  getCapabilityBundleByDigest,
  getCapabilityBundleDetailsByDigests,
} from '../capability-bundle-service';

const file = {
  path: 'user/topics/private-sentinel.md',
  sha256: 'a'.repeat(64),
  size: 12,
};
const bundle: CapabilityBundleV1 = {
  version: 1,
  skills: [],
  mcpServers: [],
  instructions: [],
  warnings: [],
  provenance: {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
    resolved: [],
  },
  fileTrees: [{ root: '.canopy/memory', entries: [file] }],
  memory: {
    schemaVersion: 1,
    renderedAt: '2026-11-14T00:00:00.000Z',
    renderedBlock: '<local_memory>\nprivate recall sentinel\n</local_memory>',
    scopes: [
      {
        scopeId: '33333333-3333-4333-8333-333333333333',
        kind: 'user',
        projectId: null,
        revision: 1,
        cursor: 'cursor',
      },
    ],
    files: [file],
  },
};
const canonical = serializeCanonicalCapabilityBundle(bundle);
const digest = canonicalBundleDigest(canonical);
const originalEnv = { ...process.env };

beforeEach(() => {
  rows.clear();
  snapshots.clear();
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 1).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '1';
  db.$transaction.mockImplementation((fn: (tx: typeof db) => unknown) =>
    fn(db),
  );
  db.$queryRaw.mockImplementation(
    async (sql: { strings: readonly string[] }) =>
      sql.strings.join('').includes('FROM memory_sync_scopes')
        ? [{ externalId: '33333333-3333-4333-8333-333333333333' }]
        : [],
  );
  db.capabilityBlob.findMany.mockResolvedValue([]);
  db.cloudChat.findUnique.mockResolvedValue({
    workspace: { account: { userId: identity.ownerUserId } },
  });
  db.capabilityBundle.createMany.mockImplementation(
    async ({ data: create }: { data: BundleRow }) => {
      if (!rows.has(create.digest)) rows.set(create.digest, create);
      return rows.get(create.digest);
    },
  );
  db.capabilityBundle.findUnique.mockImplementation(
    async ({ where }: { where: { digest: string } }) =>
      rows.get(where.digest) ?? null,
  );
  db.capabilityBundle.findUniqueOrThrow.mockImplementation(
    async ({ where }: { where: { digest: string } }) => {
      const row = rows.get(where.digest);
      if (row === undefined) throw new Error('No row');
      return row;
    },
  );
  db.sealedCapabilityBundle.findUniqueOrThrow.mockImplementation(
    async ({
      where,
    }: {
      where: {
        digest_ownerUserId_chatExternalId: typeof identity & { digest: string };
      };
    }) => {
      const row = snapshots.get(
        snapshotKey(where.digest_ownerUserId_chatExternalId),
      );
      if (row === undefined) throw new Error('No snapshot');
      return row;
    },
  );
  db.sealedCapabilityBundle.createMany.mockImplementation(
    async ({
      data: create,
    }: {
      data: Omit<Snapshot, 'storageVersion' | 'id'>;
    }) => {
      const key = snapshotKey(create);
      if (!snapshots.has(key))
        snapshots.set(key, {
          ...create,
          storageVersion: 1,
          id: snapshots.size + 1,
        });
      return snapshots.get(key);
    },
  );
  db.sealedCapabilityBundle.findMany.mockImplementation(
    async ({ where }: { where: { id: { gt: number } } }) =>
      [...snapshots.values()].filter((row) => row.id > where.id.gt),
  );
  db.sealedCapabilityBundle.updateMany.mockImplementation(
    async ({
      where,
      data,
    }: {
      where: { id: number; payloadEncrypted: string; keyVersion: string };
      data: { payloadEncrypted: string; keyVersion: string };
    }) => {
      const row = [...snapshots.values()].find(
        (row) =>
          row.id === where.id &&
          row.payloadEncrypted === where.payloadEncrypted &&
          row.keyVersion === where.keyVersion,
      );
      if (row === undefined) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  );
  db.sealedCapabilityBundle.findUnique.mockImplementation(
    async ({
      where,
    }: {
      where: {
        digest_ownerUserId_chatExternalId: typeof identity & { digest: string };
      };
    }) =>
      snapshots.get(snapshotKey(where.digest_ownerUserId_chatExternalId)) ??
      null,
  );
});
afterEach(() => {
  process.env = { ...originalEnv };
});

async function persist(
  value: CapabilityBundleV1 = bundle,
  chatExternalId: string = identity.chatExternalId,
): Promise<string> {
  const valueDigest = canonicalBundleDigest(
    serializeCanonicalCapabilityBundle(value),
  );
  await getOrCreateCapabilityBundle({
    bundle: value,
    digest: valueDigest,
    userId: identity.ownerUserId,
    chatExternalId,
  });
  return valueDigest;
}
async function loaded(
  valueDigest: string = digest,
  who = identity,
): Promise<CapabilityBundleV1> {
  const result = await getCapabilityBundleByDigest(valueDigest, undefined, who);
  if (result === null) throw new Error('Snapshot disappeared');
  return result.bundle;
}

test('private replay persistence contains no recall, paths or memory file hashes', async () => {
  await persist();
  expect(rows.size).toBe(1);
  expect(snapshots.size).toBe(1);
  const dump = JSON.stringify([[...rows.values()], [...snapshots.values()]]);
  for (const secret of ['private recall sentinel', file.path, file.sha256])
    expect(dump).not.toContain(secret);
  expect(rows.get(digest)?.payload).toEqual({
    storageFormat: 'sealed-v1',
    blobReferences: [],
  });
  expect(serializeCanonicalCapabilityBundle(await loaded())).toBe(canonical);
  expect(await getCapabilityBundleDetailsByDigests([digest])).toEqual(
    new Map(),
  );
});

test('claim re-entry and concurrent capability edits preserve the first canonical snapshot', async () => {
  await persist();
  const firstEnvelope = [...snapshots.values()][0]?.payloadEncrypted;
  const edited: CapabilityBundleV1 = {
    ...bundle,
    instructions: ['new capability edit'],
  };
  const [, editedDigest] = await Promise.all([persist(), persist(edited)]);
  expect(snapshots.size).toBe(2);
  expect([...snapshots.values()][0]?.payloadEncrypted).toBe(firstEnvelope);
  // The ambiguous request's receipt still names its original digest.
  expect(serializeCanonicalCapabilityBundle(await loaded(digest))).toBe(
    canonical,
  );
  expect(serializeCanonicalCapabilityBundle(await loaded(digest))).toBe(
    canonical,
  );
  expect(
    canonicalBundleDigest(
      serializeCanonicalCapabilityBundle(await loaded(editedDigest)),
    ),
  ).toBe(editedDigest);
});

test('one content digest can have independently sealed chat identities', async () => {
  await persist();
  const other = {
    ...identity,
    chatExternalId: '22222222-2222-4222-8222-222222222222',
  };
  await persist(bundle, other.chatExternalId);
  expect(rows.size).toBe(1);
  expect(snapshots.size).toBe(2);
  expect(serializeCanonicalCapabilityBundle(await loaded(digest, other))).toBe(
    canonical,
  );
  expect(
    new Set([...snapshots.values()].map((row) => row.payloadEncrypted)).size,
  ).toBe(2);
});

test('tampering, owner/chat substitution, digest substitution and missing keys fail closed', async () => {
  await persist();
  await expect(
    loaded(digest, { ...identity, ownerUserId: 2 }),
  ).rejects.toBeInstanceOf(CapabilityBundleStorageError);
  await expect(
    loaded(digest, { ...identity, chatExternalId: 'other-chat' }),
  ).rejects.toBeInstanceOf(CapabilityBundleStorageError);
  await expect(getCapabilityBundleByDigest(digest)).rejects.toBeInstanceOf(
    CapabilityBundleStorageError,
  );
  const snapshot = [...snapshots.values()][0];
  if (snapshot === undefined) throw new Error('No ciphertext');
  const valid = snapshot.payloadEncrypted;
  // A ciphertext moved into a matching forged row still fails its AAD.
  for (const who of [
    { ...identity, ownerUserId: 2 },
    { ...identity, chatExternalId: 'other-chat' },
  ]) {
    expect(() =>
      openCapabilityBundle(
        { envelope: valid, keyVersion: snapshot.keyVersion },
        digest,
        who,
      ),
    ).toThrow(CapabilityBundleStorageError);
  }
  expect(() =>
    openCapabilityBundle(
      { envelope: valid, keyVersion: snapshot.keyVersion },
      'other-digest',
      identity,
    ),
  ).toThrow(CapabilityBundleStorageError);
  const bytes = Buffer.from(valid, 'base64');
  bytes[bytes.length - 1] ^= 1;
  snapshot.payloadEncrypted = bytes.toString('base64');
  await expect(loaded()).rejects.toBeInstanceOf(CapabilityBundleStorageError);
  snapshot.payloadEncrypted = valid;
  delete process.env.SECRET_ENCRYPTION_KEY_V1;
  await expect(loaded()).rejects.toBeInstanceOf(CapabilityBundleStorageError);
});

test('key activation preserves old replay bytes and never rewrites the first envelope', async () => {
  await persist();
  const first = [...snapshots.values()][0]?.payloadEncrypted;
  process.env.SECRET_ENCRYPTION_KEY_V2 = Buffer.alloc(32, 2).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '2';
  await persist();
  expect([...snapshots.values()][0]?.payloadEncrypted).toBe(first);
  expect(serializeCanonicalCapabilityBundle(await loaded())).toBe(canonical);
});

test('legacy non-memory rows retain their digest; legacy memory and missing identity are refused', async () => {
  const clean: CapabilityBundleV1 = {
    ...bundle,
    memory: undefined,
    fileTrees: undefined,
  };
  const cleanDigest = await persist(clean);
  expect(await loaded(cleanDigest)).toEqual(
    JSON.parse(serializeCanonicalCapabilityBundle(clean)),
  );
  rows.set(digest, {
    digest,
    version: 1,
    createdByUserId: 1,
    payload: JSON.parse(canonical),
  });
  await expect(loaded()).rejects.toBeInstanceOf(CapabilityBundleStorageError);
  await expect(
    getOrCreateCapabilityBundle({ bundle, digest, userId: 1 }),
  ).rejects.toBeInstanceOf(CapabilityBundleStorageError);
  db.cloudChat.findUnique.mockResolvedValue({
    workspace: { account: { userId: 2 } },
  });
  await expect(persist()).rejects.toBeInstanceOf(CapabilityBundleStorageError);
});

test('operator rewrap preserves replay bytes and digest without plaintext writes', async () => {
  await persist();
  const first = [...snapshots.values()][0]?.payloadEncrypted;
  process.env.SECRET_ENCRYPTION_KEY_V2 = Buffer.alloc(32, 2).toString('base64');
  process.env.SECRET_ENCRYPTION_ACTIVE_VERSION = '2';
  expect(
    (await rewrapSealedCapabilityBundles({ afterId: 0, apply: false })).changed,
  ).toBe(0);
  expect([...snapshots.values()][0]?.payloadEncrypted).toBe(first);
  expect(
    (await rewrapSealedCapabilityBundles({ afterId: 0, apply: true })).changed,
  ).toBe(1);
  expect([...snapshots.values()][0]?.payloadEncrypted).not.toBe(first);
  delete process.env.SECRET_ENCRYPTION_KEY_V1;
  expect(serializeCanonicalCapabilityBundle(await loaded())).toBe(canonical);
  expect([...rows.keys()]).toEqual([digest]);
});

test('a purged or foreign scope cannot publish a new private snapshot', async () => {
  db.$queryRaw.mockResolvedValue([]);
  await expect(persist()).rejects.toBeInstanceOf(CapabilityBundleStorageError);
  expect(rows.size).toBe(0);
  expect(snapshots.size).toBe(0);
});
