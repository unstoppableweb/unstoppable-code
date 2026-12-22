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

/*
 * The tracked-plan lifecycle as desktop serves it (CAN-4165): scope policy,
 * and the plan engine behind plan-persistence. `core.plan.*` on the desktop dispatcher runs these, and so
 * do the in-process callers that have not moved onto the dispatcher yet.
 * The detected-plan list reads the daemon; the daemon is the only writer
 * of the detected plans (CAN-9910).
 */

export type UpdateTrackedPlanInput = UpdateTrackedPlanRequest & {
  /** With it, a write against another revision is refused. */
  expectedRevision?: number;
  /** With it, a write against a plan from another source is refused. */
  expectedSource?: TrackedPlanData['source'];
  /** With it, a write against a plan in another review status is refused. */
  expectedReviewStatus?: TrackedPlanData['reviewStatus'];
};

export interface ImportTrackedPlanInput {
  projectId: string;
  worktreeId: string;
  repoId: string;
  /** Relative to the repository's checkout in the worktree. */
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
  /** False when the worktree did not have the plan. */
  delete(request: DeleteTrackedPlanRequest): Promise<boolean>;
  /** A new plan from a plan document in the worktree, every time. */
  import(
    request: ImportTrackedPlanInput,
    options?: ImportTrackedPlanOptions,
  ): Promise<TrackedPlanData>;
  /**
   * A scope with no detected plans, or a file that can't be read, has none.
   * Aborting `signal` drops the daemon request still pending (CAN-9910).
   */
  detectedList(
    request: DetectedPlansListRequest,
    options?: { signal?: AbortSignal },
  ): Promise<DetectedPlanEntry[]>;
  /** The plan diagrams are generated for, under the write scope rules. */
  diagramPlan(request: TrackedPlanGetRequest): Promise<TrackedPlanData | null>;
}

function validateScope(request: TrackedPlanListRequest): void {
  validateId(request.projectId, 'projectId');
  validateId(request.worktreeId, 'worktreeId');
}

/** Shared-container recipient scopes stay read-only for every caller. */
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

/** Cowork, plan-explore, code-review and standalone chat scopes have no plans. */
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

/**
 * plan-import refuses a path it won't read with a plain Error; an errno or
 * typed failure is the store's and passes as it is. The refusal names no
 * host path; its cause keeps plan-import's message for the IPC projection.
 */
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

/**
 * Refuse a plan whose explore chat cannot be removed (see
 * `assertPlanExploreChatDeletable`), else delete the plan row, then reclaim
 * its plan-explore state on behalf of the owning worktree: the scoped plan file, and, only when the takeover registry
 * row is absent or owned by this worktree, the sentinel chat scope. The
 * explore cleanup never blocks the deletion: on failure the registry row stays
 * behind so the owning worktree's cleanup sweep reclaims it later.
 */
async function deleteTrackedPlanWithExploreChat(
  request: DeleteTrackedPlanRequest,
): Promise<boolean> {
  // Deferred on purpose: the explore cleanup pulls in the chat-state, search,
  // and live session teardown services, which importing this module alone
  // must not initialize.
  const { assertPlanExploreChatDeletable, removePlanExploreChat } =
    await import('../lib/plan-explore-cleanup');
  const owner = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
  };
  // CAN-9908 fix round 1 (S-I3): an explore chat no writer can remove
  // refuses the deletion before the plan row goes, so the plan keeps the
  // transcript and attachments that refer to it.
  await assertPlanExploreChatDeletable(request.planId, owner);
  const deleted = await deleteTrackedPlan(
    request.projectId,
    request.worktreeId,
    request.planId,
  );
  await removePlanExploreChat(request.planId, owner).catch(() => undefined);
  return deleted;
}

/**
 * A plan saved before UUID worktree IDs names its worktree by the old id;
 * callers get the worktree's current ID. The saved record is not rewritten.
 */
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
    // Before the file is read: a scope that refuses the write never reads it.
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
