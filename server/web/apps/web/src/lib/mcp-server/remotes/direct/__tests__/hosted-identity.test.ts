import { createPublicKey, verify } from 'node:crypto';
import type { HostedRemoteControllerDevice } from '../../../../../../generated/client';
import { hostedDelegationSigningBytes } from '@canopy/protocol/remote-control';
import {
  getOrCreateHostedControllerIdentity,
  createHostedDelegation,
} from '../hosted-device';
import {
  admitHostedPairingCore,
  HOSTED_PAIRING_RELEASE_WAIT_MS,
} from '../hosted-pairing';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import type { HostedPairingLink } from '../hosted-linkage';
import type { HostedSessionLease } from '../session-leases';

jest.mock('@/lib/device-relay/hosted-token', () => ({}));
jest.mock('../hosted-linkage', () => ({}));

const rows = new Map<number, HostedRemoteControllerDevice>();
let creates = 0;
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({
        $queryRaw: async () => [{ id: 1 }],
        hostedRemoteControllerDevice: {
          findUnique: async ({ where }: { where: { userId: number } }) =>
            rows.get(where.userId) ?? null,
          create: async ({
            data,
          }: {
            data: Omit<
              HostedRemoteControllerDevice,
              'id' | 'externalId' | 'createdAt' | 'updatedAt'
            >;
          }) => {
            creates += 1;
            const row = {
              ...data,
              id: creates,
              externalId: 'root',
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            rows.set(data.userId, row);
            return row;
          },
        },
      }),
  },
}));

const priorKey = process.env.SECRET_ENCRYPTION_KEY_V1;
beforeEach(() => {
  rows.clear();
  creates = 0;
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
});
afterAll(() => {
  if (priorKey === undefined) delete process.env.SECRET_ENCRYPTION_KEY_V1;
  else process.env.SECRET_ENCRYPTION_KEY_V1 = priorKey;
});

it('persists one sealed root and reloads exactly the pinned identity', async () => {
  const first = await getOrCreateHostedControllerIdentity(1);
  const row = rows.get(1);
  expect(row?.sealedPrivateKey).not.toContain(
    first.privateKey
      .export({ type: 'pkcs8', format: 'der' })
      .toString('base64'),
  );
  const second = await getOrCreateHostedControllerIdentity(1);
  expect(second.deviceId).toBe(first.deviceId);
  expect(second.publicKey).toBe(first.publicKey);
  expect(creates).toBe(1);
});

it('never replaces a pinned root on decryption or key-version failure', async () => {
  await getOrCreateHostedControllerIdentity(1);
  const row = rows.get(1);
  if (!row) throw new Error('Missing root');
  rows.set(1, { ...row, keyVersion: 'v999' });
  await expect(getOrCreateHostedControllerIdentity(1)).rejects.toThrow();
  expect(creates).toBe(1);
  rows.set(1, { ...row, sealedPrivateKey: 'invalid' });
  await expect(getOrCreateHostedControllerIdentity(1)).rejects.toThrow();
  expect(creates).toBe(1);
});

it('binds the sealed key to both account and device ID', async () => {
  await getOrCreateHostedControllerIdentity(1);
  const row = rows.get(1);
  if (!row) throw new Error('Missing root');
  rows.set(2, { ...row, userId: 2 });
  await expect(getOrCreateHostedControllerIdentity(2)).rejects.toThrow();
  rows.set(1, { ...row, deviceId: Buffer.alloc(16).toString('base64url') });
  await expect(getOrCreateHostedControllerIdentity(1)).rejects.toThrow();
  expect(creates).toBe(1);
});

it('signs only canonical, bounded ephemeral delegations with the stored root', async () => {
  const root = await getOrCreateHostedControllerIdentity(1);
  const sessionPublicKey = Buffer.alloc(32, 8).toString('base64url');
  const now = Date.now();
  const delegation = await createHostedDelegation(
    1,
    sessionPublicKey,
    now + 60_000,
    now,
  );
  expect(delegation.rootPublicKey).toBe(root.publicKey);
  expect(
    verify(
      null,
      hostedDelegationSigningBytes(sessionPublicKey, delegation.expiresAt),
      createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: root.publicKey },
        format: 'jwk',
      }),
      Buffer.from(delegation.signature, 'base64url'),
    ),
  ).toBe(true);
  for (const expiry of [now, now - 1, now + 600_001, now + 0.5]) {
    await expect(
      createHostedDelegation(1, sessionPublicKey, expiry, now),
    ).rejects.toThrow();
  }
  await expect(
    createHostedDelegation(1, sessionPublicKey + '=', now + 1, now),
  ).rejects.toThrow();
});

it('answers a pairing promptly when the lease store stalls on release', async () => {
  jest.useFakeTimers();
  try {
    const lease: HostedSessionLease = {
      userId: 1,
      externalId: 'lease',
      expiresAt: new Date(0),
    };
    const released: HostedSessionLease[] = [];
    const link: HostedPairingLink = {
      remoteId: 'remote',
      stableDeviceIdentity: 'stable',
      relayDeviceId: 'd'.repeat(22),
      hostedPairedAt: new Date(0),
      removalPending: false,
      deviceName: 'Desk',
      hostPublicKey: 'key',
    };
    const admitted = await admitHostedPairingCore(
      { id: 1 } as HostedAdmissionUser,
      'd'.repeat(22),
      {
        admission: async () => null,
        getRoot: async () =>
          ({ deviceId: 'r'.repeat(22) }) as Awaited<
            ReturnType<typeof getOrCreateHostedControllerIdentity>
          >,
        link: async () => link,
        pairer: {
          pair: async () => ({
            ok: true,
            stableDeviceIdentity: 'stable',
            hostPublicKey: 'key',
            hostName: 'Desk',
          }),
        },
        leases: {
          acquire: async () => ({ ok: true, lease }),
          renew: async () => true,
          // A stalled store: release never settles.
          release: (held) => {
            released.push(held);
            return new Promise<never>(() => undefined);
          },
        },
      },
    );
    if (!admitted.ok) throw new Error('Pairing was refused');
    let result: unknown;
    void admitted.pairing
      .run({ signal: new AbortController().signal, onCode: () => undefined })
      .then((value) => {
        result = value;
      });
    await jest.advanceTimersByTimeAsync(HOSTED_PAIRING_RELEASE_WAIT_MS - 1);
    expect(released).toEqual([lease]);
    expect(result).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ ok: true, link });
    expect(HOSTED_PAIRING_RELEASE_WAIT_MS).toBeLessThanOrEqual(5_000);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});
