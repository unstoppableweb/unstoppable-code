import { createHash } from 'node:crypto';
import {
  CORE_SUMMARY_GRANTS,
  CORE_SUMMARY_INSTRUCTION_DEFINITIONS,
  CORE_WORKTREE_SUMMARY_INSTRUCTION_DEFINITIONS,
  type CanopyWorkspaceScope,
  type CoreSummaryOperationRef,
  type CoreSummaryRegenerateParams,
  type CoreWorktreeSummaryCancelParams,
  type CoreWorktreeSummaryCancelResult,
  type CoreWorktreeSummaryRefreshParams,
  type CoreWorktreeSummaryScheduleParams,
  type CoreWorktreeSummaryScheduleResult,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isReservedProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { validateId } from '../identifiers';
import { OperationLedgerRefusedError } from '../operations/ledger/errors';
import {
  readWorktreeSummaryFileFromDataRoot,
  summarySourceRevision,
} from '../worktree/summary-read';
import type {
  CoreSummarySchedule,
  SummaryScope,
} from './core-summary-schedule';

export const CORE_SUMMARY_KEYED_WRITE_OPERATIONS: readonly string[] = [
  'core.summary.regenerate',
  'core.worktree.summary.refresh',
];

export const CORE_SUMMARY_WRITE_OPERATIONS: readonly string[] = [
  ...CORE_SUMMARY_KEYED_WRITE_OPERATIONS,
  'core.worktree.summary.schedule',
  'core.worktree.summary.cancel',
];

export const CORE_SUMMARY_WRITE_CALLER_GRANTS = [
  CORE_SUMMARY_GRANTS.write,
] as const;

const UNSUPPORTED_SUMMARY_WORKSPACES: ReadonlySet<string> = new Set([
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The summary request was cancelled.',
      retry: { kind: 'never' },
    });
  }
}

function assertWorkspaceWorktreeIds(
  workspaceId: string,
  worktreeId: string,
): void {
  try {
    validateId(workspaceId, 'workspaceId');
    validateId(worktreeId, 'worktreeId');
  } catch {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'A summary scope needs a workspace and worktree id.',
      retry: { kind: 'never' },
    });
  }
}

export function isUnsupportedSummaryWorkspace(workspaceId: string): boolean {
  return (
    UNSUPPORTED_SUMMARY_WORKSPACES.has(workspaceId) ||
    isReservedProjectId(workspaceId)
  );
}

function assertSupportedSummaryWorkspace(workspaceId: string): void {
  if (isUnsupportedSummaryWorkspace(workspaceId)) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `Workspace ${workspaceId} is not served by daemon summary writes.`,
      retry: { kind: 'never' },
    });
  }
}

function parseSummaryScope(
  scope: CanopyWorkspaceScope,
  authorityId: string,
): SummaryScope {
  const { workspaceId, worktreeId } = scope;
  if (workspaceId === undefined || worktreeId === undefined) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: 'A summary scope needs a workspace and worktree id.',
      retry: { kind: 'never' },
    });
  }
  assertWorkspaceWorktreeIds(workspaceId, worktreeId);
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined && scope.authorityId !== authorityId)
  ) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected summary authority or target is unavailable.',
      retry: { kind: 'never' },
    });
  }
  assertSupportedSummaryWorkspace(workspaceId);
  return { workspaceId, worktreeId };
}

function operationRef(record: {
  operationId: string;
  kind: string;
  status: CoreSummaryOperationRef['status'];
  authorityId?: string | null;
  executionTargetId?: string | null;
  runtimeDelegationId?: string | null;
  parentOperationId?: string | null;
}): CoreSummaryOperationRef {
  return {
    operationId: record.operationId,
    kind: record.kind,
    status: record.status,
    ...(record.authorityId !== undefined
      ? { authorityId: record.authorityId }
      : {}),
    ...(record.executionTargetId !== undefined
      ? { executionTargetId: record.executionTargetId }
      : {}),
    ...(record.runtimeDelegationId !== undefined
      ? { runtimeDelegationId: record.runtimeDelegationId }
      : {}),
    ...(record.parentOperationId !== undefined
      ? { parentOperationId: record.parentOperationId }
      : {}),
  };
}

function mapLedgerRefusal(error: unknown): never {
  if (
    error instanceof OperationLedgerRefusedError &&
    error.refusal === 'key-reused'
  ) {
    throw new CanopyOperationError({
      kind: 'conflict',
      code: 'core.summary.invalidState',
      message: 'This idempotency key was used with other parameters.',
      retry: { kind: 'never' },
    });
  }
  throw error;
}

export interface CoreSummaryWriteModuleOptions {
  readonly dataRoot: string;
  readonly authorityId: string;
  readonly schedule: Pick<
    CoreSummarySchedule,
    'regenerate' | 'schedule' | 'cancel'
  >;
  /**
   * Verified synchronously at the ledger commit boundary before admitting a
   * fresh regeneration, refresh, or automatic schedule (after receipt lookup
   * so replayed keys still return their record).
   */
  readonly assertOwnerReady: () => void;
  /**
   * Optional revocable authorization check (CAN-8903) invoked under the scope
   * lock before admitting a paired-computer manual refresh.
   */
  readonly verifyRefreshAdmission?: (
    authorizationCheckId: string,
    signal?: AbortSignal,
  ) => Promise<void>;
}

/**
 * Core-daemon summary write module (CAN-9910): serves
 * `core.summary.regenerate` (CAS on `expectedSourceRevision`),
 * `core.worktree.summary.refresh` (unconditional manual refresh with optional
 * revocable admission check), `core.worktree.summary.schedule` (automatic
 * turn-triggered scheduling), and `core.worktree.summary.cancel` (worktree
 * cleanup cancellation) over the daemon's single `CoreSummarySchedule`.
 */
export function createCoreSummaryWriteModule(
  options: CoreSummaryWriteModuleOptions,
): RuntimeModule {
  const {
    dataRoot,
    authorityId,
    schedule,
    assertOwnerReady,
    verifyRefreshAdmission,
  } = options;

  return defineRuntimeModule({
    name: 'core.summary.writes',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.summary.regenerate':
          CORE_SUMMARY_INSTRUCTION_DEFINITIONS['core.summary.regenerate'],
        'core.worktree.summary.refresh':
          CORE_WORKTREE_SUMMARY_INSTRUCTION_DEFINITIONS[
            'core.worktree.summary.refresh'
          ],
        'core.worktree.summary.schedule':
          CORE_WORKTREE_SUMMARY_INSTRUCTION_DEFINITIONS[
            'core.worktree.summary.schedule'
          ],
        'core.worktree.summary.cancel':
          CORE_WORKTREE_SUMMARY_INSTRUCTION_DEFINITIONS[
            'core.worktree.summary.cancel'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.summary.regenerate': async (
          params: CoreSummaryRegenerateParams,
          context: CanopyHandlerContext,
        ): Promise<CoreSummaryOperationRef> => {
          assertNotAborted(context.signal);
          const scope = parseSummaryScope(params.scope, authorityId);
          if (
            (params.targetId !== undefined && params.targetId !== null) ||
            Object.keys(params.providerProfile ?? {}).length > 0
          ) {
            throw new CanopyOperationError({
              kind: 'capability_unavailable',
              message:
                'This host regenerates summaries with the saved summary settings only.',
              retry: { kind: 'never' },
            });
          }
          const fingerprint = createHash('sha256')
            .update(
              stableStringify({
                scope,
                expectedSourceRevision: params.expectedSourceRevision,
                targetId: params.targetId ?? null,
                providerProfile: params.providerProfile ?? {},
              }),
            )
            .digest('hex');
          try {
            const record = await schedule.regenerate(
              scope,
              {
                kind: 'client',
                sourceId: context.caller.principalId,
                context: { mode: 'full' },
              },
              {
                caller: context.caller.principalId,
                idempotencyKey: params._meta.idempotencyKey,
                fingerprint,
              },
              async () => {
                assertNotAborted(context.signal);
                assertOwnerReady();
                const file = await readWorktreeSummaryFileFromDataRoot(
                  dataRoot,
                  scope.workspaceId,
                  scope.worktreeId,
                );
                if (
                  summarySourceRevision(file) !== params.expectedSourceRevision
                ) {
                  throw new CanopyOperationError({
                    kind: 'conflict',
                    code: 'core.summary.revisionConflict',
                    message:
                      'The summary changed; read it again before regenerating.',
                    retry: {
                      kind: 'after_refresh',
                      resource: 'core.summary.get',
                    },
                  });
                }
              },
              () => {
                // Synchronous commit boundary: recheck cancellation and live
                // owner capability after the async CAS read, then mark the
                // keyed call dispatched before the first durable mutation.
                assertNotAborted(context.signal);
                assertOwnerReady();
                context.markDispatched?.();
              },
            );
            return operationRef(record);
          } catch (error) {
            mapLedgerRefusal(error);
          }
        },
        'core.worktree.summary.refresh': async (
          params: CoreWorktreeSummaryRefreshParams,
          context: CanopyHandlerContext,
        ): Promise<CoreSummaryOperationRef> => {
          assertNotAborted(context.signal);
          assertWorkspaceWorktreeIds(params.workspaceId, params.worktreeId);
          assertSupportedSummaryWorkspace(params.workspaceId);
          const scope: SummaryScope = {
            workspaceId: params.workspaceId,
            worktreeId: params.worktreeId,
          };
          const fingerprint = createHash('sha256')
            .update(
              stableStringify({
                operation: 'core.worktree.summary.refresh',
                scope,
              }),
            )
            .digest('hex');
          try {
            const record = await schedule.regenerate(
              scope,
              {
                kind: 'client',
                sourceId: context.caller.principalId,
                context: { mode: 'full' },
              },
              {
                caller: context.caller.principalId,
                idempotencyKey: params._meta.idempotencyKey,
                fingerprint,
              },
              async () => {
                assertNotAborted(context.signal);
                assertOwnerReady();
                if (params.authorizationCheckId !== undefined) {
                  if (!verifyRefreshAdmission) {
                    throw new CanopyOperationError({
                      kind: 'capability_unavailable',
                      message:
                        'This daemon cannot verify paired summary refresh authorization.',
                      retry: { kind: 'never' },
                    });
                  }
                  await verifyRefreshAdmission(
                    params.authorizationCheckId,
                    context.signal,
                  );
                }
              },
              () => {
                assertNotAborted(context.signal);
                assertOwnerReady();
                context.markDispatched?.();
              },
            );
            return operationRef(record);
          } catch (error) {
            mapLedgerRefusal(error);
          }
        },
        'core.worktree.summary.schedule': async (
          params: CoreWorktreeSummaryScheduleParams,
          context: CanopyHandlerContext,
        ): Promise<CoreWorktreeSummaryScheduleResult> => {
          assertNotAborted(context.signal);
          assertWorkspaceWorktreeIds(params.workspaceId, params.worktreeId);
          assertSupportedSummaryWorkspace(params.workspaceId);
          assertOwnerReady();
          const scope: SummaryScope = {
            workspaceId: params.workspaceId,
            worktreeId: params.worktreeId,
          };
          await schedule.schedule(scope, {
            cadence: params.cadence,
            beforeCommit: () => {
              assertNotAborted(context.signal);
              assertOwnerReady();
            },
          });
          return { scheduled: true };
        },
        'core.worktree.summary.cancel': async (
          params: CoreWorktreeSummaryCancelParams,
          context: CanopyHandlerContext,
        ): Promise<CoreWorktreeSummaryCancelResult> => {
          assertNotAborted(context.signal);
          assertWorkspaceWorktreeIds(params.workspaceId, params.worktreeId);
          assertSupportedSummaryWorkspace(params.workspaceId);
          await schedule.cancel({
            workspaceId: params.workspaceId,
            worktreeId: params.worktreeId,
          });
          return { cancelled: true };
        },
      },
      streams: {},
    },
  });
}
