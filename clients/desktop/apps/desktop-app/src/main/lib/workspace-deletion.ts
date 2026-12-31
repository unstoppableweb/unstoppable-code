/// <reference lib="es2021.promise" />
import {
  answerUncertainDirectoryDeletions,
  beginDirectoryDeletion,
  directoryRemovalOutcome,
} from './directory-effect-admission';
import type { WorkerTerminalRecordRetireParams } from '@canopy/protocol/canopy-core';
import type {
  ConfirmedRepositories,
  ProjectDeletionPendingRecovery,
} from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import { isDeepStrictEqual } from 'node:util';
import {
  confirmedPendingArchiveRecoveries,
  withConfirmedPendingArchiveRecoveries,
} from './archive-recovery-confirmation-scope';
import { describePendingArchiveRecoveries } from './archive-recovery-project-deletion';
import {
  archiveRecoveryStore,
  readArchiveRecoveryHolds,
  assertNoArchiveResolution,
} from './archive-recovery-refs';
import {
  deleteArchiveRecoveryRefs,
  qualifyArchiveRecoveryRefDeletion,
} from './archived-container-git';
import { settleArchiveRecovery } from './archive-recovery-settlement';
import type { DestructiveRecoveryRecord } from './w5-destructive-recovery';
import {
  ArchiveRecoveryRefusedError,
  archiveRecoveryDigest,
} from '@canopy/desktop-shared/node/archive-recovery-store';
import { rememberDestructiveFailure } from './destructive-failure-context';
import {
  setArchiveFailurePhase,
  withArchiveFailureTelemetry,
} from './archive-failure-telemetry';
import { assertRepositoriesConfirmed } from './managed-folder-confirmation';
import {
  CONFIGURATION_UNAVAILABLE_REFUSAL,
  WorkspaceDeletionRefusedError,
} from './workspace-deletion-refusal';
import { terminalPersistenceStore } from '../terminal/persistence';
export {
  WorkspaceDeletionRefusedError,
  type WorkspaceDeletionRefusal,
} from './workspace-deletion-refusal';
import {
  assertRemovalAuthorized,
  assertFailedChildArchivesResumed,
  prepareArchiveRecoveryCleanup,
  qualifyArchiveRecoveryCleanupParent,
  acknowledgeArchiveRecoveryCleanup,
  completeSupersededChildArchives,
  isStepFreeDestructiveFailure,
  readInFlightWorktreeDestructiveOperations,
  resumableDestructiveStep,
  runStepFreeChildLifecycles,
  withDestructiveLifecycle,
  withExclusiveLifecycleJournalAccess,
  withdrawInterruptedWorkspaceDeletion,
  destructiveStep,
  journalTerminalRecordRetirement,
  markDestructiveCleanupRequired,
  destructiveCleanup,
  protectDestructivePath,
} from './w5-destructive-recovery';
import { z } from 'zod';
import {
  checkW5ExpectedRevision,
  runW5BoundaryOperation,
  w5ExpectedRevision,
  type W5BoundaryOptions,
  type W5WireCall,
} from './w5-boundary-operation';
import {
  withW5Commit,
  desktopW5FileStore,
  isDesktopW5TestStoreInstalled,
  isDefiniteW5Refusal,
  W5RevisionConflictError,
  type W5CommitOptions,
} from './w5-commit-log-file-store';
import { afterW5Apply } from './w5-commit-scope';
import { acquireWorkspacePanelLayoutCleanupHolds } from './w5-workspace-directory-removal';
import {
  admitLifecycleJournals,
  type W5KeyedAttempt,
} from './w5-keyed-operation';
import { rm } from 'node:fs/promises';
import { CHAT_UNIT_LABEL_PLURAL } from '@canopy/protocol';
import {
  COWORK_HOME_WORKTREE_ID,
  isDefaultCoworkWorkspaceId,
  STANDALONE_CHAT_PROJECT_ID,
  type ArchivedContainerManifest,
  type ArchivedGitState,
  type SidebarItem,
  type SidebarItemsFile,
} from '@canopy/desktop-shared/types';
import {
  assertWorkspaceCanBeRemoved,
  assertWorktreeCanBeRemoved,
} from '@canopy/core-runtime/node/agent/session';
import {
  assertNoLiveDelegationsInWorkspace,
  assertNoLiveDelegationsInWorktree,
  LiveDelegationsError,
} from '@canopy/core-runtime/node/agent/session';
import { destroyWorktreeSessions } from '@canopy/core-runtime/node/agent/session';
import {
  captureLedgerWorkspaceIncarnations,
  notifyLedgerWorkspaceDeleted,
  type LedgerWorkspaceCapture,
} from '../ledger/lifecycle';
import {
  activateWorkEntryWorkspace,
  listWorkEntryIds,
  readWorkEntriesFileStrict,
  retireWorkEntryWorkspaceDurably,
} from './cowork-work-entries';
import { deleteCoworkWorkspace } from './cowork-workspace-crud';
import { endLiveShareOfRemovedEntry } from '../live-share/entry-removal';
import { recordWorkspaceCrudTelemetry } from './desktop-telemetry';
import {
  w5RecordReadPaths,
  getDefaultReposDir,
  getWorkspaceDir,
} from './paths';
import { isPathInside } from './path-safety';
import { reconcileRepoShadowsInDaemon } from './workspace-reference-repo';
import { syncCodeGraphBaseRepositories } from '../code-graph/base-maintenance-runs';
import {
  cancelCodeGraphReadsForWorkspace,
  fenceCodeGraphReadsForWorkspace,
} from '../code-graph/read-runner';
import {
  readAllSidebarItems,
  readWorkspaceIndexEntry,
  getWorkspaceIndexRepository,
} from './sidebar-items';
import {
  applyWorkspaceIndexRemoval,
  applyWorkspaceRecordsRemoval,
} from './workspace-record-decision-port';
import { getWorktreeItemStore } from './worktree-item-store';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
} from './workspace-persistence';
import {
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { getSidebarItemsPreserveWorkspaceIds } from './sidebar-items-preservation';
import { validateId } from './validation';
import { getChatSearchService } from '../chat-search/service';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { publishWorktreeLifecycleChange } from './worktree-lifecycle-signals';
import {
  acquireWorkspaceDeletionLease,
  SplitLockError,
} from '../services/split-lock-service';
import { projectPluginDefaultsWritten } from '../plugins/project-plugin-defaults-cache';
import { reconcileWorkspaceRemovalPluginDefaults } from './workspace-plugin-defaults';
import {
  listArchivedContainerManifests,
  listArchivedContainerManifestsStrict,
  withArchivedWorkspaceOperationLock,
} from './archived-containers';
import {
  readArchivedGitStagedDescriptor,
  releaseArchivedGitState,
} from './archived-container-git';
import {
  finishArchivedContainerRecovery,
  isArchivedContainerGitCleanupBlocked,
  readProjectWorktreeRegistrations,
  removeProjectWorktreeRegistrations,
  verifyArchivedContainerRecoveryFinish,
  type ProjectWorktreeRegistrations,
} from './archived-container-recovery';
import {
  DEFAULT_WORKSPACE_MUTATION_QUEUE_DEADLINE_MS,
  serializeWorkspaceMutation,
} from './chat-project-operation-queue';
import {
  archiveWorkspaceWorktrees,
  assertWorkspaceWorktreesHaveNoLegacyArchiveRecovery,
  hasWorkspaceWorktreeWithSharedCheckout,
  hasWorkspaceWorktreeWithUnavailableSource,
  WorktreeArchiveRefusedError,
} from './worktree-archive';
import {
  settleAll,
  trackDetachedWork,
} from '@canopy/desktop-shared/node/lib/detached-work';

const cleanupReceiptSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('done') }),
  z.object({ status: z.literal('skipped') }),
  z.object({
    status: z.literal('failed'),
    error: z.unknown().transform(() => ({ name: 'Error' })),
  }),
]);
const workspaceDeletionReceiptSchema = z.object({
  workspaceId: z.string(),
  removed: z.enum(['cowork', 'unindexed', 'code']),
  cleanup: z.object({
    archivedGitRefs: cleanupReceiptSchema,
    chatSearchRows: cleanupReceiptSchema,
    managedRepository: cleanupReceiptSchema,
    skillSuggestions: cleanupReceiptSchema.default({ status: 'skipped' }),
  }),
});

export type WorkspaceDeletionSource =
  | 'multi_repo_workspace_delete'
  | 'single_repo_project_delete'
  | 'portal'
  | 'org-member-multi-repo-create'
  | 'shared_container_fork'
  | 'chat_project_delete'
  | 'desktop_canopy_client';

type WorkspaceDeletionKindAdmission =
  | {
      singleRepoProject?: boolean;
      coworkProject?: never;
    }
  | {
      coworkProject?: boolean;
      singleRepoProject?: never;
    };

export type WorkspaceDeletionRequest = W5BoundaryOptions & {
  workspaceId: string;
  source: WorkspaceDeletionSource;
  supersedeInterruptedDeletion?: string;
  discardPendingRecovery?: ProjectDeletionPendingRecovery[];
  confirmedRepositories?: ConfirmedRepositories;
  assertCanRemove?: () => void;
} & WorkspaceDeletionKindAdmission;

export type WorkspaceCleanupResult =
  | { status: 'done' }
  | { status: 'skipped' }
  | { status: 'failed'; error: unknown };

export interface WorkspaceDeletionOutcome {
  workspaceId: string;
  removed: 'cowork' | 'code' | 'unindexed';
  cleanup: {
    archivedGitRefs: WorkspaceCleanupResult;
    chatSearchRows: WorkspaceCleanupResult;
    managedRepository: WorkspaceCleanupResult;
    skillSuggestions: WorkspaceCleanupResult;
  };
}

const UNJOURNALED_CLEANUP: keyof WorkspaceDeletionOutcome['cleanup'] =
  'skillSuggestions';

const repairableReceiptSchema = workspaceDeletionReceiptSchema.extend({
  cleanup: workspaceDeletionReceiptSchema.shape.cleanup.strict(),
});

export function isSkillPurgeOnlyCleanupDebt(
  record: DestructiveRecoveryRecord,
): boolean {
  if (
    record.operation !== 'workspace-delete' ||
    record.state !== 'completed' ||
    record.cleanupRequired !== true ||
    record.steps.some((step) => step.state !== 'done')
  )
    return false;
  const receipt = repairableReceiptSchema.safeParse(record.outcome);
  return (
    receipt.success &&
    Object.entries(receipt.data.cleanup).every(([name, cleanup]) =>
      name === UNJOURNALED_CLEANUP
        ? cleanup.status === 'failed'
        : cleanup.status === 'done' || cleanup.status === 'skipped',
    )
  );
}

const DISCARDING_ARCHIVE = { discardingArchive: true } as const;

const GIT_CLEANUP_PENDING_REFUSAL =
  'Git registration cleanup is still pending. Retry after the source repository is available.';

export async function deleteWorkspace(
  request: WorkspaceDeletionRequest,
  wire?: W5WireCall,
): Promise<WorkspaceDeletionOutcome> {
  return withArchiveFailureTelemetry(
    {
      workspaceId: request.workspaceId,
      archiveTrigger: USER_DELETION_SOURCES.has(request.source)
        ? 'project-deletion'
        : 'internal-rollback',
    },
    () => deleteWorkspaceAdmitted(request, wire),
  );
}

async function deleteWorkspaceAdmitted(
  request: WorkspaceDeletionRequest,
  wire?: W5WireCall,
): Promise<WorkspaceDeletionOutcome> {
  const { workspaceId } = request;
  validateId(workspaceId, 'workspaceId');
  if (isDefaultCoworkWorkspaceId(workspaceId)) {
    throw new WorkspaceDeletionRefusedError(
      'protected',
      `The ${CHAT_UNIT_LABEL_PLURAL} project cannot be deleted`,
    );
  }
  const { expectedRevision, idempotencyKey, assertCanRemove, ...parameters } =
    request;
  return runW5BoundaryOperation(
    {
      operation: 'core.workspace.delete',
      caller: wire?.caller ?? `desktop-host:${request.source}`,
      idempotencyKey,
      parameters,
      ...(wire?.admit && { admit: wire.admit }),
      isPreEffectRefusal: (error) =>
        error instanceof WorkspaceDeletionRefusedError ||
        error instanceof ArchiveRecoveryRefusedError ||
        error instanceof WorktreeArchiveRefusedError ||
        error instanceof LiveDelegationsError ||
        error instanceof SplitLockError ||
        error instanceof W5RevisionConflictError ||
        isStepFreeDestructiveFailure(error),
    },
    (outcome) => workspaceDeletionReceiptSchema.parse(outcome),
    async (options, attempt) => {
      await assertDeletionConfirmed(request, attempt);
      return serializeWorkspaceMutation(
        async () => {
          assertCanRemove?.();
          await checkW5ExpectedRevision(
            { kind: 'workspace', workspaceId },
            expectedRevision,
          );
          const confirmedRecovery = USER_DELETION_SOURCES.has(request.source)
            ? await admitProjectDeletionArchiveResolutions(
                workspaceId,
                request.discardPendingRecovery,
              )
            : [];
          assertCanRemove?.();
          const isListedCoworkProject = USER_DELETION_SOURCES.has(
            request.source,
          )
            ? (): Promise<boolean> => isWorkspaceIndexed(workspaceId, 'cowork')
            : undefined;
          const superseded = request.supersedeInterruptedDeletion;
          if (
            typeof superseded === 'string' &&
            z.string().uuid().safeParse(superseded).success &&
            idempotencyKey === undefined &&
            USER_DELETION_SOURCES.has(request.source) &&
            (await withdrawInterruptedWorkspaceDeletion(
              workspaceId,
              superseded,
              () => isWorkspaceIndexed(workspaceId),
            ))
          )
            answerUncertainDirectoryDeletions(getWorkspaceDir(workspaceId));
          await admitLifecycleJournals(attempt, () =>
            assertNoStrandedRecoveryOrArchive(
              workspaceId,
              USER_DELETION_SOURCES.has(request.source),
              isListedCoworkProject,
            ),
          );
          return withConfirmedPendingArchiveRecoveries(
            workspaceId,
            confirmedRecovery,
            () =>
              withDestructiveLifecycle(
                {
                  operation: 'workspace-delete',
                  trigger: USER_DELETION_SOURCES.has(request.source)
                    ? 'project-deletion'
                    : 'internal-rollback',
                  workspaceId,
                  beforeEffects: attempt?.beforeEffects,
                  projectOutcome: (result) =>
                    workspaceDeletionReceiptSchema.parse(result),
                  isListedCoworkProject,
                },
                async () => {
                  const pending = confirmedPendingArchiveRecoveries();
                  if (pending.length) {
                    const holds = await readArchiveRecoveryHolds(workspaceId);
                    await prepareArchiveRecoveryCleanup(
                      holds
                        .filter((hold) =>
                          pending.some(
                            (member) => member.operationId === hold.operationId,
                          ),
                        )
                        .map((hold) => ({
                          operationId: hold.operationId,
                          revision: hold.revision,
                          discardPending: true as const,
                          receiptDigest: archiveRecoveryDigest(
                            JSON.stringify(hold),
                          ),
                        })),
                    );
                  }
                  const outcome = await deleteWorkspaceSerialized(
                    request,
                    options,
                    attempt,
                  );
                  if (
                    Object.entries(outcome.cleanup).some(
                      ([name, step]) =>
                        name !== UNJOURNALED_CLEANUP &&
                        step.status === 'failed',
                    )
                  )
                    markDestructiveCleanupRequired();
                  return outcome;
                },
              ),
          );
        },
        request.source === 'chat_project_delete'
          ? { deadlineMs: DEFAULT_WORKSPACE_MUTATION_QUEUE_DEADLINE_MS }
          : undefined,
      );
    },
  );
}

async function assertDeletionConfirmed(
  request: WorkspaceDeletionRequest,
  attempt: W5KeyedAttempt | undefined,
): Promise<void> {
  request.assertCanRemove?.();
  await assertRepositoriesConfirmed(
    request.workspaceId,
    request.confirmedRepositories,
  ).catch((error: unknown) => {
    throw attempt && error instanceof Error
      ? attempt.validationError(error)
      : error;
  });
}

async function admitProjectDeletionArchiveResolutions(
  workspaceId: string,
  confirmation: WorkspaceDeletionRequest['discardPendingRecovery'],
): Promise<NonNullable<WorkspaceDeletionRequest['discardPendingRecovery']>> {
  const expected = await describePendingArchiveRecoveries(workspaceId);
  if (!isDeepStrictEqual(expected, confirmation ?? []))
    throw new ArchiveRecoveryRefusedError(
      `Pending archive recovery ${expected.map((member) => member.operationId).join(', ')} changed. Review and confirm discarding it before deleting the project.`,
    );
  const store = archiveRecoveryStore();
  for (const receipt of await store.list(workspaceId)) {
    if (receipt.cancelled || receipt.stage === 'completed') continue;
    try {
      if (!(await store.inspect(receipt)).effectFree) continue;
      await qualifyArchiveRecoveryRefDeletion(receipt);
      await withExclusiveLifecycleJournalAccess(async () => {
        await store.normalize(workspaceId, receipt.operationId);
        await store.cancel(receipt);
      });
    } catch (cause) {
      throw new ArchiveRecoveryRefusedError(
        `Archive resolution ${receipt.operationId} could not be safely cancelled before project deletion.`,
        cause,
      );
    }
  }
  await withConfirmedPendingArchiveRecoveries(workspaceId, expected, () =>
    assertNoArchiveResolution(workspaceId),
  );
  return expected;
}

async function assertNoStrandedRecoveryOrArchive(
  workspaceId: string,
  archivesWorktrees: boolean,
  isListedCoworkProject: (() => Promise<boolean>) | undefined,
): Promise<void> {
  const [inFlight] = await readInFlightWorktreeDestructiveOperations(
    workspaceId,
    archivesWorktrees ? 'workspace-delete' : undefined,
    isListedCoworkProject,
  );
  if (inFlight) {
    const error = new WorkspaceDeletionRefusedError(
      'archive-in-progress',
      `A worktree in this project is still being ${
        inFlight.operation === 'worktree-delete' ? 'deleted' : 'archived'
      }. Retry after it finishes.`,
    );
    rememberDestructiveFailure(error, inFlight);
    throw error;
  }
}

export async function deleteWorkspaceById(
  workspaceId: string,
  source: WorkspaceDeletionSource,
  options: Pick<
    WorkspaceDeletionRequest,
    | 'supersedeInterruptedDeletion'
    | 'discardPendingRecovery'
    | 'confirmedRepositories'
    | 'assertCanRemove'
  > = {},
): Promise<void> {
  await deleteWorkspace({ workspaceId, source, ...options });
}

export async function isWorkspaceIndexed(
  workspaceId: string,
  type?: SidebarItem['type'],
): Promise<boolean> {
  const index = await getWorkspaceIndexRepository().read();
  return (
    index.authority === 'ok' &&
    index.entries.some(
      (entry) =>
        entry.id === workspaceId && (type === undefined || entry.type === type),
    )
  );
}

async function deleteWorkspaceSerialized(
  request: WorkspaceDeletionRequest,
  options: W5CommitOptions,
  attempt?: W5KeyedAttempt,
): Promise<WorkspaceDeletionOutcome> {
  const { workspaceId } = request;
  const admit = (check: () => void): void =>
    attempt ? attempt.validate(check) : check();
  admit(() => {
    assertNoLiveDelegationsInWorkspace(workspaceId);
    assertNoLiveDelegationsInWorktree(STANDALONE_CHAT_PROJECT_ID, workspaceId);
    assertWorkspaceCanBeRemoved(workspaceId);
    assertWorktreeCanBeRemoved(STANDALONE_CHAT_PROJECT_ID, workspaceId);
  });
  const { getAppAdvisorWatcherService } =
    await import('../app-advisor/watchers');
  let releaseDeletionLease = (): void => {};
  admit(() => {
    releaseDeletionLease = acquireWorkspaceDeletionLease(workspaceId);
  });
  let watchersFenced = false;
  let workspaceRemoved = false;
  try {
    const deletionTarget = await readDeletionTarget(request);
    await assertArchivedRecoveriesCanFinish(workspaceId);
    const { kind } = deletionTarget;
    const archivedKind =
      USER_DELETION_SOURCES.has(request.source) &&
      (kind === 'single-repo' || kind === 'multi-repo')
        ? kind
        : undefined;
    if (archivedKind) {
      await assertWorkspaceWorktreesHaveNoLegacyArchiveRecovery(
        workspaceId,
      ).catch((error: unknown) => {
        throw attempt && error instanceof Error
          ? attempt.validationError(error)
          : error;
      });
      if (await hasWorkspaceWorktreeWithSharedCheckout(workspaceId))
        throw new WorkspaceDeletionRefusedError(
          'checkout-shared',
          "Couldn't delete this project because two of its worktrees use the same folder. No files were removed.",
        );
      await assertWorktreeSourcesAvailable(workspaceId, archivedKind);
    } else if (USER_DELETION_SOURCES.has(request.source))
      await assertFailedChildArchivesResumed(
        workspaceId,
        'workspace-delete',
      ).catch((error: unknown) => {
        throw attempt && error instanceof Error
          ? attempt.validationError(error)
          : error;
      });
    const facts = {
      projectKind:
        kind === 'single-repo' || kind === 'multi-repo' ? kind : 'other',
      userDeletion: USER_DELETION_SOURCES.has(request.source),
    } as const;
    let { assertCanRemove } = request;
    const effects = {
      async fence(): Promise<void> {
        await assertRemovalAuthorized(assertCanRemove);
        watchersFenced = true;
        await getAppAdvisorWatcherService().cancelLocalWorkspace(workspaceId);
        setArchiveFailurePhase('project-cleanup');
      },
      async archive(): Promise<void> {
        if (!archivedKind) throw new Error('Unexpected project archive step.');
        await runStepFreeChildLifecycles(async () => {
          if (
            await archiveWorkspaceWorktrees(
              workspaceId,
              archivedKind,
              assertCanRemove,
            )
          )
            assertCanRemove = undefined;
          await assertFailedChildArchivesResumed(
            workspaceId,
            'workspace-delete',
          );
        });
      },
      async remove(): Promise<WorkspaceDeletionOutcome> {
        const outcome = await withArchivedWorkspaceOperationLock(
          workspaceId,
          () =>
            deleteWorkspaceWithLease(
              { ...request, assertCanRemove },
              options,
              attempt,
            ),
        );
        workspaceRemoved = true;
        await getAppAdvisorWatcherService().commitLocalWorkspaceCancellation(
          workspaceId,
        );
        return outcome;
      },
    };
    if (isDesktopW5TestStoreInstalled()) {
      const { runWorkspaceRemovalSteps } =
        await import('@canopy/core-runtime/node/worktree/discard-module');
      let outcome: WorkspaceDeletionOutcome | undefined;
      await runWorkspaceRemovalSteps(facts, async (step) => {
        if (step === 'remove') outcome = await effects.remove();
        else await effects[step]();
      });
      if (!outcome) throw new Error('Missing workspace deletion outcome.');
      return outcome;
    }
    const { deleteWorkspaceThroughDaemon } =
      await import('./daemon-worktree-discard-route');
    try {
      return await deleteWorkspaceThroughDaemon(request, facts, effects);
    } catch (error) {
      if (!watchersFenced && attempt && error instanceof Error)
        throw attempt.validationError(error);
      throw error;
    }
  } catch (error) {
    if (watchersFenced && !workspaceRemoved) {
      await getAppAdvisorWatcherService().releaseLocalWorkspaceFence(
        workspaceId,
      );
    }
    throw error;
  } finally {
    releaseDeletionLease();
  }
}

async function captureLedgerContents(
  workspaceId: string,
  archivedManifests: readonly ArchivedContainerManifest[],
): Promise<LedgerWorkspaceCapture | null> {
  try {
    return await captureLedgerWorkspaceIncarnations(
      workspaceId,
      archivedManifests,
    );
  } catch {
    return null;
  }
}

function notifyLedgerOfWorkspaceDeletion(
  capture: LedgerWorkspaceCapture | null,
): void {
  try {
    notifyLedgerWorkspaceDeleted(capture);
  } catch {}
}

const USER_DELETION_SOURCES: ReadonlySet<WorkspaceDeletionSource> =
  new Set<WorkspaceDeletionSource>([
    'multi_repo_workspace_delete',
    'single_repo_project_delete',
    'portal',
    'chat_project_delete',
    'desktop_canopy_client',
  ]);

async function readDeletionTarget(request: WorkspaceDeletionRequest): Promise<{
  kind: SidebarItem['type'] | undefined;
  managedRepoPath: string | undefined;
}> {
  const { workspaceId } = request;
  const [indexEntry, sidebarItems] = await settleAll([
    readWorkspaceIndexEntry(workspaceId),
    readAllSidebarItems({ persistRemovalCleanup: false }),
  ]);
  const target = sidebarItems.items.find((item) => item.id === workspaceId);
  const kind = target?.type ?? indexEntry?.type;
  if (request.coworkProject && kind !== 'cowork')
    throw new WorkspaceDeletionRefusedError(
      'not-cowork',
      'Chat project not found',
    );
  if (
    workspaceId === STANDALONE_CHAT_PROJECT_ID &&
    kind !== 'single-repo' &&
    kind !== 'multi-repo' &&
    (await readWorkEntriesFileStrict(workspaceId)).entries.length > 0
  )
    throw new WorkspaceDeletionRefusedError(
      'protected',
      "Couldn't delete the project because it still has a task. Nothing was removed.",
    );
  if (
    kind === 'cowork' &&
    (await readWorkspaceConfigDetailed(workspaceId)).authority === 'unreadable'
  )
    throw new WorkspaceDeletionRefusedError(
      'configuration-unavailable',
      CONFIGURATION_UNAVAILABLE_REFUSAL,
    );
  if (kind === 'single-repo' || kind === 'multi-repo') {
    const records = await settleAll([
      desktopW5FileStore.read(w5RecordReadPaths.manifest(workspaceId)),
      desktopW5FileStore.read(w5RecordReadPaths.worktrees(workspaceId)),
    ]);
    if (records.some((record) => record.state === 'unreadable'))
      throw new WorkspaceDeletionRefusedError(
        'configuration-unavailable',
        CONFIGURATION_UNAVAILABLE_REFUSAL,
      );
  }
  const managedRepoPath = request.singleRepoProject
    ? admitSingleRepoProjectDeletion(workspaceId, sidebarItems, target, kind)
    : undefined;
  return { kind, managedRepoPath };
}

async function assertArchivedRecoveriesCanFinish(
  workspaceId: string,
): Promise<void> {
  let manifests: ArchivedContainerManifest[];
  try {
    manifests = await listArchivedContainerManifests(workspaceId);
  } catch {
    return;
  }
  for (const listed of manifests) {
    if (listed.version !== 3 || !listed.recovery.gitCleanupPending) continue;
    const manifest = await verifiedPendingRecovery(workspaceId, listed);
    if (manifest && (await isArchivedContainerGitCleanupBlocked(manifest)))
      throw new WorkspaceDeletionRefusedError(
        'git-cleanup-pending',
        GIT_CLEANUP_PENDING_REFUSAL,
      );
  }
}

async function verifiedPendingRecovery(
  workspaceId: string,
  listed: Extract<ArchivedContainerManifest, { version: 3 }>,
): Promise<Extract<ArchivedContainerManifest, { version: 3 }> | null> {
  try {
    await verifyArchivedContainerRecoveryFinish(listed, DISCARDING_ARCHIVE);
    return listed;
  } catch {}
  return withArchivedWorkspaceOperationLock(workspaceId, async () => {
    let current: ArchivedContainerManifest | undefined;
    try {
      current = (await listArchivedContainerManifests(workspaceId)).find(
        (manifest) => manifest.id === listed.id,
      );
    } catch {
      return null;
    }
    if (current?.version !== 3 || !current.recovery.gitCleanupPending)
      return null;
    try {
      await verifyArchivedContainerRecoveryFinish(current, DISCARDING_ARCHIVE);
    } catch (error) {
      throw new WorkspaceDeletionRefusedError(
        'archive-recovery-unverified',
        "An archived worktree's recovery files couldn't be verified. Preserve its archive and recovery journal, and retry after repair.",
        error,
      );
    }
    return current;
  });
}

async function assertWorktreeSourcesAvailable(
  workspaceId: string,
  kind: 'single-repo' | 'multi-repo',
): Promise<void> {
  if (await hasWorkspaceWorktreeWithUnavailableSource(workspaceId, kind))
    throw new WorkspaceDeletionRefusedError(
      'source-unavailable',
      "A source repository for this project's worktrees is unavailable. Retry after it is available.",
    );
}

function admitSingleRepoProjectDeletion(
  workspaceId: string,
  sidebarItems: SidebarItemsFile,
  target: SidebarItem | undefined,
  kind: SidebarItem['type'] | undefined,
): string | undefined {
  if (getSidebarItemsPreserveWorkspaceIds(sidebarItems).includes(workspaceId)) {
    throw new WorkspaceDeletionRefusedError(
      'configuration-unavailable',
      CONFIGURATION_UNAVAILABLE_REFUSAL,
    );
  }
  if (kind !== undefined && kind !== 'single-repo') {
    throw new WorkspaceDeletionRefusedError(
      'not-single-repo',
      'Only a single-repository project can be deleted this way.',
    );
  }
  const reposDir = getDefaultReposDir();
  return target?.type === 'single-repo' &&
    target.repoPath !== reposDir &&
    isPathInside(reposDir, target.repoPath)
    ? target.repoPath
    : undefined;
}

async function removeManagedRepository(
  repoPath: string | undefined,
): Promise<WorkspaceCleanupResult> {
  if (repoPath === undefined) return { status: 'skipped' };
  try {
    await destructiveCleanup('managed-repository-removal', () =>
      rm(repoPath, { recursive: true, force: true }),
    );
    return { status: 'done' };
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to remove the managed project repository:', error);
    return { status: 'failed', error };
  }
}

export async function settleWorkspaceArchiveRecoveryCleanup(
  record: DestructiveRecoveryRecord,
): Promise<void> {
  if (!record.archiveRecoveryCleanup?.length) return;
  record = await qualifyArchiveRecoveryCleanupParent(record);
  if (!record.archiveRecoveryCleanup?.some((entry) => !entry.done)) return;
  if (
    record.operation !== 'workspace-delete' ||
    record.worktreeId !== undefined
  )
    throw new ArchiveRecoveryRefusedError(
      'Invalid archive recovery cleanup parent.',
    );
  const removal = record.steps.find(
    (step) => step.phase === 'canonical-index-removal',
  );
  if (!removal) return;
  if (removal.state !== 'done') {
    const index = await getWorkspaceIndexRepository().read();
    if (
      (index.authority !== 'ok' && index.authority !== 'absent') ||
      index.entries.some((entry) => entry.id === record.workspaceId)
    )
      return;
    if (
      (await readWorkspaceConfigDetailed(record.workspaceId)).authority !==
      'absent'
    )
      return;
  }
  const store = archiveRecoveryStore();
  const failures: { operationId: string; error: unknown }[] = [];
  for (const member of record.archiveRecoveryCleanup) {
    if (member.done) continue;
    try {
      await store.normalize(record.workspaceId, member.operationId);
      let receipt = await store.read(record.workspaceId, member.operationId);
      if (!receipt || receipt.revision !== member.revision)
        throw new ArchiveRecoveryRefusedError(
          `Adopted hold ${member.operationId} changed or disappeared.`,
        );
      if (member.discardPending && !receipt.retention) {
        if (
          member.receiptDigest !==
          archiveRecoveryDigest(JSON.stringify(receipt))
        )
          throw new ArchiveRecoveryRefusedError(
            'Adopted pending recovery changed.',
          );
        await qualifyArchiveRecoveryRefDeletion(receipt);
        receipt = await store.beginProjectDeletionDiscard(receipt);
      }
      await settleArchiveRecovery(receipt, 'committed-parent', {
        store,
        qualifyRefs: qualifyArchiveRecoveryRefDeletion,
        deleteRefs: deleteArchiveRecoveryRefs,
        admitResolution: () => {
          throw new Error('Parent cannot resolve unfinished receipts.');
        },
        admitDeletion: () => {
          throw new Error('Committed parent must not re-admit.');
        },
        withdraw: () => {
          throw new Error('Parent cannot withdraw source journals.');
        },
      });
      await acknowledgeArchiveRecoveryCleanup(record, member.operationId);
    } catch (error) {
      failures.push({ operationId: member.operationId, error });
    }
  }
  if (failures.length)
    throw Object.assign(
      new AggregateError(
        failures.map(({ error }) => error),
        `Archive recovery cleanup remains incomplete for ${failures.map(({ operationId }) => operationId).join(', ')}.`,
      ),
      { failures },
    );
}

async function deleteWorkspaceWithLease(
  request: WorkspaceDeletionRequest,
  options: W5CommitOptions,
  attempt?: W5KeyedAttempt,
): Promise<WorkspaceDeletionOutcome> {
  await assertRemovalAuthorized(request.assertCanRemove);
  const directory = beginDirectoryDeletion(
    getWorkspaceDir(request.workspaceId),
  );
  const removal: { state: CanonicalRemovalState } = { state: 'none' };
  let retirement: WorkerTerminalRecordRetireParams | undefined;
  try {
    retirement = await terminalPersistenceStore.prepareTerminalRecordRetirement(
      { projectId: request.workspaceId },
    );
    return await deleteWorkspaceWithTerminalRetirement(
      request,
      options,
      retirement,
      (state) => {
        removal.state = state;
      },
      (release) => directory.retainUntilUncertainSettled(release),
      attempt,
    );
  } finally {
    if (removal.state === 'none' && retirement)
      terminalPersistenceStore.cancelPreparedTerminalRecordRetirement(
        retirement,
      );
    directory.settle(
      removal.state === 'applied'
        ? await directoryRemovalOutcome(getWorkspaceDir(request.workspaceId))
        : removal.state === 'staged'
          ? 'uncertain'
          : 'abandoned',
    );
  }
}

type CanonicalRemovalState = 'none' | 'staged' | 'refused' | 'applied';

async function deleteWorkspaceWithTerminalRetirement(
  request: WorkspaceDeletionRequest,
  options: W5CommitOptions,
  terminalRetirement: WorkerTerminalRecordRetireParams,
  onRemoval: (state: CanonicalRemovalState) => void,
  retainUntilUncertainSettled: (callback: () => void) => void,
  attempt?: W5KeyedAttempt,
): Promise<WorkspaceDeletionOutcome> {
  const { workspaceId, source: telemetrySource } = request;
  let { assertCanRemove } = request;
  let removalState: CanonicalRemovalState = 'none';
  const recordRemoval = (state: CanonicalRemovalState): void => {
    removalState = state;
    onRemoval(state);
  };
  const removalStagedUncertain = (): boolean => removalState === 'staged';
  const removalApplied = (): boolean => removalState === 'applied';
  const { kind, managedRepoPath } = await readDeletionTarget(request);
  if (managedRepoPath) await protectDestructivePath(managedRepoPath);
  async function removeDeletedWorkspaceIndexEntry(): Promise<void> {
    await applyWorkspaceIndexRemoval(workspaceId, {
      kind: 'workspace.delete.index',
    });
    await applyWorkspaceRecordsRemoval(
      workspaceId,
      { kind: 'workspace.delete.records' },
      { deferPluginDefaultsRefresh: true },
    );
  }
  async function commitIndexRemoval(): Promise<void> {
    let recordsApplied = false;
    let recordsStaged = false;
    try {
      await destructiveStep(
        'canonical-index-removal',
        async () => {
          if (kind !== 'cowork')
            await getWorktreeItemStore().purge({
              scope: 'workspace',
              workspaceId,
              stage: 'items',
            });
          await withW5Commit(
            {
              ...options,
              locks: [
                { kind: 'index', path: w5RecordReadPaths.index() },
                {
                  kind: 'manifest',
                  path: w5RecordReadPaths.manifest(workspaceId),
                },
                {
                  kind: 'list',
                  path: w5RecordReadPaths.worktrees(workspaceId),
                },
              ],
              expectedRevisions: w5ExpectedRevision(
                { kind: 'workspace', workspaceId },
                request.expectedRevision,
              ),
            },
            async () => {
              await afterW5Apply(async () => {
                recordsApplied = true;
                recordRemoval('applied');
                await terminalPersistenceStore.retirePreparedTerminalRecord(
                  terminalRetirement,
                );
              });
              await removeDeletedWorkspaceIndexEntry();
              recordsStaged = true;
              recordRemoval('staged');
            },
          );
        },
        true,
      );
    } catch (error) {
      if (recordsApplied)
        projectPluginDefaultsWritten({
          configPath: w5RecordReadPaths.manifest(workspaceId),
          workspaceId,
          layerChanged: true,
        });
      else if (recordsStaged) {
        reconcileWorkspaceRemovalPluginDefaults(workspaceId);
        if (isDefiniteW5Refusal(error)) recordRemoval('refused');
      }
      throw error;
    }
  }
  const archivedManifests = await listArchivedContainerManifestsStrict(
    workspaceId,
    undefined,
    USER_DELETION_SOURCES.has(request.source),
  );
  const recoveryHolds = (await readArchiveRecoveryHolds(workspaceId)).filter(
    (receipt) => !receipt.cancelled && receipt.retention !== 'deleted',
  );
  const recoveryCleanup = await prepareArchiveRecoveryCleanup(
    recoveryHolds.map((hold) => ({
      operationId: hold.operationId,
      revision: hold.revision,
      ...(confirmedPendingArchiveRecoveries().some(
        (member) => member.operationId === hold.operationId,
      )
        ? {
            discardPending: true as const,
            receiptDigest: archiveRecoveryDigest(JSON.stringify(hold)),
          }
        : {}),
    })),
  );
  const archivedGitStates: ArchivedGitState[] = [];
  for (const manifest of archivedManifests) {
    if (manifest.version === 2) {
      archivedGitStates.push(manifest.gitState);
      continue;
    }
    if (manifest.version === 3) {
      if (manifest.recovery.gitCleanupPending) {
        await assertRemovalAuthorized(assertCanRemove);
        assertCanRemove = undefined;
        await resumableDestructiveStep('retained-git-cleanup', async () => {
          await finishArchivedContainerRecovery(manifest, DISCARDING_ARCHIVE);
          if (manifest.recovery.gitCleanupPending)
            throw new WorkspaceDeletionRefusedError(
              'git-cleanup-pending',
              GIT_CLEANUP_PENDING_REFUSAL,
            );
        });
      }
      const staged = await readArchivedGitStagedDescriptor(
        workspaceId,
        manifest.id,
      );
      if (staged && staged.repositories.length > 0) {
        archivedGitStates.push({
          version: 1,
          diffFormatVersion: 1,
          repositories: staged.repositories,
        });
      }
    }
  }
  const ledgerContents = await captureLedgerContents(
    workspaceId,
    archivedManifests,
  );
  journalTerminalRecordRetirement(terminalRetirement);
  let worktreeRegistrations: ProjectWorktreeRegistrations | undefined;
  if (kind === 'cowork') {
    await retireWorkEntryWorkspaceDurably(workspaceId).catch(
      (error: unknown) => {
        throw attempt && error instanceof Error
          ? attempt.validationError(error)
          : error;
      },
    );
    const indexRemovalRolledBack = (): boolean =>
      removalState === 'none' || removalState === 'refused';
    const layoutHolds = await acquireWorkspacePanelLayoutCleanupHolds(
      workspaceId,
      { includeCoworkHome: true },
    );
    let repositoryCheckFailed = false;
    try {
      await assertRemovalAuthorized(assertCanRemove);
      for (const worktreeId of [
        ...(await listWorkEntryIds(workspaceId)),
        COWORK_HOME_WORKTREE_ID,
      ]) {
        await destructiveStep('session-teardown', () =>
          destroyWorktreeSessions(workspaceId, worktreeId),
        );
      }
      await destructiveStep('session-teardown', () =>
        destroyWorktreeSessions(STANDALONE_CHAT_PROJECT_ID, workspaceId),
      );
      await assertRemovalAuthorized(async () => {
        assertCanRemove?.();
        await assertRepositoriesConfirmed(
          workspaceId,
          request.confirmedRepositories,
        ).catch((error: unknown) => {
          repositoryCheckFailed = true;
          throw error;
        });
        assertCanRemove?.();
      });
      await destructiveStep('cowork-deletion', () =>
        deleteCoworkWorkspace(workspaceId, {
          commitIndexRemoval,
          indexRemovalRolledBack,
        }),
      );
      await layoutHolds.queueFailedForPostCommit();
    } catch (error) {
      if (indexRemovalRolledBack()) {
        await activateWorkEntryWorkspace(workspaceId);
        if (attempt && repositoryCheckFailed && error instanceof Error)
          throw attempt.confirmEffectsAbsent(error);
      } else if (removalStagedUncertain()) {
        await layoutHolds.queueAllForUncertainCommit();
      } else {
        await layoutHolds.queueFailedForPostCommit();
      }
      throw error;
    } finally {
      if (removalStagedUncertain()) {
        layoutHolds.detachScope();
        retainUntilUncertainSettled(layoutHolds.releaseAll);
      } else {
        layoutHolds.releaseAll();
      }
    }
  } else {
    worktreeRegistrations = await readProjectWorktreeRegistrations(workspaceId);
    const {
      prepareWorkspaceBrowserRetirement,
      commitTaskBrowserRetirement,
      abortTaskBrowserRetirement,
    } = await import('../browser/browser-profile-lifecycle');
    const browserRetirements =
      await prepareWorkspaceBrowserRetirement(workspaceId);
    const retiringRows = await readWorkspaceWorktrees(workspaceId, {
      persistRemovalCleanup: false,
    });
    const retirementKeys = (
      worktreeId: string,
    ): ReturnType<typeof captureWorktreeKeys> | undefined => {
      const row = retiringRows.find(
        (candidate) => candidate.uuid === worktreeId,
      );
      return row ? captureWorktreeKeys(workspaceId, row) : undefined;
    };
    const releaseCodeGraphReadFence =
      fenceCodeGraphReadsForWorkspace(workspaceId);
    const layoutHolds = await acquireWorkspacePanelLayoutCleanupHolds(
      workspaceId,
      {
        extraTargets: retiringRows.map((row) => ({
          worktreeId: row.uuid,
          storageKey: captureWorktreeKeys(workspaceId, row).storageKey,
        })),
      },
    );
    let ownerCommitted = false;
    try {
      await cancelCodeGraphReadsForWorkspace(workspaceId);
      await assertRemovalAuthorized(assertCanRemove);
      const { removePlanAndReviewChatsOfProject } =
        await import('./project-worktree-chats');
      await removePlanAndReviewChatsOfProject(workspaceId, {
        live: retiringRows.map(({ uuid }) => uuid),
        archived: archivedManifests
          .filter(({ kind }) => kind === 'worktree')
          .map(({ id }) => id),
      });
      await commitIndexRemoval();
      ownerCommitted = true;
      for (const entry of browserRetirements)
        await destructiveStep('browser-retirement', () =>
          runWithCapturedWorktreeKeys(retirementKeys(entry.worktreeId), () =>
            commitTaskBrowserRetirement(workspaceId, entry.worktreeId),
          ),
        );
      await destructiveStep('workspace-directory-removal', () =>
        getWorktreeItemStore().purge({
          scope: 'workspace',
          workspaceId,
          stage: 'folder',
          worktreeIds: [],
        }),
      );
    } catch (error) {
      if (!ownerCommitted)
        for (const entry of browserRetirements)
          await abortTaskBrowserRetirement(entry.operationId);
      throw error;
    } finally {
      if (removalStagedUncertain()) {
        await layoutHolds.queueAllForUncertainCommit();
        layoutHolds.detachScope();
        retainUntilUncertainSettled(layoutHolds.releaseAll);
      } else {
        if (ownerCommitted || removalApplied()) {
          await layoutHolds.queueFailedForPostCommit();
        }
        layoutHolds.releaseAll();
      }
      if (ownerCommitted)
        projectPluginDefaultsWritten({
          configPath: w5RecordReadPaths.manifest(workspaceId),
          workspaceId,
          layerChanged: true,
        });
      releaseCodeGraphReadFence();
    }
  }
  notifyLedgerOfWorkspaceDeletion(ledgerContents);
  endLiveShareOfRemovedEntry({ projectId: workspaceId });
  try {
    await completeSupersededChildArchives(workspaceId, 'workspace-delete');
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to complete superseded archive journals:', error);
  }
  if (worktreeRegistrations)
    await removeProjectWorktreeRegistrations(worktreeRegistrations);
  const managedRepository = await removeManagedRepository(managedRepoPath);
  let archivedGitRefs: WorkspaceCleanupResult = { status: 'done' };
  if (recoveryCleanup) {
    await destructiveCleanup('archive-recovery-holds', () =>
      settleWorkspaceArchiveRecoveryCleanup(recoveryCleanup),
    ).catch((error: unknown) => {
      archivedGitRefs = { status: 'failed', error };
    });
  }

  for (const gitState of archivedGitStates) {
    await destructiveCleanup('archived-git-refs', () =>
      releaseArchivedGitState(gitState),
    ).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.error(
        'Failed to release archived Git refs after deletion.',
        error,
      );
      if (archivedGitRefs.status === 'done')
        archivedGitRefs = { status: 'failed', error };
    });
  }
  let chatSearchRows: WorkspaceCleanupResult = { status: 'done' };
  try {
    await destructiveCleanup('chat-search-rows', () =>
      getChatSearchService().deleteWorkspaceDocs(workspaceId),
    );
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to remove workspace chat search rows:', error);
    chatSearchRows = { status: 'failed', error };
  }
  let skillSuggestions: WorkspaceCleanupResult = { status: 'done' };
  try {
    const { purgeSkillSuggestionsForWorkspace } =
      await import('../skill-suggestions');
    await purgeSkillSuggestionsForWorkspace(workspaceId);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to remove workspace skill suggestion data:', error);
    skillSuggestions = { status: 'failed', error };
  }
  recordWorkspaceCrudTelemetry({
    action: 'delete',
    workspaceId,
    source: telemetrySource,
  });
  scheduleDesktopStructureChanged('structural.workspace-deletion');
  publishWorktreeLifecycleChange('workspace-deleted');

  try {
    const remainingSidebarItems = await readAllSidebarItems();
    const { items: remainingItems } = remainingSidebarItems;
    syncCodeGraphBaseRepositories(
      remainingItems,
      new Set(getSidebarItemsPreserveWorkspaceIds(remainingSidebarItems)),
    );
    trackDetachedWork(() =>
      reconcileRepoShadowsInDaemon('workspaceDeleted').catch(() => undefined),
    );
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(
      'Failed to start repo shadow cleanup after workspace deletion:',
      error,
    );
  }
  return {
    workspaceId,
    removed:
      kind === 'cowork' ? 'cowork' : kind === undefined ? 'unindexed' : 'code',
    cleanup: {
      archivedGitRefs,
      chatSearchRows,
      managedRepository,
      skillSuggestions,
    },
  };
}
