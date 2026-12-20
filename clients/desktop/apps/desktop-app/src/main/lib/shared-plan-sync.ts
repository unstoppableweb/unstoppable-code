import { isStoredPlan } from '@canopy/core-runtime/node/plans';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { toTrackedPlan } from '@canopy/core-runtime/plans';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  type ShareTrackedPlanRequest,
  type TrackedPlanData,
  type UnshareTrackedPlanRequest,
} from '@canopy/desktop-shared/types';
import type { ShareFailureStage } from '@canopy/protocol/sharing';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { noteCloudWriteSent } from '../canopy-cloud/cloud-write-tracking';
import {
  ShareOperationError,
  ShareStageError,
} from '../sharing/share-operation-result';
import {
  createPlanRealtimeSubscription,
  type PlanRealtimeSubscription,
} from '../plans/plan-realtime-subscription';
import {
  sharePlanOnDaemon,
  subscribePlanShareEventsOnDaemon,
  syncSharedPlanOnDaemon,
  unsharePlanOnDaemon,
} from './daemon-plan-write-route';
import {
  listTrackedPlans,
  prefetchTrackedPlanComments,
  refreshTrackedPlanComments,
} from './plan-persistence';
import { assertShareScopeTarget } from './share-scope-target';
import { peekCanopyCloudAccountId } from './canopy-cloud-account-store';
import { resolveTrackedPlansFilePath } from './resolve-worktree';
import { readAllSidebarItems } from './sidebar-items';
import { isRecord } from './type-guards';
import { sendToWindow } from './window-send';

interface SyncRef {
  projectId: string;
  worktreeId: string;
  planId: string;
}

export interface StartupTrackedPlanInventoryEntry {
  projectId: string;
  worktreeId: string;
  plans: readonly TrackedPlanData[];
}

export type StartupTrackedPlanInventory =
  readonly StartupTrackedPlanInventoryEntry[];

interface SyncRuntime {
  getWindow: () => BrowserWindow | null;
}

let runtime: SyncRuntime = {
  getWindow: () => null,
};

let stopDaemonShareEvents: (() => void) | null = null;

// Live `plan.detail` SSE subscriptions, keyed by `remoteId` and reference-counted
// by the tuples (planKeys) that need them. Each inbound signal triggers
// `refreshSharedPlanFromServer` (routed to `core-daemon`, which checks its own
// `unsharing` guard so a late signal never resurrects an unshared plan).
interface RealtimeBucket {
  subscription: PlanRealtimeSubscription;
  refs: Map<string /* planKey */, SyncRef>;
}
const realtimeByRemote = new Map<string /* remoteId */, RealtimeBucket>();
const remoteByTuple = new Map<string /* planKey */, string /* remoteId */>();

function planKey(ref: SyncRef): string {
  return `${ref.projectId}/${ref.worktreeId}/${ref.planId}`;
}

function syncRefForPlan(plan: TrackedPlanData): SyncRef {
  return {
    projectId: plan.projectId,
    worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
    planId: plan.id,
  };
}

function withCurrentWorktreeId(plan: TrackedPlanData): TrackedPlanData {
  const worktreeId = worktreeIdForSavedReference(
    plan.projectId,
    plan.worktreeId,
  );
  return worktreeId === plan.worktreeId ? plan : { ...plan, worktreeId };
}

function emitPlanUpdated(plan: TrackedPlanData): void {
  const currentPlan = withCurrentWorktreeId(plan);
  sendToWindow(runtime.getWindow(), IPC_CHANNELS.trackedPlansUpdated, {
    projectId: currentPlan.projectId,
    worktreeId: currentPlan.worktreeId,
    plan: currentPlan,
  });
}

export function initializeSharedPlanSync(nextRuntime: SyncRuntime): void {
  runtime = nextRuntime;
  stopDaemonShareEvents?.();
  stopDaemonShareEvents = null;
  stopAllPlanRealtimeSubscriptions();
  stopDaemonShareEvents = subscribePlanShareEventsOnDaemon(
    (event) => {
      const plan = isStoredPlan(event.plan) ? toTrackedPlan(event.plan) : null;
      if (!plan) return;
      const current = withCurrentWorktreeId(plan);
      emitPlanUpdated(current);
      reconcilePlanRealtimeSubscription(current);
    },
    {
      onReconnect: () => {
        void readStartupTrackedPlanInventory()
          .then((inventory) => {
            for (const entry of inventory) {
              for (const plan of entry.plans) {
                const current = withCurrentWorktreeId(plan);
                emitPlanUpdated(current);
                reconcilePlanRealtimeSubscription(current);
                if (
                  current.share &&
                  current.share.shareScope !== 'private' &&
                  (current.share.syncStatus === 'pending' ||
                    current.share.syncStatus === 'syncing')
                ) {
                  queueSharedPlanSync(current, 'plan');
                }
              }
            }
          })
          .catch(() => undefined);
      },
    },
  );
}

function parseStage(value: unknown): ShareFailureStage | undefined {
  return value === 'prepare' ||
    value === 'access' ||
    value === 'publish' ||
    value === 'finish'
    ? value
    : undefined;
}

function stripStatusPrefix(message: string): string {
  return message.replace(/^HTTP \d{3}: /, '');
}

/**
 * Translate a `core-daemon` plan share/unshare error back into the structured
 * error classes `toShareOperationResult` classifies, preserving `writeSent`
 * so `commitState` (`unknown` vs `not-committed`) stays exact across the wire.
 */
function rethrowDaemonShareError(error: unknown): never {
  if (!(error instanceof CanopyOperationError)) throw error;
  const details = isRecord(error.payload.details)
    ? error.payload.details
    : undefined;
  const writeSent =
    details?.['writeSent'] === true ||
    error.payload.retry.kind === 'same_idempotency_key';
  if (writeSent) {
    noteCloudWriteSent();
  }
  const stage = parseStage(details?.['stage']);
  const cloudCode = details?.['cloudCode'];
  if (
    cloudCode === 'cloud-not-configured' ||
    cloudCode === 'missing-api-key' ||
    cloudCode === 'unsupported-capability' ||
    cloudCode === 'http-error' ||
    cloudCode === 'network-error' ||
    cloudCode === 'invalid-response'
  ) {
    const httpStatus =
      typeof details?.['httpStatus'] === 'number'
        ? details['httpStatus']
        : undefined;
    const serverCode =
      typeof details?.['serverCode'] === 'string'
        ? details['serverCode']
        : undefined;
    const serverReason =
      typeof details?.['serverReason'] === 'string'
        ? details['serverReason']
        : undefined;
    const requestId =
      typeof details?.['requestId'] === 'string'
        ? details['requestId']
        : undefined;
    const retryAfterMs =
      typeof details?.['retryAfterMs'] === 'number'
        ? details['retryAfterMs']
        : undefined;
    const isValidatedServerError = details?.['isValidatedServerError'] === true;
    const clientError = new CanopyCloudClientError(
      cloudCode,
      stripStatusPrefix(error.payload.message),
      httpStatus,
      serverCode,
      undefined,
      isValidatedServerError,
      retryAfterMs,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      serverReason,
      requestId,
    );
    if (!writeSent) {
      clientError.failedRead = true;
    }
    throw stage ? new ShareStageError(stage, clientError) : clientError;
  }
  if (stage === 'finish') {
    throw new ShareOperationError(
      'unavailable',
      error.payload.message,
      'finish',
    );
  }
  if (error.payload.kind === 'unavailable') {
    const failureStage: ShareFailureStage =
      stage ?? (writeSent ? 'publish' : 'access');
    throw new ShareOperationError(
      'connection',
      error.payload.message,
      failureStage,
    );
  }
  if (error.payload.kind === 'failed_precondition') {
    throw new ShareOperationError(
      'unavailable',
      error.payload.message,
      stage ?? 'prepare',
    );
  }
  if (error.payload.kind === 'conflict') {
    throw new ShareOperationError(
      'conflict',
      error.payload.message,
      stage ?? 'prepare',
    );
  }
  if (error.payload.kind === 'permission_denied') {
    throw new ShareOperationError(
      'permission',
      error.payload.message,
      stage ?? 'access',
    );
  }
  if (error.payload.kind === 'unauthenticated') {
    throw new ShareOperationError(
      'authentication',
      error.payload.message,
      stage ?? 'access',
    );
  }
  throw error;
}

/** Per plans file and plan: the Cloud pull waiting to start, if any. */
const waitingPulls = new Map<string, Promise<TrackedPlanData | null>>();
/** Per plans file and plan: the Cloud pull running, settled either way. */
const runningPulls = new Map<string, Promise<void>>();
const ignore = (): void => undefined;

function mergePulled(
  result: { plan: TrackedPlanData; changed: boolean } | null,
): TrackedPlanData | null {
  if (result?.changed) {
    emitPlanUpdated(result.plan);
  }
  return result?.plan ?? null;
}

function pullLatestComments(ref: SyncRef): Promise<TrackedPlanData | null> {
  const key = `${resolveTrackedPlansFilePath(ref.projectId, ref.worktreeId)}\0${ref.planId}`;
  const waiting = waitingPulls.get(key);
  if (waiting) return waiting;
  const pull = (runningPulls.get(key) ?? Promise.resolve()).then(async () => {
    waitingPulls.delete(key);
    const pulledAs = peekCanopyCloudAccountId();
    await prefetchTrackedPlanComments(
      ref.projectId,
      ref.worktreeId,
      ref.planId,
      pulledAs,
    );
    return mergePulled(
      await refreshTrackedPlanComments(
        ref.projectId,
        ref.worktreeId,
        ref.planId,
        undefined,
        pulledAs,
      ),
    );
  });
  waitingPulls.set(key, pull);
  const settled = pull.then(ignore, ignore);
  runningPulls.set(key, settled);
  void settled.then(() => {
    if (runningPulls.get(key) === settled) runningPulls.delete(key);
  });
  return pull;
}

export async function refreshSharedPlanFromServer(ref: {
  projectId: string;
  worktreeId: string;
  planId: string;
}): Promise<TrackedPlanData | null> {
  const plan = await pullLatestComments(ref);
  return plan && withCurrentWorktreeId(plan);
}

/**
 * Share a tracked plan through `core.plan.share` on `core-daemon` (CAN-9910).
 * No in-process Cloud write or fallback runs in Electron main.
 */
export async function shareTrackedPlan(
  request: ShareTrackedPlanRequest,
): Promise<TrackedPlanData | null> {
  assertShareScopeTarget(request, 'a plan');
  try {
    const { plan: raw } = await sharePlanOnDaemon({
      scope: { projectId: request.projectId, worktreeId: request.worktreeId },
      planId: request.planId,
      ...(request.shareScope !== undefined
        ? { shareScope: request.shareScope }
        : {}),
      ...(request.teamId !== undefined ? { teamId: request.teamId } : {}),
      ...(request.organizationId !== undefined
        ? { organizationId: request.organizationId }
        : {}),
    });
    const plan = isStoredPlan(raw) ? toTrackedPlan(raw) : null;
    if (!plan) return null;
    const current = withCurrentWorktreeId(plan);
    emitPlanUpdated(current);
    reconcilePlanRealtimeSubscription(current);
    return current;
  } catch (error) {
    rethrowDaemonShareError(error);
  }
}

/**
 * Stop sharing a tracked plan through `core.plan.unshare` on `core-daemon`
 * (CAN-5904, CAN-9910). The daemon drains in-flight sync work, deletes the
 * Cloud share, and clears the local `share` atomically.
 */
export async function unshareTrackedPlan(
  request: UnshareTrackedPlanRequest,
): Promise<TrackedPlanData | null> {
  try {
    const { plan: raw } = await unsharePlanOnDaemon({
      scope: { projectId: request.projectId, worktreeId: request.worktreeId },
      planId: request.planId,
    });
    const plan = isStoredPlan(raw) ? toTrackedPlan(raw) : null;
    if (!plan) return null;
    const current = withCurrentWorktreeId(plan);
    emitPlanUpdated(current);
    reconcilePlanRealtimeSubscription(current);
    return current;
  } catch (error) {
    rethrowDaemonShareError(error);
  }
}

/**
 * Queue a shared plan for debounced sync on `core-daemon` (`core.plan.share.sync`).
 * Best-effort and safe to call from any write path or startup sweep.
 */
export function queueSharedPlanSync(
  plan: TrackedPlanData,
  reason: 'plan' | 'diagram',
): void {
  void reason;
  if (!plan.share || plan.share.shareScope === 'private') {
    return;
  }
  const ref = syncRefForPlan(plan);
  void syncSharedPlanOnDaemon({
    scope: { projectId: ref.projectId, worktreeId: ref.worktreeId },
    planId: ref.planId,
  }).catch(() => undefined);
}

export async function readStartupTrackedPlanInventory(): Promise<StartupTrackedPlanInventory> {
  const { items } = await readAllSidebarItems();
  const inventory: StartupTrackedPlanInventoryEntry[] = [];
  for (const item of items) {
    if (item.type === 'cowork') {
      continue;
    }

    for (const worktree of item.worktrees) {
      const plans = await listTrackedPlans(item.id, worktree.uuid).catch(
        () => [],
      );
      inventory.push({
        projectId: item.id,
        worktreeId: worktree.uuid,
        plans,
      });
    }
  }
  return inventory;
}

export function queueSharedPlanSyncForInventory(
  inventory: StartupTrackedPlanInventory,
): void {
  for (const entry of inventory) {
    for (const plan of entry.plans) {
      if (plan.share) {
        queueSharedPlanSync(plan, 'plan');
      }
    }
  }
}

export async function queueSharedPlanSyncForAllTrackedPlans(): Promise<void> {
  queueSharedPlanSyncForInventory(await readStartupTrackedPlanInventory());
}

function removeTupleFromRealtimeBucket(remoteId: string, key: string): void {
  const bucket = realtimeByRemote.get(remoteId);
  if (!bucket) {
    return;
  }
  bucket.refs.delete(key);
  if (bucket.refs.size === 0) {
    bucket.subscription.stop();
    realtimeByRemote.delete(remoteId);
  }
}

function reconcilePlanRealtimeSubscription(plan: TrackedPlanData): void {
  const ref = syncRefForPlan(plan);
  const key = planKey(ref);
  const nextRemoteId = plan.share?.remoteId;
  const prevRemoteId = remoteByTuple.get(key);

  if (prevRemoteId && prevRemoteId !== nextRemoteId) {
    removeTupleFromRealtimeBucket(prevRemoteId, key);
    remoteByTuple.delete(key);
  }

  if (!nextRemoteId) {
    return;
  }

  if (prevRemoteId === nextRemoteId) {
    return;
  }

  let bucket = realtimeByRemote.get(nextRemoteId);
  if (!bucket) {
    const refs = new Map<string, SyncRef>();
    const subscription = createPlanRealtimeSubscription({
      remoteId: nextRemoteId,
      onSignal: (): void => {
        refs.forEach((bucketRef) => {
          void refreshSharedPlanFromServer(bucketRef).catch(() => undefined);
        });
      },
    });
    bucket = { subscription, refs };
    realtimeByRemote.set(nextRemoteId, bucket);
  }
  bucket.refs.set(key, ref);
  remoteByTuple.set(key, nextRemoteId);
}

export function syncPlanRealtimeSubscription(plan: TrackedPlanData): void {
  reconcilePlanRealtimeSubscription(plan);
}

export function startPlanRealtimeSubscriptionsForInventory(
  inventory: StartupTrackedPlanInventory,
): void {
  for (const entry of inventory) {
    for (const plan of entry.plans) {
      if (plan.share) {
        reconcilePlanRealtimeSubscription(plan);
      }
    }
  }
}

export async function startAllPlanRealtimeSubscriptions(): Promise<void> {
  startPlanRealtimeSubscriptionsForInventory(
    await readStartupTrackedPlanInventory(),
  );
}

export async function initializeSharedPlanStartup(): Promise<void> {
  const inventory = await readStartupTrackedPlanInventory();
  queueSharedPlanSyncForInventory(inventory);
  startPlanRealtimeSubscriptionsForInventory(inventory);
}

export function stopAllPlanRealtimeSubscriptions(): void {
  stopDaemonShareEvents?.();
  stopDaemonShareEvents = null;
  realtimeByRemote.forEach((bucket) => bucket.subscription.stop());
  realtimeByRemote.clear();
  remoteByTuple.clear();
}
