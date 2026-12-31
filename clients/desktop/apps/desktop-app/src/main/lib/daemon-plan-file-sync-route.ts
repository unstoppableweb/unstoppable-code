import { randomUUID } from 'node:crypto';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  IPC_CHANNELS,
  isTrackedPlanData,
  type PendingSystemInstruction,
  type PlanFileInstructionPurpose,
} from '@canopy/desktop-shared/types';
import type { PlanRecord } from '@canopy/protocol/canopy-core';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  beginPlanFileTurnLeaseInDaemon,
  endPlanFileTurnLeaseInDaemon,
  forgetPlanFileInDaemon,
  materializePlanFileInDaemon,
  preparePlanFileSystemInstructionInDaemon,
  setPlanFileVisibilityInDaemon,
  subscribePlanFileEventsInDaemon,
} from '../canopy-runtime/electron-daemon-plan-file-sync-access';
import { withDaemonCommitGuard } from './daemon-commit-guard';
import { logMainProcessError } from './main-process-logging';
import { announcePlanFileRevision } from './plan-persistence';
import { getPlanExplorePlanFilePath } from './paths';
import { hasTrackedPlanStorage } from './tracked-plan-scope';
import { sendToWindow, type SendableBrowserWindow } from './window-send';

export const DAEMON_PLAN_FILE_SYNC_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export interface DaemonPlanFileRouteScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonPlanFileRouteRef extends DaemonPlanFileRouteScope {
  readonly planId: string;
}

export interface DaemonPlanFileMaterialized {
  readonly filePath: string;
  readonly title: string;
  readonly latestRevisionNumber: number;
}

export interface DaemonPlanFileTurnLeaseHandle {
  end(): void;
}

export interface PreparePlanFileInstructionRouteOptions {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
  readonly purpose?: PlanFileInstructionPurpose;
  readonly viewedRevisionNumber?: number;
  readonly flush?: boolean;
  readonly canWrite?: () => boolean;
  readonly skipEdited?: boolean;
  readonly revisionNumber?: number;
}

function scopeKeyOf(scope: DaemonPlanFileRouteScope): string {
  return JSON.stringify([
    scope.projectId,
    worktreeStorageKey(scope.projectId, scope.worktreeId),
  ]);
}

let getWindowFn: () => SendableBrowserWindow | null = () => null;
let eventsAbort: AbortController | null = null;
let retryEvents: ReturnType<typeof setTimeout> | undefined;
const published = new Map<string, number>();
const visiblePlans = new Map<
  string,
  { ref: DaemonPlanFileRouteRef; ownerId: string }
>();
interface ActiveTurn {
  readonly turnKey: string;
  readonly scope: DaemonPlanFileRouteScope;
  readonly leaseId: string;
  readonly predecessors: Set<string>;
  pending?: Promise<void>;
  admitted: boolean;
}
const turns = new Map<string, ActiveTurn>();
const RETRY_MS = 500;
let connectionGeneration = 0;

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPlanFileSync(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return (
    platform !== null &&
    DAEMON_PLAN_FILE_SYNC_PLATFORMS[platform] &&
    !getElectronDaemonHealth().isLatched()
  );
}

function unavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'never' },
  });
}

function publishUpdatedPlan(
  scope: DaemonPlanFileRouteScope,
  plan: PlanRecord | undefined,
): void {
  if (!plan || !isTrackedPlanData(plan)) return;
  const key = JSON.stringify([
    plan.projectId,
    plan.worktreeId,
    plan.id,
    plan.createdAt,
  ]);
  if ((published.get(key) ?? 0) >= plan.latestRevisionNumber) return;
  published.set(key, plan.latestRevisionNumber);
  if (published.size > 1024) {
    const oldest = published.keys().next();
    if (!oldest.done) published.delete(oldest.value);
  }
  void announcePlanFileRevision(plan).catch((error: unknown) =>
    logMainProcessError('Failed to announce a plan file revision', error),
  );
  sendToWindow(getWindowFn(), IPC_CHANNELS.trackedPlansUpdated, {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    plan,
  });
}

function retry(run: () => void): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, RETRY_MS);
  timer.unref?.();
  return timer;
}

const loggedRetries = new Set<string>();

function logRetriedFailure(key: string, message: string, error: unknown): void {
  if (loggedRetries.has(key)) return;
  loggedRetries.add(key);
  logMainProcessError(message, error);
}

function acquire(turn: ActiveTurn): Promise<void> {
  if (turn.pending) return turn.pending;
  if (turn.admitted || turns.get(turn.turnKey) !== turn)
    return Promise.resolve();
  const { turnKey, scope, leaseId } = turn;
  const generation = connectionGeneration;
  const pending = beginPlanFileTurnLeaseInDaemon(
    { ...scope, turnKey, leaseId },
    undefined,
    reconcileConnection,
  )
    .then(({ active }) => {
      if (!active || generation !== connectionGeneration)
        throw unavailableError();
      turn.predecessors.clear();
      turn.admitted = true;
      loggedRetries.delete(leaseId);
    })
    .finally(() => {
      turn.pending = undefined;
      if (turns.get(turnKey) === turn && !turn.admitted)
        retry(() => beginInBackground(turn));
    });
  turn.pending = pending;
  return pending;
}

function beginInBackground(turn: ActiveTurn): void {
  void acquire(turn).catch((error: unknown) => {
    if (turns.get(turn.turnKey) !== turn) return;
    logRetriedFailure(
      turn.leaseId,
      'Failed to acquire a plan turn lease',
      error,
    );
  });
}

function release(leaseId: string, generation = connectionGeneration): void {
  if (generation !== connectionGeneration) return;
  void endPlanFileTurnLeaseInDaemon({ leaseId }).catch(() => {
    retry(() => release(leaseId, generation));
  });
}

async function settleScopeTurnBegins(
  scope: DaemonPlanFileRouteScope,
): Promise<boolean> {
  const key = scopeKeyOf(scope);
  for (;;) {
    const pending = Array.from(turns.values()).filter(
      (turn) => !turn.admitted && scopeKeyOf(turn.scope) === key,
    );
    if (pending.length === 0) return true;
    const settled = await Promise.allSettled(pending.map(acquire));
    if (settled.some((outcome) => outcome.status === 'rejected')) return false;
  }
}

function applyReportedEdit(ref: DaemonPlanFileRouteRef): void {
  if (!hasTrackedPlanStorage(ref.projectId)) return;
  void materializePlanFileOnDaemon(ref, {
    flush: true,
    applyEditOnly: true,
  }).catch((error: unknown) =>
    logMainProcessError(
      `Failed to apply a plan file edit for ${ref.worktreeId} plan ${ref.planId}`,
      error,
    ),
  );
}

function reconcileConnection(): void {
  connectionGeneration += 1;
  for (const turn of turns.values()) {
    turn.admitted = false;
    beginInBackground(turn);
  }
  restoreVisibility();
}

function restoreVisibility(): void {
  for (const { ref, ownerId } of visiblePlans.values()) {
    setPlanFileVisibilityOnDaemon(ref, ownerId, true);
  }
}

function ensureEventsSubscription(): void {
  if (eventsAbort || retryEvents) return;
  const restart = (): void => {
    retryEvents = retry(() => {
      retryEvents = undefined;
      ensureEventsSubscription();
    });
  };
  if (!selectDaemonPlanFileSync()) {
    restart();
    return;
  }
  const controller = new AbortController();
  eventsAbort = controller;
  const ended = (): void => {
    if (eventsAbort !== controller) return;
    eventsAbort = null;
    controller.abort();
    restart();
  };
  void subscribePlanFileEventsInDaemon(
    (event) => {
      if (event.kind === 'plan_file_edited') applyReportedEdit(event);
      else publishUpdatedPlan(event, event.plan);
    },
    controller.signal,
    ended,
  ).then((close) => {
    if (controller.signal.aborted) close();
    else {
      controller.signal.addEventListener('abort', close, { once: true });
      restoreVisibility();
    }
  }, ended);
}

export function configureDaemonPlanFileSyncWindow(
  getWindow: () => SendableBrowserWindow | null,
): void {
  getWindowFn = getWindow;
  ensureEventsSubscription();
}

export async function preparePlanFileSystemInstructionOnDaemon(
  options: PreparePlanFileInstructionRouteOptions,
): Promise<PendingSystemInstruction | null> {
  if (!selectDaemonPlanFileSync()) {
    throw unavailableError();
  }
  const leased = await settleScopeTurnBegins(options);
  if (options.canWrite?.() === false) return null;
  const result = await withDaemonCommitGuard(options.canWrite, (signal) =>
    preparePlanFileSystemInstructionInDaemon(
      {
        projectId: options.projectId,
        worktreeId: options.worktreeId,
        planId: options.planId,
        ...(options.purpose !== undefined && { purpose: options.purpose }),
        ...(options.viewedRevisionNumber !== undefined && {
          viewedRevisionNumber: options.viewedRevisionNumber,
        }),
        ...(leased
          ? options.flush !== undefined && { flush: options.flush }
          : { flush: false }),
        allowWrite: true,
        ...(options.skipEdited !== undefined && {
          skipEdited: options.skipEdited,
        }),
        ...(options.revisionNumber !== undefined && {
          revisionNumber: options.revisionNumber,
        }),
      },
      signal,
    ),
  ).catch((error: unknown) => {
    if (options.canWrite?.() === false) return null;
    throw error;
  });
  if (!result) return null;
  publishUpdatedPlan(
    { projectId: options.projectId, worktreeId: options.worktreeId },
    result.updatedPlan,
  );
  if (options.canWrite && !options.canWrite()) {
    return null;
  }
  return result.instruction ?? null;
}

export async function materializePlanFileOnDaemon(
  ref: DaemonPlanFileRouteRef,
  options: {
    readonly flush: boolean;
    readonly canWrite?: () => boolean;
    readonly skipEdited?: boolean;
    readonly revisionNumber?: number;
    readonly applyEditOnly?: boolean;
  },
): Promise<DaemonPlanFileMaterialized | null> {
  if (!selectDaemonPlanFileSync()) {
    throw unavailableError();
  }
  const leased = await settleScopeTurnBegins(ref);
  if (options.canWrite?.() === false) return null;
  const result = await withDaemonCommitGuard(options.canWrite, (signal) =>
    materializePlanFileInDaemon(
      {
        projectId: ref.projectId,
        worktreeId: ref.worktreeId,
        planId: ref.planId,
        flush: options.flush && leased,
        allowWrite: true,
        ...(options.skipEdited !== undefined && {
          skipEdited: options.skipEdited,
        }),
        ...(options.revisionNumber !== undefined && {
          revisionNumber: options.revisionNumber,
        }),
        ...(options.applyEditOnly === true && { applyEditOnly: true }),
      },
      signal,
    ),
  ).catch((error: unknown) => {
    if (options.canWrite?.() === false) return null;
    throw error;
  });
  if (!result) return null;
  publishUpdatedPlan(ref, result.updatedPlan);
  if (!result.materialized) return null;
  if (options.canWrite && !options.canWrite()) return null;
  const filePath = getPlanExplorePlanFilePath(
    ref.projectId,
    ref.worktreeId,
    ref.planId,
  );
  return {
    filePath,
    title: result.materialized.title,
    latestRevisionNumber: result.materialized.latestRevisionNumber,
  };
}

export function beginPlanTurnLeaseOnDaemon(
  turnKey: string,
  scope: DaemonPlanFileRouteScope,
): DaemonPlanFileTurnLeaseHandle {
  if (!hasTrackedPlanStorage(scope.projectId)) return { end: () => undefined };
  ensureEventsSubscription();
  const previous = turns.get(turnKey);
  const turn: ActiveTurn = {
    turnKey,
    scope,
    leaseId: randomUUID(),
    predecessors: new Set(previous?.predecessors),
    admitted: false,
  };
  if (previous) {
    turn.predecessors.add(previous.leaseId);
    loggedRetries.delete(previous.leaseId);
  }
  turns.set(turnKey, turn);
  if (previous?.pending) {
    turn.pending = previous.pending
      .catch(() => undefined)
      .then(() => {
        turn.pending = undefined;
        if (!turns.has(turnKey)) return;
        return acquire(turn);
      });
  }
  beginInBackground(turn);
  return {
    end: () => {
      if (turns.get(turnKey) !== turn) return;
      turns.delete(turnKey);
      loggedRetries.delete(turn.leaseId);
      const finish = (): void => {
        for (const id of turn.predecessors) release(id);
        release(turn.leaseId);
      };
      if (turn.pending) void turn.pending.then(finish, finish);
      else finish();
    },
  };
}

export function setPlanFileVisibilityOnDaemon(
  ref: DaemonPlanFileRouteRef,
  ownerId: string,
  visible: boolean,
): void {
  if (!hasTrackedPlanStorage(ref.projectId)) return;
  const key = JSON.stringify([
    ref.projectId,
    ref.worktreeId,
    ref.planId,
    ownerId,
  ]);
  if (visible) visiblePlans.set(key, { ref, ownerId });
  else visiblePlans.delete(key);
  ensureEventsSubscription();
  void setPlanFileVisibilityInDaemon(
    {
      projectId: ref.projectId,
      worktreeId: ref.worktreeId,
      planId: ref.planId,
      ownerId,
      visible,
    },
    undefined,
    reconcileConnection,
  ).then(
    () => loggedRetries.delete(key),
    (error: unknown) => {
      retry(() => {
        if (visiblePlans.has(key) === visible)
          setPlanFileVisibilityOnDaemon(ref, ownerId, visible);
      });
      logRetriedFailure(
        key,
        `Daemon plan visibility update failed for ${ref.worktreeId} plan ${ref.planId}`,
        error,
      );
    },
  );
}

export function forgetPlanFileOnDaemon(
  scope: DaemonPlanFileRouteScope,
  planId?: string,
): void {
  for (const [key, { ref }] of visiblePlans) {
    if (
      scope.projectId === ref.projectId &&
      scope.worktreeId === ref.worktreeId &&
      (planId === undefined || planId === ref.planId)
    )
      visiblePlans.delete(key);
  }
  if (!selectDaemonPlanFileSync()) return;
  void forgetPlanFileInDaemon({
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    ...(planId !== undefined && { planId }),
  }).catch((error: unknown) => {
    logMainProcessError(
      `Daemon plan file forget failed for ${scope.worktreeId}`,
      error,
    );
  });
}
