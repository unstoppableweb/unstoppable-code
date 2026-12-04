import { join } from 'node:path';
import {
  CORE_PLAN_QUERY_DEFINITIONS,
  PLAN_ERROR_CODES,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { readablePlans, toPlanRecord, toTrackedPlan } from '../../plans';
import type { TrackedPlanData } from '../../plans';
import { validateId } from '../identifiers';
import {
  worktreeIdForSavedReference,
  worktreeStorageKey,
} from '../w5/worktree-storage-keys';
import { isCoworkProject } from './daemon-detected-plans';
import { createPlanEngine, type PlanScopeIds } from './engine';

/**
 * The daemon's tracked-plans file for a scope: the file Electron main
 * resolves, with its refusals for the chat sentinels. Cowork projects are
 * refused by the reads before they resolve, from the workspace index.
 */
export function createDaemonTrackedPlansPathResolver(
  dataRoot: string,
): (scope: PlanScopeIds) => string {
  return ({ projectId, worktreeId }) => {
    if (projectId === 'plan-explore-chat') {
      throw new Error('Plan-explore chats do not have tracked plans');
    }
    if (projectId === 'code-review-chat') {
      throw new Error('Code-review chats do not have tracked plans');
    }
    if (projectId === STANDALONE_CHAT_PROJECT_ID) {
      throw new Error('Standalone chats do not have tracked plans');
    }
    return join(
      dataRoot,
      'workspaces',
      projectId,
      'plans',
      `${worktreeStorageKey(projectId, worktreeId)}.json`,
    );
  };
}

function unsupportedScope(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: PLAN_ERROR_CODES.UNSUPPORTED_SCOPE,
      message:
        cause instanceof Error
          ? cause.message
          : 'This scope does not have tracked plans.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

function withCurrentOwner(plan: TrackedPlanData): TrackedPlanData {
  return {
    ...plan,
    worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
  };
}

/** `core.plan.list` and `core.plan.get` over `dataRoot`'s tracked-plans files. */
export function createCorePlanReadModule(options: {
  dataRoot: string;
}): RuntimeModule {
  const statePath = createDaemonTrackedPlansPathResolver(options.dataRoot);
  const engine = createPlanEngine({ statePath });
  const supportedScope = async (scope: PlanScopeIds): Promise<void> => {
    if (await isCoworkProject(options.dataRoot, scope.projectId))
      throw unsupportedScope(
        new Error(
          `Tracked plans are not available for cowork project ${scope.projectId}`,
        ),
      );
    try {
      statePath(scope);
    } catch (cause) {
      throw unsupportedScope(cause);
    }
  };
  return defineRuntimeModule({
    name: 'core.plan.read',
    plane: 'core',
    definitions: {
      queries: {
        'core.plan.list': CORE_PLAN_QUERY_DEFINITIONS['core.plan.list'],
        'core.plan.get': CORE_PLAN_QUERY_DEFINITIONS['core.plan.get'],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.plan.list': async ({ scope }) => {
          validateId(scope.projectId, 'projectId');
          validateId(scope.worktreeId, 'worktreeId');
          // Electron main lists nothing for a cowork project, and counts the
          // standalone chat sentinel as one.
          if (
            scope.projectId === STANDALONE_CHAT_PROJECT_ID ||
            (await isCoworkProject(options.dataRoot, scope.projectId))
          )
            return { plans: [] };
          await supportedScope(scope);
          const read = await engine.listWithSkipped(scope);
          const typed = readablePlans(read.plans);
          const plans: PlanRecord[] = [];
          for (const plan of typed) {
            const record = toPlanRecord(withCurrentOwner(plan));
            if (record) plans.push(record);
          }
          const skipped = read.skipped + read.plans.length - plans.length;
          return skipped > 0 ? { plans, skipped } : { plans };
        },
        'core.plan.get': async ({ scope, planId }) => {
          validateId(scope.projectId, 'projectId');
          validateId(scope.worktreeId, 'worktreeId');
          validateId(planId, 'planId');
          await supportedScope(scope);
          const plan = toTrackedPlan(await engine.get(scope, planId));
          if (!plan) return { plan: null };
          return { plan: toPlanRecord(withCurrentOwner(plan)) };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
