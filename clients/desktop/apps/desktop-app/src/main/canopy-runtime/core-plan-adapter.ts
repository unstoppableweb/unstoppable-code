import {
  CanopyOperationError,
  canopyCancelledError,
  canopyInternalError,
} from '@canopy/core-runtime/runtime/errors';
import {
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
} from '@canopy/core-runtime';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import type {
  DetectedPlanEntry,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import {
  DetectedPlanSchema,
  PLAN_DIAGRAM_ERROR_CODES,
  PLAN_DIAGRAM_KINDS,
  PLAN_ERROR_CODES,
  PLAN_RESOURCE,
  type CanopyCallerDescriptor,
  type DetectedPlan,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';
import { toPlanRecord } from '@canopy/core-runtime/plans';
import {
  getPlanInDaemon,
  listPlansInDaemon,
} from '../lib/daemon-plan-read-route';
import {
  scanDetectedPlansOnDaemon,
  updateDetectedPlanOnDaemon,
} from '../lib/daemon-plan-detected-write-route';
import { generatePlanDiagramsInDaemon } from '../lib/daemon-plan-diagram-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import type { DesktopInstructionDefinitions } from './desktop-instruction-definitions';
import type { DesktopQueryDefinitions } from './desktop-query-definitions';
import {
  desktopPlanOperations,
  type DesktopPlanOperations,
} from './plan-operations';
import type * as PlanDiagramHost from './plan-diagram-host';
import {
  outsideTrackedPlansIpcProjection,
  publishDispatchedPlanChange,
  type DispatchedPlanChange,
} from './plan-update-publisher';

/*
 * Registers the tracked-plan lifecycle of `core.plan.*` on the desktop
 * dispatcher (CAN-4165 PR 3b-2): list, get, create, update and delete over
 * the plan engine behind plan-persistence, and import (PR 5a) over plan-import.
 * The `tracked-plans:*` IPC handlers, and Remote Control through them, reach
 * plans only through these operations, but for the import channel's browse
 * branch, whose dialog-picked file has no worktree path. The detected-plan
 * list reads the daemon, and the scan and update run there only: the daemon
 * is the detected-plans file's only writer (CAN-9910). A detected-plan write
 * from another binding reaches every window (PR 7c).
 */

type PlanQueryName =
  | 'core.plan.list'
  | 'core.plan.get'
  | 'core.plan.detected.list';
type PlanInstructionName =
  | 'core.plan.create'
  | 'core.plan.update'
  | 'core.plan.delete'
  | 'core.plan.import'
  | 'core.plan.detected.scan'
  | 'core.plan.detected.update'
  | 'core.plan.diagram.generate';

export interface CorePlanAdapter {
  queries: Pick<
    CanopyDispatcherHandlerMap<DesktopQueryDefinitions>,
    PlanQueryName
  >;
  instructions: Pick<
    CanopyDispatcherInstructionHandlerMap<DesktopInstructionDefinitions>,
    PlanInstructionName
  >;
}

function unreadablePlan(scope: {
  projectId: string;
  worktreeId: string;
}): void {
  logMainProcessWarn('[tracked-plans] a stored plan is not a portable record', {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
  });
}

/** Stored entries as portable records; one that doesn't fit is left out. */
function portableDetected(
  scope: { projectId: string; worktreeId: string },
  entries: DetectedPlanEntry[],
): DetectedPlan[] {
  const detected: DetectedPlan[] = [];
  for (const entry of entries) {
    const parsed = DetectedPlanSchema.safeParse(entry);
    if (parsed.success) detected.push(parsed.data);
  }
  if (detected.length < entries.length)
    logMainProcessWarn(
      '[detected-plans] a stored entry is not a portable record',
      { projectId: scope.projectId, worktreeId: scope.worktreeId },
    );
  return detected;
}

/** A plan this write just stored; it always fits the portable record. */
function writtenRecord(plan: TrackedPlanData): PlanRecord {
  const record = toPlanRecord(plan);
  if (!record) throw canopyInternalError('The written plan could not be read.');
  return record;
}

function keyReused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

/** Diagram generation, as the desktop diagram scheduler serves it. */
export interface PlanDiagramRequests {
  /** Why no harness serves the configured diagram model, or null. */
  modelUnavailable(): Promise<string | null>;
  request(
    plan: TrackedPlanData,
    attended: boolean,
  ): Promise<'started' | 'queued'>;
}

// The host pulls in the generators and helper runs, which import the
// dispatcher's own graph; loading it on first use keeps that out of a cycle.
let diagramHost: typeof PlanDiagramHost | undefined;
const loadDiagramHost = async (): Promise<typeof PlanDiagramHost> =>
  (diagramHost ??= await import('./plan-diagram-host'));
const desktopPlanDiagrams: PlanDiagramRequests = {
  modelUnavailable: async () =>
    (await loadDiagramHost()).planDiagramModelUnavailable(),
  request: async (plan, attended) =>
    (await loadDiagramHost()).requestPlanDiagramGeneration(plan, attended),
};

/** The detected-plan writes, which the daemon serves (CAN-9910). */
export interface DetectedPlanWrites {
  scan: typeof scanDetectedPlansOnDaemon;
  update: typeof updateDetectedPlanOnDaemon;
}

export interface CorePlanAdapterOptions {
  operations?: DesktopPlanOperations;
  publish?: (change: DispatchedPlanChange) => void;
  diagrams?: PlanDiagramRequests;
  detectedWrites?: DetectedPlanWrites;
  /** When a lost reply's worktree reads its list again; tests shorten it. */
  lateReconcileDelaysMs?: readonly number[];
  /** How long a fresh read of a worktree's list may hold its announcements. */
  reconcileReadTimeoutMs?: number;
}

/**
 * Whether a person asked: the desktop window's user, or a paired controller
 * acting as its own device. Only their requests may fall back to AI Credits
 * for lack of a native login; every other principal, whatever its
 * `initiationSource`, is a background caller.
 */
function isPersonCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.principalId === 'local-desktop-user' ||
    caller.principalId.startsWith('remote-device:')
  );
}

/**
 * When the windows hear a detected list again after a lost reply: a write
 * the daemon was still running (a scan's checkout probes can take up to
 * 30 s per repository) commits within these in practice (CAN-9910).
 */
const LATE_RECONCILE_DELAYS_MS = [5_000, 60_000] as const;

/**
 * How long a fresh read of a worktree's list may hold that worktree's
 * announcements. The daemon's list query carries no deadline, so a read that
 * never answers would otherwise hold every later write's reply and window
 * push; past this the read is dropped, nothing is announced for it, and the
 * next announcement runs (CAN-9910).
 */
const RECONCILE_READ_TIMEOUT_MS = 10_000;

/** Whether `kinds` names every diagram kind, which is all this version serves. */
function namesEveryKind(kinds: readonly string[]): boolean {
  return PLAN_DIAGRAM_KINDS.every((kind) => kinds.includes(kind));
}

export function createCorePlanAdapter(
  options: CorePlanAdapterOptions = {},
): CorePlanAdapter {
  const {
    operations = desktopPlanOperations,
    publish = publishDispatchedPlanChange,
    diagrams = desktopPlanDiagrams,
    detectedWrites = {
      scan: scanDetectedPlansOnDaemon,
      update: updateDetectedPlanOnDaemon,
    },
    lateReconcileDelaysMs = LATE_RECONCILE_DELAYS_MS,
    reconcileReadTimeoutMs = RECONCILE_READ_TIMEOUT_MS,
  } = options;
  // Production (default ports) routes local desktop window diagram generation
  // requests through core-daemon on macOS, Linux, and Windows (CAN-9910).
  // Tests injecting custom ports run them directly.
  const useDaemonDiagramRoute =
    options.operations === undefined &&
    options.publish === undefined &&
    options.diagrams === undefined &&
    options.detectedWrites === undefined;
  // A repeat under the same caller and key answers the first outcome without
  // writing again; a failed attempt may be retried under its key.
  const forget = (): boolean => true;
  const creates = new KeyedOutcomes<{ plan: PlanRecord }>({
    reusedError: keyReused,
    forget,
  });
  const updates = new KeyedOutcomes<{ plan: PlanRecord | null }>({
    reusedError: keyReused,
    forget,
  });
  const deletes = new KeyedOutcomes<{ deleted: boolean }>({
    reusedError: keyReused,
    forget,
  });
  // An import answers the whole document, and the channel keys every call
  // afresh, so only the recent outcomes a retry could replay are kept.
  // shortcut: a count cap, not a byte budget; CAN-7633 adds one for all writes.
  const imports = new KeyedOutcomes<{ plan: PlanRecord }>({
    reusedError: keyReused,
    forget,
    max: 16,
  });
  // Each answers the whole detected list, and the channels key every call
  // afresh, so only the recent outcomes a retry could replay are kept. 256
  // covers a same-key retry's window with room: the relay admits 32 calls per
  // window, and the banner sends every pending dismissal at once, so many
  // other detected writes can commit before a lost reply's retry lands. A
  // replay here answers without announcing the change again; the daemon keys
  // the write itself, so a retry this process did not keep replays there.
  // shortcut: a count cap, not a byte budget; CAN-7633 adds one for all writes.
  const detectedScans = new KeyedOutcomes<{
    detected: DetectedPlan[];
    newlyDetected: DetectedPlan[];
  }>({ reusedError: keyReused, forget, max: 256 });
  const detectedUpdates = new KeyedOutcomes<{ detected: DetectedPlan[] }>({
    reusedError: keyReused,
    forget,
    max: 256,
  });
  type DetectedScope = { projectId: string; worktreeId: string };
  // The writes whose outcome is uncertain: sent, then their reply lost or
  // their lease fenced. A same-key retry may replay a list the daemon kept
  // from before later writes, so the windows never hear a replay; they hear
  // the list as it is now. A key stays until a retry of it succeeds.
  // Bounded as the replays are (CAN-9910).
  const uncertain = new Set<string>();
  const uncertainKey = (
    operation: 'scan' | 'update',
    context: {
      caller: { principalId: string };
      metadata: { idempotencyKey?: string };
    },
  ): string | undefined =>
    context.metadata.idempotencyKey === undefined
      ? undefined
      : `${operation}\0${context.caller.principalId}\0${context.metadata.idempotencyKey}`;
  const scopeKey = (scope: DetectedScope): string =>
    `${scope.projectId}\0${scope.worktreeId}`;
  // Each list announced, numbered, and per worktree the last one: a write
  // whose worktree heard another list after the write was sent may answer a
  // list older than that one, so its windows hear the list as it is now
  // instead (CAN-9910). A worktree dropped from the bounded map counts as
  // announced at the latest number dropped, which only costs a fresh read.
  let announcedCount = 0;
  let forgottenAnnouncement = 0;
  const lastAnnouncement = new Map<string, number>();
  const noteAnnounced = (key: string): void => {
    announcedCount += 1;
    lastAnnouncement.delete(key);
    lastAnnouncement.set(key, announcedCount);
    if (lastAnnouncement.size > 1_024)
      for (const [oldest, at] of lastAnnouncement) {
        lastAnnouncement.delete(oldest);
        forgottenAnnouncement = Math.max(forgottenAnnouncement, at);
        break;
      }
  };
  const announcedSince = (key: string, since: number): boolean =>
    (lastAnnouncement.get(key) ?? forgottenAnnouncement) > since;
  // Each worktree's announcements run one at a time, in the order the
  // writes settle, so a fresh read never lands after a newer write's list.
  const announcing = new Map<string, Promise<void>>();
  function inOrder(
    scope: DetectedScope,
    task: () => Promise<void>,
  ): Promise<void> {
    const key = scopeKey(scope);
    const next = (announcing.get(key) ?? Promise.resolve())
      .then(task)
      .catch(() => undefined);
    announcing.set(key, next);
    void next.then(() => {
      if (announcing.get(key) === next) announcing.delete(key);
    });
    return next;
  }
  /**
   * The worktree's list as it is now, or a refusal once the read has run
   * past its bound; a late answer is dropped, never announced. The bound
   * also aborts the read, so its daemon request is released, not left
   * pending until the session closes.
   */
  async function readCurrent(
    scope: DetectedScope,
  ): Promise<DetectedPlanEntry[]> {
    const bound = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Settled first, so the abort's own refusal never answers instead.
        reject(new Error('The detected-plan list read timed out.'));
        bound.abort();
      }, reconcileReadTimeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        operations.detectedList(scope, { signal: bound.signal }),
        expired,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  /**
   * Announces the list as it is now to every window; nothing is announced
   * if it can't be read in time. Runs inside the worktree's turn.
   */
  async function announceCurrent(scope: DetectedScope): Promise<void> {
    const entries = portableDetected(scope, await readCurrent(scope));
    noteAnnounced(scopeKey(scope));
    // The channel that asked pushes only a write it answered, so the
    // current list reaches every window from here.
    outsideTrackedPlansIpcProjection(() => {
      publish({ kind: 'detected', scope, entries });
    });
  }
  /**
   * Announces a committed write's list, sent when `since` was the latest
   * announcement. If the worktree heard another list after that, this reply
   * may be older than it, so the windows hear the list as it is now.
   */
  const announce = (
    scope: DetectedScope,
    entries: DetectedPlan[],
    since: number,
  ): Promise<void> =>
    inOrder(scope, async () => {
      const key = scopeKey(scope);
      if (announcedSince(key, since)) {
        await announceCurrent(scope);
        return;
      }
      noteAnnounced(key);
      publish({ kind: 'detected', scope, entries });
    });
  /** The list as it is now; nothing is announced if it can't be read. */
  const reconcile = (scope: DetectedScope): Promise<void> =>
    inOrder(scope, () => announceCurrent(scope));
  /**
   * After a lost reply the daemon may still be running the write (a scan's
   * checkout probes), so the list is read again later too: a write that
   * commits after the first read still reaches the windows.
   */
  const reconcileLater = (scope: DetectedScope): void => {
    for (const delay of lateReconcileDelaysMs)
      setTimeout(() => {
        void reconcile(scope);
      }, delay).unref();
  };
  /** Runs a routed write; an uncertain outcome reconciles the windows. */
  async function routed<T>(
    scope: DetectedScope,
    key: string | undefined,
    send: () => Promise<T>,
  ): Promise<{ result: T; wasUncertain: boolean }> {
    try {
      const result = await send();
      const wasUncertain = key !== undefined && uncertain.delete(key);
      return { result, wasUncertain };
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.retry.kind === 'same_idempotency_key'
      ) {
        if (key !== undefined) {
          uncertain.delete(key);
          uncertain.add(key);
          if (uncertain.size > 256)
            for (const oldest of uncertain) {
              uncertain.delete(oldest);
              break;
            }
        }
        // The write may have landed: the windows hear what is saved now,
        // and again once a write still running would have committed.
        void reconcile(scope);
        reconcileLater(scope);
      }
      throw error;
    }
  }
  const diagramRequests = new KeyedOutcomes<{
    status: 'started' | 'queued' | 'missing';
    revision?: number;
  }>({ reusedError: keyReused, forget });
  return {
    queries: {
      'core.plan.list': ({ scope }, context) => {
        const inProcess = async (): Promise<{
          plans: PlanRecord[];
          skipped?: number;
        }> => {
          const listed = await operations.list(scope);
          const plans: PlanRecord[] = [];
          for (const plan of listed.plans) {
            const record = toPlanRecord(plan);
            if (record) plans.push(record);
          }
          const unportable = listed.plans.length - plans.length;
          if (unportable > 0) unreadablePlan(scope);
          const skipped = (listed.skipped ?? 0) + unportable;
          return skipped > 0 ? { plans, skipped } : { plans };
        };
        // Only main's own renderer window caller takes the daemon route.
        return isDaemonRoutableCaller(context?.caller)
          ? listPlansInDaemon(scope, inProcess)
          : inProcess();
      },
      'core.plan.get': ({ scope, planId }, context) => {
        const inProcess = async (): Promise<{ plan: PlanRecord | null }> => {
          const plan = await operations.get({ ...scope, planId });
          if (!plan) return { plan: null };
          const record = toPlanRecord(plan);
          if (!record) unreadablePlan(scope);
          return { plan: record };
        };
        return isDaemonRoutableCaller(context?.caller)
          ? getPlanInDaemon(scope, planId, inProcess)
          : inProcess();
      },
      'core.plan.detected.list': async ({ scope }) => ({
        detected: portableDetected(scope, await operations.detectedList(scope)),
      }),
    },
    instructions: {
      'core.plan.create': (params, context) =>
        creates.run(context, params, async () => {
          const stored = await operations.create({
            projectId: params.scope.projectId,
            worktreeId: params.scope.worktreeId,
            source: params.source,
            content: params.content,
            title: params.title,
            id: params.planId,
            proposalRequestId: params.proposalRequestId,
            reviewStatus: params.reviewStatus,
            linkedExecutionId: params.linkedExecutionId,
            chatId: params.chatId,
            sourceFilePath: params.sourceFilePath,
            sourceRepoId: params.sourceRepoId,
            initiationSource: params.initiationSource,
          });
          const plan = writtenRecord(stored);
          publish({ kind: 'upserted', scope: params.scope, plan: stored });
          return { plan };
        }),
      'core.plan.update': (params, context) =>
        updates.run(context, params, async () => {
          const stored = await operations.update({
            projectId: params.scope.projectId,
            worktreeId: params.scope.worktreeId,
            planId: params.planId,
            expectedRevision: params.expectedRevision,
            expectedSource: params.expectedSource,
            expectedReviewStatus: params.expectedReviewStatus,
            proposalRequestId: params.proposalRequestId,
            content: params.content,
            title: params.title,
            source: params.source,
            reviewStatus: params.reviewStatus,
            linkedExecutionId: params.linkedExecutionId,
            approvedAt: params.approvedAt,
            dismissedAt: params.dismissedAt,
            hidden: params.hidden,
            chatId: params.chatId,
            lastEditSource: params.lastEditSource,
            initiationSource: params.initiationSource,
          });
          if (!stored) return { plan: null };
          const plan = writtenRecord(stored);
          publish({ kind: 'upserted', scope: params.scope, plan: stored });
          return { plan };
        }),
      'core.plan.delete': (params, context) =>
        deletes.run(context, params, async () => {
          const deleted = await operations.delete({
            ...params.scope,
            planId: params.planId,
          });
          if (deleted)
            publish({
              kind: 'removed',
              scope: params.scope,
              planId: params.planId,
            });
          return { deleted };
        }),
      'core.plan.import': (params, context) =>
        imports.run(context, params, async () => {
          const stored = await operations.import(
            {
              projectId: params.scope.projectId,
              worktreeId: params.scope.worktreeId,
              repoId: params.repoId,
              filePath: params.path,
              initiationSource: params.initiationSource,
            },
            {
              caller: context.caller,
              idempotencyKey: context.metadata.idempotencyKey,
              signal: context.signal,
              deadlineAt: context.metadata.deadlineAt,
            },
          );
          const plan = writtenRecord(stored);
          publish({ kind: 'upserted', scope: params.scope, plan: stored });
          return { plan };
        }),
      // Sent with the caller's key bound to its principal, so a same-key
      // retry this process no longer keeps answers the first outcome there.
      'core.plan.detected.scan': (params, context) =>
        detectedScans.run(context, params, async () => {
          const since = announcedCount;
          const { result: scanned, wasUncertain } = await routed(
            params.scope,
            uncertainKey('scan', context),
            () =>
              detectedWrites.scan(
                params,
                context.caller,
                context.metadata.idempotencyKey,
                context.signal,
                context.metadata.deadlineAt,
              ),
          );
          if (wasUncertain) await reconcile(params.scope);
          else if (scanned.newlyDetected.length > 0)
            await announce(params.scope, scanned.detected, since);
          return scanned;
        }),
      'core.plan.detected.update': (params, context) =>
        detectedUpdates.run(context, params, async () => {
          const since = announcedCount;
          const { result: updated, wasUncertain } = await routed(
            params.scope,
            uncertainKey('update', context),
            () =>
              detectedWrites.update(
                params,
                context.caller,
                context.metadata.idempotencyKey,
                context.signal,
                context.metadata.deadlineAt,
              ),
          );
          if (wasUncertain) await reconcile(params.scope);
          else await announce(params.scope, updated.detected, since);
          return updated;
        }),
      'core.plan.diagram.generate': (params, context) => {
        const inProcess = (): Promise<{
          status: 'started' | 'queued' | 'missing';
          revision?: number;
        }> =>
          diagramRequests.run(context, params, async () => {
            if (params.kinds !== undefined && !namesEveryKind(params.kinds))
              throw new CanopyOperationError({
                kind: 'invalid_argument',
                message:
                  'Diagrams are generated for every kind a plan qualifies for; a subset of kinds is not served yet.',
                retry: { kind: 'never' },
              });
            const plan = await operations.diagramPlan({
              ...params.scope,
              planId: params.planId,
            });
            if (!plan) return { status: 'missing' };
            if (
              params.expectedRevision !== undefined &&
              params.expectedRevision !== plan.latestRevisionNumber
            )
              throw new CanopyOperationError({
                kind: 'conflict',
                code: PLAN_ERROR_CODES.REVISION_CONFLICT,
                message: 'The plan changed since it was read.',
                details: {
                  reason: 'REVISION_CONFLICT',
                  currentRevision: plan.latestRevisionNumber,
                },
                retry: { kind: 'after_refresh', resource: PLAN_RESOURCE },
              });
            const unavailable = await diagrams.modelUnavailable();
            if (unavailable !== null)
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: PLAN_DIAGRAM_ERROR_CODES.DIAGRAM_MODEL_UNAVAILABLE,
                message: unavailable,
                details: { reason: 'DIAGRAM_MODEL_UNAVAILABLE' },
                retry: { kind: 'never' },
              });
            // The dispatcher has already answered an aborted or late caller;
            // its request must not still schedule a generation. Only the loaded
            // host's settled promise runs between this check and the schedule.
            if (context.signal.aborted) throw canopyCancelledError();
            const status = await diagrams.request(
              plan,
              isPersonCaller(context.caller),
            );
            return { status, revision: plan.latestRevisionNumber };
          });
        return useDaemonDiagramRoute
          ? generatePlanDiagramsInDaemon(params, context, inProcess)
          : inProcess();
      },
    },
  };
}
