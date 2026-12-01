// ---------------------------------------------------------------------------
// Add repository's combine over the web core (CAN-6093).
//
// With `canopy-web-core-client` on, the dialog's start, read, retry and
// cancel go as `core.workspace.composition.combine`, `core.operation.get`,
// `core.workspace.composition.retry` and `core.operation.cancel` (the writes
// with the same-origin wake proof), and each answer is rebuilt as the
// route's `{ operation, worktree }` from the operation record and the
// worktree read back over `core.worktree.get`. A running record is the
// status the worktree's saved combine names (`committed`, `cancelling`), or
// `committed` once its scope left the source project, so the dialog lands
// on the destination as it does on the route.
//
// Known limit with the flag on (orchestrator-accepted): the operation
// carries no Retry-After, so the dialog polls on its fallback interval.
// ---------------------------------------------------------------------------

import {
  CoreOperationCancelResultSchema,
  CoreOperationGetResultSchema,
  CoreWorkspaceCompositionCombineResultSchema,
  type OperationRecord,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import {
  isCloudWorktreeCombineFailureCode,
  type CloudWorktreeCombineOperationDto,
} from '@/lib/cloud/cloud-worktree-combine-contracts';
import { readCloudWorktreeCombineAnswer } from '@/lib/cloud-client/cloud-worktree-combine';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import type {
  CloudWorktreeCombineRead,
  CloudWorktreeCombineTransport,
} from './cloud-worktree-combine-requests';
import { CloudRequestError } from './cloud-request-error';
import { asRouteError } from './web-core-worktree-create';
import {
  currentWorktreeRevision,
  requestWorktreeRead,
  webCoreRequest,
} from './web-core-requests';

const WAKE_PROOF = {
  [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
};

const CANCEL_REASON = 'Cancelled from Add repository.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `run`, settling when `signal` aborts, as the route's fetch does. */
function abortable<T>(run: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([
    run,
    new Promise<never>((_, reject) => {
      if (signal.aborted) return reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    }),
  ]);
}

/** The worktree's saved combine, when it is this one, and its project. */
interface SavedCombine {
  readonly status: 'committed' | 'cancelling';
  readonly workspaceId: string;
}

/** The route's operation from the web core's record of it. */
function routeOperation(
  record: OperationRecord,
  sourceWorkspaceId: string,
  cancelling: boolean,
  saved: SavedCombine | null,
): CloudWorktreeCombineOperationDto {
  const moved = record.scope.workspaceId !== sourceWorkspaceId;
  const status: CloudWorktreeCombineOperationDto['status'] =
    record.status === 'completed'
      ? 'completed'
      : record.status === 'cancelled' || record.status === 'failed'
        ? 'cancelled'
        : record.status === 'paused'
          ? 'blocked'
          : cancelling || saved?.status === 'cancelling'
            ? 'cancelling'
            : moved || saved?.status === 'committed'
              ? 'committed'
              : 'pending';
  const details = isRecord(record.error?.details)
    ? record.error.details
    : undefined;
  const cloudCode = details?.cloudCode;
  const { worktreeId } = record.scope;
  // A worktree read after the record names the commit's project itself, so
  // a record read before the commit still lands on the destination.
  const workspaceId =
    status === 'committed' && saved?.status === 'committed'
      ? saved.workspaceId
      : record.scope.workspaceId;
  return {
    id: record.operationId,
    status,
    // shortcut: the record carries no journal phase or created flag, and
    // the dialog reads neither; upgrade if a caller starts to.
    phase: record.status,
    // The record's revision is the journal's plus one.
    revision: record.revision - 1,
    destination:
      (status === 'committed' || status === 'completed') &&
      typeof workspaceId === 'string' &&
      typeof worktreeId === 'string'
        ? { projectId: workspaceId, worktreeId, created: false }
        : null,
    failure: isCloudWorktreeCombineFailureCode(cloudCode)
      ? { code: cloudCode, retryable: details?.retryable === true }
      : null,
  };
}

/**
 * The combine routes' requests over the web core. `sourceWorkspaceId` is the
 * project the worktree was in when the dialog opened: a record whose scope
 * left it has committed.
 */
export function webCoreCombineTransport(
  connection: WebCoreConnection,
  sourceWorkspaceId: string,
): CloudWorktreeCombineTransport {
  const call = async (
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    wake = false,
  ): Promise<unknown> => {
    try {
      return await abortable(
        webCoreRequest(
          connection,
          method,
          params,
          wake ? WAKE_PROOF : undefined,
        ),
        signal,
      );
    } catch (error) {
      throw asRouteError(error);
    }
  };

  /** The route's answer for `record`, with the worktree read back. */
  const answer = async (
    worktreeId: string,
    record: OperationRecord,
    signal: AbortSignal,
    cancelling = false,
  ): Promise<CloudWorktreeCombineRead> => {
    const read: unknown = await requestWorktreeRead(
      connection,
      worktreeId,
      signal,
    ).catch(() => null);
    const worktree = isRecord(read) ? read.worktree : null;
    const savedCombine = isRecord(worktree) ? worktree.activeCombine : null;
    const saved: SavedCombine | null =
      isRecord(worktree) &&
      typeof worktree.workspaceId === 'string' &&
      isRecord(savedCombine) &&
      savedCombine.id === record.operationId &&
      (savedCombine.status === 'committed' ||
        savedCombine.status === 'cancelling')
        ? { status: savedCombine.status, workspaceId: worktree.workspaceId }
        : null;
    const parsed = readCloudWorktreeCombineAnswer({
      operation: routeOperation(record, sourceWorkspaceId, cancelling, saved),
      worktree,
    });
    if (parsed === null)
      throw new Error('Couldn’t read the combine. Try again.');
    return { answer: parsed, retryAfterSeconds: null };
  };

  const read = async (
    worktreeId: string,
    operationId: string,
    signal: AbortSignal,
  ): Promise<CloudWorktreeCombineRead> =>
    answer(
      worktreeId,
      CoreOperationGetResultSchema.parse(
        await call('core.operation.get', { operationId }, signal),
      ).operation,
      signal,
    );

  return {
    // The dialog's operationId is the key, so a repeat is the same combine.
    // Fenced as the route fences, by the lifecycle revision the dialog read:
    // setup or a first message moves only the aggregate one (CAN-6110), so
    // the current aggregate one is sent while the lifecycle holds. Once it
    // moved (also by this key's own claim, before a replay), the revision
    // the dialog read is sent: the web core replays a known key before its
    // fence, and refuses anything else as the route's worktree changed.
    start: async (worktreeId, request, signal) => {
      let expectedRevision: number;
      try {
        expectedRevision = await abortable(
          currentWorktreeRevision(connection, request.worktree),
          signal,
        );
      } catch (error) {
        const refusal = asRouteError(error);
        if (
          !(refusal instanceof CloudRequestError) ||
          refusal.code !== 'cloud-worktree-changed'
        )
          throw refusal;
        expectedRevision = request.worktree.revision;
      }
      const started = CoreWorkspaceCompositionCombineResultSchema.parse(
        await call(
          'core.workspace.composition.combine',
          {
            worktreeId,
            addWorkspaceIds: [...request.selectedWorkspaceIds],
            expectedRevision,
            moveChats: true,
            _meta: { idempotencyKey: request.operationId },
          },
          signal,
          true,
        ),
      );
      return read(worktreeId, started.operation.operationId, signal);
    },
    read,
    retry: async (worktreeId, operationId, signal) => {
      await call(
        'core.workspace.composition.retry',
        { operationId, _meta: { idempotencyKey: crypto.randomUUID() } },
        signal,
        true,
      );
      return read(worktreeId, operationId, signal);
    },
    cancel: async (worktreeId, operationId, expectedRevision, signal) => {
      let cancelled;
      try {
        cancelled = CoreOperationCancelResultSchema.parse(
          await call(
            'core.operation.cancel',
            {
              operationId,
              reason: CANCEL_REASON,
              expectedRevision: expectedRevision + 1,
            },
            signal,
            true,
          ),
        );
      } catch (error) {
        // A cancel that lost the race with the commit (or a newer revision)
        // is refused; the route answered the combine as it stands instead.
        if (signal.aborted) throw error;
        const current = await read(worktreeId, operationId, signal).catch(
          () => null,
        );
        if (current === null || current.answer.operation.status === 'pending')
          throw error;
        return current;
      }
      return answer(
        worktreeId,
        cancelled.operation,
        signal,
        cancelled.outcome === 'requested',
      );
    },
  };
}
