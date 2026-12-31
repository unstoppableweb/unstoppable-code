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
import { desktopPlanOperations } from './plan-operations';
import type * as PlanDiagramHost from './plan-diagram-host';
import {
  outsideTrackedPlansIpcProjection,
  publishDispatchedPlanChange,
} from './plan-update-publisher';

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

let diagramHost: typeof PlanDiagramHost | undefined;
const loadDiagramHost = async (): Promise<typeof PlanDiagramHost> =>
  (diagramHost ??= await import('./plan-diagram-host'));

function isPersonCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.principalId === 'local-desktop-user' ||
    caller.principalId.startsWith('remote-device:')
  );
}

const LATE_RECONCILE_DELAYS_MS = [5_000, 60_000] as const;

const RECONCILE_READ_TIMEOUT_MS = 10_000;

function namesEveryKind(kinds: readonly string[]): boolean {
  return PLAN_DIAGRAM_KINDS.every((kind) => kinds.includes(kind));
}

export function createCorePlanAdapter(): CorePlanAdapter {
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
  const imports = new KeyedOutcomes<{ plan: PlanRecord }>({
    reusedError: keyReused,
    forget,
    max: 16,
  });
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
  async function readCurrent(
    scope: DetectedScope,
  ): Promise<DetectedPlanEntry[]> {
    const bound = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('The detected-plan list read timed out.'));
        bound.abort();
      }, RECONCILE_READ_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        desktopPlanOperations.detectedList(scope, { signal: bound.signal }),
        expired,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function announceCurrent(scope: DetectedScope): Promise<void> {
    const entries = portableDetected(scope, await readCurrent(scope));
    noteAnnounced(scopeKey(scope));
    outsideTrackedPlansIpcProjection(() => {
      publishDispatchedPlanChange({ kind: 'detected', scope, entries });
    });
  }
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
      publishDispatchedPlanChange({ kind: 'detected', scope, entries });
    });
  const reconcile = (scope: DetectedScope): Promise<void> =>
    inOrder(scope, () => announceCurrent(scope));
  const reconcileLater = (scope: DetectedScope): void => {
    for (const delay of LATE_RECONCILE_DELAYS_MS)
      setTimeout(() => {
        void reconcile(scope);
      }, delay).unref();
  };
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
          const listed = await desktopPlanOperations.list(scope);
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
        return isDaemonRoutableCaller(context?.caller)
          ? listPlansInDaemon(scope, inProcess)
          : inProcess();
      },
      'core.plan.get': ({ scope, planId }, context) => {
        const inProcess = async (): Promise<{ plan: PlanRecord | null }> => {
          const plan = await desktopPlanOperations.get({ ...scope, planId });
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
        detected: portableDetected(
          scope,
          await desktopPlanOperations.detectedList(scope),
        ),
      }),
    },
    instructions: {
      'core.plan.create': (params, context) =>
        creates.run(context, params, async () => {
          const stored = await desktopPlanOperations.create({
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
          publishDispatchedPlanChange({
            kind: 'upserted',
            scope: params.scope,
            plan: stored,
          });
          return { plan };
        }),
      'core.plan.update': (params, context) =>
        updates.run(context, params, async () => {
          const stored = await desktopPlanOperations.update({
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
          publishDispatchedPlanChange({
            kind: 'upserted',
            scope: params.scope,
            plan: stored,
          });
          return { plan };
        }),
      'core.plan.delete': (params, context) =>
        deletes.run(context, params, async () => {
          const deleted = await desktopPlanOperations.delete({
            ...params.scope,
            planId: params.planId,
          });
          if (deleted)
            publishDispatchedPlanChange({
              kind: 'removed',
              scope: params.scope,
              planId: params.planId,
            });
          return { deleted };
        }),
      'core.plan.import': (params, context) =>
        imports.run(context, params, async () => {
          const stored = await desktopPlanOperations.import(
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
          publishDispatchedPlanChange({
            kind: 'upserted',
            scope: params.scope,
            plan: stored,
          });
          return { plan };
        }),
      'core.plan.detected.scan': (params, context) =>
        detectedScans.run(context, params, async () => {
          const since = announcedCount;
          const { result: scanned, wasUncertain } = await routed(
            params.scope,
            uncertainKey('scan', context),
            () =>
              scanDetectedPlansOnDaemon(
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
              updateDetectedPlanOnDaemon(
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
            const plan = await desktopPlanOperations.diagramPlan({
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
            const unavailable = await (
              await loadDiagramHost()
            ).planDiagramModelUnavailable();
            if (unavailable !== null)
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: PLAN_DIAGRAM_ERROR_CODES.DIAGRAM_MODEL_UNAVAILABLE,
                message: unavailable,
                details: { reason: 'DIAGRAM_MODEL_UNAVAILABLE' },
                retry: { kind: 'never' },
              });
            if (context.signal.aborted) throw canopyCancelledError();
            const status = (
              await loadDiagramHost()
            ).requestPlanDiagramGeneration(
              plan,
              isPersonCaller(context.caller),
            );
            return { status, revision: plan.latestRevisionNumber };
          });
        return generatePlanDiagramsInDaemon(params, context, inProcess);
      },
    },
  };
}
