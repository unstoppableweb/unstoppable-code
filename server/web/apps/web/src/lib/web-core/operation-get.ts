// ---------------------------------------------------------------------------
// Minimal web core `core.operation.get` (CAN-4158 PR 2b).
//
// The operations the create and delete commands answer have no table of
// their own: the proof that this core accepted one is its keyed outcome in
// `web_core_idempotency_records` (CAN-4161), read only under the caller's
// principal and only while it lives (24 h). The live status comes from the
// domain row: the worktree for a worktree create, the repository setup for
// a project create; a delete's receipt is already final. A durable operation
// table, written with the effect, replaces this when an operation must
// outlive the idempotency window. No list or events here. An Add repository
// combine (CAN-5710) is read, and cancelled, from its own durable journal. A
// keyed commit or push (CAN-5714), or a pull or fetch that outlived its
// request (CAN-6115), still running is re-read from Core, and cancelled
// there, after the owner gate for the worktree it ran on. A cloud
// pipeline run (CAN-6214) is read, and cancelled, from the durable run
// records, for its owner only (`cloud-run-reads.ts`).
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CanopyJsonValueSchema,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  isTerminalOperationStatus,
  type CanopyWorkspaceScope,
  type CoreOperationCancelParams,
  type CoreOperationCancelResult,
  type CoreOperationGetParams,
  type CoreOperationGetResult,
  type CanopyJsonValue,
  type OperationRecord,
  type OperationFailure,
  type OperationStatus,
} from '@canopy/protocol/canopy-core';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import { CloudPullRequestError } from '@/lib/cloud/cloud-pull-request-errors';
import type { CloudPullRequestTarget } from '@/lib/cloud/cloud-pull-request-target';
import type { CloudWorkspaceRepositoryDto } from '@/lib/cloud/cloud-repository-contracts';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  DEFAULT_GIT_OPERATION_DEPS,
  WEB_CORE_GIT_OPERATION_KINDS,
  WEB_CORE_GIT_RECORD_SCHEMA,
  webCoreGitFailure,
  type WebCoreGitOperationDeps,
  type WebCoreGitOperationKind,
} from '@/lib/web-core/git-sync';
import type { WebCoreOperationRecord } from '@/lib/web-core/idempotency';
import { webCoreIdentity } from '@/lib/web-core/identity';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreError,
} from '@/lib/web-core/operations';
import {
  cancelWebCoreCombine,
  DEFAULT_COMBINE_DEPS,
  readWebCoreCombineOperation,
  type WebCoreCombineDeps,
} from '@/lib/web-core/workspace-combine';
import {
  DEFAULT_DEPS,
  type WebCoreWorkspaceCommandDeps,
} from '@/lib/web-core/workspace-commands';

const commands = CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS;

/** The recorded answers that carry an operation id. */
const OPERATION_KINDS = [
  'core.workspace.create',
  'core.workspace.delete',
  'core.worktree.create',
  'core.worktree.delete',
  ...WEB_CORE_GIT_OPERATION_KINDS,
] as const;

/** A recorded Git write, or undefined. */
const gitKind = (operation: string): WebCoreGitOperationKind | undefined =>
  WEB_CORE_GIT_OPERATION_KINDS.find((kind) => kind === operation);

/** What a finished pull or fetch answers, as the call answers it in time. */
const GIT_RESULTS: Partial<Record<WebCoreGitOperationKind, CanopyJsonValue>> = {
  'worker.git.pull': { outcome: 'pulled' },
  'worker.git.fetch': { remote: 'origin', pruned: false },
};

/** The reads this query uses; injectable for tests. */
export interface WebCoreOperationReads extends Pick<
  WebCoreWorkspaceCommandDeps,
  'readWorktree'
> {
  readonly readRecord: (
    principalId: string,
    operationId: string,
  ) => Promise<WebCoreOperationRecord | null>;
  /** The caller's repository project's stored setup; null when not theirs. */
  readonly readRepository: (
    userId: number,
    workspaceId: string,
  ) => Promise<Pick<CloudWorkspaceRepositoryDto, 'provisioning'> | null>;
  /**
   * The caller's Add repository combine (CAN-5710), read from its durable
   * journal rather than the keyed store; null when the id names none.
   */
  readonly readCombine: (
    session: WebCoreSession,
    operationId: string,
  ) => Promise<OperationRecord | null>;
  /** The owner gate and Core reads of a keyed commit or push (CAN-5714). */
  readonly git: WebCoreGitOperationDeps;
  /** The caller's cloud pipeline run (CAN-6214); null when the id names none. */
  readonly readRun: (
    session: WebCoreSession,
    operationId: string,
  ) => Promise<OperationRecord | null>;
}

const DEFAULT_READS: WebCoreOperationReads = {
  readWorktree: DEFAULT_DEPS.readWorktree,
  // Loaded lazily: the store and the cloud services bring the persistence layer.
  readRecord: async (principalId, operationId) =>
    (await import('@/lib/web-core/idempotency')).readWebCoreOperationRecord(
      principalId,
      operationId,
      OPERATION_KINDS,
    ),
  readRepository: async (userId, workspaceId) => {
    try {
      return await (
        await import('@/lib/cloud/cloud-repositories')
      ).getWorkspaceRepository(userId, workspaceId);
    } catch (error) {
      if (error instanceof CloudNotFoundError) return null;
      throw error;
    }
  },
  readCombine: (session, operationId) =>
    readWebCoreCombineOperation(session, operationId),
  git: DEFAULT_GIT_OPERATION_DEPS,
  readRun: async (session, operationId) =>
    (
      await (
        await import('@/lib/web-core/cloud-run-reads')
      ).webCoreCloudRunReads()
    ).operation(session, operationId),
};

/** What the record reports now, from the domain row or the receipt. */
interface Live {
  readonly status: OperationStatus;
  readonly scope: CanopyWorkspaceScope;
  readonly revision: number;
  readonly updatedAt: Date;
  readonly error: OperationFailure | null;
  /** The answer to report once completed; the stored outcome otherwise. */
  readonly outcome?: CanopyJsonValue;
}

function operationNotFound(): WebCoreError {
  return refuse('not_found', 'Operation not found.', {
    code: 'core.operation.notFound',
    details: { reason: 'NOT_FOUND' },
  });
}

function gone(
  namespace: 'core.workspace' | 'core.worktree',
  recorded: OperationStatus,
): Pick<Live, 'status' | 'error'> {
  return isTerminalOperationStatus(recorded)
    ? { status: recorded, error: null }
    : {
        status: 'failed',
        error: {
          kind: 'not_found',
          message: 'The work this operation started no longer exists.',
          code: `${namespace}.notFound`,
          retry: { kind: 'never' },
        },
      };
}

function setupFailed(
  namespace: 'core.workspace' | 'core.worktree',
  message: string,
  cloudCode: string | null,
): OperationFailure {
  return {
    kind: 'failed_precondition',
    message,
    code: `${namespace}.invalidState`,
    details: { reason: 'cloud_refused', cloudCode },
    retry: { kind: 'after_refresh', resource: namespace },
  };
}

function worktreeStatus(
  worktree: CloudWorktreeSummaryDto,
): Pick<Live, 'status' | 'error'> {
  const unfinished =
    worktree.state === 'CREATING' || worktree.state === 'FAILED';
  // Retained before its setup finished: the user cancelled that setup.
  if (unfinished && worktree.archivedAtMs !== null)
    return { status: 'cancelled', error: null };
  if (worktree.state === 'CREATING') return { status: 'running', error: null };
  if (worktree.state === 'FAILED')
    return {
      status: 'failed',
      error: setupFailed(
        'core.worktree',
        worktree.stateError?.message ?? 'The worktree setup failed.',
        worktree.stateError?.code ?? null,
      ),
    };
  // shortcut: READY completes the operation even while the cloud still
  // makes the first chat, which is outside the answer; read the creation
  // if a client ever needs to wait for that chat.
  return { status: 'completed', error: null };
}

const GIT_STATUSES = {
  running: 'running',
  succeeded: 'completed',
  cancelled: 'cancelled',
  failed: 'failed',
} as const;

/** The gate or Core cannot be read now; read again rather than go back to the record. */
function gitUnreadable(): WebCoreError {
  return refuse('unavailable', 'The operation cannot be read right now.', {
    retry: { kind: 'same_request' },
  });
}

/**
 * A recorded Git write as it stands, with the target it runs on. The
 * owner gate runs again before Core is read; null when the caller no longer
 * reaches its worktree. A finished one is its record. One the gate or Core
 * cannot read now is `unavailable`: Core's answer is not stored, so the
 * record would report a finished operation as running again.
 */
async function liveGit(
  session: WebCoreSession,
  record: WebCoreOperationRecord,
  kind: WebCoreGitOperationKind,
  git: WebCoreGitOperationDeps,
): Promise<(Live & { readonly target: CloudPullRequestTarget | null }) | null> {
  const stored = WEB_CORE_GIT_RECORD_SCHEMA.safeParse(record.outcome);
  if (!stored.success) return null;
  const { scope, binding, ...handle } = stored.data;
  const recorded = {
    scope,
    revision: 1,
    updatedAt: record.updatedAt,
    status: stored.data.status,
    error: null,
    outcome: GIT_RESULTS[kind] ?? handle,
    target: null,
  };
  if (isTerminalOperationStatus(stored.data.status)) return recorded;
  let target: CloudPullRequestTarget;
  try {
    // The owner gate, then the Core session and mount it ran on: recovery
    // may have replaced the worktree's since.
    const current = await git.resolveTarget(session.user.id, scope);
    target = {
      ...current,
      coreSessionId: binding.coreSessionId,
      repository: { ...current.repository, coreRepoId: binding.coreRepoId },
    };
  } catch (error) {
    if (!(error instanceof CloudPullRequestError)) throw error;
    if (error.code === 'not-found') return null;
    throw gitUnreadable();
  }
  try {
    const state = await git.read(target, handle.operationId);
    const status = GIT_STATUSES[state.status];
    return {
      ...recorded,
      // A commit's outcome names the head it left (worker.git.commit
      // revision 2), which a chain pins its next step to.
      ...(kind === 'worker.git.commit' &&
      state.status === 'succeeded' &&
      state.headSha !== undefined
        ? { outcome: { ...handle, headSha: state.headSha } }
        : {}),
      target,
      status,
      // Core finishing it is the one change since it was recorded.
      revision: isTerminalOperationStatus(status) ? 2 : 1,
      error:
        state.status === 'failed' ? webCoreGitFailure(kind, state.error) : null,
    };
  } catch (error) {
    if (!(error instanceof CloudPullRequestError)) throw error;
    throw gitUnreadable();
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

async function live(
  session: WebCoreSession,
  record: WebCoreOperationRecord,
  reads: WebCoreOperationReads,
): Promise<Live | null> {
  const unchanged = { revision: 1, updatedAt: record.updatedAt };
  const git = gitKind(record.operation);
  if (git) return liveGit(session, record, git, reads.git);
  switch (record.operation) {
    case 'core.worktree.create': {
      const stored = commands['core.worktree.create'].result.safeParse(
        record.outcome,
      );
      if (!stored.success || stored.data.worktreeId === undefined) return null;
      const { worktreeId } = stored.data;
      const read = await reads.readWorktree(session.user.id, worktreeId);
      const workspaceId =
        read?.summary.workspaceId ?? text(stored.data.workspaceId);
      return {
        scope: { ...(workspaceId ? { workspaceId } : {}), worktreeId },
        ...(read === null
          ? { ...unchanged, ...gone('core.worktree', stored.data.status) }
          : {
              ...worktreeStatus(read.summary),
              // The worktree's own revision moves with every setup step.
              revision: read.summary.revision + 1,
              updatedAt:
                read.updatedAt > record.updatedAt
                  ? read.updatedAt
                  : record.updatedAt,
            }),
      };
    }
    case 'core.workspace.create': {
      const stored = commands['core.workspace.create'].result.safeParse(
        record.outcome,
      );
      // A first-project answer with no project carries no operation either.
      if (
        !stored.success ||
        stored.data.operation === null ||
        stored.data.workspace === null
      )
        return null;
      const { workspaceId } = stored.data.workspace;
      const setup = await reads.readRepository(session.user.id, workspaceId);
      const recorded = stored.data.operation.state;
      return {
        ...unchanged,
        scope: { workspaceId },
        ...(setup === null
          ? gone(
              'core.workspace',
              recorded === 'succeeded'
                ? 'completed'
                : recorded === 'waiting'
                  ? 'paused'
                  : recorded,
            )
          : setup.provisioning.state === 'PENDING'
            ? { status: 'running', error: null }
            : setup.provisioning.state === 'READY'
              ? { status: 'completed', error: null }
              : {
                  status: 'failed',
                  error: setupFailed(
                    'core.workspace',
                    'The project setup failed.',
                    setup.provisioning.errorCode,
                  ),
                }),
      };
    }
    case 'core.workspace.delete':
    case 'core.worktree.delete': {
      const stored = commands[record.operation].result.safeParse(
        record.outcome,
      );
      if (!stored.success) return null;
      const workspaceId = text(stored.data.workspaceId);
      const worktreeId = text(stored.data.worktreeId);
      return {
        ...unchanged,
        status: stored.data.status,
        error: null,
        scope: {
          ...(workspaceId ? { workspaceId } : {}),
          ...(worktreeId ? { worktreeId } : {}),
        },
      };
    }
    default:
      return null;
  }
}

/** The operation record `core.operation.get` and `.cancel` answer. */
function operationRecord(
  session: WebCoreSession,
  operationId: string,
  record: WebCoreOperationRecord,
  current: Live,
): OperationRecord {
  const updatedAt = current.updatedAt.toISOString();
  const outcome = CanopyJsonValueSchema.safeParse(
    current.outcome ?? record.outcome,
  );
  return {
    operationId,
    kind: record.operation,
    status: current.status,
    revision: current.revision,
    parentOperationId: null,
    rootOperationId: operationId,
    authorityId: webCoreIdentity(session.brandId).authorityId,
    executionTargetId: null,
    runtimeDelegationId: null,
    scope: current.scope,
    // No connection id is stored with the record: the principal stands in.
    origin: { kind: 'client', sourceId: session.principalId },
    owner: { kind: 'principal', id: session.principalId },
    receipt: {
      // A pull or fetch is unkeyed: its record is stored under Core's id.
      idempotencyKey:
        record.operation === 'worker.git.pull' ||
        record.operation === 'worker.git.fetch'
          ? null
          : record.key,
      acceptedAt: record.createdAt.toISOString(),
      outcome: 'recorded',
    },
    createdAt: record.createdAt.toISOString(),
    updatedAt,
    completedAt: isTerminalOperationStatus(current.status) ? updatedAt : null,
    progress: null,
    outcome:
      current.status === 'completed' && outcome.success ? outcome.data : null,
    error: current.error,
    cancellation: null,
    restart: null,
  };
}

export async function getWebCoreOperation(
  session: WebCoreSession,
  params: CoreOperationGetParams,
  reads: WebCoreOperationReads = DEFAULT_READS,
): Promise<CoreOperationGetResult> {
  const record = await reads.readRecord(
    session.principalId,
    params.operationId,
  );
  if (!record) {
    const combine = await reads.readCombine(session, params.operationId);
    if (combine) return { operation: combine };
    const run = await reads.readRun(session, params.operationId);
    if (run) return { operation: run };
  }
  const current = record && (await live(session, record, reads));
  if (!record || !current) throw operationNotFound();
  return {
    operation: operationRecord(session, params.operationId, record, current),
  };
}

export interface WebCoreOperationCancelDeps extends Pick<
  WebCoreOperationReads,
  'readRecord' | 'git'
> {
  readonly combine: WebCoreCombineDeps;
  /** Cancels the caller's cloud pipeline run; null when the id names none. */
  readonly cancelRun: (
    session: WebCoreSession,
    params: CoreOperationCancelParams,
  ) => Promise<CoreOperationCancelResult | null>;
}

const DEFAULT_CANCEL_DEPS: WebCoreOperationCancelDeps = {
  readRecord: DEFAULT_READS.readRecord,
  git: DEFAULT_READS.git,
  combine: DEFAULT_COMBINE_DEPS,
  cancelRun: async (session, params) => {
    const reads = await (
      await import('@/lib/web-core/cloud-run-reads')
    ).webCoreCloudRunReads();
    const cancelled = await reads.cancel(session, {
      operationId: params.operationId,
      // One cancel per run: a repeat joins the request already made.
      idempotencyKey: `core.operation.cancel:${params.operationId}`,
      reason: params.reason,
      ...(params.expectedRevision === undefined
        ? {}
        : { expectedRevision: params.expectedRevision }),
    });
    return cancelled === null
      ? null
      : { operation: cancelled.run.record, outcome: cancelled.outcome };
  },
};

/**
 * Cancels the caller's Git write (CAN-5714, CAN-6115) in Core, which
 * decides from evidence: the operation then ends cancelled, or as its result
 * when it finished first, as the panel's cancel does.
 */
async function cancelGit(
  session: WebCoreSession,
  record: WebCoreOperationRecord,
  kind: WebCoreGitOperationKind,
  params: CoreOperationCancelParams,
  git: WebCoreGitOperationDeps,
): Promise<CoreOperationCancelResult> {
  const current = await liveGit(session, record, kind, git);
  if (current === null) throw operationNotFound();
  if (
    params.expectedRevision !== undefined &&
    params.expectedRevision !== current.revision
  )
    throw refuse('conflict', 'The operation changed. Reread and retry.', {
      code: 'core.operation.revisionConflict',
      details: {
        reason: 'REVISION_CONFLICT',
        currentRevision: current.revision,
      },
      retry: { kind: 'after_refresh', resource: 'core.operation.get' },
    });
  const operation = operationRecord(
    session,
    params.operationId,
    record,
    current,
  );
  if (isTerminalOperationStatus(current.status))
    return { operation, outcome: 'already-terminal' };
  const unreachable = refuse(
    'failed_precondition',
    'The worktree cannot be reached to cancel this now.',
    {
      code: 'core.operation.invalidState',
      details: { reason: 'INVALID_STATE' },
      retry: { kind: 'after_refresh', resource: 'core.operation.get' },
    },
  );
  if (current.target === null) throw unreachable;
  const requestedAt = new Date().toISOString();
  try {
    await git.cancel(current.target, params.operationId);
  } catch (error) {
    if (error instanceof CloudPullRequestError) throw unreachable;
    throw error;
  }
  return {
    operation: {
      ...operation,
      cancellation: {
        requestedAt,
        requestedBy: session.principalId,
        reason: params.reason,
      },
    },
    outcome: 'requested',
  };
}

/**
 * Cancels the caller's Add repository combine (CAN-5710), keyed commit or
 * push (CAN-5714), pull or fetch still running (CAN-6115), or cloud pipeline
 * run (CAN-6214). Every other kind this core records finishes in its request
 * or has no cancel of its own, so a caller's operation of another kind is
 * `capability_unavailable`, distinct from an id that names nothing of theirs
 * (`notFound`). The catalog's strict error details carry no field list, so
 * the refusal names the kind in its message only.
 */
export async function cancelWebCoreOperation(
  session: WebCoreSession,
  params: CoreOperationCancelParams,
  deps: WebCoreOperationCancelDeps = DEFAULT_CANCEL_DEPS,
): Promise<CoreOperationCancelResult> {
  const journal = await deps.combine.findCombine(
    session.user.id,
    params.operationId,
  );
  if (journal)
    return cancelWebCoreCombine(session, journal, params, deps.combine);
  const record = await deps.readRecord(session.principalId, params.operationId);
  const git = record && gitKind(record.operation);
  if (record && git) return cancelGit(session, record, git, params, deps.git);
  if (record)
    throw refuse(
      'capability_unavailable',
      `This core cannot cancel a ${record.operation} operation.`,
    );
  const run = await deps.cancelRun(session, params);
  if (run) return run;
  throw operationNotFound();
}

export const WEB_CORE_OPERATION_OPERATIONS = {
  'core.operation.get': defineWebCoreOperation(
    'core.operation.get',
    CORE_QUERY_DEFINITIONS['core.operation.get'],
    ({ session, params }) => getWebCoreOperation(session, params),
  ),
  'core.operation.cancel': defineWebCoreOperation(
    'core.operation.cancel',
    CORE_INSTRUCTION_DEFINITIONS['core.operation.cancel'],
    ({ session, params }) => cancelWebCoreOperation(session, params),
  ),
};
