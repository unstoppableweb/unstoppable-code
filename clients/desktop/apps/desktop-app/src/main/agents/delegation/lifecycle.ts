import type { ChatQueueTarget } from '@canopy/desktop-shared/types';
import type { DelegationLifecycle as CoreDelegationLifecycle } from '@canopy/core-runtime/node/agent/session';
import { ManagedDelegationScopeCloseResultSchema } from '@canopy/protocol/canopy-core';
import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import {
  closeDelegationScopeInDaemon,
  revokeDelegationsInDaemon,
  selectDaemonDelegationControl,
} from '../../canopy-runtime/daemon-delegation-control-route';
import {
  DaemonControlNotOfferedError,
  isDelegationControlHarness,
  tryDaemonControl,
} from '../../canopy-runtime/core-managed-delegation-adapter';

export interface DelegationPolicyIntent {
  readonly mode?: ManagedDelegationMode;
  readonly maxDepth?: number;
  readonly maxConcurrent?: number;
  readonly lifetimeLimit?: number;
}

interface DelegationLifecycle {
  shutdown(): Promise<void>;
  commitPolicyIntent?(intent: DelegationPolicyIntent): void;
  isDeliveryActive(target: ChatQueueTarget, deliveryId: string): boolean;
  claimDelivery(target: ChatQueueTarget, deliveryId: string): boolean;
  releaseDelivery(target: ChatQueueTarget, deliveryId: string): void;
  retireDelivery(target: ChatQueueTarget, deliveryId: string): void;
}
let installed: DelegationLifecycle | undefined;
let committedPolicy: DelegationPolicyIntent = {};

export function installDelegationLifecycle(
  lifecycle: DelegationLifecycle,
): void {
  installed = lifecycle;
  if (Object.keys(committedPolicy).length > 0)
    lifecycle.commitPolicyIntent?.(committedPolicy);
}
export function hasDelegationLifecycle(): boolean {
  return installed !== undefined;
}

export const needsDelegationScopeClose: (scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}) => boolean = () =>
  installed !== undefined || selectDaemonDelegationControl();
export function commitDelegationPolicyIntent(
  intent: DelegationPolicyIntent,
): void {
  committedPolicy = { ...committedPolicy, ...intent };
  installed?.commitPolicyIntent?.(intent);
}

export function resolveDelegationPolicyAgainstCommitted(
  requested: DelegationPolicyIntent,
): DelegationPolicyIntent {
  const committed = committedPolicy;
  return {
    ...(requested.mode !== undefined
      ? { mode: committed.mode ?? requested.mode }
      : {}),
    ...(requested.maxDepth !== undefined
      ? { maxDepth: committed.maxDepth ?? requested.maxDepth }
      : {}),
    ...(requested.maxConcurrent !== undefined
      ? { maxConcurrent: committed.maxConcurrent ?? requested.maxConcurrent }
      : {}),
    ...(requested.lifetimeLimit !== undefined
      ? { lifetimeLimit: committed.lifetimeLimit ?? requested.lifetimeLimit }
      : {}),
  };
}
function claimDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): boolean {
  return installed?.claimDelivery(target, deliveryId) ?? false;
}
function releaseDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): void {
  installed?.releaseDelivery(target, deliveryId);
}
export function retireDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): void {
  installed?.retireDelivery(target, deliveryId);
}
export function shutdownDelegationLifecycle(): Promise<void> {
  revocationsStopped = true;
  for (const key of Array.from(revocationRetries.keys()))
    cancelRevocationRetry(key);
  return installed?.shutdown() ?? Promise.resolve();
}
const REVOCATION_RETRY_MAX_ATTEMPTS = 12;
const revocationRetries = new Map<string, ReturnType<typeof setTimeout>>();
const revocationGenerations = new Map<string, number>();
let revocationsStopped = false;

function cancelRevocationRetry(key: string): void {
  const timer = revocationRetries.get(key);
  if (timer !== undefined) clearTimeout(timer);
  revocationRetries.delete(key);
}

function retainDaemonRevocation(
  harnessId: string | undefined,
  attempt = 1,
  delayMs = 1_000,
): void {
  const key = harnessId ?? '';
  cancelRevocationRetry(key);
  if (revocationsStopped || attempt > REVOCATION_RETRY_MAX_ATTEMPTS) return;
  const generation = revocationGenerations.get(key) ?? 0;
  const timer = setTimeout(() => {
    revocationRetries.delete(key);
    if (revocationGenerations.get(key) !== generation) return;
    void tryDaemonControl(() => revokeDelegationsInDaemon(harnessId), {
      repeatable: true,
    })
      .then(async (daemon) => {
        if (daemon) return;
        if (revocationsStopped || revocationGenerations.get(key) !== generation)
          return;
        const { revokeManagedDelegations } = await import('./service');
        await revokeManagedDelegations(harnessId);
      })
      .catch(() => {
        if (revocationGenerations.get(key) !== generation) return;
        retainDaemonRevocation(
          harnessId,
          attempt + 1,
          Math.min(delayMs * 2, 30_000),
        );
      });
  }, delayMs);
  timer.unref?.();
  revocationRetries.set(key, timer);
}

export async function revokeDelegationLifecycle(
  harnessId?: string,
  options: { readonly retainOnFailure?: boolean } = {},
): Promise<void> {
  if (!installed) return;
  if (selectDaemonDelegationControl()) {
    const key = harnessId ?? '';
    const generation = (revocationGenerations.get(key) ?? 0) + 1;
    revocationGenerations.set(key, generation);
    let settledByDaemon = false;
    try {
      settledByDaemon =
        (await tryDaemonControl(() => revokeDelegationsInDaemon(harnessId), {
          repeatable: true,
        })) !== null;
      if (revocationGenerations.get(key) === generation)
        cancelRevocationRetry(key);
    } catch (error) {
      if (
        options.retainOnFailure !== false &&
        revocationGenerations.get(key) === generation &&
        (harnessId === undefined || isDelegationControlHarness(harnessId))
      )
        retainDaemonRevocation(harnessId);
      throw error;
    }
    if (settledByDaemon) return;
  }
  const { revokeManagedDelegations } = await import('./service');
  await revokeManagedDelegations(harnessId);
}

export async function closeDelegationScopeForDaemonChat(
  target: ChatQueueTarget,
  signal?: AbortSignal,
): Promise<void> {
  if (!selectDaemonDelegationControl())
    throw new DaemonControlNotOfferedError();
  ManagedDelegationScopeCloseResultSchema.parse(
    signal
      ? await closeDelegationScopeInDaemon(target, signal)
      : await closeDelegationScopeInDaemon(target),
  );
}

export async function closeDelegationScope(
  target: Omit<ChatQueueTarget, 'chatId'> & { chatId?: string },
): Promise<void> {
  if (selectDaemonDelegationControl()) {
    if (
      await tryDaemonControl(() => closeDelegationScopeInDaemon(target), {
        repeatable: true,
      })
    )
      return;
  }
  if (!installed) return;
  const { closeManagedDelegationScopeForLifecycle } = await import('./service');
  await closeManagedDelegationScopeForLifecycle(target);
}

export function isDelegationDeliveryActive(
  target: ChatQueueTarget,
  deliveryId: string,
): boolean {
  return installed?.isDeliveryActive(target, deliveryId) ?? false;
}

export const desktopDelegationLifecycle: CoreDelegationLifecycle = {
  isInstalled: hasDelegationLifecycle,
  needsScopeClose: needsDelegationScopeClose,
  shutdown: shutdownDelegationLifecycle,
  revoke: revokeDelegationLifecycle,
  closeScope: closeDelegationScope,
  isDeliveryActive: isDelegationDeliveryActive,
  claimDelivery: claimDelegationDelivery,
  releaseDelivery: releaseDelegationDelivery,
  retireDelivery: retireDelegationDelivery,
};
