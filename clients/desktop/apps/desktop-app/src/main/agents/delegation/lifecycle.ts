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

/** A committed delegation preference change, field by field. */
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
/** The newest committed value per policy field, recorded even before the delegation service loads. */
let committedPolicy: DelegationPolicyIntent = {};

/** The disabled developer feature does not load its runtime on normal app paths. */
export function installDelegationLifecycle(
  lifecycle: DelegationLifecycle,
): void {
  installed = lifecycle;
  // A policy committed while the service was loading still fences it at once.
  if (Object.keys(committedPolicy).length > 0)
    lifecycle.commitPolicyIntent?.(committedPolicy);
}
export function hasDelegationLifecycle(): boolean {
  return installed !== undefined;
}

/**
 * Whether teardown of a scope must close delegation state. Routed to
 * core-daemon, every teardown closes: the daemon may hold a cold scope's
 * broker actor, startup repair or stored work (CAN-9909 S4 R1).
 */
export const needsDelegationScopeClose: (scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}) => boolean = () =>
  installed !== undefined || selectDaemonDelegationControl();
/**
 * Synchronously applies a committed policy change on the execution host before
 * the asynchronous daemon policy update runs, so switching mode to `off` fails
 * closed and new limits hold even if daemon delivery is delayed or fails.
 */
export function commitDelegationPolicyIntent(
  intent: DelegationPolicyIntent,
): void {
  committedPolicy = { ...committedPolicy, ...intent };
  installed?.commitPolicyIntent?.(intent);
}

/**
 * Resolves a (possibly delayed or replayed) daemon `policy.update` against the
 * newest committed intent: every field the request names takes the committed
 * value when one exists, so a stale request can neither reopen admission after
 * Off nor restore an older limit. Fields the request omits stay omitted.
 */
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
export function claimDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): boolean {
  return installed?.claimDelivery(target, deliveryId) ?? false;
}
export function releaseDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): void {
  installed?.releaseDelivery(target, deliveryId);
}
/** Permanently prevents an ambiguous or abandoned delivery from being replayed. */
export function retireDelegationDelivery(
  target: ChatQueueTarget,
  deliveryId: string,
): void {
  installed?.retireDelivery(target, deliveryId);
}
export function shutdownDelegationLifecycle(): Promise<void> {
  // Pending revocation retries never reach the daemon during teardown.
  revocationsStopped = true;
  for (const key of Array.from(revocationRetries.keys()))
    cancelRevocationRetry(key);
  return installed?.shutdown() ?? Promise.resolve();
}
const REVOCATION_RETRY_MAX_ATTEMPTS = 12;
/** Pending revocation retries by harness ('' = every harness). */
const revocationRetries = new Map<string, ReturnType<typeof setTimeout>>();
/** Latest revocation attempt per harness; older failures never rearm. */
const revocationGenerations = new Map<string, number>();
let revocationsStopped = false;

function cancelRevocationRetry(key: string): void {
  const timer = revocationRetries.get(key);
  if (timer !== undefined) clearTimeout(timer);
  revocationRetries.delete(key);
}

/**
 * Retains a revocation the daemon could not take (provider auth, account or
 * environment change) and retries it with bounded backoff, so a transient
 * daemon failure cannot leave delegates running under revoked credentials.
 */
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
    // The retry settles in process too when the daemon or owner is gone, so
    // a revocation is never left only to a daemon that stays down.
    void tryDaemonControl(() => revokeDelegationsInDaemon(harnessId), {
      repeatable: true,
    })
      .then(async (daemon) => {
        if (daemon) return;
        // The daemon call can outlast a newer revocation or shutdown; never
        // revoke work started under newer credentials in process.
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
      // A newer successful revocation supersedes any pending retry, which
      // would otherwise revoke work started under the new credentials. An
      // in-process revocation below settles it as well.
      if (revocationGenerations.get(key) === generation)
        cancelRevocationRetry(key);
    } catch (error) {
      // An unknown harness is refused, not retried.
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
  // Not selected, or no daemon/owner to reach the runners: revoke in process.
  const { revokeManagedDelegations } = await import('./service');
  await revokeManagedDelegations(harnessId);
}

/**
 * A manual daemon close can commit only after the daemon acknowledges the
 * scope fence. Local teardown cannot confirm this, even with no local roots.
 */
export async function closeDelegationScopeForDaemonChat(
  target: ChatQueueTarget,
): Promise<void> {
  if (!selectDaemonDelegationControl())
    throw new DaemonControlNotOfferedError();
  ManagedDelegationScopeCloseResultSchema.parse(
    await closeDelegationScopeInDaemon(target),
  );
}

export async function closeDelegationScope(
  target: Omit<ChatQueueTarget, 'chatId'> & { chatId?: string },
): Promise<void> {
  if (selectDaemonDelegationControl()) {
    // core-daemon may hold this scope's work even when the in-process
    // service never loaded. No daemon/owner to reach: close the in-process
    // roots instead, so teardown never fails on a daemon hiccup.
    if (
      await tryDaemonControl(() => closeDelegationScopeInDaemon(target), {
        repeatable: true,
      })
    )
      return;
  }
  if (!installed) return;
  // Not selected, or no daemon/owner to reach: close in process.
  const { closeManagedDelegationScopeForLifecycle } = await import('./service');
  await closeManagedDelegationScopeForLifecycle(target);
}

export function isDelegationDeliveryActive(
  target: ChatQueueTarget,
  deliveryId: string,
): boolean {
  return installed?.isDeliveryActive(target, deliveryId) ?? false;
}

/**
 * This lifecycle as the core-runtime session port's delegation lifecycle
 * (CAN-9909): the moved session manager and main's callers reach the
 * functions above through `@canopy/core-runtime/node/agent/session`, which
 * Electron main installs this facade into at startup. Every member keeps its
 * own semantics, including the no-ops before the delegation service loads.
 */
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
