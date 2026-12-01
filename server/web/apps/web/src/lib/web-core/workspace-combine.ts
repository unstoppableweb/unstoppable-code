// ---------------------------------------------------------------------------
// Web core Add repository (CAN-5710 part C).
//
// `core.workspace.composition.combine` (its worktree form) and
// `core.workspace.composition.retry` over the cloud combine journal the REST
// routes use (`cloudWorktreeCombineService`, REG-3113), plus the combine's
// operation record that `core.operation.get` and `.cancel` read. The service
// stays the only writer and keeps its own checks: the owner (live
// organization membership included), funding, the rollout switch
// (`CLOUD_WORKTREE_COMBINE_ENABLED`, consulted only for a new operation) and
// the worktree's lifecycle revision under its lock.
//
// The cloud operation id is derived from the principal and the idempotency
// key, so a same-key retry resumes the same journal row: the cloud replays a
// matching request and refuses another one, which is the catalog's key reuse.
// A replay sends the lifecycle revision the journal froze, never a fresh one.
// Starting, cancelling and retrying wake or stop a billable sandbox, so they
// require the same-origin wake proof the REST routes require.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  isTerminalOperationStatus,
  type CoreWorkspaceCompositionCombineParams,
  type CoreWorkspaceCompositionCombineResult,
  type CoreWorkspaceCompositionRetryParams,
  type OperationFailure,
  type OperationRecord,
  type OperationStatus,
} from '@canopy/protocol/canopy-core';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import type {
  CloudWorktreeCombineAnswer,
  CloudWorktreeCombineService,
} from '@/lib/cloud/cloud-worktree-combine';
import {
  CLOUD_WORKTREE_COMBINE_FAILURE_COPY,
  cloudWorktreeCombineStatusOf,
  type CloudWorktreeCombineStatus,
} from '@/lib/cloud/cloud-worktree-combine-contracts';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import type { withIdempotency } from '@/lib/web-core/idempotency';
import { webCoreIdentity } from '@/lib/web-core/identity';
import {
  defineWebCoreOperation,
  refuse,
  WEB_CORE_KEY_REUSED_MESSAGE,
  WebCoreError,
} from '@/lib/web-core/operations';
import {
  hasWakeProof,
  requireWakeProof,
  WAKE_PROOF_MESSAGE,
} from '@/lib/web-core/wake-proof';
import { webCoreDerivedId } from '@/lib/web-core/workspace-lifecycle';
import {
  DEFAULT_DEPS as COMMAND_DEPS,
  type WebCoreWorkspaceCommandDeps,
} from '@/lib/web-core/workspace-commands';

const definitions = CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS;
export const WEB_CORE_COMBINE_KIND = 'core.workspace.composition.combine';

/** A combine journal row the caller owns, as the operation reads need it. */
export interface WebCoreCombineJournal {
  readonly operationId: string;
  readonly worktreeId: string;
  readonly sourceWorkspaceId: string;
  /** The lifecycle revision the first request was admitted at. */
  readonly expectedRevision: number;
  readonly status: CloudWorktreeCombineStatus;
  /** The journal's own revision, which moves with every visible change. */
  readonly revision: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** The cloud reads and writes these operations use; injectable for tests. */
export interface WebCoreCombineDeps extends Pick<
  WebCoreWorkspaceCommandDeps,
  'readWorktree'
> {
  /** The caller's journal for `operationId`; null when absent or not theirs. */
  readonly findCombine: (
    userId: number,
    operationId: string,
  ) => Promise<WebCoreCombineJournal | null>;
  readonly service: () => Promise<
    Pick<CloudWorktreeCombineService, 'start' | 'read' | 'cancel' | 'retry'>
  >;
  readonly withIdempotency: typeof withIdempotency;
}

export const DEFAULT_COMBINE_DEPS: WebCoreCombineDeps = {
  readWorktree: COMMAND_DEPS.readWorktree,
  // Loaded lazily: the store and the cloud services bring the persistence layer.
  findCombine: async (userId, operationId) => {
    if (!isUuid(operationId)) return null;
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.cloudWorktreeCombine.findFirst({
      where: {
        externalId: canonicalizeUuid(operationId),
        account: { userId },
      },
      select: {
        externalId: true,
        sourceWorkspaceExternalId: true,
        expectedRevision: true,
        decision: true,
        phase: true,
        errorCode: true,
        revision: true,
        createdAt: true,
        updatedAt: true,
        worktree: { select: { externalId: true } },
      },
    });
    return row === null
      ? null
      : {
          operationId: row.externalId,
          worktreeId: row.worktree.externalId,
          sourceWorkspaceId: row.sourceWorkspaceExternalId,
          expectedRevision: row.expectedRevision,
          status: cloudWorktreeCombineStatusOf(row),
          revision: row.revision,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
  },
  service: async () =>
    (
      await import('@/lib/cloud/cloud-worktree-combine')
    ).cloudWorktreeCombineService(),
  withIdempotency: COMMAND_DEPS.withIdempotency,
};

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

function unsupported(field: string, message: string): WebCoreError {
  return refuse('capability_unavailable', message, {
    details: { unsupported: [field] },
  });
}

function combineNotFound(
  message = 'Worktree or project not found.',
): WebCoreError {
  return refuse('not_found', message, { code: 'core.workspace.notFound' });
}

/** A combine service refusal as the catalog's typed error; anything else propagates. */
async function combineRefusal(error: unknown): Promise<WebCoreError> {
  if (error instanceof WebCoreError) return error;
  if (error instanceof CloudNotFoundError) return combineNotFound();
  if (error instanceof WorkOwnerRefusedError)
    return refuse('permission_denied', error.message);
  // Each keeps the REST route's code as details.cloudCode, which the
  // browser's Add repository reads as the route's (CAN-6093).
  if (error instanceof CloudWorktreeError)
    switch (error.code) {
      case 'cloud-worktree-changed':
        return refuse('conflict', 'The worktree changed. Reread and retry.', {
          code: 'core.workspace.revisionConflict',
          details: { cloudCode: error.code },
          retry: { kind: 'after_refresh', resource: 'core.worktree.get' },
        });
      case 'cloud-worktree-idempotency-conflict':
        return refuse(
          'conflict',
          'The idempotency key was used with different params.',
          {
            code: 'core.workspace.idempotencyKeyReused',
            details: { cloudCode: error.code },
          },
        );
      case 'cloud-worktree-combine-disabled':
        return refuse('capability_unavailable', error.message, {
          details: { reason: 'combine_disabled', cloudCode: error.code },
        });
      case 'cloud-worktree-request-invalid':
        return refuse('invalid_argument', error.message, {
          details: { cloudCode: error.code },
        });
      default:
        return refuse('failed_precondition', error.message, {
          code: 'core.workspace.invalidState',
          details: { reason: 'cloud_refused', cloudCode: error.code },
          retry: { kind: 'after_refresh', resource: 'core.worktree.get' },
        });
    }
  // Only an unmapped error gets here, once the cloud services are loaded.
  const { CloudAccountProvisioningError } =
    await import('@/lib/cloud/cloud-service');
  if (error instanceof CloudAccountProvisioningError)
    return refuse('unavailable', error.message, {
      details: { cloudCode: error.code },
      retry: {
        kind: 'same_idempotency_key',
        delayMs: error.retryAfterSeconds * 1000,
      },
    });
  const { CloudBillingError, CloudOwnKeyLimitError } =
    await import('@/lib/cloud/cloud-billing');
  // The REST 402: nothing changes until the user adds funds.
  if (error instanceof CloudBillingError)
    return refuse('failed_precondition', error.message, {
      code: 'core.workspace.invalidState',
      details: {
        reason: 'insufficient_credits',
        cloudCode: error.code,
        ...(error instanceof CloudOwnKeyLimitError
          ? { resetsAt: error.resetsAt.toISOString() }
          : {}),
      },
      retry: { kind: 'after_refresh', resource: 'core.worktree.get' },
    });
  throw error;
}

async function call<Result>(run: () => Promise<Result>): Promise<Result> {
  try {
    return await run();
  } catch (error) {
    throw await combineRefusal(error);
  }
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

/** The combine result's coarse state. */
const COMBINE_STATES = {
  pending: 'running',
  committed: 'running',
  cancelling: 'running',
  blocked: 'waiting',
  completed: 'succeeded',
  cancelled: 'cancelled',
} as const satisfies Record<
  CloudWorktreeCombineStatus,
  CoreWorkspaceCompositionCombineResult['operation']['state']
>;

/** The operation record's status: a combine waiting for the user is paused. */
const OPERATION_STATUSES = {
  pending: 'running',
  committed: 'running',
  cancelling: 'running',
  blocked: 'paused',
  completed: 'completed',
  cancelled: 'cancelled',
} as const satisfies Record<CloudWorktreeCombineStatus, OperationStatus>;

/** Where the worktree is now: the destination once the move committed. */
export function combineResult(
  answer: CloudWorktreeCombineAnswer,
  journal: Pick<WebCoreCombineJournal, 'worktreeId' | 'sourceWorkspaceId'>,
): CoreWorkspaceCompositionCombineResult {
  const { destination } = answer.operation;
  const worktreeId = destination?.worktreeId ?? journal.worktreeId;
  return {
    workspaceId:
      destination?.projectId ??
      answer.worktree?.workspaceId ??
      journal.sourceWorkspaceId,
    worktreeId,
    movedResources:
      destination === null ? [] : [{ kind: 'worktree', id: worktreeId }],
    operation: {
      operationId: answer.operation.id,
      state: COMBINE_STATES[answer.operation.status],
    },
    warnings: [],
  };
}

function combineFailure(
  failure: CloudWorktreeCombineAnswer['operation']['failure'],
): OperationFailure | null {
  if (failure === null) return null;
  return {
    kind: 'failed_precondition',
    message: CLOUD_WORKTREE_COMBINE_FAILURE_COPY[failure.code],
    code: 'core.workspace.invalidState',
    details: {
      reason: 'cloud_refused',
      cloudCode: failure.code,
      retryable: failure.retryable,
    },
    retry: failure.retryable
      ? { kind: 'after_refresh', resource: 'core.operation.get' }
      : { kind: 'never' },
  };
}

/** The combine as `core.operation.get` and `.cancel` answer it. */
export function combineOperationRecord(
  session: WebCoreSession,
  journal: WebCoreCombineJournal,
  answer: CloudWorktreeCombineAnswer,
): OperationRecord {
  const status = OPERATION_STATUSES[answer.operation.status];
  const result = combineResult(answer, journal);
  const updatedAt = journal.updatedAt.toISOString();
  const terminal = isTerminalOperationStatus(status);
  return {
    operationId: journal.operationId,
    kind: WEB_CORE_COMBINE_KIND,
    status,
    // The record revision starts at 1; the journal's starts at 0.
    revision: answer.operation.revision + 1,
    parentOperationId: null,
    rootOperationId: journal.operationId,
    authorityId: webCoreIdentity(session.brandId).authorityId,
    executionTargetId: null,
    runtimeDelegationId: null,
    scope: { workspaceId: result.workspaceId, worktreeId: result.worktreeId },
    origin: { kind: 'client', sourceId: session.principalId },
    owner: { kind: 'principal', id: session.principalId },
    // The cloud journal is keyed by the derived id, not the client's key.
    receipt: {
      idempotencyKey: null,
      acceptedAt: journal.createdAt.toISOString(),
      outcome: terminal ? 'recorded' : 'pending',
    },
    createdAt: journal.createdAt.toISOString(),
    updatedAt,
    completedAt: terminal ? updatedAt : null,
    progress: null,
    outcome: status === 'completed' ? result : null,
    error: combineFailure(answer.operation.failure),
    cancellation: null,
    restart: null,
  };
}

/**
 * The caller's combine for `core.operation.get`, advanced as the REST read
 * advances it; null when the id names no combine of theirs.
 */
export async function readWebCoreCombineOperation(
  session: WebCoreSession,
  operationId: string,
  deps: WebCoreCombineDeps = DEFAULT_COMBINE_DEPS,
): Promise<OperationRecord | null> {
  const journal = await deps.findCombine(session.user.id, operationId);
  if (journal === null) return null;
  const service = await deps.service();
  const answer = await call(() =>
    service.read(session.user.id, journal.worktreeId, journal.operationId),
  );
  const read = await deps.findCombine(session.user.id, operationId);
  return combineOperationRecord(session, read ?? journal, answer);
}

/** `core.operation.cancel` of the caller's combine `journal`. */
export async function cancelWebCoreCombine(
  session: WebCoreSession,
  journal: WebCoreCombineJournal,
  params: { readonly reason: string; readonly expectedRevision?: number },
  deps: WebCoreCombineDeps = DEFAULT_COMBINE_DEPS,
): Promise<{
  readonly operation: OperationRecord;
  readonly outcome: 'cancelled' | 'requested' | 'already-terminal';
}> {
  const currentRevision = journal.revision + 1;
  if (
    params.expectedRevision !== undefined &&
    params.expectedRevision !== currentRevision
  )
    throw refuse('conflict', 'The operation changed. Reread and retry.', {
      code: 'core.operation.revisionConflict',
      details: { reason: 'REVISION_CONFLICT', currentRevision },
      retry: { kind: 'after_refresh', resource: 'core.operation.get' },
    });
  const service = await deps.service();
  const userId = session.user.id;
  // A finished combine is only read, so it needs no wake proof.
  if (journal.status === 'completed' || journal.status === 'cancelled') {
    const answer = await operationCall(() =>
      service.read(userId, journal.worktreeId, journal.operationId),
    );
    return {
      operation: combineOperationRecord(session, journal, answer),
      outcome: 'already-terminal',
    };
  }
  // The operation catalog's strict details carry no wake reason.
  if (!hasWakeProof(session))
    throw refuse('permission_denied', WAKE_PROOF_MESSAGE);
  const requestedAt = new Date().toISOString();
  // The record revision is the journal's plus one; the CANCEL's own
  // compare-and-set checks it, so a journal that moved since is a conflict.
  const answer = await operationCall(() =>
    service.cancel(
      userId,
      journal.worktreeId,
      journal.operationId,
      params.expectedRevision === undefined
        ? undefined
        : params.expectedRevision - 1,
    ),
  );
  const { status } = answer.operation;
  if (status === 'committed')
    throw refuse(
      'failed_precondition',
      'The worktree already moved; a committed combine can’t be cancelled.',
      {
        code: 'core.operation.invalidState',
        details: { reason: 'INVALID_STATE' },
        retry: { kind: 'never' },
      },
    );
  const read = await deps.findCombine(userId, journal.operationId);
  const record = combineOperationRecord(session, read ?? journal, answer);
  return {
    operation:
      status === 'completed'
        ? record
        : {
            ...record,
            cancellation: {
              requestedAt,
              requestedBy: session.principalId,
              reason: params.reason,
            },
          },
    outcome:
      status === 'completed'
        ? 'already-terminal'
        : status === 'cancelled'
          ? 'cancelled'
          : 'requested',
  };
}

/**
 * A combine call answered in the operation catalog's terms: its codes are
 * `core.operation.*`, so a vanished journal is `core.operation.notFound` and
 * a combine code is dropped, keeping the kind and the reason.
 */
async function operationCall<Result>(
  run: () => Promise<Result>,
): Promise<Result> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CloudNotFoundError)
      throw refuse('not_found', 'Operation not found.', {
        code: 'core.operation.notFound',
        details: { reason: 'NOT_FOUND' },
      });
    if (
      error instanceof CloudWorktreeError &&
      error.code === 'cloud-worktree-changed'
    )
      throw refuse('conflict', 'The operation changed. Reread and retry.', {
        code: 'core.operation.revisionConflict',
        details: { reason: 'REVISION_CONFLICT' },
        retry: { kind: 'after_refresh', resource: 'core.operation.get' },
      });
    const {
      code: _code,
      details: _details,
      ...payload
    } = (await combineRefusal(error)).payload;
    throw new WebCoreError({
      ...payload,
      retry:
        payload.retry.kind === 'after_refresh'
          ? { kind: 'after_refresh', resource: 'core.operation.get' }
          : { kind: 'never' },
    });
  }
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

export async function combineWebCoreWorktree(
  session: WebCoreSession,
  params: CoreWorkspaceCompositionCombineParams,
  deps: WebCoreCombineDeps = DEFAULT_COMBINE_DEPS,
): Promise<CoreWorkspaceCompositionCombineResult> {
  if ('optionId' in params)
    throw unsupported(
      'optionId',
      'This core combines a worktree with projects; it serves no composition options.',
    );
  if (!params.moveChats)
    throw unsupported(
      'moveChats',
      'A cloud worktree always moves with its chats.',
    );
  const added = params.addWorkspaceIds.map((id) => id.toLowerCase());
  if (new Set(added).size !== added.length)
    throw refuse('invalid_argument', 'addWorkspaceIds must be distinct.');
  requireWakeProof(session);
  // Cloud ids are UUIDs: any other id names nothing the caller owns.
  if (!isUuid(params.worktreeId) || !added.every((id) => isUuid(id)))
    throw combineNotFound();
  const worktreeId = canonicalizeUuid(params.worktreeId);
  const operationId = webCoreDerivedId(
    session.principalId,
    WEB_CORE_COMBINE_KIND,
    params._meta.idempotencyKey,
    'operation',
  );
  const saved = await deps.findCombine(session.user.id, operationId);
  let expectedRevision: number;
  let expectedWorktreeRevision: number | undefined;
  let sourceWorkspaceId: string;
  if (saved !== null) {
    // A same-key retry: the journal's own request decides, before any read.
    if (saved.worktreeId !== worktreeId)
      throw await combineRefusal(
        new CloudWorktreeError('cloud-worktree-idempotency-conflict'),
      );
    expectedRevision = saved.expectedRevision;
    sourceWorkspaceId = saved.sourceWorkspaceId;
  } else {
    const read = await deps.readWorktree(session.user.id, worktreeId);
    if (read === null) throw combineNotFound('Worktree not found.');
    if (read.summary.revision !== params.expectedRevision)
      throw await combineRefusal(
        new CloudWorktreeError('cloud-worktree-changed'),
      );
    // The claim checks both revisions again under the worktree lock.
    expectedRevision = read.summary.lifecycleRevision;
    expectedWorktreeRevision = params.expectedRevision;
    sourceWorkspaceId = read.summary.workspaceId;
  }
  const service = await deps.service();
  const answer = await call(() =>
    service.start(session.user.id, worktreeId, {
      operationId,
      expectedRevision,
      ...(expectedWorktreeRevision === undefined
        ? {}
        : { expectedWorktreeRevision }),
      selectedWorkspaceIds: added,
    }),
  );
  return combineResult(answer, { worktreeId, sourceWorkspaceId });
}

export async function retryWebCoreCombine(
  session: WebCoreSession,
  params: CoreWorkspaceCompositionRetryParams,
  deps: WebCoreCombineDeps = DEFAULT_COMBINE_DEPS,
): Promise<CoreWorkspaceCompositionCombineResult> {
  requireWakeProof(session);
  try {
    return await keyedRetry(session, params, deps);
  } catch (error) {
    // The catalog's code for a reused key, not the store's generic refusal.
    if (
      error instanceof WebCoreError &&
      error.payload.message === WEB_CORE_KEY_REUSED_MESSAGE
    )
      throw refuse('conflict', error.payload.message, {
        code: 'core.workspace.idempotencyKeyReused',
      });
    throw error;
  }
}

function keyedRetry(
  session: WebCoreSession,
  params: CoreWorkspaceCompositionRetryParams,
  deps: WebCoreCombineDeps,
): Promise<CoreWorkspaceCompositionCombineResult> {
  return deps.withIdempotency(
    session,
    {
      name: 'core.workspace.composition.retry',
      result: definitions['core.workspace.composition.retry'].result,
    },
    params._meta.idempotencyKey,
    params,
    async () => {
      const journal = await deps.findCombine(
        session.user.id,
        params.operationId,
      );
      if (journal === null) throw combineNotFound('Operation not found.');
      const service = await deps.service();
      const answer = await call(() =>
        service.retry(session.user.id, journal.worktreeId, journal.operationId),
      );
      return combineResult(answer, journal);
    },
  );
}

export const WEB_CORE_WORKSPACE_COMBINE_OPERATIONS = {
  'core.workspace.composition.combine': defineWebCoreOperation(
    'core.workspace.composition.combine',
    definitions['core.workspace.composition.combine'],
    ({ session, params }) => combineWebCoreWorktree(session, params),
    // Hidden while Cloud Git is off, as the REST combine is.
    isCloudGitEnabled,
  ),
  'core.workspace.composition.retry': defineWebCoreOperation(
    'core.workspace.composition.retry',
    definitions['core.workspace.composition.retry'],
    ({ session, params }) => retryWebCoreCombine(session, params),
    // Hidden while Cloud Git is off, as the REST combine is.
    isCloudGitEnabled,
  ),
};
