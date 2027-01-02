import {
  captureAutoDeleteAttention,
  resolveAutoDeleteAttention,
} from './auto-delete-attention';
import { logMainProcessWarn } from './main-process-logging';
import {
  withArchiveFailureTelemetry,
  type ArchiveTrigger,
  type ArchiveFailureTelemetryOptions,
} from './archive-failure-telemetry';
import { WorktreeArchiveRefusedError } from './worktree-archive-refusal';
import {
  assertNoDestructiveRecovery,
  assertNoLegacyArchiveRecovery,
  readDestructiveRecovery,
  findCompletedDestructiveArchive,
  destructiveArchiveOutcomeSchema,
} from './w5-destructive-recovery';
import { z } from 'zod';
import {
  checkW5ExpectedRevision,
  runW5BoundaryOperation,
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from './w5-boundary-operation';
import {
  W5RevisionConflictError,
  type W5CommitOptions,
} from './w5-commit-log-file-store';
import {
  admitLifecycleJournals,
  type W5KeyedAttempt,
} from './w5-keyed-operation';
import { access } from 'node:fs/promises';
import type {
  ArchiveWorktreeResponse,
  ArchivedContainerManifest,
} from '@canopy/desktop-shared/types';
import { assertWorktreeRemovalAdmitted } from './worktree-discard-admission';
import { listArchivedContainerManifests } from './archived-containers';
import { isWorktreeArchiveSourceUnavailable } from './archived-container-recovery';
import { recordWorktreeCrudTelemetry } from './desktop-telemetry';
import { getWorkspaceWorktreeDir } from './paths';
import { withCause } from './rebase-resolution-launch-error';
import { validateId } from './validation';
import {
  WorkspaceTargetAutoArchiveExcludedError,
  WorkspaceTargetHoldError,
  withWorkspaceTargetAutoArchiveLease,
} from './workspace-target-exclusion';
import {
  isWorkspaceWorktreeRecentlyRemoved,
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
} from './workspace-persistence';
import {
  cleanupLiveWorktreeState,
  purgeLiveWorktreeObservabilityData,
} from './worktree-live-cleanup';
import {
  archiveMultiRepoWorktree,
  archiveSingleRepoWorktree,
  findSharedWorktreeCheckout,
} from './worktree-service';

export type WorktreeArchiveSource =
  | 'single_repo'
  | 'multi_repo'
  | 'portal'
  | 'workspace_delete'
  | 'desktop_canopy_client';

export interface WorktreeArchiveRequest {
  expectedRevision?: number;
  workspaceId: string;
  worktreeId: string;
  source: WorktreeArchiveSource;
  archiveTrigger?: ArchiveTrigger;
  expectedKind?: 'single-repo' | 'multi-repo';
  expectedCreatedAt?: string;
  expectedBranchName?: string;
  deleteBranch?: boolean;
  lockAfterArchive?: boolean;
  remainingWorktreeOrder?: readonly string[];
  expectedRemainingWorktreeOrder?: readonly string[];
  repoPath?: string;
  teardownOperation?: string;
  assertCanRemove?: () => void;
}

export type WorktreeArchiveOutcome = ArchiveWorktreeResponse & {
  status: 'archived' | 'already-archived';
};

export {
  WorktreeArchiveRefusedError,
  type WorktreeArchiveRefusal,
} from './worktree-archive-refusal';

function archivedThisIncarnation(
  manifest: ArchivedContainerManifest,
  worktreeId: string,
  expectedCreatedAt: string | undefined,
): boolean {
  const original = manifest.originalWorktree;
  return (
    original?.uuid === worktreeId &&
    (expectedCreatedAt === undefined ||
      original.createdAt === expectedCreatedAt)
  );
}

async function checkoutExists(
  workspaceId: string,
  worktreeId: string,
): Promise<boolean> {
  try {
    await access(getWorkspaceWorktreeDir(workspaceId, worktreeId));
    return true;
  } catch {
    return false;
  }
}

async function wasArchived(
  request: Pick<
    WorktreeArchiveRequest,
    'workspaceId' | 'worktreeId' | 'expectedCreatedAt'
  >,
): Promise<boolean> {
  if (
    isWorkspaceWorktreeRecentlyRemoved(
      request.workspaceId,
      request.worktreeId,
      request.expectedCreatedAt,
    )
  ) {
    return true;
  }
  const manifests = await listArchivedContainerManifests(request.workspaceId);
  return manifests.some((manifest) =>
    archivedThisIncarnation(
      manifest,
      request.worktreeId,
      request.expectedCreatedAt,
    ),
  );
}

async function archiveWithTeardown(
  workspaceId: string,
  worktreeId: string,
  multiRepo: boolean,
  operation: string,
  archive: (
    runAutoArchiveTeardown: (executionId: string) => Promise<void>,
  ) => Promise<ArchiveWorktreeResponse>,
): Promise<ArchiveWorktreeResponse> {
  try {
    return await withWorkspaceTargetAutoArchiveLease(
      workspaceId,
      worktreeId,
      () =>
        archive(async (executionId) => {
          const { electronTeardownPort } =
            await import('./auto-archive-teardown');
          await electronTeardownPort.runTeardown({
            workspaceId,
            worktreeId,
            multiRepo,
            operation,
            tolerateFailure: false,
            executionId,
          });
        }),
    );
  } catch (error) {
    if (error instanceof WorkspaceTargetAutoArchiveExcludedError) {
      if ('cause' in error) throw error.cause;
      throw new WorktreeArchiveRefusedError(
        'busy',
        "Couldn't archive or delete this worktree because another action may still be running for it. Try again in a moment.",
      );
    }
    throw error;
  }
}

export function archiveWorktree(
  request: WorktreeArchiveRequest,
  telemetry?: ArchiveFailureTelemetryOptions,
): Promise<WorktreeArchiveOutcome> {
  return withArchiveFailureTelemetry(
    {
      ...request,
      archiveTrigger:
        request.archiveTrigger ??
        (request.source === 'workspace_delete' ? 'project-deletion' : 'manual'),
    },
    () =>
      archiveWorktreeTransition(request, {
        operation: 'core.worktree.archive',
      }),
    telemetry,
  );
}

export const MANUAL_ARCHIVE_TEARDOWN_OPERATION = 'Archive';

export function archiveTeardownOption(
  runTeardown: unknown,
): Pick<WorktreeArchiveRequest, 'teardownOperation'> {
  if (runTeardown === undefined || runTeardown === false) return {};
  if (runTeardown !== true) throw new Error('Invalid runTeardown');
  return { teardownOperation: MANUAL_ARCHIVE_TEARDOWN_OPERATION };
}

export interface WorktreeDeleteRequest
  extends
    Omit<WorktreeArchiveRequest, 'lockAfterArchive' | 'assertCanRemove'>,
    W5BoundaryOptions {
  retainAsArchivedContainer?: boolean;
}

const archiveOutcomeSchema = destructiveArchiveOutcomeSchema.extend({
  status: z.enum(['archived', 'already-archived']),
});

export interface WorktreeDeleteWireCall {
  readonly caller: string;
  readonly archiveTrigger?: ArchiveTrigger;
  readonly idempotencyKey: string;
  readonly parameters: unknown;
  readonly resolveRequest: () => Promise<WorktreeDeleteRequest>;
}

export async function deleteWorktree(
  input: WorktreeDeleteRequest | WorktreeDeleteWireCall,
): Promise<WorktreeArchiveOutcome> {
  let addressed = 'resolveRequest' in input ? undefined : input;
  return withArchiveFailureTelemetry(
    () =>
      addressed
        ? {
            ...addressed,
            archiveTrigger:
              addressed.archiveTrigger ??
              (addressed.source === 'workspace_delete'
                ? 'project-deletion'
                : 'manual'),
          }
        : { archiveTrigger: input.archiveTrigger },
    () =>
      deleteWorktreeAdmitted(input, (request) => {
        addressed = request;
      }),
  );
}

async function deleteWorktreeAdmitted(
  input: WorktreeDeleteRequest | WorktreeDeleteWireCall,
  onAddressed: (request: WorktreeDeleteRequest) => void,
): Promise<WorktreeArchiveOutcome> {
  const direct = 'resolveRequest' in input ? undefined : input;
  const wire = 'resolveRequest' in input ? input : undefined;
  let admitted: WorktreeDeleteRequest | undefined;
  const validate = (request: WorktreeDeleteRequest): void => {
    validateId(request.workspaceId, 'workspaceId');
    validateId(request.worktreeId, 'worktreeId');
  };
  if (direct) validate(direct);
  const parameters = (request: WorktreeDeleteRequest): unknown => {
    const {
      expectedRevision: _revision,
      idempotencyKey: _key,
      archiveTrigger: _trigger,
      ...rest
    } = request;
    void _revision;
    void _key;
    void _trigger;
    return rest;
  };
  return runW5BoundaryOperation(
    {
      operation: 'core.worktree.delete',
      caller:
        'resolveRequest' in input
          ? input.caller
          : `desktop-host:${input.source}`,
      idempotencyKey: input.idempotencyKey,
      parameters:
        'resolveRequest' in input ? input.parameters : parameters(input),
      ...(wire && {
        admit: async (): Promise<void> => {
          admitted = await wire.resolveRequest();
          onAddressed(admitted);
          validate(admitted);
        },
      }),
      isPreEffectRefusal: (error) =>
        error instanceof WorktreeArchiveRefusedError ||
        error instanceof W5RevisionConflictError,
    },
    (outcome) => archiveOutcomeSchema.parse(outcome),
    async (options, attempt) => {
      const request = direct ?? admitted;
      if (!request) throw new Error('Worktree deletion was not addressed.');
      return withArchiveFailureTelemetry(
        {
          ...request,
          archiveTrigger:
            request.archiveTrigger ??
            (request.source === 'workspace_delete'
              ? 'project-deletion'
              : 'manual'),
        },
        async () => {
          const {
            expectedRevision,
            retainAsArchivedContainer,
            idempotencyKey: _key,
            ...fields
          } = request;
          void _key;
          const pending = await admitLifecycleJournals(attempt, () =>
            readDestructiveRecovery(request.workspaceId, request.worktreeId),
          );
          if (
            retainAsArchivedContainer !== true &&
            (!pending || pending.state === 'completed')
          ) {
            await checkW5ExpectedRevision(
              {
                kind: 'worktree',
                workspaceId: request.workspaceId,
                worktreeId: request.worktreeId,
              },
              expectedRevision,
            );
          }
          return archiveWorktreeTransition(
            { ...fields, expectedRevision },
            options,
            attempt,
            retainAsArchivedContainer ?? false,
          );
        },
        { telemetryParent: 'inherit' },
      );
    },
  );
}

async function archiveWorktreeTransition(
  request: WorktreeArchiveRequest,
  w5Commit: W5CommitOptions,
  attempt?: W5KeyedAttempt,
  retainAsArchivedContainer?: boolean,
): Promise<WorktreeArchiveOutcome> {
  const { workspaceId, worktreeId } = request;
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  for (const order of [
    request.remainingWorktreeOrder,
    request.expectedRemainingWorktreeOrder,
  ]) {
    order?.forEach((id, index) => {
      validateId(id, `worktree order[${index}]`);
    });
  }

  const attentionGenerations = await captureAutoDeleteAttention(
    workspaceId,
  ).catch((error: unknown) => {
    logMainProcessWarn('Could not read Auto Delete attention', error);
    return [];
  });
  const journals = <T>(read: () => Promise<T>): Promise<T> =>
    admitLifecycleJournals(attempt, read);
  const unfinished = await journals(() =>
    readDestructiveRecovery(workspaceId, worktreeId),
  );
  const needsCleanupRecovery =
    unfinished !== null && unfinished.state !== 'completed';
  if (!needsCleanupRecovery)
    await journals(() => assertNoDestructiveRecovery(workspaceId, worktreeId));
  const recovery = await journals(() =>
    findCompletedDestructiveArchive(
      workspaceId,
      worktreeId,
      request.expectedCreatedAt,
    ),
  );
  const { config, authority } = await readWorkspaceConfigDetailed(workspaceId);
  const kind =
    authority === 'ok' ? config.type : (request.expectedKind ?? config.type);
  if (kind === 'cowork') {
    throw new WorktreeArchiveRefusedError(
      'unsupported-workspace',
      "Couldn't archive or delete this worktree because it belongs to a chat project.",
    );
  }
  if (request.expectedKind !== undefined && kind !== request.expectedKind) {
    throw new WorktreeArchiveRefusedError(
      'kind-mismatch',
      "Couldn't archive or delete this worktree because its project changed in the meantime. Reload and try again.",
    );
  }
  const rows = await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  });
  const current = rows.find((worktree) => worktree.uuid === worktreeId);
  const resolveAttention = async (
    createdAt: string | undefined,
  ): Promise<void> => {
    if (createdAt === undefined) return;
    await resolveAutoDeleteAttention(
      workspaceId,
      worktreeId,
      createdAt,
      false,
      attentionGenerations,
    ).catch((error: unknown) =>
      logMainProcessWarn('Could not resolve Auto Delete attention', error),
    );
  };
  if (!current && !needsCleanupRecovery) {
    if (!(await checkoutExists(workspaceId, worktreeId))) {
      if (recovery || (await wasArchived(request))) {
        await resolveAttention(
          request.expectedCreatedAt ?? recovery?.createdAt,
        );
        return {
          ...(recovery?.state === 'completed'
            ? archiveOutcomeSchema.parse({
                ...destructiveArchiveOutcomeSchema.parse(recovery.outcome),
                status: 'already-archived',
              })
            : { success: true, warnings: [] }),
          status: 'already-archived',
        };
      }
      throw new WorktreeArchiveRefusedError(
        'not-found',
        "Couldn't archive or delete this worktree because it wasn't found. Check the list.",
      );
    }
  } else if (
    request.expectedCreatedAt !== undefined &&
    current?.createdAt !== request.expectedCreatedAt &&
    !needsCleanupRecovery &&
    (recovery || (await wasArchived(request)))
  ) {
    await resolveAttention(request.expectedCreatedAt);
    return {
      ...(recovery?.state === 'completed'
        ? archiveOutcomeSchema.parse({
            ...destructiveArchiveOutcomeSchema.parse(recovery.outcome),
            status: 'already-archived',
          })
        : { success: true, warnings: [] }),
      status: 'already-archived',
    };
  }

  if (
    current &&
    request.expectedCreatedAt !== undefined &&
    current.createdAt !== request.expectedCreatedAt
  ) {
    throw new WorktreeArchiveRefusedError(
      'not-found',
      "Couldn't archive or delete this worktree because it changed in the meantime. Check the list and try again.",
    );
  }

  const admit = (check: () => void): void =>
    attempt ? attempt.validate(check) : check();
  admit(() => {
    assertWorktreeRemovalAdmitted(
      workspaceId,
      worktreeId,
      'archiving the worktree',
    );
  });

  if (!needsCleanupRecovery)
    await checkW5ExpectedRevision(
      { kind: 'worktree', workspaceId, worktreeId },
      request.expectedRevision,
    );
  const options = {
    archiveTrigger:
      request.archiveTrigger ??
      (request.source === 'workspace_delete' ? 'project-deletion' : 'manual'),
    w5Commit: {
      ...w5Commit,
      expectedRevisions: w5ExpectedRevision(
        { kind: 'worktree', workspaceId, worktreeId },
        needsCleanupRecovery ? undefined : request.expectedRevision,
      ),
    },
    ...(retainAsArchivedContainer === undefined
      ? {}
      : { retainAsArchivedContainer }),
    workspaceId,
    worktreeId,
    expectedCreatedAt: request.expectedCreatedAt ?? current?.createdAt,
    ...(request.expectedBranchName !== undefined
      ? { expectedBranchName: request.expectedBranchName }
      : {}),
    ...(request.deleteBranch !== undefined
      ? { deleteBranch: request.deleteBranch }
      : {}),
    ...(request.lockAfterArchive !== undefined
      ? { lockAfterArchive: request.lockAfterArchive }
      : {}),
    ...(request.remainingWorktreeOrder !== undefined
      ? { remainingWorktreeOrder: request.remainingWorktreeOrder }
      : {}),
    ...(request.expectedRemainingWorktreeOrder !== undefined
      ? {
          expectedRemainingWorktreeOrder:
            request.expectedRemainingWorktreeOrder,
        }
      : {}),
    ...(request.assertCanRemove
      ? { assertCanRemove: request.assertCanRemove }
      : {}),
    sourceAdmission: 'required' as const,
    observabilityMode: 'live-service' as const,
    liveServices: {
      cleanupLiveState: cleanupLiveWorktreeState,
      purgeObservabilityData: purgeLiveWorktreeObservabilityData,
    },
  };
  const archive = (
    runAutoArchiveTeardown?: (executionId: string) => Promise<void>,
  ): Promise<ArchiveWorktreeResponse> => {
    const teardown = runAutoArchiveTeardown ? { runAutoArchiveTeardown } : {};
    return kind === 'multi-repo'
      ? archiveMultiRepoWorktree(
          { ...options, ...teardown },
          { telemetryParent: 'inherit' },
        )
      : archiveSingleRepoWorktree(
          {
            ...options,
            ...teardown,
            ...(request.repoPath !== undefined
              ? { repoPath: request.repoPath }
              : {}),
          },
          { telemetryParent: 'inherit' },
        );
  };
  const { teardownOperation } = request;
  const response = await (
    teardownOperation === undefined
      ? archive()
      : archiveWithTeardown(
          workspaceId,
          worktreeId,
          kind === 'multi-repo',
          teardownOperation,
          archive,
        )
  ).catch((error: unknown) => {
    if (error instanceof WorkspaceTargetHoldError)
      throw withCause(
        new WorktreeArchiveRefusedError('busy', error.message),
        error,
      );
    throw error;
  });
  if (response.success)
    await resolveAttention(
      request.expectedCreatedAt ?? current?.createdAt ?? unfinished?.createdAt,
    );
  recordWorktreeCrudTelemetry({
    action: 'archive',
    workspaceId,
    source: request.source,
  });
  return { status: 'archived', ...response };
}

export async function hasWorkspaceWorktreeWithUnavailableSource(
  workspaceId: string,
  kind: 'single-repo' | 'multi-repo',
): Promise<boolean> {
  const available = new Set<string>();
  for (const worktree of await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  })) {
    if (
      await isWorktreeArchiveSourceUnavailable(
        workspaceId,
        worktree,
        kind,
        available,
      )
    )
      return true;
  }
  return false;
}

export async function hasWorkspaceWorktreeWithSharedCheckout(
  workspaceId: string,
): Promise<boolean> {
  const rows = await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  });
  const shared = await findSharedWorktreeCheckout(
    workspaceId,
    rows.map((row) => row.uuid),
  );
  return shared !== undefined;
}

export async function assertWorkspaceWorktreesHaveNoLegacyArchiveRecovery(
  workspaceId: string,
): Promise<void> {
  for (const worktree of await readWorkspaceWorktrees(workspaceId, {
    persistRemovalCleanup: false,
  }))
    await assertNoLegacyArchiveRecovery(workspaceId, worktree.uuid, {
      admitMissingCheckoutCapture: true,
      readOnly: true,
    });
}

export async function archiveWorkspaceWorktrees(
  workspaceId: string,
  kind: 'single-repo' | 'multi-repo',
  assertCanRemove?: () => void,
): Promise<boolean> {
  let archived = false;
  for (const worktree of await readWorkspaceWorktrees(workspaceId)) {
    try {
      const { status } = await archiveWorktree(
        {
          ...(assertCanRemove && !archived ? { assertCanRemove } : {}),
          workspaceId,
          worktreeId: worktree.uuid,
          source: 'workspace_delete',
          expectedKind: kind,
          expectedCreatedAt: worktree.createdAt,
          teardownOperation: 'Project deletion',
        },
        { telemetryParent: 'inherit' },
      );
      if (status === 'archived') archived = true;
    } catch (error) {
      if (
        error instanceof WorktreeArchiveRefusedError &&
        error.reason === 'not-found'
      ) {
        continue;
      }
      throw error;
    }
  }
  return archived;
}
