import { assertLegacyCombineAllowed } from './org-shared-multi-repo-legacy-guard';
import { w5CompositionLocks } from './w5-composition-operation';
import { runW5BoundaryOperation } from './w5-boundary-operation';
import {
  W5RevisionConflictError,
  type W5CommitOptions,
} from './w5-commit-log-file-store';
import type { W5KeyedAttempt } from './w5-keyed-operation';
import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/state-files';
import {
  decodeW5CompositionOutcome,
  admitW5Composition,
  checkW5CompositionRevisions,
  commitW5BoundaryStep,
  w5ExistingCombineOutcomeParser,
  type W5CompositionOptions,
  type W5ExistingCombineOutcome,
} from './w5-composition-operation';
import { rm } from 'node:fs/promises';
import {
  WORKSPACE_ROOT_REPO_ID,
  type AdhocExistingWorktreeCombineRequest,
  type AdhocExistingWorktreeCombineResponse,
  type AdhocJoinedWorktreeMigration,
  type AdhocMultiRepoRepoMapping,
  type MultiRepoSidebarItem,
  type SidebarItem,
  type WorkspaceRepoData,
  type WorktreeCompatibilitySymlink,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  captureNewWorktreeKeys,
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { ExecutionState } from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  getCurrentBranch,
  hasCommitsAhead,
  hasUncommittedChanges,
} from './git';
import { NOTHING_CHANGED } from './combine-refusal';
import {
  CombineSetAside,
  putBackSetAside,
  type SetAsideFolder,
} from './combine-set-aside';
import {
  assertNothingToLose,
  isPlainRoot,
  type ConsumedFolder,
} from './consumed-folder-guard';
import { getWorkspaceWorktreeDir, getWorkspaceWorktreeRepoDir } from './paths';
import { validateId } from './validation';
import { addWorkspaceRepository } from './workspace-repositories';
import {
  recordJoinedWorktree,
  keepJoinedWorktree,
  undoJoinedWorktree,
  type JoinedWorktreeUndo,
  type RemovedCompositionRows,
  recordCompositionSource,
  undoCompositionSource,
  removeCompositionWorktree,
  restoreCompositionWorktrees,
  undoCompositionRepositories,
  type CompositionSourceUndo,
} from './workspace-composition-records';
import { listWorkspaceItems } from './workspace-service';
import {
  assertCombineChatSupport,
  assertConsumedChatsIdle,
  assertNoDaemonChatTurn,
  assertNoTurnAsRowsGo,
  beforeFirstRemoval,
  combinedWorktreeId,
  type CopyRollback,
  CombineUnfinishedError,
  discardDestinationChats,
  finishRecordedCombine,
  moveChatsBeforeRemoval,
  moveConsumedWorktreeChats,
  moveMessagesSentSince,
  settleFailedRemoval,
  takeBackConsumedWorktreeChats,
  takeBackDestinationChats,
  whileCombining,
} from './adhoc-combine-chats';
import {
  allocateAdhocDestinationWorktreeName,
  assertNoActiveWorktreeWork,
  assertSourceCheckoutsExist,
  assertWorktreeRootCanBeConsumed,
  buildExistingDestinationMigrationPayload,
  buildFilePathRewrites,
  buildRepoIdRewrites,
  buildRepoMapping,
  buildRollbackFailureError,
  buildSourceRootRepoIdRewrite,
  buildUpdatedSourceWorkspaceResponse,
  cleanupFailedDestination,
  consumeWorktreeRootWithSymlink,
  dedupeCandidates,
  filterNewJoinCandidates,
  findExistingAdhocDestination,
  findWorkspace,
  getEmptyTemporaryWorkspaceId,
  identitiesMatch,
  mapCandidatesToDestinationRepos,
  mapTrackedRepoBaseBranches,
  migratePipelineExecutions,
  moveCheckoutToFreePath,
  discardLedgerIntentOfWorktreeMove,
  LEDGER_JOIN_NOT_SAVED_MESSAGE,
  notifyLedgerOfWorktreeMove,
  recordLedgerIntentOfWorktreeMove,
  resolveDestinationWorkspace,
  resolveSourceCandidates,
  restoreConsumedRoot,
  restorePipelineSnapshots,
  reverseMovedCheckouts,
  scaffoldDestinationRoot,
  worktreeLedgerReference,
  type LedgerWorktreeMove,
  type MovedCheckout,
  type RepoCandidate,
  type ResolvedDestination,
} from './adhoc-combine-core';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';

interface CheckoutChangeStatus {
  branch: string;
  hasChanges: boolean;
}

function baseBranchFor(
  worktree: WorktreeData,
  repoId: string | undefined,
): string | undefined {
  const perRepo = repoId
    ? worktree.trackedRepoBaseBranches?.[repoId]?.trim()
    : undefined;
  if (perRepo) {
    return perRepo;
  }
  const fallback = worktree.trackedBaseBranch?.trim();
  return fallback || undefined;
}

async function getCheckoutChangeStatus(
  checkoutPath: string,
  baseBranch: string | undefined,
): Promise<CheckoutChangeStatus> {
  const [branch, uncommitted, ahead] = await settleAll([
    getCurrentBranch(checkoutPath).catch(() => 'unknown'),
    hasUncommittedChanges(checkoutPath),
    hasCommitsAhead(checkoutPath, baseBranch),
  ]);
  return { branch, hasChanges: uncommitted || ahead };
}

async function assertSourceBackedRootHasNoNewCommits(params: {
  workspace: SidebarItem;
  worktree: WorktreeData;
  workspaceId: string;
  worktreeId: string;
}): Promise<void> {
  if (
    params.workspace.type !== 'multi-repo' ||
    !params.workspace.sourceRepoPath
  ) {
    return;
  }
  const rootPath = getWorkspaceWorktreeDir(
    params.workspaceId,
    params.worktreeId,
  );
  if (await isPlainRoot(params.workspace.sourceRepoPath, rootPath)) return;
  if (
    !(await hasCommitsAhead(
      rootPath,
      baseBranchFor(params.worktree, WORKSPACE_ROOT_REPO_ID),
    ))
  ) {
    return;
  }
  throw new Error(
    `Cannot join source-backed worktree "${params.worktree.branchName}" because its project root has commits ahead of the tracked base branch. Merge or move those commits before joining this worktree.`,
  );
}

const SOURCE_CHATS_ACTIVE_MESSAGE =
  'Stop active chats before adding a repo to this worktree.';
const JOINED_CHATS_ACTIVE_MESSAGE =
  'Stop active chats in the selected worktree before joining it.';

interface OverlapEntry {
  source: RepoCandidate;
  target: RepoCandidate;
  winner: 'source' | 'target';
}

async function classifyOverlaps(params: {
  sourceWorktree: WorktreeData;
  joinWorktree: WorktreeData;
  sourceCandidates: RepoCandidate[];
  targetCandidates: RepoCandidate[];
}): Promise<OverlapEntry[]> {
  const overlaps: OverlapEntry[] = [];
  for (const target of params.targetCandidates) {
    const source = params.sourceCandidates.find((candidate) =>
      identitiesMatch(candidate.identity, target.identity),
    );
    if (!source?.oldWorktreePath || !target.oldWorktreePath) {
      continue;
    }
    const [sourceStatus, targetStatus] = await settleAll([
      getCheckoutChangeStatus(
        source.oldWorktreePath,
        baseBranchFor(params.sourceWorktree, source.sourceRepoId),
      ),
      getCheckoutChangeStatus(
        target.oldWorktreePath,
        baseBranchFor(params.joinWorktree, target.sourceRepoId),
      ),
    ]);
    if (sourceStatus.hasChanges && targetStatus.hasChanges) {
      throw new Error(
        `Both worktrees have changes in repo "${target.name}". Commit or discard changes on one side first.`,
      );
    }
    overlaps.push({
      source,
      target,
      winner: targetStatus.hasChanges ? 'target' : 'source',
    });
  }
  return overlaps;
}

interface PlannedCleanRemoval {
  workspaceId: string;
  repoPath: string;
  path: string;
}

async function putBackCleanCheckouts(
  taken: readonly SetAsideFolder[],
  rollbackErrors: unknown[],
): Promise<void> {
  for (const folder of [...taken].reverse())
    await putBackSetAside(folder, rollbackErrors);
}

function cleanCheckout(repoPath: string, path: string): ConsumedFolder {
  return { action: 'join', path, repoPath, isRoot: false };
}

async function setCleanCheckoutAside(
  { workspaceId, repoPath, path }: PlannedCleanRemoval,
  params: {
    setAside: CombineSetAside;
    takenCleanCheckouts: SetAsideFolder[];
    beforeRemoval: () => Promise<void>;
  },
): Promise<void> {
  await params.beforeRemoval();
  const taken = await params.setAside.take({
    ...cleanCheckout(repoPath, path),
    workspaceId,
  });
  if (taken) params.takenCleanCheckouts.push(taken);
}

function buildRootRewrite(
  workspace: SidebarItem,
  workspaceId: string,
  worktreeId: string,
  toRoot: string,
): { fromRoot: string; toRoot: string } | undefined {
  return workspace.type === 'multi-repo'
    ? {
        fromRoot: getWorkspaceWorktreeDir(workspaceId, worktreeId),
        toRoot,
      }
    : undefined;
}

function losingCheckouts(
  side: 'source' | 'target',
  overlaps: OverlapEntry[],
): Set<RepoCandidate> {
  const winners = new Map(
    overlaps.map((entry) => [entry[side], entry.winner] as const),
  );
  return new Set(
    [...winners].flatMap(([candidate, winner]) =>
      winner === side ? [] : [candidate],
    ),
  );
}

function planCheckoutMoves(params: {
  sourceWorkspaceId: string;
  joinWorkspaceId: string;
  sourcePairs: Array<{ candidate: RepoCandidate; repo: WorkspaceRepoData }>;
  targetPairs: Array<{ candidate: RepoCandidate; repo: WorkspaceRepoData }>;
  overlaps: OverlapEntry[];
  destinationWorkspaceId: string;
  destinationWorktreeId: string;
}): { moves: MovedCheckout[]; cleanRemovals: PlannedCleanRemoval[] } {
  const losing = new Set([
    ...losingCheckouts('source', params.overlaps),
    ...losingCheckouts('target', params.overlaps),
  ]);
  const moves: MovedCheckout[] = [];
  const cleanRemovals: PlannedCleanRemoval[] = [];
  for (const { candidate, repo, workspaceId } of [
    ...params.sourcePairs.map((pair) => ({
      ...pair,
      workspaceId: params.sourceWorkspaceId,
    })),
    ...params.targetPairs.map((pair) => ({
      ...pair,
      workspaceId: params.joinWorkspaceId,
    })),
  ]) {
    if (!candidate.oldWorktreePath) {
      continue;
    }
    if (losing.has(candidate)) {
      cleanRemovals.push({
        workspaceId,
        repoPath: candidate.repoPath,
        path: candidate.oldWorktreePath,
      });
    } else {
      moves.push({
        repoPath: candidate.repoPath,
        oldPath: candidate.oldWorktreePath,
        newPath: getWorkspaceWorktreeRepoDir(
          params.destinationWorkspaceId,
          params.destinationWorktreeId,
          repo.id,
        ),
      });
    }
  }
  return { moves, cleanRemovals };
}

function buildExistingJoinDestinationCandidates(params: {
  sourceCandidates: RepoCandidate[];
  targetCandidates: RepoCandidate[];
  overlaps: OverlapEntry[];
}): RepoCandidate[] {
  const targetWinsBySource = new Map(
    params.overlaps
      .filter((entry) => entry.winner === 'target')
      .map((entry) => [entry.source, entry.target]),
  );
  return dedupeCandidates([
    ...params.sourceCandidates.map(
      (candidate) => targetWinsBySource.get(candidate) ?? candidate,
    ),
    ...filterNewJoinCandidates(
      params.sourceCandidates,
      params.targetCandidates,
    ),
  ]);
}

function filterTrackedRepoBaseBranches(
  tracked: Record<string, string> | undefined,
  allowedRepoIds: ReadonlySet<string>,
): Record<string, string> | undefined {
  if (!tracked) {
    return undefined;
  }
  const filtered = Object.fromEntries(
    Object.entries(tracked).filter(([repoId]) => allowedRepoIds.has(repoId)),
  );
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

async function combineWorktreeWithExistingWorktreeAdmitted(
  request: ExistingWorktreeCombineRequest,
  commit: W5CommitOptions,
  attempt?: W5KeyedAttempt,
): Promise<AdhocExistingWorktreeCombineResponse> {
  const readOptions =
    commit.expectedRevisions || attempt
      ? { persistRemovalCleanup: false as const }
      : undefined;
  validateId(request.sourceWorkspaceId, 'sourceWorkspaceId');
  validateId(request.sourceWorktreeId, 'sourceWorktreeId');
  validateId(request.joinWorkspaceId, 'joinWorkspaceId');
  validateId(request.joinWorktreeId, 'joinWorktreeId');
  if (request.joinWorkspaceId === request.sourceWorkspaceId) {
    throw new Error('Cannot join a worktree from the same project');
  }

  await assertLegacyCombineAllowed(
    [request.sourceWorkspaceId, request.joinWorkspaceId],
    request.mode,
  );
  const existingDestination = await findExistingAdhocDestination(
    request.sourceWorkspaceId,
    request.sourceWorktreeId,
    readOptions,
  );
  if (existingDestination) {
    const sourceWorktreeSurvived =
      existingDestination.workspace.id === request.sourceWorkspaceId &&
      existingDestination.worktree.uuid === request.sourceWorktreeId;
    const joined =
      existingDestination.worktree.adhocTransitionSource
        ?.joinedWorktreeMigration;
    if (
      joined &&
      joined.workspaceId === request.joinWorkspaceId &&
      joined.worktreeId === request.joinWorktreeId
    ) {
      await finishRecordedCombine(
        {
          workspaceId: existingDestination.workspace.id,
          worktree: existingDestination.worktree,
        },
        commit,
      );
      const migrationPayload =
        buildExistingDestinationMigrationPayload(existingDestination);
      return {
        sourceWorkspaceId: request.sourceWorkspaceId,
        sourceWorktreeId: request.sourceWorktreeId,
        destinationWorkspaceId: existingDestination.workspace.id,
        destinationWorktreeId: existingDestination.worktree.uuid,
        destinationWorkspace: existingDestination.workspace,
        destinationWorktree: existingDestination.worktree,
        repoMappings: migrationPayload.repoMappings,
        selectedRepoIdRewrites: migrationPayload.selectedRepoIdRewrites,
        sourceRootRepoIdRewrite: migrationPayload.sourceRootRepoIdRewrite,
        filePathRewrites: migrationPayload.filePathRewrites,
        compatibilitySymlinks:
          existingDestination.worktree.compatibilitySymlinks ?? [],
        createdTemporaryWorkspace: false,
        reusedWorkspace: true,
        removedSourceWorktree: !sourceWorktreeSurvived,
        joinedWorktree: joined,
      };
    }
    if (!sourceWorktreeSurvived) {
      throw new Error(
        'This worktree was already combined into another project.',
      );
    }
  }

  const items = await listWorkspaceItems({
    includeEmptyTemporary: true,
    ...readOptions,
  });
  const sourceWorkspace = findWorkspace(items, request.sourceWorkspaceId);
  if (!sourceWorkspace) {
    throw new Error(`Project ${request.sourceWorkspaceId} not found`);
  }
  if (sourceWorkspace.type === 'cowork') {
    throw new Error(
      `Project ${request.sourceWorkspaceId} is a cowork project and has no worktrees to join`,
    );
  }
  const joinWorkspace = findWorkspace(items, request.joinWorkspaceId);
  if (!joinWorkspace) {
    throw new Error(`Project ${request.joinWorkspaceId} not found`);
  }
  if (joinWorkspace.type === 'cowork') {
    throw new Error(
      `Project ${request.joinWorkspaceId} is a cowork project and has no worktrees to join`,
    );
  }
  const sourceWorktree = sourceWorkspace.worktrees.find(
    (worktree) => worktree.uuid === request.sourceWorktreeId,
  );
  if (!sourceWorktree) {
    throw new Error('Source worktree no longer exists.');
  }
  const joinWorktree = joinWorkspace.worktrees.find(
    (worktree) => worktree.uuid === request.joinWorktreeId,
  );
  if (!joinWorktree) {
    throw new Error('Selected worktree no longer exists.');
  }
  if (sourceWorktree.setupPhase === 'git-pending') {
    throw new Error('Cannot join while source worktree setup is pending.');
  }
  if (sourceWorktree.healthIssue) {
    throw new Error('Cannot join from a worktree with a health issue.');
  }
  if (joinWorktree.setupPhase === 'git-pending') {
    throw new Error(
      'Cannot join while the selected worktree setup is pending.',
    );
  }
  if (joinWorktree.healthIssue) {
    throw new Error('Cannot join a worktree with a health issue.');
  }

  await assertNoActiveWorktreeWork(
    request.sourceWorkspaceId,
    request.sourceWorktreeId,
    {
      activeChats: SOURCE_CHATS_ACTIVE_MESSAGE,
      runningScripts:
        'Wait for running scripts, such as setup, to finish before adding a repo to this worktree.',
      runningPipelines:
        'Wait for running workflow executions to finish before adding a repo to this worktree.',
    },
  );
  await assertNoDaemonChatTurn(
    request.sourceWorkspaceId,
    request.sourceWorktreeId,
    SOURCE_CHATS_ACTIVE_MESSAGE,
  );
  await assertNoActiveWorktreeWork(
    request.joinWorkspaceId,
    request.joinWorktreeId,
    {
      activeChats: JOINED_CHATS_ACTIVE_MESSAGE,
      runningScripts:
        'Wait for the selected worktree’s running scripts, such as setup, to finish before joining it.',
      runningPipelines:
        'Wait for the selected worktree’s running workflow executions to finish before joining it.',
    },
  );
  await assertNoDaemonChatTurn(
    request.joinWorkspaceId,
    request.joinWorktreeId,
    JOINED_CHATS_ACTIVE_MESSAGE,
  );
  const consumed = [
    ...(request.mode === 'temporary'
      ? [
          {
            workspaceId: request.sourceWorkspaceId,
            worktreeId: request.sourceWorktreeId,
            activeChats: SOURCE_CHATS_ACTIVE_MESSAGE,
          },
        ]
      : []),
    {
      workspaceId: request.joinWorkspaceId,
      worktreeId: request.joinWorktreeId,
      activeChats: JOINED_CHATS_ACTIVE_MESSAGE,
    },
  ];
  await assertConsumedChatsIdle(consumed);
  const beforeRemoval = beforeFirstRemoval(() =>
    assertConsumedChatsIdle(consumed),
  );

  const sourceCandidates = await resolveSourceCandidates(
    sourceWorkspace,
    request.sourceWorktreeId,
    [],
  );
  const targetCandidates = await resolveSourceCandidates(
    joinWorkspace,
    request.joinWorktreeId,
    sourceCandidates,
  );
  await assertSourceCheckoutsExist(sourceCandidates);
  await assertSourceCheckoutsExist(targetCandidates, {
    missing: 'Cannot join worktree: selected worktree checkout is missing at',
    notWorktreeRoot:
      'Cannot join worktree: selected worktree checkout is not a Git worktree root at',
  });

  const overlaps = await classifyOverlaps({
    sourceWorktree,
    joinWorktree,
    sourceCandidates,
    targetCandidates,
  });
  const losing = {
    source: losingCheckouts('source', overlaps),
    target: losingCheckouts('target', overlaps),
  };
  const moving = dedupeCandidates([
    ...sourceCandidates.filter((candidate) => !losing.source.has(candidate)),
    ...targetCandidates.filter((candidate) => !losing.target.has(candidate)),
  ]);
  const projects = [
    { name: sourceWorkspace.name, candidates: sourceCandidates },
    { name: joinWorkspace.name, candidates: targetCandidates },
  ];
  if (request.mode === 'temporary') {
    await assertWorktreeRootCanBeConsumed({
      action: 'join',
      workspace: sourceWorkspace,
      worktreeId: request.sourceWorktreeId,
      candidates: sourceCandidates,
      leaving: [...moving, ...losing.source],
      projects,
    });
    await assertSourceBackedRootHasNoNewCommits({
      workspace: sourceWorkspace,
      worktree: sourceWorktree,
      workspaceId: request.sourceWorkspaceId,
      worktreeId: request.sourceWorktreeId,
    });
  }
  await assertWorktreeRootCanBeConsumed({
    action: 'join',
    workspace: joinWorkspace,
    worktreeId: request.joinWorktreeId,
    candidates: targetCandidates,
    leaving:
      request.mode === 'temporary'
        ? [...moving, ...losing.target]
        : targetCandidates,
    projects,
  });
  await assertSourceBackedRootHasNoNewCommits({
    workspace: joinWorkspace,
    worktree: joinWorktree,
    workspaceId: request.joinWorkspaceId,
    worktreeId: request.joinWorktreeId,
  });

  for (const { repoPath, oldWorktreePath } of [
    ...losing.source,
    ...losing.target,
  ]) {
    if (oldWorktreePath)
      await assertNothingToLose(
        cleanCheckout(repoPath, oldWorktreePath),
        NOTHING_CHANGED,
      );
  }

  const newTargetCandidates = filterNewJoinCandidates(
    sourceCandidates,
    targetCandidates,
  );
  if (
    newTargetCandidates.length === 0 &&
    overlaps.length > 0 &&
    overlaps.every((overlap) => overlap.winner === 'source')
  ) {
    throw new Error(
      'Joining this worktree would make no changes: its repos are already here with no changes to bring over.',
    );
  }

  await assertCombineChatSupport(
    request.joinWorkspaceId,
    request.joinWorktreeId,
  );
  if (request.mode === 'update-source-workspace') {
    return handleExistingUpdateSourceWorkspace({
      commit,
      attempt,
      request,
      sourceWorkspace,
      sourceWorktree,
      joinWorkspace,
      joinWorktree,
      sourceCandidates,
      targetCandidates,
      overlaps,
      beforeRemoval,
    });
  }

  const finalCandidates = buildExistingJoinDestinationCandidates({
    sourceCandidates,
    targetCandidates,
    overlaps,
  });
  const destination = await resolveDestinationWorkspace(
    items,
    finalCandidates,
    {
      repoPathsMustMatch: true,
      reuseOwner: sourceWorkspace.owner,
      beforeEffects: () => {
        request.assertCanRemove?.();
        attempt?.beforeEffects();
      },
      commit,
    },
  );
  return handleExistingTemporaryCombine({
    commit,
    attempt,
    request,
    sourceWorkspace,
    sourceWorktree,
    joinWorkspace,
    joinWorktree,
    sourceCandidates,
    targetCandidates,
    overlaps,
    destination,
    beforeRemoval,
  });
}

async function handleExistingUpdateSourceWorkspace(params: {
  commit: W5CommitOptions;
  attempt?: W5KeyedAttempt;
  request: ExistingWorktreeCombineRequest;
  sourceWorkspace: SidebarItem;
  sourceWorktree: WorktreeData;
  joinWorkspace: SidebarItem;
  joinWorktree: WorktreeData;
  sourceCandidates: RepoCandidate[];
  targetCandidates: RepoCandidate[];
  overlaps: OverlapEntry[];
  beforeRemoval: () => Promise<void>;
}): Promise<AdhocExistingWorktreeCombineResponse> {
  const { commit, request } = params;
  if (params.sourceWorkspace.type !== 'multi-repo') {
    throw new Error(
      'update-source-workspace mode requires a multi-repo source project',
    );
  }
  if (params.sourceWorkspace.temporary === true) {
    throw new Error(
      'Cannot update a temporary project. Promote it before updating its repo set.',
    );
  }

  const sourceWorktreeRoot = getWorkspaceWorktreeDir(
    request.sourceWorkspaceId,
    request.sourceWorktreeId,
  );
  const targetOnlyCandidates = filterNewJoinCandidates(
    params.sourceCandidates,
    params.targetCandidates,
  );

  const addedRepositories: WorkspaceRepoData[] = [];
  const moved: MovedCheckout[] = [];
  const takenCleanCheckouts: SetAsideFolder[] = [];
  const createdSymlinks: string[] = [];
  let targetRootRestore: SetAsideFolder | undefined;
  let targetPipelineSnapshots = new Map<string, ExecutionState>();
  const targetRepoMappings: AdhocMultiRepoRepoMapping[] = [];
  let takeBackChats: (() => Promise<void>) | undefined;
  let sourceUndo: CompositionSourceUndo | undefined;
  let removedJoinRows: RemovedCompositionRows = { rows: [], order: [] };
  let joinRowsRemoved = false;
  const targetKeptDestinationRepoIds = new Set<string>();
  const destinationRepos = [...params.sourceWorkspace.repos];
  const ledgerMove: LedgerWorktreeMove = {
    from: {
      workspaceId: request.joinWorkspaceId,
      worktree: worktreeLedgerReference(params.joinWorktree),
    },
    to: {
      workspaceId: request.sourceWorkspaceId,
      worktree: worktreeLedgerReference(params.sourceWorktree),
    },
  };
  let ledgerMoveRecorded = false;
  const setAside = new CombineSetAside({
    destination: {
      workspaceId: request.sourceWorkspaceId,
      worktreeId: request.sourceWorktreeId,
      root: sourceWorktreeRoot,
    },
    consumed: [
      {
        workspaceId: request.joinWorkspaceId,
        worktreeId: params.joinWorktree.uuid,
        createdAt: params.joinWorktree.createdAt,
      },
    ],
  });

  request.assertCanRemove?.();
  try {
    for (const candidate of targetOnlyCandidates) {
      if (!candidate.oldWorktreePath) {
        continue;
      }
      const repo = await addWorkspaceRepository(
        {
          workspaceId: request.sourceWorkspaceId,
          source: 'temporary_combine',
          repository: {
            id: candidate.preferredRepoId,
            name: candidate.name,
            repoPath: candidate.repoPath,
          },
        },
        commit,
      );
      destinationRepos.push(repo);
      addedRepositories.push(repo);
      const checkoutPath = getWorkspaceWorktreeRepoDir(
        request.sourceWorkspaceId,
        request.sourceWorktreeId,
        repo.id,
      );
      params.attempt?.beforeEffects();
      await moveCheckoutToFreePath(
        'join',
        {
          repoPath: candidate.repoPath,
          oldPath: candidate.oldWorktreePath,
          newPath: checkoutPath,
        },
        moved,
        setAside,
      );
      targetRepoMappings.push({
        sourceRepoId: candidate.sourceRepoId,
        destinationRepoId: repo.id,
        repoName: repo.name,
        repoPath: repo.repoPath,
        oldWorktreePath: candidate.oldWorktreePath,
        newWorktreePath: checkoutPath,
      });
      targetKeptDestinationRepoIds.add(repo.id);
    }

    for (const entry of params.overlaps) {
      if (!entry.source.oldWorktreePath || !entry.target.oldWorktreePath) {
        continue;
      }
      const destinationRepoId = entry.source.sourceRepoId;
      if (entry.winner === 'target') {
        if (entry.source.repoPath !== entry.target.repoPath) {
          throw new Error(
            `Cannot update source project with changes from "${entry.target.name}" because its checkout belongs to a different local clone. Use temporary mode instead.`,
          );
        }
        params.attempt?.beforeEffects();
        await setCleanCheckoutAside(
          {
            workspaceId: request.sourceWorkspaceId,
            repoPath: entry.source.repoPath,
            path: entry.source.oldWorktreePath,
          },
          {
            setAside,
            takenCleanCheckouts,
            beforeRemoval: params.beforeRemoval,
          },
        );
        await moveCheckoutToFreePath(
          'join',
          {
            repoPath: entry.target.repoPath,
            oldPath: entry.target.oldWorktreePath,
            newPath: entry.source.oldWorktreePath,
          },
          moved,
          setAside,
        );
        if (destinationRepoId) {
          targetKeptDestinationRepoIds.add(destinationRepoId);
        }
      } else {
        params.attempt?.beforeEffects();
        await setCleanCheckoutAside(
          {
            workspaceId: request.joinWorkspaceId,
            repoPath: entry.target.repoPath,
            path: entry.target.oldWorktreePath,
          },
          {
            setAside,
            takenCleanCheckouts,
            beforeRemoval: params.beforeRemoval,
          },
        );
      }
      if (destinationRepoId) {
        targetRepoMappings.push({
          sourceRepoId: entry.target.sourceRepoId,
          destinationRepoId,
          repoName: entry.target.name,
          repoPath: entry.target.repoPath,
          oldWorktreePath: entry.target.oldWorktreePath,
          newWorktreePath: entry.source.oldWorktreePath,
        });
      }
    }

    const targetRootRewrite = buildRootRewrite(
      params.joinWorkspace,
      request.joinWorkspaceId,
      request.joinWorktreeId,
      sourceWorktreeRoot,
    );
    const targetCompatibilitySymlinks: WorktreeCompatibilitySymlink[] = [];
    params.attempt?.beforeEffects();
    await params.beforeRemoval();
    const targetRootLink = await consumeWorktreeRootWithSymlink({
      action: 'join',
      workspace: params.joinWorkspace,
      workspaceId: request.joinWorkspaceId,
      worktreeId: request.joinWorktreeId,
      repoMappings: targetRepoMappings,
      destinationRoot: sourceWorktreeRoot,
      setAside,
      onRootConsumed: (restore) => {
        targetRootRestore = restore;
      },
    });
    if (targetRootLink) {
      createdSymlinks.push(targetRootLink.path);
      targetCompatibilitySymlinks.push(targetRootLink);
    }
    const targetRepoIdRewrites = buildRepoIdRewrites(targetRepoMappings);
    const targetRootRepoIdRewrite = buildSourceRootRepoIdRewrite(
      params.joinWorkspace,
      targetRepoMappings,
    );
    const targetFilePathRewrites = buildFilePathRewrites(
      targetRepoMappings,
      targetRootRewrite,
    );
    const joinedWorktreeMigration: AdhocJoinedWorktreeMigration = {
      workspaceId: request.joinWorkspaceId,
      worktreeId: request.joinWorktreeId,
      sourceKeys: captureWorktreeKeys(
        request.joinWorkspaceId,
        params.joinWorktree,
      ),
      repoMappings: targetRepoMappings,
      selectedRepoIdRewrites: targetRepoIdRewrites,
      sourceRootRepoIdRewrite: targetRootRepoIdRewrite,
      filePathRewrites: targetFilePathRewrites,
      compatibilitySymlinks: targetCompatibilitySymlinks,
    };

    const finalSourceCandidates = dedupeCandidates([
      ...params.sourceCandidates,
      ...targetOnlyCandidates,
    ]);
    const sourceRepoMappings = (
      await mapCandidatesToDestinationRepos(finalSourceCandidates, {
        ...params.sourceWorkspace,
        repos: destinationRepos,
      })
    ).map(({ candidate, repo }) =>
      buildRepoMapping(
        candidate,
        repo,
        request.sourceWorkspaceId,
        request.sourceWorktreeId,
      ),
    );
    const selectedRepoIdRewrites = buildRepoIdRewrites(sourceRepoMappings);
    const sourceRootRepoIdRewrite = buildSourceRootRepoIdRewrite(
      params.sourceWorkspace,
      sourceRepoMappings,
    );
    const filePathRewrites = buildFilePathRewrites(sourceRepoMappings);

    targetPipelineSnapshots = await migratePipelineExecutions({
      sourceWorkspaceId: request.joinWorkspaceId,
      sourceWorktreeId: request.joinWorktreeId,
      destinationWorkspaceId: request.sourceWorkspaceId,
      destinationWorktreeId: request.sourceWorktreeId,
      rewrites: targetFilePathRewrites,
    });
    const targetTracked = filterTrackedRepoBaseBranches(
      mapTrackedRepoBaseBranches(params.joinWorktree, targetRepoIdRewrites),
      targetKeptDestinationRepoIds,
    );
    ledgerMoveRecorded = true;
    if (!(await recordLedgerIntentOfWorktreeMove(ledgerMove))) {
      throw new Error(LEDGER_JOIN_NOT_SAVED_MESSAGE);
    }
    sourceUndo = await commitW5BoundaryStep(
      commit,
      w5CompositionLocks({ lists: [request.sourceWorkspaceId] }),
      () =>
        recordCompositionSource({
          source: 'existing_worktree_join',
          workspaceId: request.sourceWorkspaceId,
          worktree: params.sourceWorktree,
          trackedBranches: targetTracked,
          compatibilitySymlinks: targetCompatibilitySymlinks,
          transition: {
            sourceWorkspaceId: request.sourceWorkspaceId,
            sourceWorktreeId: request.sourceWorktreeId,
            sourceKeys: captureWorktreeKeys(
              request.sourceWorkspaceId,
              params.sourceWorktree,
            ),
            sourceRepoIds: params.sourceCandidates
              .map((candidate) => candidate.sourceRepoId)
              .filter((repoId): repoId is string => repoId !== undefined),
            repoMappings: sourceRepoMappings,
            selectedRepoIdRewrites,
            sourceRootRepoIdRewrite,
            filePathRewrites,
            joinedWorktreeMigration,
            createdAt: new Date().toISOString(),
          },
        }),
    );
    const destination = {
      workspaceId: request.sourceWorkspaceId,
      worktreeId: request.sourceWorktreeId,
    };
    const rollback: CopyRollback = { moveIds: [] };
    takeBackChats = (): Promise<void> =>
      takeBackConsumedWorktreeChats(
        joinedWorktreeMigration,
        destination,
        rollback,
      );
    await moveConsumedWorktreeChats(
      joinedWorktreeMigration,
      destination,
      JOINED_CHATS_ACTIVE_MESSAGE,
      rollback,
    );
    const base = await buildUpdatedSourceWorkspaceResponse({
      sourceWorkspaceId: request.sourceWorkspaceId,
      sourceWorktreeId: request.sourceWorktreeId,
      sourceWorkspace: params.sourceWorkspace,
      fallbackWorktree: params.sourceWorktree,
      finalCandidates: dedupeCandidates([
        ...params.sourceCandidates,
        ...targetOnlyCandidates,
      ]),
    });
    await moveChatsBeforeRemoval(
      [
        {
          consumed: joinedWorktreeMigration,
          activeChats: JOINED_CHATS_ACTIVE_MESSAGE,
        },
      ],
      destination,
      rollback,
    );
    removedJoinRows = { rows: [params.joinWorktree], order: [] };
    joinRowsRemoved = true;
    removedJoinRows = await commitW5BoundaryStep(
      commit,
      w5CompositionLocks({ lists: [request.joinWorkspaceId] }),
      async () => {
        assertNoTurnAsRowsGo([
          {
            consumed: joinedWorktreeMigration,
            activeChats: JOINED_CHATS_ACTIVE_MESSAGE,
          },
        ]);
        return removeCompositionWorktree({
          source: 'existing_worktree_join',
          workspaceId: request.joinWorkspaceId,
          worktree: params.joinWorktree,
        });
      },
    ).catch(async (error: unknown) => {
      await settleFailedRemoval(
        [
          {
            workspaceId: request.joinWorkspaceId,
            worktree: params.joinWorktree,
          },
        ],
        error,
      );
      return { rows: [params.joinWorktree], order: [] };
    });
    await moveMessagesSentSince(joinedWorktreeMigration, destination);
    await setAside.finish();
    const joinedRemovedTemporaryWorkspaceId =
      await getEmptyTemporaryWorkspaceId(request.joinWorkspaceId).catch(
        () => undefined,
      );
    notifyLedgerOfWorktreeMove(ledgerMove);
    return {
      ...base,
      joinedWorktree: {
        ...joinedWorktreeMigration,
        removedTemporaryWorkspaceId: joinedRemovedTemporaryWorkspaceId,
      },
    };
  } catch (error) {
    if (error instanceof CombineUnfinishedError) throw error;
    if (ledgerMoveRecorded) discardLedgerIntentOfWorktreeMove(ledgerMove);
    await restorePipelineSnapshots(targetPipelineSnapshots).catch(() => {});
    for (const linkPath of createdSymlinks) {
      await rm(linkPath, { force: true }).catch(() => {});
    }
    const rollbackErrors: unknown[] = [];
    await takeBackChats?.().catch((rollbackError: unknown) => {
      rollbackErrors.push(rollbackError);
    });
    await restoreConsumedRoot(targetRootRestore, rollbackErrors);
    await reverseMovedCheckouts(moved, rollbackErrors);
    await putBackCleanCheckouts(takenCleanCheckouts, rollbackErrors);
    if (sourceUndo) {
      await undoCompositionSource(sourceUndo).catch((rollbackError) => {
        rollbackErrors.push(rollbackError);
      });
    }
    if (joinRowsRemoved) {
      await restoreCompositionWorktrees({
        source: 'existing_worktree_join',
        workspaceId: request.joinWorkspaceId,
        ...removedJoinRows,
      }).catch((rollbackError) => {
        rollbackErrors.push(rollbackError);
      });
    }
    if (addedRepositories.length > 0) {
      await undoCompositionRepositories({
        source: 'existing_worktree_join',
        workspaceId: request.sourceWorkspaceId,
        repositories: addedRepositories,
      }).catch((rollbackError) => {
        rollbackErrors.push(rollbackError);
      });
    }
    if (rollbackErrors.length > 0) {
      throw buildRollbackFailureError(
        error,
        rollbackErrors,
        'Join worktree failed and rollback did not fully restore checkouts',
      );
    }
    await setAside.undone();
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    setAside.close();
  }
}

interface SideMigrationArtifacts {
  pairs: Array<{ candidate: RepoCandidate; repo: WorkspaceRepoData }>;
  repoMappings: AdhocMultiRepoRepoMapping[];
  repoIdRewrites: Record<string, string>;
  rootRepoIdRewrite: string | undefined;
  filePathRewrites: Array<{ fromRoot: string; toRoot: string }>;
}

async function buildSideMigrationArtifacts(params: {
  workspace: SidebarItem;
  workspaceId: string;
  worktreeId: string;
  candidates: RepoCandidate[];
  destinationWorkspace: MultiRepoSidebarItem;
  destinationWorktreeId: string;
  destinationRoot: string;
}): Promise<SideMigrationArtifacts> {
  const pairs = await mapCandidatesToDestinationRepos(
    params.candidates,
    params.destinationWorkspace,
  );
  const repoMappings = pairs.map(({ candidate, repo }) =>
    buildRepoMapping(
      candidate,
      repo,
      params.destinationWorkspace.id,
      params.destinationWorktreeId,
    ),
  );
  const rootRewrite = buildRootRewrite(
    params.workspace,
    params.workspaceId,
    params.worktreeId,
    params.destinationRoot,
  );
  return {
    pairs,
    repoMappings,
    repoIdRewrites: buildRepoIdRewrites(repoMappings),
    rootRepoIdRewrite: buildSourceRootRepoIdRewrite(
      params.workspace,
      repoMappings,
    ),
    filePathRewrites: buildFilePathRewrites(repoMappings, rootRewrite),
  };
}

async function handleExistingTemporaryCombine(params: {
  commit: W5CommitOptions;
  attempt?: W5KeyedAttempt;
  request: ExistingWorktreeCombineRequest;
  sourceWorkspace: SidebarItem;
  sourceWorktree: WorktreeData;
  joinWorkspace: SidebarItem;
  joinWorktree: WorktreeData;
  sourceCandidates: RepoCandidate[];
  targetCandidates: RepoCandidate[];
  overlaps: OverlapEntry[];
  destination: ResolvedDestination;
  beforeRemoval: () => Promise<void>;
}): Promise<AdhocExistingWorktreeCombineResponse> {
  const { commit, request, destination } = params;
  const destinationName = await allocateAdhocDestinationWorktreeName(
    destination.workspace.id,
    worktreeNameOf(params.sourceWorktree),
  );
  const destinationWorktreeId = await combinedWorktreeId(
    destination.workspace,
    params.sourceWorktree.uuid,
  );
  const destinationKeys = captureNewWorktreeKeys(
    destination.workspace.id,
    destinationWorktreeId,
    destinationName,
  );
  const {
    destinationRoot,
    sourceRepoMappings,
    selectedRepoIdRewrites,
    sourceRootRepoIdRewrite,
    filePathRewrites,
    targetPairs,
    targetRepoMappings,
    targetRepoIdRewrites,
    targetRootRepoIdRewrite,
    targetFilePathRewrites,
    moves,
    cleanRemovals,
  } = await runWithCapturedWorktreeKeys(destinationKeys, async () => {
    const destinationRoot = getWorkspaceWorktreeDir(
      destination.workspace.id,
      destinationWorktreeId,
    );
    const sourceArtifacts = await buildSideMigrationArtifacts({
      workspace: params.sourceWorkspace,
      workspaceId: request.sourceWorkspaceId,
      worktreeId: request.sourceWorktreeId,
      candidates: params.sourceCandidates,
      destinationWorkspace: destination.workspace,
      destinationWorktreeId,
      destinationRoot,
    });
    const targetArtifacts = await buildSideMigrationArtifacts({
      workspace: params.joinWorkspace,
      workspaceId: request.joinWorkspaceId,
      worktreeId: request.joinWorktreeId,
      candidates: params.targetCandidates,
      destinationWorkspace: destination.workspace,
      destinationWorktreeId,
      destinationRoot,
    });
    const { moves, cleanRemovals } = planCheckoutMoves({
      sourceWorkspaceId: request.sourceWorkspaceId,
      joinWorkspaceId: request.joinWorkspaceId,
      sourcePairs: sourceArtifacts.pairs,
      targetPairs: targetArtifacts.pairs,
      overlaps: params.overlaps,
      destinationWorkspaceId: destination.workspace.id,
      destinationWorktreeId,
    });
    return {
      destinationRoot,
      sourceRepoMappings: sourceArtifacts.repoMappings,
      selectedRepoIdRewrites: sourceArtifacts.repoIdRewrites,
      sourceRootRepoIdRewrite: sourceArtifacts.rootRepoIdRewrite,
      filePathRewrites: sourceArtifacts.filePathRewrites,
      targetPairs: targetArtifacts.pairs,
      targetRepoMappings: targetArtifacts.repoMappings,
      targetRepoIdRewrites: targetArtifacts.repoIdRewrites,
      targetRootRepoIdRewrite: targetArtifacts.rootRepoIdRewrite,
      targetFilePathRewrites: targetArtifacts.filePathRewrites,
      moves,
      cleanRemovals,
    };
  });

  const moved: MovedCheckout[] = [];
  const takenCleanCheckouts: SetAsideFolder[] = [];
  const destinationClaim = { made: false };
  const createdSymlinks: string[] = [];
  const compatibilitySymlinks: WorktreeCompatibilitySymlink[] = [];
  const targetCompatibilitySymlinks: WorktreeCompatibilitySymlink[] = [];
  let sourceRootRestore: SetAsideFolder | undefined;
  let targetRootRestore: SetAsideFolder | undefined;
  let pipelineSnapshots = new Map<string, ExecutionState>();
  let targetPipelineSnapshots = new Map<string, ExecutionState>();
  let destinationUndo: JoinedWorktreeUndo | undefined;
  let takeBackChats: (() => Promise<boolean>) | undefined;
  let copiesMade = false;
  let removedSourceRows: RemovedCompositionRows = { rows: [], order: [] };
  let sourceRowsRemoved = false;
  let removedJoinRows: RemovedCompositionRows = { rows: [], order: [] };
  let joinRowsRemoved = false;
  const combined = {
    workspaceId: destination.workspace.id,
    worktree: {
      uuid: destinationWorktreeId,
      createdAt: params.sourceWorktree.createdAt,
    },
  };
  const ledgerMoves: LedgerWorktreeMove[] = [
    {
      from: {
        workspaceId: request.sourceWorkspaceId,
        worktree: worktreeLedgerReference(params.sourceWorktree),
      },
      to: combined,
    },
    {
      from: {
        workspaceId: request.joinWorkspaceId,
        worktree: worktreeLedgerReference(params.joinWorktree),
      },
      to: combined,
    },
  ];
  let ledgerMovesRecorded = false;
  const setAside = new CombineSetAside({
    destination: {
      workspaceId: destination.workspace.id,
      worktreeId: destinationWorktreeId,
      root: destinationRoot,
    },
    consumed: [
      {
        workspaceId: request.sourceWorkspaceId,
        worktreeId: params.sourceWorktree.uuid,
        createdAt: params.sourceWorktree.createdAt,
      },
      {
        workspaceId: request.joinWorkspaceId,
        worktreeId: params.joinWorktree.uuid,
        createdAt: params.joinWorktree.createdAt,
      },
    ],
  });

  try {
    params.attempt?.beforeEffects();
    await runWithCapturedWorktreeKeys(destinationKeys, async () => {
      await scaffoldDestinationRoot(
        destinationRoot,
        destination.workspace.name,
        destinationClaim,
      );

      request.assertCanRemove?.();
      for (const removal of cleanRemovals) {
        await setCleanCheckoutAside(removal, {
          setAside,
          takenCleanCheckouts,
          beforeRemoval: params.beforeRemoval,
        });
      }
      for (const move of moves) {
        await moveCheckoutToFreePath('join', move, moved, setAside);
      }

      await params.beforeRemoval();
      const sourceRootLink = await consumeWorktreeRootWithSymlink({
        action: 'join',
        workspace: params.sourceWorkspace,
        workspaceId: request.sourceWorkspaceId,
        worktreeId: request.sourceWorktreeId,
        repoMappings: sourceRepoMappings,
        destinationRoot,
        setAside,
        onRootConsumed: (restore) => {
          sourceRootRestore = restore;
        },
      });
      if (sourceRootLink) {
        createdSymlinks.push(sourceRootLink.path);
        compatibilitySymlinks.push(sourceRootLink);
      }
      const targetRootLink = await consumeWorktreeRootWithSymlink({
        action: 'join',
        workspace: params.joinWorkspace,
        workspaceId: request.joinWorkspaceId,
        worktreeId: request.joinWorktreeId,
        repoMappings: targetRepoMappings,
        destinationRoot,
        setAside,
        onRootConsumed: (restore) => {
          targetRootRestore = restore;
        },
      });
      if (targetRootLink) {
        createdSymlinks.push(targetRootLink.path);
        targetCompatibilitySymlinks.push(targetRootLink);
      }

      pipelineSnapshots = await migratePipelineExecutions({
        sourceWorkspaceId: request.sourceWorkspaceId,
        sourceWorktreeId: request.sourceWorktreeId,
        destinationWorkspaceId: destination.workspace.id,
        destinationWorktreeId,
        rewrites: filePathRewrites,
      });
      targetPipelineSnapshots = await migratePipelineExecutions({
        sourceWorkspaceId: request.joinWorkspaceId,
        sourceWorktreeId: request.joinWorktreeId,
        destinationWorkspaceId: destination.workspace.id,
        destinationWorktreeId,
        rewrites: targetFilePathRewrites,
      });
    });

    const joinedWorktreeMigration: AdhocJoinedWorktreeMigration = {
      workspaceId: request.joinWorkspaceId,
      worktreeId: request.joinWorktreeId,
      sourceKeys: captureWorktreeKeys(
        request.joinWorkspaceId,
        params.joinWorktree,
      ),
      repoMappings: targetRepoMappings,
      selectedRepoIdRewrites: targetRepoIdRewrites,
      sourceRootRepoIdRewrite: targetRootRepoIdRewrite,
      filePathRewrites: targetFilePathRewrites,
      compatibilitySymlinks: targetCompatibilitySymlinks,
    };

    ledgerMovesRecorded = true;
    for (const move of ledgerMoves) {
      if (!(await recordLedgerIntentOfWorktreeMove(move))) {
        throw new Error(LEDGER_JOIN_NOT_SAVED_MESSAGE);
      }
    }
    const targetKeptDestinationRepoIds = new Set(
      targetPairs
        .filter(({ candidate }) => {
          const overlap = params.overlaps.find(
            (entry) => entry.target === candidate,
          );
          return !overlap || overlap.winner === 'target';
        })
        .map(({ repo }) => repo.id),
    );
    const targetTracked = filterTrackedRepoBaseBranches(
      mapTrackedRepoBaseBranches(params.joinWorktree, targetRepoIdRewrites),
      targetKeptDestinationRepoIds,
    );
    const destinationRecord = await commitW5BoundaryStep(
      commit,
      w5CompositionLocks({ lists: [destination.workspace.id] }),
      () =>
        recordJoinedWorktree({
          source: 'existing_worktree_join',
          workspaceId: destination.workspace.id,
          worktreeId: destinationWorktreeId,
          displayName: destinationName,
          sourceWorktree: params.sourceWorktree,
          consumedWorktrees: [params.joinWorktree],
          repoIdRewrites: selectedRepoIdRewrites,
          compatibilitySymlinks: [
            ...compatibilitySymlinks,
            ...targetCompatibilitySymlinks,
          ],
          joinedTrackedBranches: targetTracked,
          transition: {
            sourceWorkspaceId: request.sourceWorkspaceId,
            sourceWorktreeId: request.sourceWorktreeId,
            sourceKeys: captureWorktreeKeys(
              request.sourceWorkspaceId,
              params.sourceWorktree,
            ),
            sourceRepoIds: params.sourceCandidates
              .map((candidate) => candidate.sourceRepoId)
              .filter((repoId): repoId is string => repoId !== undefined),
            repoMappings: sourceRepoMappings,
            selectedRepoIdRewrites,
            sourceRootRepoIdRewrite,
            filePathRewrites,
            joinedWorktreeMigration,
            createdAt: new Date().toISOString(),
          },
        }),
    );
    const destinationWorktree = destinationRecord.worktree;
    destinationUndo = destinationRecord.undo;

    const combinedInto = {
      workspaceId: destination.workspace.id,
      worktreeId: destinationWorktreeId,
    };
    const consumedSource = {
      workspaceId: request.sourceWorkspaceId,
      worktreeId: request.sourceWorktreeId,
      filePathRewrites,
      selectedRepoIdRewrites,
      sourceRootRepoIdRewrite,
    };
    takeBackChats = (): Promise<boolean> =>
      takeBackDestinationChats(
        [consumedSource, joinedWorktreeMigration],
        combinedInto,
        copiesMade,
      );
    await moveConsumedWorktreeChats(
      consumedSource,
      combinedInto,
      SOURCE_CHATS_ACTIVE_MESSAGE,
    );
    copiesMade = true;
    await moveConsumedWorktreeChats(
      joinedWorktreeMigration,
      combinedInto,
      JOINED_CHATS_ACTIVE_MESSAGE,
    );

    await moveChatsBeforeRemoval(
      [
        { consumed: consumedSource, activeChats: SOURCE_CHATS_ACTIVE_MESSAGE },
        {
          consumed: joinedWorktreeMigration,
          activeChats: JOINED_CHATS_ACTIVE_MESSAGE,
        },
      ],
      combinedInto,
    );

    removedSourceRows = { rows: [params.sourceWorktree], order: [] };
    removedJoinRows = { rows: [params.joinWorktree], order: [] };
    sourceRowsRemoved = true;
    joinRowsRemoved = true;
    let removedTemporaryWorkspaceId: string | undefined;
    await commitW5BoundaryStep(
      commit,
      w5CompositionLocks({
        lists: [request.sourceWorkspaceId, request.joinWorkspaceId],
      }),
      async () => {
        assertNoTurnAsRowsGo([
          {
            consumed: consumedSource,
            activeChats: SOURCE_CHATS_ACTIVE_MESSAGE,
          },
          {
            consumed: joinedWorktreeMigration,
            activeChats: JOINED_CHATS_ACTIVE_MESSAGE,
          },
        ]);
        removedSourceRows = await removeCompositionWorktree({
          source: 'existing_worktree_join',
          workspaceId: request.sourceWorkspaceId,
          worktree: params.sourceWorktree,
        });
        removedTemporaryWorkspaceId = await getEmptyTemporaryWorkspaceId(
          request.sourceWorkspaceId,
        );
        removedJoinRows = await removeCompositionWorktree({
          source: 'existing_worktree_join',
          workspaceId: request.joinWorkspaceId,
          worktree: params.joinWorktree,
        });
      },
    ).catch((error: unknown) =>
      settleFailedRemoval(
        [
          {
            workspaceId: request.sourceWorkspaceId,
            worktree: params.sourceWorktree,
          },
          {
            workspaceId: request.joinWorkspaceId,
            worktree: params.joinWorktree,
          },
        ],
        error,
      ),
    );
    await moveMessagesSentSince(consumedSource, combinedInto);
    await moveMessagesSentSince(joinedWorktreeMigration, combinedInto);
    await setAside.finish();
    const joinedRemovedTemporaryWorkspaceId =
      await getEmptyTemporaryWorkspaceId(request.joinWorkspaceId).catch(
        () => undefined,
      );

    const refreshedDestination = (
      await listWorkspaceItems().catch((): SidebarItem[] => [])
    ).find(
      (item): item is MultiRepoSidebarItem =>
        item.type === 'multi-repo' && item.id === destination.workspace.id,
    );
    for (const move of ledgerMoves) notifyLedgerOfWorktreeMove(move);
    return {
      sourceWorkspaceId: request.sourceWorkspaceId,
      sourceWorktreeId: request.sourceWorktreeId,
      destinationWorkspaceId: destination.workspace.id,
      destinationWorktreeId,
      destinationWorkspace: refreshedDestination ?? destination.workspace,
      destinationWorktree,
      repoMappings: sourceRepoMappings,
      selectedRepoIdRewrites,
      sourceRootRepoIdRewrite,
      filePathRewrites,
      compatibilitySymlinks,
      createdTemporaryWorkspace: destination.createdTemporaryWorkspace,
      reusedWorkspace: destination.reusedWorkspace,
      removedSourceWorktree: true,
      removedTemporaryWorkspaceId,
      joinedWorktree: {
        ...joinedWorktreeMigration,
        removedTemporaryWorkspaceId: joinedRemovedTemporaryWorkspaceId,
      },
    };
  } catch (error) {
    if (error instanceof CombineUnfinishedError) throw error;
    const chatsTakenBack = await takeBackChats?.();
    if (ledgerMovesRecorded) {
      for (const move of ledgerMoves) discardLedgerIntentOfWorktreeMove(move);
    }
    const attempt = params.attempt;
    const bindingRefusal = attempt && error instanceof LocalSandboxStateError;
    const cleanupErrors: unknown[] = [];
    const recordCleanupError = (failure: unknown): void => {
      if (bindingRefusal) cleanupErrors.push(failure);
    };
    await restorePipelineSnapshots(pipelineSnapshots).catch(recordCleanupError);
    await restorePipelineSnapshots(targetPipelineSnapshots).catch(
      recordCleanupError,
    );
    let destinationKept = false;
    if (destinationUndo) {
      destinationKept =
        chatsTakenBack === true &&
        destinationUndo.before === undefined &&
        (await discardDestinationChats(destinationKeys)) === 'kept';
      await (
        destinationKept
          ? keepJoinedWorktree(destinationUndo)
          : undoJoinedWorktree(destinationUndo)
      ).catch(recordCleanupError);
    }
    const rollbackErrors: unknown[] = [];
    const rollbackDestination = async (): Promise<void> => {
      for (const linkPath of createdSymlinks) {
        await rm(linkPath, { force: true }).catch(recordCleanupError);
      }
      await restoreConsumedRoot(sourceRootRestore, rollbackErrors);
      await restoreConsumedRoot(targetRootRestore, rollbackErrors);
      await reverseMovedCheckouts(moved, rollbackErrors);
      await putBackCleanCheckouts(takenCleanCheckouts, rollbackErrors);
    };
    if (destinationUndo) {
      await rollbackDestination();
    } else {
      await runWithCapturedWorktreeKeys(destinationKeys, rollbackDestination);
    }
    if (sourceRowsRemoved) {
      await restoreCompositionWorktrees({
        source: 'existing_worktree_join',
        workspaceId: request.sourceWorkspaceId,
        ...removedSourceRows,
      }).catch((rollbackError) => {
        rollbackErrors.push(rollbackError);
      });
    }
    if (joinRowsRemoved) {
      await restoreCompositionWorktrees({
        source: 'existing_worktree_join',
        workspaceId: request.joinWorkspaceId,
        ...removedJoinRows,
      }).catch((rollbackError) => {
        rollbackErrors.push(rollbackError);
      });
    }
    if (rollbackErrors.length === 0) {
      await setAside.undone();
      if (destinationKept)
        recordCleanupError(new Error('The combined worktree stays listed'));
      await cleanupFailedDestination({
        createdTemporaryWorkspace:
          destination.createdTemporaryWorkspace && !destinationKept,
        destinationWorkspaceId: destination.workspace.id,
        destinationWorkspaceName: destination.workspace.name,
        destinationWorktreeId,
        destinationRoot,
        claim: destinationClaim,
        onCleanupError: recordCleanupError,
      });
      if (bindingRefusal && cleanupErrors.length === 0)
        throw attempt.confirmEffectsAbsent(error);
      throw error instanceof Error ? error : new Error(String(error));
    }
    throw buildRollbackFailureError(
      error,
      rollbackErrors,
      'Join worktree failed and rollback did not fully restore checkouts',
      destinationRoot,
    );
  } finally {
    setAside.close();
  }
}

export type ExistingWorktreeCombineRequest =
  AdhocExistingWorktreeCombineRequest &
    W5CompositionOptions & { assertCanRemove?: () => void };
export function combineWorktreeWithExistingWorktree(
  request: ExistingWorktreeCombineRequest & { idempotencyKey: string },
): Promise<W5ExistingCombineOutcome>;
export function combineWorktreeWithExistingWorktree(
  request: ExistingWorktreeCombineRequest & { idempotencyKey?: undefined },
): Promise<AdhocExistingWorktreeCombineResponse>;
export function combineWorktreeWithExistingWorktree(
  request: ExistingWorktreeCombineRequest,
): Promise<AdhocExistingWorktreeCombineResponse | W5ExistingCombineOutcome>;
export function combineWorktreeWithExistingWorktree(
  request: ExistingWorktreeCombineRequest,
): Promise<AdhocExistingWorktreeCombineResponse | W5ExistingCombineOutcome> {
  const { expectedRevisions, idempotencyKey } = request;
  return runW5BoundaryOperation<
    AdhocExistingWorktreeCombineResponse | W5ExistingCombineOutcome
  >(
    {
      operation: 'core.workspace.composition.combine',
      caller: 'desktop-host:composition-combine',
      idempotencyKey,
      parameters: {
        variant: 'existing-worktree',
        sourceWorkspaceId: request.sourceWorkspaceId,
        sourceWorktreeId: request.sourceWorktreeId,
        joinWorkspaceId: request.joinWorkspaceId,
        joinWorktreeId: request.joinWorktreeId,
        mode: request.mode,
      },
      isPreEffectRefusal: (error) => error instanceof W5RevisionConflictError,
    },
    (outcome) =>
      decodeW5CompositionOutcome(w5ExistingCombineOutcomeParser, outcome),
    async (commit, attempt) => {
      commit.expectedRevisions = expectedRevisions;
      await checkW5CompositionRevisions(commit);
      return admitW5Composition(attempt, () =>
        whileCombining(() =>
          combineWorktreeWithExistingWorktreeAdmitted(request, commit, attempt),
        ),
      );
    },
  );
}
