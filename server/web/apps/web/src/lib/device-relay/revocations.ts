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

/**
 * Revoked device relay tokens (CAN-7468). One row per account and device
 * revokes every token for that device minted at or before `revokedAt`. Mint
 * time and `revokedAt` are both read from the database clock, so the relay's
 * comparison of the two never depends on a web pod's clock.
 */

/** Rows and idempotency keys are kept, and rows listed, this long. */
export const DEVICE_RELAY_REVOCATION_RETENTION_MS = 24 * 60 * 60_000;
/**
 * Devices one account may have revoked within the retention: revocation
 * requests list a new device only below the first, and sign-outs below the
 * second. Any key holder can send a request, so requests alone can't fill
 * the account; each sign-out row past them needs its own OAuth sign-in.
 */
export const MAX_DEVICE_RELAY_REVOKED_DEVICES_PER_ACCOUNT = 64;
export const MAX_DEVICE_RELAY_REVOKED_DEVICES_WITH_SIGN_OUTS = 128;
/**
 * Idempotency keys one account may hold within the retention. Past it a
 * request is still recorded, without its key: revocation wins over
 * deduplication, so a retry then moves `revokedAt` forward.
 */
export const MAX_DEVICE_RELAY_REVOCATION_KEYS_PER_ACCOUNT = 256;

/** The root client or a transaction's. */
export type DeviceRelayDbClient = RootPrismaClient | Prisma.TransactionClient;
type Client = DeviceRelayDbClient;

const log = loggerFor('device-relay');

/** One revoke running per account on this pod, and this many more waiting. */
export const MAX_WAITING_DEVICE_RELAY_REVOCATIONS_PER_ACCOUNT = 4;

type AccountQueues = Map<number, { tail: Promise<void>; size: number }>;

/** Revokes running or waiting on this pod, per account; deleted when idle. */
const revokeQueues: AccountQueues = new Map();
/**
 * Desktop mints likewise, apart from revokes, so mints can't fill the
 * revoke gate and turn a sign-out busy.
 */
const mintQueues: AccountQueues = new Map();

/**
 * Runs `run` after this account's earlier calls in `accountQueues` on this
 * pod, so one account holds at most one pooled connection per pod for them;
 * waiters hold none.
 * shortcut: per pod, so an account can hold one connection on each pod;
 * move to a shared limiter if pods multiply.
 */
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

/** A busy sign-out's key delete and cutoff in flight on this pod, per key. */
const busyKeyDeletes = new Map<number, Promise<boolean>>();

/** Busy sign-outs queued on this pod, per account; deleted when idle. */
const busySignOuts = new Map<number, Promise<void>>();

/**
 * Runs `run` after this account's earlier busy sign-outs on this pod, so
 * they hold one pooled connection at a time; waiters hold none. Unlike the
 * revoke and mint gates nothing is refused: a busy sign-out always deletes
 * its key and records its cutoff.
 */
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

/** Whether this pod is already deleting expired rows. */
let cleanupRunning = false;

/**
 * Expired rows of every account, best effort. Single-flight per pod: a call
 * while one runs is skipped, since that one deletes the same rows.
 */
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

/**
 * The database clock, in milliseconds since the epoch. Read as a number:
 * the pg adapter replaces a timestamptz's offset with UTC's, so a Date
 * would shift by the session's TimeZone.
 */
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

/**
 * Records one revocation. A repeated idempotency key is a no-op. One
 * account's requests run one at a time, so the device cap and the key
 * check hold under concurrent requests. Waiting requests hold no pooled
 * connection on this pod, and one that waits more than 2 s for the account
 * across pods, or finds too many waiting, is `busy`.
 */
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
  // Without a relay pull, nothing else expires other accounts' rows. Not
  // awaited, so the answer never waits on another account's rows.
  if (result === 'recorded') void deleteExpiredRevocations();
  return result === 'duplicate' || result === 'gone' ? 'recorded' : result;
}

/**
 * Holds the account's lock for the transaction. Revocation writers take it
 * exclusively, waiting at most 2 s; desktop mints take it shared (see
 * `readDesktopMintTimeMs`).
 */
async function lockAccount(
  tx: Prisma.TransactionClient,
  userId: number,
): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`device-relay-revocations:${userId}`}, 0))`;
}

/**
 * Moves the device's cutoff forward to `now`, unless the device is new and
 * the account already lists `cap` devices. Every cutoff writer runs this
 * under the account's cutoff lock, so the cap check and the write hold
 * together. Revocation requests and locked sign-outs take it after the
 * account lock; busy sign-outs never hold the account lock, so the order
 * can't invert.
 */
async function moveDeviceCutoff(
  tx: Prisma.TransactionClient,
  userId: number,
  deviceId: string,
  now: number,
  cap: number,
): Promise<'recorded' | 'too_many'> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`device-relay-cutoffs:${userId}`}, 0))`;
  // Expired rows don't count toward the cap.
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
  // Only forward: a writer may have read an earlier `now`. Forward first,
  // then create if missing: the expiry sweep takes no lock and may have
  // deleted the row since the lookup, but it can't delete a row the update
  // just moved to `now`.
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

/**
 * Records a sign-out's cutoff at the database's time, up to the sign-out
 * cap. Whether it recorded one.
 */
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

/**
 * Deletes a desktop's key with `deleteKey` and moves its relay device's
 * cutoff to now, in one transaction under the account's lock. A mint with
 * that key holds the lock shared while it checks the key and reads its
 * time, so it either finishes first, stamped at or before the cutoff, or
 * finds the key gone (CAN-7468). A sign-out records its own device past the
 * revocation request cap, up to MAX_DEVICE_RELAY_REVOKED_DEVICES_WITH_SIGN_OUTS,
 * since the relay closes an open connection only for a cutoff, never at
 * token expiry. When the account stays busy, the key is deleted first and
 * the cutoff recorded after, without the lock: every later mint finds the
 * key gone. A key already gone, from a repeated sign-out, moves no cutoff.
 */
export async function revokeDesktopKeyAndRelayDevice(
  userId: number,
  apiKeyId: number,
  relayDeviceId: string,
  deleteKey: (client: Client) => Promise<{ count: number }>,
): Promise<RevokeDeviceRelayAccessResult> {
  const revoke = () =>
    prisma.$transaction(async (tx) => {
      await lockAccount(tx, userId);
      // A later sign-in may have minted after the first revoke's cutoff, and
      // only a sign-out that deletes a key records one past the request cap.
      if ((await deleteKey(tx)).count === 0) return 'gone' as const;
      await recordSignOutCutoff(tx, userId, relayDeviceId);
      return 'recorded' as const;
    });
  const revokeOnce = async () => {
    try {
      return await revoke();
    } catch (error) {
      // A transaction that couldn't start or expired rolled back like one
      // that waited out the lock: the key-first path below still runs.
      if (isLockNotAvailable(error) || isTransactionTimeout(error))
        return 'busy' as const;
      throw error;
    }
  };
  const result = await oneAtATimePerAccount(revokeQueues, userId, async () => {
    // A racing mint holds the lock shared only briefly: wait 2 s once more.
    const outcome = await revokeOnce();
    return outcome === 'busy' ? revokeOnce() : outcome;
  });
  let recorded = result === 'recorded';
  if (result === 'busy') {
    log.warn('device_relay.revocation_busy');
    // One delete per key on this pod however many busy sign-outs race, and
    // one key at a time per account, so they stay within the account's
    // connection budget.
    let pending = busyKeyDeletes.get(apiKeyId);
    if (pending === undefined) {
      pending = afterBusySignOuts(userId, async (): Promise<boolean> => {
        // Only a sign-out that deleted a key records a cutoff, so made-up
        // device IDs can't grow the rows past the cap.
        if ((await deleteKey(prisma)).count === 0) return false;
        try {
          return await prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
            return recordSignOutCutoff(tx, userId, relayDeviceId);
          });
        } catch (error) {
          // The key is gone either way, and the desktop doesn't retry.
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
  // As after a recorded POST.
  if (recorded) void deleteExpiredRevocations();
  return result === 'gone' ? 'recorded' : result;
}

/**
 * The database time to stamp a desktop token minted with this key, or null
 * once the key is gone. Read under the account's shared lock, so it can't
 * fall after a cutoff `revokeDesktopKeyAndRelayDevice` records with the key.
 * `busy` when this account's mints already fill its gate on this pod, or
 * the lock stays held for 2 s: a waiting mint never holds a connection
 * longer.
 */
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
        // The time first, then the key. clock_timestamp() is when its
        // statement runs, not the transaction's start. A check that still
        // sees the key ran before its delete committed; a busy sign-out
        // reads its cutoff after that commit, and a locked one can't overlap
        // this lock. So this stamp is at or before the cutoff.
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
    // A request whose key was revoked while it was read moves no cutoff:
    // that device may have signed in again since.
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

/**
 * One page of the list the relay pulls, in id order after `after`: every
 * row within its retention. Listing a row for the whole 24 h, not just a
 * token lifetime, means a relay that missed pulls still closes the device's
 * open sockets.
 */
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
  // Once per relay cycle, after the read, so expiry never delays delivery.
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
