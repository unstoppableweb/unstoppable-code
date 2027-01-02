import { randomUUID } from 'node:crypto';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import { worktreeDataFenceKey } from '@canopy/core-runtime/node/filesystem/worktree-fence-key';
import { createPlanEngine } from '@canopy/core-runtime/node/plans';
import { createDaemonTrackedPlansPathResolver } from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import {
  createCorePlanFileSyncModule,
  type CorePlanFileSyncModuleHandle,
  type DaemonPlanFileScope,
  type DaemonPlanFileStoreHost,
} from '@canopy/core-runtime/node/plans/plan-file-sync';
import { toPlanRecord, toTrackedPlan } from '@canopy/core-runtime/plans';
import {
  PLAN_GRANTS,
  PlanFileCheckResultSchema,
  PlanWriteResultSchema,
  type CanopyCallerDescriptor,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';

export interface DaemonPlanFileSyncOptions {
  readonly dataRoot: string;
  readonly dispatcher: () => CanopyDispatcher;
  readonly caller: CanopyCallerDescriptor;
  readonly connectionForLease?: (leaseId: string) => string | null;
  readonly brandDisplayName: string;
  readonly admitKey?: (key: string) => () => void;
  readonly onError?: (message: string, error: unknown) => void;
  readonly refreshDebounceMs?: number;
  readonly visibilityPollIntervalMs?: number;
}

export interface DaemonPlanFileSyncHandle extends CorePlanFileSyncModuleHandle {
  readonly checkWorktree: (scope: DaemonPlanFileScope) => void;
  readonly checkRefusedSaves: () => void;
}

export function createDaemonPlanFileSyncModule(
  options: DaemonPlanFileSyncOptions,
): DaemonPlanFileSyncHandle {
  const statePath = createDaemonTrackedPlansPathResolver(options.dataRoot);
  const admitKey = options.admitKey;
  const engine = createPlanEngine({ statePath });
  const refused = new Map<string, DaemonPlanFileScope>();
  const noteRefused = ({
    projectId,
    worktreeId,
  }: DaemonPlanFileScope): void => {
    refused.set(JSON.stringify([projectId, worktreeId]), {
      projectId,
      worktreeId,
    });
  };
  const toRecord = (
    plan: Awaited<ReturnType<typeof engine.get>>,
  ): PlanRecord | null => {
    const tracked = toTrackedPlan(plan);
    return tracked ? toPlanRecord(tracked) : null;
  };

  const host: DaemonPlanFileStoreHost = {
    dataRoot: options.dataRoot,
    brandDisplayName: options.brandDisplayName,
    platform: process.platform,
    connectionForLease: options.connectionForLease,
    ...(admitKey && {
      admit: (scope: DaemonPlanFileScope): (() => void) => {
        try {
          return admitKey(
            worktreeDataFenceKey(scope.projectId, scope.worktreeId),
          );
        } catch (error) {
          noteRefused(scope);
          throw error;
        }
      },
    }),
    checkFile: async (sample) =>
      PlanFileCheckResultSchema.parse(
        await options.dispatcher().query('core.plan.file.check', sample, {
          caller: { ...options.caller, grants: [PLAN_GRANTS.read] },
        }),
      ),
    watchFile: (params, check) => {
      const controller = new AbortController();
      void options
        .dispatcher()
        .openStream('core.plan.file.visibility', params, {
          caller: { ...options.caller, grants: [PLAN_GRANTS.read] },
          signal: controller.signal,
          onFrame: (frame) => {
            if (frame.kind === 'item' && !controller.signal.aborted) check();
          },
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted)
            options.onError?.('Plan visibility stream failed', error);
        });
      return () => controller.abort();
    },
    getPlan: async (scope: DaemonPlanFileScope, planId: string) =>
      toRecord(await engine.get(scope, planId)),
    updatePlanContent: async (
      scope,
      planId,
      content,
      expectedRevision,
      signal,
    ) => {
      const result = await options
        .dispatcher()
        .instruction(
          'core.plan.update',
          {
            scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
            planId,
            content,
            expectedRevision,
            lastEditSource: 'agent',
          },
          {
            caller: { ...options.caller, grants: [PLAN_GRANTS.write] },
            metadata: { idempotencyKey: randomUUID() },
            signal,
          },
        )
        .catch((error: unknown) => {
          noteRefused(scope);
          throw error;
        });
      return PlanWriteResultSchema.parse(result).plan;
    },
    ...(options.onError && { onError: options.onError }),
    ...(options.refreshDebounceMs !== undefined && {
      refreshDebounceMs: options.refreshDebounceMs,
    }),
    ...(options.visibilityPollIntervalMs !== undefined && {
      visibilityPollIntervalMs: options.visibilityPollIntervalMs,
    }),
  };

  const sync = createCorePlanFileSyncModule(host);
  const checkWorktree = (scope: DaemonPlanFileScope): void =>
    sync.service.beginTurn(`plan-check:${randomUUID()}`, scope).end();
  return {
    ...sync,
    checkWorktree,
    checkRefusedSaves: () => {
      const scopes = [...refused.values()];
      refused.clear();
      scopes.forEach(checkWorktree);
    },
  };
}
