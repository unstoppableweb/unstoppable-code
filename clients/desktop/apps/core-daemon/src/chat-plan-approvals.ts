import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import {
  createPlanEngine,
  withPlanStateLock,
} from '@canopy/core-runtime/node/plans';
import { createDaemonTrackedPlansPathResolver } from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import { planExploreFilePathUnder } from '@canopy/core-runtime/node/plans/plan-file-sync';
import {
  toTrackedPlan,
  wasPlanCreatedOutsideChats,
} from '@canopy/core-runtime/plans';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  PLAN_GRANTS,
  PlanWriteResultSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

type PlanSource = NonNullable<ReturnType<typeof toTrackedPlan>>['source'];

export interface ReviewedPlan {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly planId: string;
  readonly revisionNumber: number;
}

type Guarded<T> =
  | { readonly accepted: false }
  | { readonly accepted: true; readonly result: T };

export interface DaemonChatPlanApprovals {
  approve(
    plan: ReviewedPlan,
    approvedAt: string,
    source?: 'opencode' | 'claude',
  ): Promise<boolean>;
  startable(plan: ReviewedPlan): Promise<boolean>;
  whileApproved<T>(
    plan: ReviewedPlan,
    commit: (source: PlanSource, outsideChats: boolean) => Promise<T>,
  ): Promise<Guarded<T>>;
}

const isMissing = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT';

export function daemonChatPlanApprovals(options: {
  readonly dataRoot: string;
  readonly dispatcher: () => CanopyDispatcher;
  readonly caller: CanopyCallerDescriptor;
}): DaemonChatPlanApprovals {
  const statePath = createDaemonTrackedPlansPathResolver(options.dataRoot);
  const engine = createPlanEngine({ statePath });
  const unchanged = async (
    reviewed: ReviewedPlan,
  ): Promise<ReturnType<typeof toTrackedPlan>> => {
    const plan = toTrackedPlan(await engine.get(reviewed, reviewed.planId));
    if (!plan || plan.latestRevisionNumber !== reviewed.revisionNumber)
      return null;
    const strict = plan.source === 'opencode';
    try {
      const text = await readFile(
        planExploreFilePathUnder(options.dataRoot, reviewed),
        'utf8',
      );
      if (
        text !== plan.content &&
        (strict || !plan.revisions.some(({ content }) => content === text))
      )
        return null;
    } catch (error) {
      if (strict || !isMissing(error)) return null;
    }
    return plan;
  };
  return {
    startable: (reviewed) =>
      withPlanStateLock(
        statePath(reviewed),
        async () => (await unchanged(reviewed)) !== null,
      ),
    async approve(plan, approvedAt, source = 'opencode') {
      try {
        const result = await options.dispatcher().instruction(
          'core.plan.update',
          {
            scope: { projectId: plan.projectId, worktreeId: plan.worktreeId },
            planId: plan.planId,
            chatId: plan.chatId,
            reviewStatus: 'approved',
            approvedAt,
            dismissedAt: null,
            initiationSource: 'user',
            expectedRevision: plan.revisionNumber,
            expectedSource: source,
            ...(source === 'claude' && {
              expectedReviewStatus: 'pending' as const,
            }),
          },
          {
            caller: { ...options.caller, grants: [PLAN_GRANTS.write] },
            metadata: { idempotencyKey: randomUUID() },
          },
        );
        return PlanWriteResultSchema.parse(result).plan !== null;
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.payload.kind === 'conflict'
        )
          return false;
        throw error;
      }
    },
    whileApproved<T>(
      reviewed: ReviewedPlan,
      commit: (source: PlanSource, outsideChats: boolean) => Promise<T>,
    ): Promise<Guarded<T>> {
      return withPlanStateLock(
        statePath(reviewed),
        async (): Promise<Guarded<T>> => {
          const plan = await unchanged(reviewed);
          return plan?.reviewStatus === 'approved'
            ? {
                accepted: true,
                result: await commit(
                  plan.source,
                  wasPlanCreatedOutsideChats(plan),
                ),
              }
            : { accepted: false };
        },
      );
    },
  };
}
