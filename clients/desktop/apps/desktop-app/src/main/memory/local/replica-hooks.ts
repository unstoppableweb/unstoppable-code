import {
  LocalMemoryReplicaUnavailableError,
  type LocalMemoryReplicaHooks as EngineHooks,
} from '@canopy/memory-store/sync/replica-hooks';
export * from '@canopy/memory-store/sync/replica-hooks';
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
    shouldContinue?: () => boolean | Promise<boolean>,
  ): ReturnType<EngineHooks['runSyncedConsolidation']>;
}

let hooks: LocalMemoryReplicaHooks | null = null;

export interface LocalMemoryRoutingGate {
  accountId(): string | null;
  confirm?(): Promise<void>;
  settled(): Promise<void>;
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
