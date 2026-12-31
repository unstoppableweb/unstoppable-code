import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { types } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  type CreateTrackedPlanRequest,
  type DeleteTrackedPlanRequest,
  type DetectedPlanEntry,
  type DetectedPlansListRequest,
  type TrackedPlanData,
  type TrackedPlanGetRequest,
  type TrackedPlanListRequest,
  type TrackedPlanListWithSkippedResult,
  type UpdateTrackedPlanRequest,
  type UsageInitiationSource,
} from '@canopy/desktop-shared/types';
import { PLAN_EXPLORE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  PLAN_ERROR_CODES,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  createTrackedPlan,
  deleteTrackedPlan,
  getTrackedPlan,
  importTrackedPlan,
  listTrackedPlansWithSkipped,
  updateTrackedPlan,
} from '../lib/plan-persistence';
import { readDetectedPlansInDaemon } from '../lib/daemon-plan-detected-route';
import { READ_ONLY_SCOPE_ERROR, isWritableScope } from '../lib/read-only-scope';
import { resolveTrackedPlansFilePath } from '../lib/resolve-worktree';
import { validateId } from '../lib/validation';
import { isCoworkWorkspace } from '../lib/workspace-registry';

export type UpdateTrackedPlanInput = UpdateTrackedPlanRequest & {
  expectedRevision?: number;
  expectedSource?: TrackedPlanData['source'];
  expectedReviewStatus?: TrackedPlanData['reviewStatus'];
};

export interface ImportTrackedPlanInput {
  projectId: string;
  worktreeId: string;
  repoId: string;
  filePath: string;
  initiationSource?: UsageInitiationSource;
}

export interface ImportTrackedPlanOptions {
  readonly caller?: Pick<CanopyCallerDescriptor, 'principalId'>;
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
}

export interface DesktopPlanOperations {
  list(
    request: TrackedPlanListRequest,
  ): Promise<TrackedPlanListWithSkippedResult>;
  get(request: TrackedPlanGetRequest): Promise<TrackedPlanData | null>;
  create(request: CreateTrackedPlanRequest): Promise<TrackedPlanData>;
  update(request: UpdateTrackedPlanInput): Promise<TrackedPlanData | null>;
  delete(request: DeleteTrackedPlanRequest): Promise<boolean>;
  import(
    request: ImportTrackedPlanInput,
    options?: ImportTrackedPlanOptions,
  ): Promise<TrackedPlanData>;
  detectedList(
    request: DetectedPlansListRequest,
    options?: { signal?: AbortSignal },
  ): Promise<DetectedPlanEntry[]>;
  diagramPlan(request: TrackedPlanGetRequest): Promise<TrackedPlanData | null>;
}

function validateScope(request: TrackedPlanListRequest): void {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
}

function assertWritable(projectId: string): void {
  if (isWritableScope(projectId)) return;
  const cause = new Error(READ_ONLY_SCOPE_ERROR);
  throw new CanopyOperationError(
    {
      kind: 'permission_denied',
      code: PLAN_ERROR_CODES.READ_ONLY_SCOPE,
      message: READ_ONLY_SCOPE_ERROR,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function assertPlanScope(request: TrackedPlanListRequest): void {
  try {
    resolveTrackedPlansFilePath(request.projectId, request.worktreeId);
  } catch (cause) {
    throw new CanopyOperationError(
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
}

function importPathError(cause: unknown): unknown {
  if (
    cause instanceof CanopyOperationError ||
    !types.isNativeError(cause) ||
    'code' in cause
  )
    return cause;
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: PLAN_ERROR_CODES.IMPORT_PATH,
      message: 'The file is not a readable plan document in the worktree.',
      details: { reason: 'IMPORT_PATH' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function isReason(details: unknown, reason: string): boolean {
  return (
    details !== null &&
    typeof details === 'object' &&
    (details as { reason?: unknown }).reason === reason
  );
}

async function deleteTrackedPlanWithExploreChat(
  request: DeleteTrackedPlanRequest,
): Promise<boolean> {
  const { assertPlanExploreChatDeletable, removePlanExploreChat } =
    await import('../lib/plan-explore-cleanup');
  const owner = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  try {
    await assertPlanExploreChatDeletable(request.planId, owner);
  } catch (error) {
    const { CHAT_SCOPE_WRITES_UNSERVED_REASON } =
      await import('./daemon-chat-scope-owner');
    if (
      !(error instanceof CanopyOperationError) ||
      !isReason(error.payload.details, CHAT_SCOPE_WRITES_UNSERVED_REASON)
    )
      throw error;
    const { readPlanExploreTargetStrict } =
      await import('../lib/plan-explore-registry');
    if ((await readPlanExploreTargetStrict(request.planId)).status !== 'ok')
      throw error;
    const { legacyPlanExploreScopeFiles } =
      await import('../lib/plan-explore-legacy-scope');
    const files = await legacyPlanExploreScopeFiles({
      projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
      worktreeId: request.planId,
    });
    if (files === null) throw error;
  }
  const kept: string[] = [];
  await removePlanExploreChat(request.planId, owner, (warning) =>
    kept.push(warning),
  );
  if (kept.length > 0)
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message:
          "Couldn't delete this plan's chat, so the plan was kept. Delete the plan again.",
        details: { reason: 'plan_chat_kept' },
        retry: { kind: 'same_request' },
      },
      new Error(kept.join(' ')),
    );
  return deleteTrackedPlan(
    request.projectId,
    request.worktreeId,
    request.planId,
  );
}

function withCurrentTrackedPlanOwner(plan: TrackedPlanData): TrackedPlanData {
  return {
    ...plan,
    worktreeId: worktreeIdForSavedReference(plan.projectId, plan.worktreeId),
  };
}

function withCurrentOwnerOrNull(
  plan: TrackedPlanData | null,
): TrackedPlanData | null {
  return plan ? withCurrentTrackedPlanOwner(plan) : null;
}

export const desktopPlanOperations: DesktopPlanOperations = {
  async list(request) {
    validateScope(request);
    if (isCoworkWorkspace(request.projectId)) return { plans: [] };
    assertPlanScope(request);
    const listed = await listTrackedPlansWithSkipped(
      request.projectId,
      request.worktreeId,
    );
    return { ...listed, plans: listed.plans.map(withCurrentTrackedPlanOwner) };
  },

  async get(request) {
    validateScope(request);
    validateId(request.planId, 'planId');
    assertPlanScope(request);
    const plan = await getTrackedPlan(
      request.projectId,
      request.worktreeId,
      request.planId,
    );
    return withCurrentOwnerOrNull(plan);
  },

  async create(request) {
    validateScope(request);
    assertWritable(request.projectId);
    assertPlanScope(request);
    const plan = await createTrackedPlan(request);
    return withCurrentTrackedPlanOwner(plan);
  },

  async update(request) {
    validateScope(request);
    assertWritable(request.projectId);
    validateId(request.planId, 'planId');
    assertPlanScope(request);
    const plan = await updateTrackedPlan(request);
    return withCurrentOwnerOrNull(plan);
  },

  async delete(request) {
    validateScope(request);
    assertWritable(request.projectId);
    validateId(request.planId, 'planId');
    assertPlanScope(request);
    const deleted = await deleteTrackedPlanWithExploreChat(request);
    return deleted;
  },

  async import(request, options) {
    validateScope(request);
    assertWritable(request.projectId);
    assertPlanScope(request);
    try {
      return withCurrentTrackedPlanOwner(
        await importTrackedPlan(request, options),
      );
    } catch (cause) {
      throw importPathError(cause);
    }
  },

  async detectedList(request, options) {
    validateScope(request);
    return readDetectedPlansInDaemon(
      request.projectId,
      request.worktreeId,
      options?.signal,
    );
  },

  async diagramPlan(request) {
    validateScope(request);
    assertWritable(request.projectId);
    validateId(request.planId, 'planId');
    assertPlanScope(request);
    return withCurrentOwnerOrNull(
      await getTrackedPlan(
        request.projectId,
        request.worktreeId,
        request.planId,
      ),
    );
  },
};
