import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { MEMORY_SYNC_STATE_FILENAME } from '@canopy/protocol/memory-sync';
import {
  LocalMemoryReplicaUnavailableError,
  type LocalMemoryReplicaHooks as EngineHooks,
} from '@canopy/memory-store/sync/replica-hooks';
export * from '@canopy/memory-store/sync/replica-hooks';
import { isNodeError } from '@canopy/memory-store/memory-files';
import {
  setMemoryStoreReplicaSaveOptionsProvider,
  type SaveInboxNoteOptions,
} from '@canopy/memory-store/store';
import { setMemoryUsageReplicaHookProvider } from '@canopy/memory-store/usage';

export interface LocalMemoryReplicaHooks extends Omit<
  EngineHooks,
  'runSyncedConsolidation'
> {
  runSyncedConsolidation(
    scopeDir: string,
    reason: 'scheduled' | 'manual',
    /** The scheduler's own run admission, rechecked until the run ends. */
    shouldContinue?: () => boolean | Promise<boolean>,
  ): ReturnType<EngineHooks['runSyncedConsolidation']>;
}

let hooks: LocalMemoryReplicaHooks | null = null;

/**
 * Where synced scopes live is core-daemon's answer (CAN-9910 M3). Until it
 * arrives, and while it is re-read, account scopes are unresolved: a write
 * waits instead of falling back to the device-local folder.
 */
export interface LocalMemoryRoutingGate {
  /** The desktop account whose routing the daemon must confirm. */
  accountId(): string | null;
  /** Refresh under the local lock in case an invalidation is still in transit. */
  confirm?(): Promise<void>;
  /** Resolves once routing is known; rejects when it is not known in time. */
  settled(): Promise<void>;
  /** Whether routing is being re-read now. */
  pending(): boolean;
}

let routing: LocalMemoryRoutingGate | null = null;

export function setLocalMemoryRoutingGate(
  next: LocalMemoryRoutingGate | null,
): void {
  routing = next;
}

export function localMemoryRoutingAccount(): string | null {
  return routing?.accountId() ?? null;
}

export async function localMemoryRoutingSettled(
  account = localMemoryRoutingAccount(),
): Promise<void> {
  await routing?.settled();
  if (account !== localMemoryRoutingAccount() || routing?.pending())
    throw new LocalMemoryReplicaUnavailableError();
}

export async function confirmDeviceLocalRouting(): Promise<void> {
  if (localMemoryRoutingAccount() !== null) await routing?.confirm?.();
  if (routing?.pending()) throw new LocalMemoryReplicaUnavailableError();
}

const desktopReplicaSaveOptions: SaveInboxNoteOptions = {
  replicaHooks: () => hooks,
  replicaUnavailableError: () => new LocalMemoryReplicaUnavailableError(),
  routingAccountId: localMemoryRoutingAccount,
  confirmDeviceLocal: confirmDeviceLocalRouting,
  routingSettled: localMemoryRoutingSettled,
  routingPending: () => routing?.pending() ?? false,
};

function syncMemoryStoreReplicaProviders(): void {
  setMemoryStoreReplicaSaveOptionsProvider(() => desktopReplicaSaveOptions);
  setMemoryUsageReplicaHookProvider(() =>
    hooks
      ? (scopeDir, counts, usedAt): void =>
          hooks?.usageRecorded(scopeDir, counts, usedAt)
      : null,
  );
}

syncMemoryStoreReplicaProviders();

export function setLocalMemoryReplicaHooks(
  next: LocalMemoryReplicaHooks | null,
): void {
  hooks = next;
  syncMemoryStoreReplicaProviders();
}

export function localMemoryReplicaHooks(): LocalMemoryReplicaHooks | null {
  return hooks;
}

/**
 * Rejects a write into a synced replica that stopped syncing for the account
 * it was resolved as (a sign-out, an account switch or sync turned off while
 * the write waited for the lock): written now, the change would stay on this
 * device without the engine that commits or sends it. `accountId` is null
 * for device-local memory, which needs no check.
 */
export function assertReplicaStillSyncing(target: {
  dir: string;
  accountId: string | null;
}): void {
  if (
    target.accountId !== null &&
    hooks?.replicaAccountId(target.dir) !== target.accountId
  ) {
    throw new LocalMemoryReplicaUnavailableError();
  }
}

/**
 * Whether `scopeDir` is an account replica: one the sync engine keeps in step
 * now, or one with a sync state while no engine runs for its account (signed
 * out, another account signed in, sync off). Only cloud commits change a
 * replica's documents, so a caller that resolved the folder earlier never
 * consolidates it locally once its engine has stopped.
 */
export async function isSyncedMemoryReplica(
  scopeDir: string,
): Promise<boolean> {
  if (hooks?.noteFields(scopeDir) != null) return true;
  try {
    await lstat(join(scopeDir, MEMORY_SYNC_STATE_FILENAME));
    return true;
  } catch (error) {
    if (isNodeError(error, 'ENOENT') || isNodeError(error, 'ENOTDIR')) {
      return false;
    }
    throw error;
  }
}
