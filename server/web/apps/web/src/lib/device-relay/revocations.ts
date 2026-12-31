import 'server-only';
import {
  DEVICE_RELAY_REVOCATIONS_PAGE_SIZE,
  type DeviceRelayRevocationsResponse,
  type DeviceRelayRevokeRequest,
} from '@canopy/protocol/device-relay';
import { Prisma } from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { prisma, type RootPrismaClient } from '@/lib/prisma';
import {
  isLockNotAvailable,
  isTransactionTimeout,
} from '@/lib/prisma-serializable';

export const DEVICE_RELAY_REVOCATION_RETENTION_MS = 24 * 60 * 60_000;
export const MAX_DEVICE_RELAY_REVOKED_DEVICES_PER_ACCOUNT = 64;
export const MAX_DEVICE_RELAY_REVOKED_DEVICES_WITH_SIGN_OUTS = 128;
export const MAX_DEVICE_RELAY_REVOCATION_KEYS_PER_ACCOUNT = 256;

export type DeviceRelayDbClient = RootPrismaClient | Prisma.TransactionClient;
type Client = DeviceRelayDbClient;

const log = loggerFor('device-relay');

export const MAX_WAITING_DEVICE_RELAY_REVOCATIONS_PER_ACCOUNT = 4;

type AccountQueues = Map<number, { tail: Promise<void>; size: number }>;

const revokeQueues: AccountQueues = new Map();
const mintQueues: AccountQueues = new Map();

async function oneAtATimePerAccount<T>(
  accountQueues: AccountQueues,
  userId: number,
  run: () => Promise<T>,
): Promise<T | 'busy'> {
  const queue = accountQueues.get(userId) ?? {
    tail: Promise.resolve(),
    size: 0,
  };
  if (queue.size > MAX_WAITING_DEVICE_RELAY_REVOCATIONS_PER_ACCOUNT)
    return 'busy';
  queue.size += 1;
  accountQueues.set(userId, queue);
  const turn = queue.tail;
  let done = (): void => undefined;
  const mine = new Promise<void>((resolve) => {
    done = resolve;
  });
  queue.tail = turn.then(() => mine);
  try {
    await turn;
    return await run();
  } finally {
    done();
    queue.size -= 1;
    if (queue.size === 0) accountQueues.delete(userId);
  }
}

const busyKeyDeletes = new Map<number, Promise<boolean>>();

const busySignOuts = new Map<number, Promise<void>>();

function afterBusySignOuts<T>(
  userId: number,
  run: () => Promise<T>,
): Promise<T> {
  const result = (busySignOuts.get(userId) ?? Promise.resolve()).then(run);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  busySignOuts.set(userId, tail);
  void tail.then(() => {
    if (busySignOuts.get(userId) === tail) busySignOuts.delete(userId);
  });
  return result;
}

let cleanupRunning = false;

async function deleteExpiredRevocations(): Promise<void> {
  if (cleanupRunning) return;
  cleanupRunning = true;
  try {
    const cutoff = new Date(
      (await readDatabaseTimeMs()) - DEVICE_RELAY_REVOCATION_RETENTION_MS,
    );
    await prisma.deviceRelayRevocation.deleteMany({
      where: { revokedAt: { lt: cutoff } },
    });
    await prisma.deviceRelayRevocationRequest.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
  } catch (error) {
    log.warn('device_relay.revocation_cleanup_failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  } finally {
    cleanupRunning = false;
  }
}

export async function readDatabaseTimeMs(
  client: Client = prisma,
): Promise<number> {
  const [row] = await client.$queryRaw<
    { ms: bigint }[]
  >`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS ms`;
  if (row === undefined) throw new Error('The database returned no time.');
  return Number(row.ms);
}

export type RevokeDeviceRelayAccessResult = 'recorded' | 'too_many' | 'busy';

export async function revokeDeviceRelayAccess(
  userId: number,
  apiKeyId: number,
  request: DeviceRelayRevokeRequest,
): Promise<RevokeDeviceRelayAccessResult> {
  const result = await oneAtATimePerAccount(revokeQueues, userId, async () => {
    try {
      return await revokeUnderAccountLock(userId, apiKeyId, request);
    } catch (error) {
      if (isLockNotAvailable(error)) return 'busy';
      throw error;
    }
  });
  if (result === 'busy') log.warn('device_relay.revocation_busy');
  if (result === 'recorded') void deleteExpiredRevocations();
  return result === 'duplicate' || result === 'gone' ? 'recorded' : result;
}

async function lockAccount(
  tx: Prisma.TransactionClient,
  userId: number,
): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`device-relay-revocations:${userId}`}, 0))`;
}

async function moveDeviceCutoff(
  tx: Prisma.TransactionClient,
  userId: number,
  deviceId: string,
  now: number,
  cap: number,
): Promise<'recorded' | 'too_many'> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`device-relay-cutoffs:${userId}`}, 0))`;
  await tx.deviceRelayRevocation.deleteMany({
    where: {
      userId,
      revokedAt: { lt: new Date(now - DEVICE_RELAY_REVOCATION_RETENTION_MS) },
    },
  });
  const listed = await tx.deviceRelayRevocation.findUnique({
    where: { userId_deviceId: { userId, deviceId } },
    select: { id: true },
  });
  if (
    listed === null &&
    (await tx.deviceRelayRevocation.count({ where: { userId } })) >= cap
  )
    return 'too_many';
  const revokedAt = new Date(now);
  await tx.deviceRelayRevocation.updateMany({
    where: { userId, deviceId, revokedAt: { lt: revokedAt } },
    data: { revokedAt },
  });
  await tx.deviceRelayRevocation.upsert({
    where: { userId_deviceId: { userId, deviceId } },
    create: { userId, deviceId, revokedAt },
    update: {},
    select: { id: true },
  });
  return 'recorded';
}

async function recordSignOutCutoff(
  tx: Prisma.TransactionClient,
  userId: number,
  deviceId: string,
): Promise<boolean> {
  const moved = await moveDeviceCutoff(
    tx,
    userId,
    deviceId,
    await readDatabaseTimeMs(tx),
    MAX_DEVICE_RELAY_REVOKED_DEVICES_WITH_SIGN_OUTS,
  );
  if (moved === 'too_many') log.warn('device_relay.sign_out_cutoff_over_cap');
  return moved === 'recorded';
}

export async function revokeDesktopKeyAndRelayDevice(
  userId: number,
  apiKeyId: number,
  relayDeviceId: string,
  deleteKey: (client: Client) => Promise<{ count: number }>,
): Promise<RevokeDeviceRelayAccessResult> {
  const revoke = () =>
    prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);
      if ((await deleteKey(tx)).count === 0) return 'gone' as const;
      await recordSignOutCutoff(tx, userId, relayDeviceId);
      return 'recorded' as const;
    });
  const revokeOnce = async () => {
    try {
      return await revoke();
    } catch (error) {
      if (isLockNotAvailable(error) || isTransactionTimeout(error))
        return 'busy' as const;
      throw error;
    }
  };
  const result = await oneAtATimePerAccount(revokeQueues, userId, async () => {
    const outcome = await revokeOnce();
    return outcome === 'busy' ? revokeOnce() : outcome;
  });
  let recorded = result === 'recorded';
  if (result === 'busy') {
    log.warn('device_relay.revocation_busy');
    let pending = busyKeyDeletes.get(apiKeyId);
    if (pending === undefined) {
      pending = afterBusySignOuts(userId, async (): Promise<boolean> => {
        if ((await deleteKey(prisma)).count === 0) return false;
        try {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
            return recordSignOutCutoff(tx, userId, relayDeviceId);
          });
        } catch (error) {
          log.warn('device_relay.revocation_cutoff_failed', {
            errorName: error instanceof Error ? error.name : typeof error,
          });
          return false;
        }
      }).finally(() => busyKeyDeletes.delete(apiKeyId));
      busyKeyDeletes.set(apiKeyId, pending);
    }
    recorded = await pending;
  }
  if (recorded) void deleteExpiredRevocations();
  return result === 'gone' ? 'recorded' : result;
}

export async function readDesktopMintTimeMs(
  userId: number,
  apiKeyId: number,
): Promise<number | null | 'busy'> {
  let result: number | null | 'busy';
  try {
    result = await oneAtATimePerAccount(mintQueues, userId, () =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`device-relay-revocations:${userId}`}, 0))`;
        const now = await readDatabaseTimeMs(tx);
        const key = await tx.userApiKey.findUnique({
          where: { id: apiKeyId },
          select: { id: true },
        });
        return key === null ? null : now;
      }),
    );
  } catch (error) {
    if (!isLockNotAvailable(error)) throw error;
    result = 'busy';
  }
  if (result === 'busy') log.warn('device_relay.mint_busy');
  return result;
}

function revokeUnderAccountLock(
  userId: number,
  apiKeyId: number,
  request: DeviceRelayRevokeRequest,
): Promise<'recorded' | 'duplicate' | 'too_many' | 'gone'> {
  return prisma.$transaction(async (tx) => {
    await lockAccount(tx, userId);
    const key = await tx.userApiKey.findUnique({
      where: { id: apiKeyId },
      select: { id: true },
    });
    if (key === null) return 'gone';
    const now = await readDatabaseTimeMs(tx);
    const cutoff = new Date(now - DEVICE_RELAY_REVOCATION_RETENTION_MS);
    await tx.deviceRelayRevocationRequest.deleteMany({
      where: { userId, createdAt: { lt: cutoff } },
    });
    const seen = await tx.deviceRelayRevocationRequest.findUnique({
      where: {
        userId_idempotencyKey: {
          userId,
          idempotencyKey: request.idempotencyKey,
        },
      },
      select: { id: true },
    });
    if (seen !== null) return 'duplicate';
    if (
      (await moveDeviceCutoff(
        tx,
        userId,
        request.deviceId,
        now,
        MAX_DEVICE_RELAY_REVOKED_DEVICES_PER_ACCOUNT,
      )) === 'too_many'
    )
      return 'too_many';
    if (
      (await tx.deviceRelayRevocationRequest.count({ where: { userId } })) <
      MAX_DEVICE_RELAY_REVOCATION_KEYS_PER_ACCOUNT
    ) {
      await tx.deviceRelayRevocationRequest.create({
        data: {
          userId,
          idempotencyKey: request.idempotencyKey,
          createdAt: new Date(now),
        },
        select: { id: true },
      });
    }
    return 'recorded';
  });
}

export async function pullDeviceRelayRevocations(
  after: number,
): Promise<DeviceRelayRevocationsResponse> {
  const now = await readDatabaseTimeMs();
  const cutoff = new Date(now - DEVICE_RELAY_REVOCATION_RETENTION_MS);
  const rows = await prisma.deviceRelayRevocation.findMany({
    where: { id: { gt: after }, revokedAt: { gte: cutoff } },
    orderBy: { id: 'asc' },
    take: DEVICE_RELAY_REVOCATIONS_PAGE_SIZE,
    select: {
      id: true,
      deviceId: true,
      revokedAt: true,
      user: { select: { externalId: true } },
    },
  });
  const last = rows.at(-1);
  if (after === 0) void deleteExpiredRevocations();
  return {
    revocations: rows.map((row) => ({
      userId: row.user.externalId,
      deviceId: row.deviceId,
      revokedAt: row.revokedAt.getTime(),
    })),
    nextAfter:
      rows.length === DEVICE_RELAY_REVOCATIONS_PAGE_SIZE && last
        ? last.id
        : null,
  };
}
