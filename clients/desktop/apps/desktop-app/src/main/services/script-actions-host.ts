import { ScriptActionsError } from '@canopy/core-runtime/node/script-actions/service';
import { trackDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  ScriptActionsAddReceipt,
  ScriptActionsContext,
} from '@canopy/protocol/script-actions';
import {
  getDaemonScriptActionsRoute,
  startProductionDaemonScriptActionsEventsBridge,
  type DaemonScriptActionsRoute,
} from '../canopy-runtime/daemon-script-actions-route';
import { onElectronDaemonLeaseActive } from '../canopy-runtime/electron-daemon-access';
import { sendToAllWindows } from '../lib/window-send';
import {
  onScriptActionsRepositoryAdd,
  onScriptActionsTargetClosed,
} from './script-actions-lifecycle';

const MAX_ACTIVE_CONTEXTS = 32;
const MAX_PENDING_ADD_NOTIFICATIONS = 64;
const MAX_EMITTED_FOUND_RECEIPTS = 128;
const MAX_ADD_DELIVERY_ATTEMPTS = 20;
const BASE_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 10_000;

const activeContexts = new Map<string, ScriptActionsContext>();

function contextKey(context: ScriptActionsContext): string {
  return `${context.projectId}\u0000${context.worktreeId}`;
}

/** Records a recently viewed target so reconnect can invalidate stale snapshots. */
export function recordActiveScriptActionsContext(
  context: ScriptActionsContext,
): void {
  const key = contextKey(context);
  activeContexts.delete(key);
  activeContexts.set(key, {
    projectId: context.projectId,
    worktreeId: context.worktreeId,
  });
  while (activeContexts.size > MAX_ACTIVE_CONTEXTS) {
    const oldest = activeContexts.keys().next().value;
    if (oldest === undefined) break;
    activeContexts.delete(oldest);
  }
}

function isNonRetryableAddError(error: unknown): boolean {
  return (
    error instanceof ScriptActionsError &&
    (error.code === 'invalid_payload' ||
      error.code === 'invalid_target' ||
      error.code === 'not_found' ||
      error.code === 'unsupported')
  );
}

export interface PendingRepositoryAddNotification {
  readonly projectId: string;
  readonly repoIds: readonly string[];
  readonly operationId: string;
}

export interface ScriptActionsRepositoryAddForwarderOptions {
  readonly route: () => Pick<
    DaemonScriptActionsRoute,
    'repositoryAdded' | 'receipt'
  >;
  readonly onFound?: (receipt: ScriptActionsAddReceipt) => void;
  readonly onLeaseActive?: (listener: () => void) => () => void;
  readonly retryDelayMs?: number;
  readonly maxAttempts?: number;
  readonly trackWork?: (work: () => Promise<void>) => void;
}

export interface ScriptActionsRepositoryAddForwarder {
  enqueue(notification: PendingRepositoryAddNotification): void;
  /** Records a live `found` receipt delivered over `core.scriptActions.events`. */
  noteFound(receipt: ScriptActionsAddReceipt): void;
  flush(): Promise<void>;
  /** Reconciles accepted-but-nonterminal operations after daemon reconnect/restart. */
  reconcileInFlight(): Promise<void>;
  pendingOperationIds(): string[];
  inFlightOperationIds(): string[];
  dispose(): void;
}

interface TrackedAddEntry {
  readonly projectId: string;
  readonly repoIds: string[];
  readonly operationId: string;
  attempts: number;
}

/**
 * Bounded, `operationId`-keyed retry and receipt-reconciliation queue for
 * main-originated repository-add notifications (CAN-9910). Keeps forwarding
 * off the workspace-add completion path, retains accepted IDs until a terminal
 * receipt (`complete` or `failed`) is observed, re-enqueues jobs lost across a
 * daemon restart using the original `operationId`, and emits `onFound` at most
 * once only for completed receipts with discoveries (`pendingCount > 0`).
 */
export function createScriptActionsRepositoryAddForwarder(
  options: ScriptActionsRepositoryAddForwarderOptions,
): ScriptActionsRepositoryAddForwarder {
  const pending = new Map<string, TrackedAddEntry>();
  const inFlight = new Map<string, TrackedAddEntry>();
  const emittedFound = new Set<string>();
  const baseDelayMs = options.retryDelayMs ?? BASE_RETRY_DELAY_MS;
  const maxAttempts = options.maxAttempts ?? MAX_ADD_DELIVERY_ATTEMPTS;
  const trackWork = options.trackWork ?? trackDetachedWork;
  let disposed = false;
  let activeFlush: Promise<void> | null = null;
  let rerunFlush = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;

  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const clearReconcileTimer = (): void => {
    if (reconcileTimer !== undefined) {
      clearTimeout(reconcileTimer);
      reconcileTimer = undefined;
    }
  };

  const scheduleReconcilePoll = (): void => {
    if (disposed || inFlight.size === 0 || reconcileTimer !== undefined) return;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = undefined;
      trackWork(runReconcileInFlight);
    }, baseDelayMs);
    reconcileTimer.unref();
  };

  const recordInFlight = (entry: TrackedAddEntry): void => {
    inFlight.delete(entry.operationId);
    while (inFlight.size >= MAX_PENDING_ADD_NOTIFICATIONS) {
      const oldest = inFlight.keys().next().value;
      if (oldest === undefined) break;
      inFlight.delete(oldest);
    }
    inFlight.set(entry.operationId, { ...entry, attempts: 0 });
  };

  const recordPending = (entry: TrackedAddEntry): void => {
    if (pending.has(entry.operationId)) return;
    while (pending.size >= MAX_PENDING_ADD_NOTIFICATIONS) {
      const oldest = pending.keys().next().value;
      if (oldest === undefined) break;
      pending.delete(oldest);
    }
    pending.set(entry.operationId, entry);
  };

  const emitFoundOnce = (receipt: ScriptActionsAddReceipt): void => {
    if (receipt.status !== 'complete' || receipt.pendingCount <= 0) return;
    if (emittedFound.has(receipt.operationId)) return;
    emittedFound.add(receipt.operationId);
    while (emittedFound.size > MAX_EMITTED_FOUND_RECEIPTS) {
      const oldest = emittedFound.values().next().value;
      if (oldest === undefined) break;
      emittedFound.delete(oldest);
    }
    options.onFound?.(receipt);
  };

  const applyReceipt = (
    entry: TrackedAddEntry,
    receipt: ScriptActionsAddReceipt,
  ): void => {
    if (receipt.status === 'complete') {
      pending.delete(entry.operationId);
      inFlight.delete(entry.operationId);
      emitFoundOnce(receipt);
      return;
    }
    if (receipt.status === 'failed') {
      pending.delete(entry.operationId);
      inFlight.delete(entry.operationId);
      return;
    }
    // Still scanning: move out of pending delivery into in-flight reconciliation.
    pending.delete(entry.operationId);
    recordInFlight(entry);
  };

  const scheduleRetry = (): void => {
    if (disposed || pending.size === 0 || retryTimer !== undefined) return;
    let minAttempts = maxAttempts;
    for (const entry of pending.values()) {
      if (entry.attempts < minAttempts) minAttempts = entry.attempts;
    }
    const delay = Math.min(
      MAX_RETRY_DELAY_MS,
      baseDelayMs * Math.pow(2, Math.min(minAttempts, 5)),
    );
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      triggerFlush();
    }, delay);
    retryTimer.unref();
  };

  const runFlush = (): Promise<void> => {
    if (disposed) return Promise.resolve();
    if (activeFlush !== null) {
      rerunFlush = true;
      return activeFlush;
    }
    // An empty queue starts no pass, so no settled promise can be left behind
    // in `activeFlush` to swallow later notifications.
    if (pending.size === 0) return Promise.resolve();
    clearRetryTimer();
    const drain = async (): Promise<void> => {
      do {
        rerunFlush = false;
        const route = options.route();
        for (const entry of Array.from(pending.values())) {
          if (disposed) return;
          try {
            await route.repositoryAdded({
              projectId: entry.projectId,
              repoIds: entry.repoIds,
              operationId: entry.operationId,
            });
            pending.delete(entry.operationId);
            if (!emittedFound.has(entry.operationId)) {
              recordInFlight(entry);
            }
          } catch (error) {
            if (isNonRetryableAddError(error)) {
              pending.delete(entry.operationId);
              inFlight.delete(entry.operationId);
              continue;
            }
            let existing: ScriptActionsAddReceipt | null;
            try {
              existing = await route.receipt({
                projectId: entry.projectId,
                operationId: entry.operationId,
              });
            } catch (receiptError) {
              if (isNonRetryableAddError(receiptError)) {
                pending.delete(entry.operationId);
                inFlight.delete(entry.operationId);
                continue;
              }
              existing = null;
            }
            if (existing !== null) {
              applyReceipt(entry, existing);
              continue;
            }
            entry.attempts += 1;
            if (entry.attempts >= maxAttempts) {
              pending.delete(entry.operationId);
            }
          }
        }
      } while (rerunFlush && !disposed);
    };
    // Published before any settlement callback can run (`finally` callbacks are
    // always asynchronous), and cleared only by its own settlement.
    const pass: Promise<void> = drain().finally(() => {
      if (activeFlush === pass) activeFlush = null;
      if (disposed) return;
      if (pending.size > 0) {
        if (rerunFlush) {
          rerunFlush = false;
          triggerFlush();
        } else {
          scheduleRetry();
        }
      }
      // Accepted operations poll until a terminal receipt, even when no
      // lifecycle event or live `found` notification follows.
      scheduleReconcilePoll();
    });
    activeFlush = pass;
    return pass;
  };

  const runReconcileInFlight = async (): Promise<void> => {
    if (disposed) return;
    if (activeFlush !== null) {
      await activeFlush;
    }
    if (disposed || inFlight.size === 0) return;
    clearReconcileTimer();
    const route = options.route();
    let reEnqueued = false;
    for (const entry of Array.from(inFlight.values())) {
      if (disposed) return;
      let existing: ScriptActionsAddReceipt | null;
      try {
        existing = await route.receipt({
          projectId: entry.projectId,
          operationId: entry.operationId,
        });
      } catch (error) {
        if (isNonRetryableAddError(error)) {
          pending.delete(entry.operationId);
          inFlight.delete(entry.operationId);
        }
        continue;
      }
      if (existing === null) {
        // Daemon restarted or dropped the job before finishing; replay with the same operationId.
        inFlight.delete(entry.operationId);
        recordPending({ ...entry, attempts: 0 });
        reEnqueued = true;
        continue;
      }
      applyReceipt(entry, existing);
    }
    if (reEnqueued) {
      await runFlush();
    }
    if (!disposed && inFlight.size > 0) {
      scheduleReconcilePoll();
    }
  };

  const triggerFlush = (): void => {
    if (disposed || pending.size === 0) return;
    trackWork(runFlush);
  };

  const stopLeaseListener = options.onLeaseActive?.(() => {
    clearRetryTimer();
    trackWork(async () => {
      await runFlush();
      await runReconcileInFlight();
    });
  });

  return {
    enqueue(notification): void {
      if (disposed) return;
      if (
        !pending.has(notification.operationId) &&
        !inFlight.has(notification.operationId) &&
        !emittedFound.has(notification.operationId)
      ) {
        recordPending({
          projectId: notification.projectId,
          repoIds: [...notification.repoIds],
          operationId: notification.operationId,
          attempts: 0,
        });
      }
      triggerFlush();
    },
    noteFound(receipt): void {
      pending.delete(receipt.operationId);
      inFlight.delete(receipt.operationId);
      emitFoundOnce(receipt);
    },
    flush: runFlush,
    reconcileInFlight: runReconcileInFlight,
    pendingOperationIds(): string[] {
      return Array.from(pending.keys());
    },
    inFlightOperationIds(): string[] {
      return Array.from(inFlight.keys());
    },
    dispose(): void {
      disposed = true;
      clearRetryTimer();
      clearReconcileTimer();
      stopLeaseListener?.();
      pending.clear();
      inFlight.clear();
    },
  };
}

/**
 * Bridges Electron main lifecycle hooks and daemon `core.scriptActions.events`
 * notifications onto `core-daemon`, the sole writer and scanner of script
 * actions (CAN-9910). Main retains no local `ScriptActionsService` instance.
 */
export function startScriptActionsLifecycle(): () => void {
  const emitFound = (receipt: ScriptActionsAddReceipt): void =>
    sendToAllWindows(IPC_CHANNELS.scriptActionsFound, receipt);
  const addForwarder = createScriptActionsRepositoryAddForwarder({
    route: getDaemonScriptActionsRoute,
    onFound: emitFound,
    onLeaseActive: onElectronDaemonLeaseActive,
  });

  const stopEvents = startProductionDaemonScriptActionsEventsBridge({
    onChanged: (context): void => {
      recordActiveScriptActionsContext(context);
      sendToAllWindows(IPC_CHANNELS.scriptActionsChanged, context);
    },
    onFound: (receipt): void => {
      addForwarder.noteFound(receipt);
    },
    onReconnected: (): void => {
      trackDetachedWork(async () => {
        await addForwarder.flush();
        await addForwarder.reconcileInFlight();
      });
      for (const context of activeContexts.values()) {
        sendToAllWindows(IPC_CHANNELS.scriptActionsChanged, context);
      }
    },
  });
  const removeAdd = onScriptActionsRepositoryAdd((event) => {
    // Forward main-originated add notifications off the add completion path with bounded retry.
    addForwarder.enqueue({
      projectId: event.projectId,
      repoIds: event.repoIds,
      operationId: event.operationId,
    });
  });
  const removeClose = onScriptActionsTargetClosed((context) => {
    activeContexts.delete(contextKey(context));
    trackDetachedWork(async () => {
      await getDaemonScriptActionsRoute()
        .targetClosed(context)
        .catch(() => undefined);
    });
  });
  return () => {
    stopEvents();
    addForwarder.dispose();
    removeAdd();
    removeClose();
    activeContexts.clear();
  };
}
