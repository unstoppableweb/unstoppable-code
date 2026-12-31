import { assertSharedMultiRepoWorkReady } from './org-shared-multi-repo-readiness';
import { z } from 'zod';
import { getW5ReceiptStore, withW5Commit } from './w5-commit-log-file-store';
import { w5RecordReadPaths } from './paths';
import { runKeyedW5Operation } from './w5-keyed-operation';
import { isRecord } from './type-guards';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import { projectW5WorktreeCreationOutcome } from '@canopy/core-runtime/node/w5/stored-outcome-projection';
import { readWorktreeRowIdentity } from '@canopy/core-runtime/node/w5/worktree-identity';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  isWorktreeCreationPreEffectRefusal,
  worktreeCreationKeyedRequest,
  WorktreeCreationRefusedError,
} from '@canopy/core-runtime/node/worktree/create-orchestration';
import type {
  CreateWorkspaceWorktreeResponse,
  CreateWorktreeResponse,
  WorkspaceWorktreeRepairIssue,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';
import { validateId } from './validation';
import {
  projectWorktreeCreationSelection,
  refuseWorktreeCreation,
  resolveWorktreeCreationSelection,
  type WorktreeBaseSelection,
  type WorktreeBranchSelection,
  type WorktreeCreationWorkspaceKind,
  type WorktreeSelectionFields,
} from '@canopy/core-runtime/node/worktree/worktree-creation-selection';
import {
  createMultiRepoWorktree,
  createSingleRepoWorktree,
  type CreateWorktreeServiceOptions,
} from './worktree-service';
import { routeWorktreeCreate } from './daemon-worktree-create-route';

/**
 * The host lifecycle a creation runs with: deferred Git setup, post-create
 * setup scripts, readiness callbacks, repair handling and sidebar grouping.
 * These stay in the existing host and worker seam. The restore-only default
 * start points are not part of it: only an archive restore's checked refs
 * may replace the default branch lookup.
 */
export type WorktreeCreationLifecycle = Omit<
  CreateWorktreeServiceOptions,
  | keyof WorktreeSelectionFields
  | 'workspaceId'
  | 'w5KeyedCreation'
  | 'defaultStartPoint'
  | 'defaultStartPointsByRepo'
>;

/** The trusted host callers that record keyed worktree creation receipts. */
export type WorktreeCreationCallerSource =
  | 'worktree-selection'
  | 'pipeline-host'
  | 'agent-chat'
  | 'app-advisor';

export interface WorktreeCreationRequest<
  Kind extends WorktreeCreationWorkspaceKind = WorktreeCreationWorkspaceKind,
> extends WorktreeCreationLifecycle {
  workspaceId: string;
  idempotencyKey?: string;
  /**
   * The trusted host caller a keyed receipt is recorded under, as
   * `desktop-host:<source>`. Defaults to `worktree-selection`. Never part of
   * the service request or the fingerprint.
   */
  callerSource?: WorktreeCreationCallerSource;
  /**
   * A keyed wire call's receipt caller (W7b-3), derived from its principal;
   * replaces `desktop-host:<callerSource>`. Never part of the fingerprint.
   */
  receiptCaller?: string;
  /**
   * Called when a keyed create returns its saved outcome instead of creating.
   * Never part of the service request or the fingerprint.
   */
  onKeyedReplay?: () => void;
  /**
   * CAN-10290 S2a: a Bot's create that is held at its work limit instead of
   * refused. Set only by App Advisor's `worktree.create` and by a relayed
   * create main's own relay record allows. Never part of the fingerprint.
   */
  botHoldable?: true;
  /** Window IPC accepts a ready checkout from the daemon. Only the legacy
   * path needs to return a pending reservation and run Git in the background. */
  deferGitSetupOnMain?: true;
  /** Desktop replay scope only. Never used as the daemon's idempotency key. */
  submissionId?: string;
  /** The workspace kind the caller resolved; a mismatch is refused. */
  workspaceKind: Kind;
  branch: WorktreeBranchSelection;
  base: WorktreeBaseSelection;
}

/**
 * The persisted fields a creation owns, as typed values: the row the create
 * commits, read back the same way.
 */
export interface WorktreeCreationRecord {
  worktreeId: string;
  branchName: string;
  createdAt: string;
  /** `git-pending` while deferred Git setup runs; an absent phase is ready. */
  setupPhase: 'git-pending' | 'git-ready';
  trackedBaseBranch: string | null;
  trackedRepoBaseBranches: Record<string, string>;
  /** Null means every repository of a multi-repository workspace. */
  includedRepoIds: string[] | null;
}

export interface SingleRepoWorktreeCreationOutcome {
  status: 'created';
  workspaceKind: 'single-repo';
  record: WorktreeCreationRecord;
  /** The compatibility response the IPC and Portal adapters return. */
  response: CreateWorktreeResponse;
}

export type MultiRepoWorktreeCreationOutcome =
  | {
      status: 'created';
      workspaceKind: 'multi-repo';
      record: WorktreeCreationRecord;
      response: CreateWorkspaceWorktreeResponse;
    }
  | {
      /**
       * A synchronous creation found the workspace root needs repair and
       * retained its reservation for explicit recovery.
       */
      status: 'needs-repair';
      workspaceKind: 'multi-repo';
      worktreeId: string;
      branchName: string;
      repairIssues: WorkspaceWorktreeRepairIssue[];
      response: CreateWorkspaceWorktreeResponse;
    };

export type WorktreeCreationOutcome =
  | SingleRepoWorktreeCreationOutcome
  | MultiRepoWorktreeCreationOutcome;

/** The typed creation record of a persisted worktree row. */
export function projectWorktreeCreationRecord(
  worktree: WorktreeData,
): WorktreeCreationRecord {
  return {
    worktreeId: worktree.uuid,
    branchName: worktree.branchName,
    createdAt: worktree.createdAt,
    setupPhase: worktree.setupPhase ?? 'git-ready',
    trackedBaseBranch: worktree.trackedBaseBranch ?? null,
    trackedRepoBaseBranches: { ...worktree.trackedRepoBaseBranches },
    includedRepoIds: worktree.includedRepoIds
      ? [...worktree.includedRepoIds]
      : null,
  };
}

const worktreeCreationRecordSchema = z.object({
  worktreeId: z.string(),
  branchName: z.string(),
  createdAt: z.string(),
  setupPhase: z.enum(['git-pending', 'git-ready']),
  trackedBaseBranch: z.string().nullable(),
  trackedRepoBaseBranches: z.record(z.string(), z.string()),
  includedRepoIds: z.array(z.string()).nullable(),
});
const createdReceiptSchema = z.discriminatedUnion('workspaceKind', [
  z.object({
    status: z.literal('created'),
    workspaceKind: z.literal('single-repo'),
    record: worktreeCreationRecordSchema,
    response: z.object({
      id: z.string(),
      displayName: z.string(),
      branchName: z.string(),
      createdAt: z.string(),
      setupPhase: z.enum(['git-pending', 'git-ready']).optional(),
      trackedBaseBranch: z.string().nullable().optional(),
    }),
  }),
  z.object({
    status: z.literal('created'),
    workspaceKind: z.literal('multi-repo'),
    record: worktreeCreationRecordSchema,
    response: z.object({
      id: z.string(),
      displayName: z.string(),
      branchName: z.string(),
      createdAt: z.string(),
      setupPhase: z.enum(['git-pending', 'git-ready']).optional(),
      trackedRepoBaseBranches: z.record(z.string(), z.string()).optional(),
    }),
  }),
]);

const repairIssuesSchema = z.array(
  z.object({
    code: z.enum([
      'missing-gitignore',
      'invalid-gitignore',
      'missing-canopy-json',
      'invalid-canopy-json',
      'missing-claude-md',
      'invalid-agents-md',
    ]),
    message: z.string(),
    blocking: z.boolean(),
  }),
);
const worktreeReceiptSchema = z.union([
  createdReceiptSchema,
  z.object({
    status: z.literal('needs-repair'),
    workspaceKind: z.literal('multi-repo'),
    worktreeId: z.string(),
    branchName: z.string(),
    repairIssues: repairIssuesSchema,
    response: z.object({
      id: z.string(),
      displayName: z.string(),
      branchName: z.string(),
      existingBranch: z.string().optional(),
      trackedRepoBaseBranches: z.record(z.string(), z.string()).optional(),
      needsRepair: z.literal(true),
      repairIssues: repairIssuesSchema,
    }),
  }),
]);

/**
 * A receipt saved before UUID IDs names its worktree by its old ID and has no
 * display name. A replay returns the worktree's current ID: the listed row's,
 * else the UUID it had when its creation date is known.
 */
function projectSavedCreationReceipt(
  workspaceId: string,
  saved: unknown,
): unknown {
  if (!isRecord(saved) || !isRecord(saved.response)) return saved;
  const { response } = saved;
  if (response.displayName !== undefined || typeof response.id !== 'string')
    return saved;
  const name = response.id;
  const listed = worktreeIdForSavedReference(workspaceId, name);
  const id =
    listed !== name || typeof response.createdAt !== 'string'
      ? listed
      : (readWorktreeRowIdentity(workspaceId, 1, {
          id: name,
          createdAt: response.createdAt,
        })?.uuid ?? name);
  return {
    ...saved,
    ...(isRecord(saved.record)
      ? { record: { ...saved.record, worktreeId: id } }
      : {}),
    ...(typeof saved.worktreeId === 'string' ? { worktreeId: id } : {}),
    response: { ...response, id, displayName: name },
  };
}

/**
 * A saved receipt as its key replays it, before any reserve or Git. A create
 * maintenance settled as abandoned (CAN-7263) replays a refusal, never an
 * outcome; one the stored-outcome projection refuses fails to decode.
 */
export function replaySavedCreation(
  workspaceId: string,
  saved: unknown,
): z.output<typeof worktreeReceiptSchema> {
  if (isRecord(saved) && saved.status === 'create-abandoned') {
    projectW5WorktreeCreationOutcome(saved, { workspaceId });
    throw new W5CommitRefusedError(
      'create-abandoned',
      'This create was abandoned and settled; its files were kept. Start a new create.',
    );
  }
  return worktreeReceiptSchema.parse(
    projectSavedCreationReceipt(workspaceId, saved),
  );
}

function admitCreation(
  request: WorktreeCreationRequest,
): CreateWorktreeServiceOptions {
  const { workspaceId, workspaceKind, branch, base, ...lifecycle } = request;
  // Keyed-boundary controls: never service options or fingerprint parameters.
  delete lifecycle.idempotencyKey;
  delete lifecycle.callerSource;
  delete lifecycle.receiptCaller;
  delete lifecycle.onKeyedReplay;
  delete lifecycle.botHoldable;
  delete lifecycle.deferGitSetupOnMain;
  delete lifecycle.submissionId;
  validateId(workspaceId, 'workspaceId');
  // A claim becomes a directory name: malformed is an input error, while a
  // well-formed claim that is taken or misshapen falls back in the service.
  if (lifecycle.claimedWorktreeId !== undefined) {
    validateId(lifecycle.claimedWorktreeId, 'worktreeId');
  }
  if (lifecycle.claimedWorktreeName !== undefined) {
    validateId(lifecycle.claimedWorktreeName, 'worktreeName');
  }
  if (!isWritableScope(workspaceId)) {
    refuseWorktreeCreation('read-only-scope', READ_ONLY_SCOPE_ERROR);
  }
  if (workspaceKind === 'single-repo' && lifecycle.includedRepoIds) {
    refuseWorktreeCreation(
      'invalid-repository-selection',
      'includedRepoIds is only supported for multi-repository projects',
    );
  }
  // Re-resolving the projected selection refuses a variant the workspace
  // kind cannot honor and normalizes the branch names.
  const selection = resolveWorktreeCreationSelection(
    projectWorktreeCreationSelection({ branch, base }),
    workspaceKind,
  );
  return {
    ...lifecycle,
    workspaceId,
    ...projectWorktreeCreationSelection(selection),
  };
}

/**
 * The typed in-process worktree creation boundary (CAN-3810). The renderer's
 * single- and multi-repository creates go through it, and the service entry
 * points it calls run the same selection admission for every other caller.
 * Admission (ids, the read-only shared-container scope, the branch and base
 * selection for the workspace kind) runs before anything is read or
 * reserved. The service then reserves the id and commits a leading
 * `git-pending` row. Git setup, post-create setup and cleanup run in the
 * existing host and worker seam. The reservation commit checks an optional
 * worktrees collection revision. Keyed calls keep their durable reservation
 * through synchronous setup. The final response is saved after setup, or with
 * the needs-repair row removal. Deferred calls save their returned pending
 * outcome; later readiness and
 * repair remain lifecycle effects, and replay never restarts them (CAN-3814).
 */
export async function createWorktreeFromSelection(
  request: WorktreeCreationRequest<'single-repo'>,
): Promise<SingleRepoWorktreeCreationOutcome>;
export async function createWorktreeFromSelection(
  request: WorktreeCreationRequest<'multi-repo'>,
): Promise<MultiRepoWorktreeCreationOutcome>;
export async function createWorktreeFromSelection(
  request: WorktreeCreationRequest,
): Promise<WorktreeCreationOutcome>;
export async function createWorktreeFromSelection(
  request: WorktreeCreationRequest,
): Promise<WorktreeCreationOutcome> {
  const admitted = admitCreation(request);
  if (request.workspaceKind === 'multi-repo')
    await assertSharedMultiRepoWorkReady(request.workspaceId);
  const routed = await routeWorktreeCreate(request, admitted);
  if (routed !== undefined) return routed;
  const options = request.deferGitSetupOnMain
    ? { ...admitted, deferGitSetup: true }
    : admitted;
  if (request.idempotencyKey !== undefined) {
    const parameters = worktreeCreationKeyedRequest(
      options,
      request.workspaceKind,
    );
    return runKeyedW5Operation(
      {
        caller:
          request.receiptCaller ??
          `desktop-host:${request.callerSource ?? 'worktree-selection'}`,
        operation: 'core.worktree.create',
        idempotencyKey: request.idempotencyKey,
        parameters,
        isPreEffectRefusal: isWorktreeCreationPreEffectRefusal,
        onReplay: request.onKeyedReplay,
      },
      (outcome) => replaySavedCreation(options.workspaceId, outcome),
      async (binding, attempt) => {
        const keyedOptions: CreateWorktreeServiceOptions = {
          ...options,
          w5KeyedCreation: {
            attempt,
            operationId: binding.reservationId,
            commitRepairOutcome: (response, record) =>
              withW5Commit(
                {
                  ...binding,
                  locks: [
                    {
                      kind: 'list',
                      path: w5RecordReadPaths.worktrees(options.workspaceId),
                    },
                  ],
                  outcome: worktreeReceiptSchema.parse(
                    projectMultiRepoOutcome(response, options),
                  ),
                },
                record,
              ),
          },
        };
        const outcome = worktreeReceiptSchema.parse(
          await createAdmittedWorktree(
            keyedOptions,
            request.workspaceKind,
            request.botHoldable,
          ),
        );
        // Repair retains its recovery row and records the outcome in one decision.
        // Success is decided only after the service has built its final response;
        // no canonical write remains, so finish with a receipt-only decision.
        if (outcome.status === 'created') {
          try {
            await withW5Commit({ ...binding, outcome }, async () => {});
          } catch (error) {
            // The reply can be lost after the receipt became durable. Recover
            // and replay that exact decision, never creation or Git setup.
            try {
              if (binding.receipt) {
                const receipt = binding.receipt;
                const store = getW5ReceiptStore();
                // A transient lookup failure must not hide our live key.
                const saved = await store
                  .lookupReceipt(receipt)
                  .catch(() => store.lookupReceipt(receipt));
                if (saved.status === 'replay')
                  return worktreeReceiptSchema.parse(saved.outcome);
                if (
                  saved.status === 'in-progress' &&
                  saved.reservationId === binding.reservationId
                ) {
                  try {
                    await withW5Commit({ ...binding, outcome }, async () => {});
                    return outcome;
                  } catch {
                    // The retry can also commit before losing its reply.
                    const completed = await store.lookupReceipt(receipt);
                    if (completed.status === 'replay')
                      return worktreeReceiptSchema.parse(completed.outcome);
                  }
                }
              }
            } catch {
              // Unproved completion keeps the original failure and identity.
            }
            throw error;
          }
        }
        return outcome;
      },
      {
        kind: 'local-workspace-create',
        workspaceId: options.workspaceId,
        ownedPaths: [],
        phase: 'before-canonical-commit',
      },
    );
  }
  return createAdmittedWorktree(
    options,
    request.workspaceKind,
    request.botHoldable,
  );
}

/**
 * CAN-10092: a Bot's create is admitted against its work limit here, inside a
 * keyed attempt, so a replay of a created key is never refused and a refusal
 * is pre-effect (the key is released). A holdable create (CAN-10290 S2a)
 * at the limit runs without a slot, and its held row is written before it
 * returns, so a keyed receipt commits after the row.
 */
async function createAdmittedWorktree(
  options: CreateWorktreeServiceOptions,
  workspaceKind: WorktreeCreationWorkspaceKind,
  botHoldable: true | undefined,
): Promise<WorktreeCreationOutcome> {
  if (options.createdBy === undefined)
    return createWorktreeNow(options, workspaceKind);
  const {
    admitBotStart,
    BotWorkLimitError,
    endPendingHold,
    holdBotTask,
    worktreeStartHold,
  } = await import('../bots/bot-work-limit');
  const hold = botHoldable
    ? worktreeStartHold(options.workspaceId, options.claimedWorktreeId)
    : undefined;
  let started = false;
  try {
    return await admitBotStart(
      options.createdBy,
      async () => {
        started = true;
        const outcome = await createWorktreeNow(options, workspaceKind);
        if (hold?.held) {
          if (outcome.status === 'created')
            await holdBotTask(hold, outcome.record.worktreeId);
          else endPendingHold(hold);
        }
        return outcome;
      },
      hold,
    );
  } catch (error) {
    if (error instanceof BotWorkLimitError)
      refuseWorktreeCreation('bot-work-limit', error.message);
    // An admission read that failed created nothing: refuse pre-effect, so
    // a keyed create's key is released rather than left needing recovery.
    if (!started)
      throw new WorktreeCreationRefusedError(
        'bot-work-limit-unreadable',
        "This Bot's running tasks could not be read. Try again.",
        { cause: error },
      );
    throw error;
  }
}

async function createWorktreeNow(
  options: CreateWorktreeServiceOptions,
  workspaceKind: WorktreeCreationWorkspaceKind,
): Promise<WorktreeCreationOutcome> {
  if (workspaceKind === 'single-repo') {
    const response = await createSingleRepoWorktree(options);
    return {
      status: 'created',
      workspaceKind: 'single-repo',
      record: {
        worktreeId: response.id,
        branchName: response.branchName,
        createdAt: response.createdAt,
        setupPhase: response.setupPhase ?? 'git-ready',
        trackedBaseBranch: response.trackedBaseBranch ?? null,
        trackedRepoBaseBranches: {},
        includedRepoIds: null,
      },
      response,
    };
  }

  return projectMultiRepoOutcome(
    await createMultiRepoWorktree(options),
    options,
  );
}

function projectMultiRepoOutcome(
  response: CreateWorkspaceWorktreeResponse,
  options: CreateWorktreeServiceOptions,
): MultiRepoWorktreeCreationOutcome {
  if (response.needsRepair === true) {
    return {
      status: 'needs-repair',
      workspaceKind: 'multi-repo',
      worktreeId: response.id,
      branchName: response.branchName,
      repairIssues: response.repairIssues,
      response,
    };
  }
  return {
    status: 'created',
    workspaceKind: 'multi-repo',
    record: {
      worktreeId: response.id,
      branchName: response.branchName,
      createdAt: response.createdAt,
      setupPhase: response.setupPhase ?? 'git-ready',
      trackedBaseBranch: null,
      trackedRepoBaseBranches: { ...response.trackedRepoBaseBranches },
      includedRepoIds: options.includedRepoIds
        ? [...options.includedRepoIds]
        : null,
    },
    response,
  };
}
