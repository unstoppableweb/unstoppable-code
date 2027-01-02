import type { W5CommitOptions } from './w5-commit-scope';
import {
  lstat,
  mkdir,
  readlink,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, relative, resolve } from 'node:path';
import {
  WORKSPACE_ROOT_REPO_ID,
  type AdhocMultiRepoCombineResponse,
  type AdhocMultiRepoRepoMapping,
  type MultiRepoSidebarItem,
  type SidebarItem,
  type WorkspaceRepoData,
  type WorktreeCompatibilitySymlink,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { getActiveChatIds } from '@canopy/core-runtime/node/agent/session';
import {
  discardLedgerMoveIntent,
  LEDGER_INTENT_REFUSING_WAIT_MS,
  notifyLedgerContainerMoved,
  recordLedgerMoveIntent,
} from '../ledger/lifecycle';
import { worktreeLedgerIncarnation } from '@canopy/core-runtime/node/ledger/lifecycle-containers';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import { relocateExecutionCheckout } from '../pipelines/execution-checkout-location';
import { notifyDurablePausedPipelinesChanged } from '../pipelines/paused-pipeline-cache-signal';
import {
  listExecutionSummaries,
  loadExecutionState,
  saveExecutionState,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import type {
  ExecutionState,
  ExecutionSummary,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import { collectReservedWorktreeNames } from '@canopy/desktop-shared/node/lib/worktree-name-reservations';
import { classifyError } from '@canopy/protocol/app-errors';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import {
  getRemoteUrl,
  getWorktreeTopLevel,
  isMissingPath,
  moveWorktree,
} from './git';
import {
  CombineRefusedError,
  DESTINATION_KEPT,
  NOTHING_CHANGED,
  type CombineAction,
} from './combine-refusal';
import {
  putBackSetAside,
  type CombineSetAside,
  type MovedCheckout,
  type OwnedFolder,
  type SetAsideFolder,
} from './combine-set-aside';
import {
  assertNothingToLose,
  isPlainRoot,
  readFolderNames,
  removeConsumedFolder,
} from './consumed-folder-guard';
import { logMainProcessWarn } from './main-process-logging';
import { ensureAgentsMdSymlink } from './instruction-files';
import { scaffoldWorkspaceInstructions } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import { normalizeRemoteUrl, remoteUrlsMatch } from './repo-url-matcher';
import {
  getWorktreeDir,
  getWorkspaceWorktreeDir,
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreesRootDir,
} from './paths';
import { pathExists } from './fs-utils';
import { listTrackedShellScriptsForWorktree } from './script-runner';
import { cleanupCompositionDestination } from './workspace-composition-records';
export {
  buildDestinationWorktree,
  mapTrackedRepoBaseBranches,
} from './workspace-composition-records';
import { slugify, uniqueId } from '@canopy/core-runtime/node/identifiers';
import { isErrnoException } from './type-guards';
import {
  readWorkspaceConfig,
  readWorkspaceWorktrees,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';
import {
  createTemporaryMultiRepoWorkspace,
  listWorkspaceItems,
} from './workspace-service';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { isAllowedWorktreeName } from '@canopy/core-runtime/node/w5/worktree-identity';

export type RepoIdentity =
  | { kind: 'remote'; remoteUrl: string; repoPath: string }
  | { kind: 'path'; repoPath: string };

export interface RepoCandidate {
  source: 'source' | 'join';
  sourceRepoId?: string;
  preferredRepoId: string;
  name: string;
  repoPath: string;
  manifestUrl?: string;
  oldWorktreePath?: string;
  identity: RepoIdentity;
}

export interface ResolvedDestination {
  workspace: MultiRepoSidebarItem;
  createdTemporaryWorkspace: boolean;
  reusedWorkspace: boolean;
}

export interface TemporaryWorkspaceReuseHints {
  repoIdentityKeys?: string[];
  sourceWorkspaceIds?: string[];
  commit?: W5CommitOptions;
}

const WORKTREE_FIELD_EXHAUSTIVENESS: Record<keyof WorktreeData, true> = {
  replica: true,
  creation: true,
  createdBy: true,
  uuid: true,
  displayName: true,
  storageKey: true,
  branchName: true,
  createdAt: true,
  restoredFromFilesOnlyArchiveId: true,
  pinned: true,
  lastTouchedAt: true,
  pendingArchiveBranchDeletion: true,
  pendingArchiveBranchDeletions: true,
  discovery: true,
  branchPromptSent: true,
  status: true,
  label: true,
  labelSource: true,
  labelProvisional: true,
  hidden: true,
  pausedHookKeys: true,
  seenPipelineExecutionIds: true,
  healthIssue: true,
  lastKnownPrStatus: true,
  trackedBaseBranch: true,
  trackedRepoBaseBranches: true,
  branchGroupingOverride: true,
  branchGroupingParentWorktreeId: true,
  setupPhase: true,
  splitRecoveryRequired: true,
  compatibilitySymlinks: true,
  adhocTransitionSource: true,
  chatBadges: true,
  includedRepoIds: true,
};
void WORKTREE_FIELD_EXHAUSTIVENESS;

function normalizePathIdentity(repoPath: string): string {
  return resolve(repoPath);
}

export async function resolveRepoIdentity(
  repoPath: string,
  remoteUrlHint?: string,
): Promise<RepoIdentity> {
  const remoteUrl = remoteUrlHint?.trim() || (await getRemoteUrl(repoPath));
  if (remoteUrl) {
    return {
      kind: 'remote',
      remoteUrl,
      repoPath: normalizePathIdentity(repoPath),
    };
  }
  return { kind: 'path', repoPath: normalizePathIdentity(repoPath) };
}

export function repoIdentityKey(identity: RepoIdentity): string {
  if (identity.kind === 'remote') {
    const normalizedRemote = normalizeRemoteUrl(identity.remoteUrl);
    if (normalizedRemote) {
      return `remote:${normalizedRemote}`;
    }
  }
  return `path:${identity.repoPath}`;
}

export function identitiesMatch(
  left: RepoIdentity,
  right: RepoIdentity,
): boolean {
  if (left.kind === 'remote' && right.kind === 'remote') {
    return remoteUrlsMatch(left.remoteUrl, right.remoteUrl);
  }
  return left.repoPath === right.repoPath;
}

export function identitySetsMatch(
  left: RepoIdentity[],
  right: RepoIdentity[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const leftKeys = left.map(repoIdentityKey).sort();
  const rightKeys = right.map(repoIdentityKey).sort();
  return leftKeys.every((key, index) => key === rightKeys[index]);
}

export async function resolveWorkspaceRepoIdentities(
  workspace: MultiRepoSidebarItem,
): Promise<RepoIdentity[]> {
  return settleAll(
    workspace.repos
      .filter((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID)
      .map((repo) => resolveRepoIdentity(repo.repoPath, repo.manifestUrl)),
  );
}

export async function resolveSidebarItemRepoIdentities(
  workspace: SidebarItem,
): Promise<RepoIdentity[]> {
  if (workspace.type === 'single-repo') {
    return [await resolveRepoIdentity(workspace.repoPath)];
  }
  if (workspace.type === 'cowork') {
    throw new Error('Cannot combine a cowork project as a git repo source.');
  }
  return resolveWorkspaceRepoIdentities(workspace);
}

export function findWorkspace(
  items: SidebarItem[],
  workspaceId: string,
): SidebarItem | null {
  return items.find((item) => item.id === workspaceId) ?? null;
}

export async function resolveSourceCandidates(
  workspace: SidebarItem,
  sourceWorktreeId: string,
  joinCandidates: RepoCandidate[],
): Promise<RepoCandidate[]> {
  if (workspace.type === 'single-repo') {
    const conflictingIds = new Set(
      joinCandidates.map((candidate) => candidate.preferredRepoId),
    );
    const preferredRepoId = /^[A-Za-z0-9_-]+$/.test(workspace.id)
      ? workspace.id
      : uniqueId(slugify(workspace.name) || 'repo', conflictingIds);
    return [
      {
        source: 'source',
        sourceRepoId: preferredRepoId,
        preferredRepoId,
        name: workspace.name,
        repoPath: workspace.repoPath,
        oldWorktreePath: getWorktreeDir(workspace.id, sourceWorktreeId),
        identity: await resolveRepoIdentity(workspace.repoPath),
      },
    ];
  }

  if (workspace.type === 'cowork') {
    throw new Error('Cannot combine a cowork project as a git repo source.');
  }

  return settleAll(
    workspace.repos
      .filter((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID)
      .map(async (repo) => ({
        source: 'source' as const,
        sourceRepoId: repo.id,
        preferredRepoId: repo.id,
        name: repo.name,
        repoPath: repo.repoPath,
        manifestUrl: repo.manifestUrl,
        oldWorktreePath: getWorkspaceWorktreeRepoDir(
          workspace.id,
          sourceWorktreeId,
          repo.id,
        ),
        identity: await resolveRepoIdentity(repo.repoPath, repo.manifestUrl),
      })),
  );
}

export async function resolveJoinCandidates(
  workspace: SidebarItem,
): Promise<RepoCandidate[]> {
  if (workspace.type === 'single-repo') {
    return [
      {
        source: 'join',
        preferredRepoId: workspace.id,
        name: workspace.name,
        repoPath: workspace.repoPath,
        identity: await resolveRepoIdentity(workspace.repoPath),
      },
    ];
  }

  if (workspace.type === 'cowork') {
    throw new Error('Cannot combine a cowork project as a git repo source.');
  }

  return settleAll(
    workspace.repos
      .filter((repo) => repo.id !== WORKSPACE_ROOT_REPO_ID)
      .map(async (repo) => ({
        source: 'join' as const,
        preferredRepoId: repo.id,
        name: repo.name,
        repoPath: repo.repoPath,
        manifestUrl: repo.manifestUrl,
        identity: await resolveRepoIdentity(repo.repoPath, repo.manifestUrl),
      })),
  );
}

export async function resolveJoinCandidatesForWorkspaces(
  workspaces: SidebarItem[],
): Promise<RepoCandidate[]> {
  const candidateGroups = await settleAll(
    workspaces.map((workspace) => resolveJoinCandidates(workspace)),
  );
  return candidateGroups.flat();
}

export function dedupeCandidates(candidates: RepoCandidate[]): RepoCandidate[] {
  const result: RepoCandidate[] = [];
  for (const candidate of candidates) {
    if (
      result.some((existing) =>
        identitiesMatch(existing.identity, candidate.identity),
      )
    ) {
      continue;
    }
    result.push(candidate);
  }
  return result;
}

export function compareSidebarItems(
  left: SidebarItem,
  right: SidebarItem,
): number {
  if (left.order !== right.order) {
    return left.order - right.order;
  }
  return left.id.localeCompare(right.id);
}

export function normalizeWorkspaceIdSet(workspaceIds: string[]): string[] {
  return Array.from(new Set(workspaceIds)).sort();
}

export function normalizeRepoIdentityKeySet(
  repoIdentityKeys: string[],
): string[] {
  return Array.from(new Set(repoIdentityKeys)).sort();
}

export function workspaceIdSetsMatch(
  left: string[] | undefined,
  right: string[] | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  const leftIds = normalizeWorkspaceIdSet(left);
  const rightIds = normalizeWorkspaceIdSet(right);
  return (
    leftIds.length === rightIds.length &&
    leftIds.every((id, index) => id === rightIds[index])
  );
}

export function repoIdentityKeySetsMatch(
  left: string[] | undefined,
  right: string[] | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  const leftKeys = normalizeRepoIdentityKeySet(left);
  const rightKeys = normalizeRepoIdentityKeySet(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key, index) => key === rightKeys[index])
  );
}

export function filterNewJoinCandidates(
  sourceCandidates: RepoCandidate[],
  joinCandidates: RepoCandidate[],
): RepoCandidate[] {
  return joinCandidates.filter(
    (joinCandidate) =>
      !sourceCandidates.some((sourceCandidate) =>
        identitiesMatch(sourceCandidate.identity, joinCandidate.identity),
      ),
  );
}

export async function resolveDestinationWorkspace(
  items: SidebarItem[],
  candidates: RepoCandidate[],
  options: {
    repoPathsMustMatch?: boolean;
    reuseOwner?: SidebarItem['owner'];
    beforeEffects?: () => void;
    commit?: W5CommitOptions;
  } = {},
): Promise<ResolvedDestination> {
  const finalIdentities = candidates.map((candidate) => candidate.identity);
  const finalIdentityKeys = normalizeRepoIdentityKeySet(
    finalIdentities.map(repoIdentityKey),
  );
  const multiRepoItems = items.filter(
    (item): item is MultiRepoSidebarItem =>
      item.type === 'multi-repo' &&
      item.owner?.organizationId === options.reuseOwner?.organizationId,
  );

  for (const temporary of [false, true]) {
    for (const item of multiRepoItems) {
      if ((item.temporary === true) !== temporary) {
        continue;
      }
      if (
        temporary &&
        repoIdentityKeySetsMatch(
          item.temporaryRepoIdentityKeys,
          finalIdentityKeys,
        ) &&
        (!options.repoPathsMustMatch ||
          (await workspaceRepoPathsMatchCandidates(item, candidates)))
      ) {
        return {
          workspace: item,
          createdTemporaryWorkspace: false,
          reusedWorkspace: true,
        };
      }
      const identities = await resolveWorkspaceRepoIdentities(item);
      if (
        identitySetsMatch(finalIdentities, identities) &&
        (!options.repoPathsMustMatch ||
          (await workspaceRepoPathsMatchCandidates(item, candidates)))
      ) {
        return {
          workspace: item,
          createdTemporaryWorkspace: false,
          reusedWorkspace: true,
        };
      }
    }
  }

  const existingIds = new Set<string>();
  const repos: WorkspaceRepoData[] = candidates.map((candidate) => {
    const repoId = uniqueId(
      candidate.preferredRepoId || slugify(candidate.name) || 'repo',
      existingIds,
    );
    existingIds.add(repoId);
    return {
      id: repoId,
      name: candidate.name,
      repoPath: candidate.repoPath,
      manifestUrl: candidate.manifestUrl,
    };
  });
  options.beforeEffects?.();
  return {
    workspace: await createTemporaryMultiRepoWorkspace(repos, {
      repoIdentityKeys: finalIdentityKeys,
      commit: options.commit,
    }),
    createdTemporaryWorkspace: true,
    reusedWorkspace: false,
  };
}

async function workspaceRepoPathsMatchCandidates(
  workspace: MultiRepoSidebarItem,
  candidates: RepoCandidate[],
): Promise<boolean> {
  for (const candidate of candidates) {
    let matched = false;
    for (const repo of workspace.repos) {
      if (repo.repoPath !== candidate.repoPath) {
        continue;
      }
      const identity = await resolveRepoIdentity(
        repo.repoPath,
        repo.manifestUrl,
      );
      if (identitiesMatch(identity, candidate.identity)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return false;
    }
  }
  return true;
}

export async function resolveWorkspaceForTemporaryRepoSelection(
  items: SidebarItem[],
  candidates: RepoCandidate[],
  reuseHints: TemporaryWorkspaceReuseHints = {},
): Promise<{
  workspace: SidebarItem;
  createdTemporaryWorkspace: boolean;
  reusedWorkspace: boolean;
}> {
  const finalIdentities = candidates.map((candidate) => candidate.identity);
  const finalIdentityKeys =
    reuseHints.repoIdentityKeys ??
    normalizeRepoIdentityKeySet(finalIdentities.map(repoIdentityKey));

  if (candidates.length === 1) {
    for (const item of items) {
      if (item.type !== 'single-repo') {
        continue;
      }
      const identities = await resolveSidebarItemRepoIdentities(item);
      if (identitySetsMatch(finalIdentities, identities)) {
        return {
          workspace: item,
          createdTemporaryWorkspace: false,
          reusedWorkspace: true,
        };
      }
    }
  }

  const multiRepoItems = items.filter(
    (item): item is MultiRepoSidebarItem => item.type === 'multi-repo',
  );
  for (const temporary of [false, true]) {
    for (const item of multiRepoItems) {
      if ((item.temporary === true) !== temporary) {
        continue;
      }
      if (
        temporary &&
        repoIdentityKeySetsMatch(
          item.temporaryRepoIdentityKeys,
          finalIdentityKeys,
        )
      ) {
        return {
          workspace: item,
          createdTemporaryWorkspace: false,
          reusedWorkspace: true,
        };
      }
      if (
        temporary &&
        workspaceIdSetsMatch(
          item.temporarySourceWorkspaceIds,
          reuseHints.sourceWorkspaceIds,
        )
      ) {
        return {
          workspace: item,
          createdTemporaryWorkspace: false,
          reusedWorkspace: true,
        };
      }
      const identities = await resolveWorkspaceRepoIdentities(item);
      if (identitySetsMatch(finalIdentities, identities)) {
        return {
          workspace: item,
          createdTemporaryWorkspace: false,
          reusedWorkspace: true,
        };
      }
    }
  }

  const existingIds = new Set<string>();
  const repos: WorkspaceRepoData[] = candidates.map((candidate) => {
    const repoId = uniqueId(
      candidate.preferredRepoId || slugify(candidate.name) || 'repo',
      existingIds,
    );
    existingIds.add(repoId);
    return {
      id: repoId,
      name: candidate.name,
      repoPath: candidate.repoPath,
      manifestUrl: candidate.manifestUrl,
    };
  });
  return {
    workspace: reuseHints.sourceWorkspaceIds
      ? await createTemporaryMultiRepoWorkspace(repos, {
          repoIdentityKeys: finalIdentityKeys,
          sourceWorkspaceIds: reuseHints.sourceWorkspaceIds,
          commit: reuseHints.commit,
        })
      : await createTemporaryMultiRepoWorkspace(repos, {
          repoIdentityKeys: finalIdentityKeys,
          commit: reuseHints.commit,
        }),
    createdTemporaryWorkspace: true,
    reusedWorkspace: false,
  };
}

export async function mapCandidatesToDestinationRepos(
  candidates: RepoCandidate[],
  destinationWorkspace: MultiRepoSidebarItem,
): Promise<Array<{ candidate: RepoCandidate; repo: WorkspaceRepoData }>> {
  const identities = await settleAll(
    destinationWorkspace.repos.map(async (repo) => ({
      repo,
      identity: await resolveRepoIdentity(repo.repoPath, repo.manifestUrl),
    })),
  );
  return candidates.map((candidate) => {
    const match = identities.find((entry) =>
      identitiesMatch(entry.identity, candidate.identity),
    );
    if (!match) {
      throw new Error(
        `Destination project is missing repo "${candidate.name}"`,
      );
    }
    return { candidate, repo: match.repo };
  });
}

export async function allocateAdhocDestinationWorktreeName(
  destinationWorkspaceId: string,
  preferredName: string,
  additionalReservedNames: ReadonlySet<string> = new Set<string>(),
): Promise<string> {
  const reservedNames = new Set(additionalReservedNames);
  const worktrees = await readWorkspaceWorktrees(destinationWorkspaceId);
  const checkoutRoot = getWorkspaceWorktreesRootDir(destinationWorkspaceId);
  const durableReservations = await collectReservedWorktreeNames(
    destinationWorkspaceId,
    checkoutRoot,
    worktrees,
  );
  durableReservations.forEach((name) => reservedNames.add(name));
  if (!isAllowedWorktreeName(preferredName)) reservedNames.add(preferredName);
  const candidate = uniqueId(preferredName, reservedNames);
  if (!isAllowedWorktreeName(candidate)) {
    throw new Error('Unable to allocate an allowed worktree name.');
  }
  return candidate;
}

export async function replacePathWithCompatibilitySymlink(
  oldPath: string,
  newTargetPath: string,
  params: {
    sourceWorkspaceId: string;
    sourceWorktreeId: string;
    repoId?: string;
  },
  platform: NodeJS.Platform = process.platform,
): Promise<WorktreeCompatibilitySymlink> {
  if (!(await pathExists(newTargetPath))) {
    throw new Error(
      `Cannot create compatibility symlink: ${newTargetPath} is missing`,
    );
  }

  const existing = await lstat(oldPath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    const currentTarget = await readlink(oldPath);
    const resolvedTarget = resolve(dirname(oldPath), currentTarget);
    if (resolvedTarget === resolve(newTargetPath)) {
      return buildCompatibilitySymlink(oldPath, newTargetPath, params);
    }
    throw new Error(`Cannot replace existing symlink at ${oldPath}`);
  }
  if (existing) {
    throw new Error(`Cannot replace existing path at ${oldPath}`);
  }

  await mkdir(dirname(oldPath), { recursive: true });
  const target = relative(dirname(oldPath), newTargetPath) || '.';
  if (platform === 'win32') {
    await symlink(resolve(newTargetPath), oldPath, 'junction');
  } else {
    await symlink(target, oldPath);
  }
  return buildCompatibilitySymlink(oldPath, newTargetPath, params);
}

function buildCompatibilitySymlink(
  oldPath: string,
  newTargetPath: string,
  params: {
    sourceWorkspaceId: string;
    sourceWorktreeId: string;
    repoId?: string;
  },
): WorktreeCompatibilitySymlink {
  return {
    path: resolve(oldPath),
    targetPath: resolve(newTargetPath),
    reason: 'adhoc-multi-repo-transition',
    sourceWorkspaceId: params.sourceWorkspaceId,
    sourceWorktreeId: params.sourceWorktreeId,
    repoId: params.repoId,
    createdAt: new Date().toISOString(),
  };
}

export async function assertNoActiveWorktreeWork(
  workspaceId: string,
  worktreeId: string,
  messages: {
    activeChats: string;
    runningScripts: string;
    runningPipelines: string;
    blockedPipelineStatuses?: ReadonlySet<ExecutionSummary['status']>;
  },
): Promise<void> {
  if (getActiveChatIds(workspaceId, worktreeId).length > 0) {
    throw new Error(messages.activeChats);
  }
  if (
    listTrackedShellScriptsForWorktree({ projectId: workspaceId, worktreeId })
      .length > 0
  ) {
    throw new Error(messages.runningScripts);
  }
  const summaries = await listExecutionSummaries(
    createElectronExecutionRuntime().executionsDir,
  );
  const blockedPipelineStatuses =
    messages.blockedPipelineStatuses ??
    new Set<ExecutionSummary['status']>(['running']);
  if (
    summaries.some(
      (summary) =>
        summary.project_id === workspaceId &&
        summary.worktree_id === worktreeId &&
        blockedPipelineStatuses.has(summary.status),
    )
  ) {
    throw new Error(messages.runningPipelines);
  }
}

async function canonicalPathForComparison(filePath: string): Promise<string> {
  return resolve(await realpath(filePath).catch(() => filePath));
}

export interface CheckoutAssertionMessages {
  missing: string;
  notWorktreeRoot: string;
}

const DEFAULT_CHECKOUT_ASSERTION_MESSAGES: CheckoutAssertionMessages = {
  missing: 'Cannot add repo: source checkout is missing at',
  notWorktreeRoot:
    'Cannot add repo: source checkout is not a Git worktree root at',
};

export async function assertSourceCheckoutsExist(
  candidates: RepoCandidate[],
  messages: CheckoutAssertionMessages = DEFAULT_CHECKOUT_ASSERTION_MESSAGES,
): Promise<void> {
  for (const candidate of candidates) {
    if (!candidate.oldWorktreePath) {
      continue;
    }
    if (!(await pathExists(candidate.oldWorktreePath))) {
      throw new Error(`${messages.missing} ${candidate.oldWorktreePath}.`);
    }
    const root = await getWorktreeTopLevel(candidate.oldWorktreePath).catch(
      () => null,
    );
    if (!root) {
      throw new Error(`${messages.missing} ${candidate.oldWorktreePath}.`);
    }
    const [checkoutPath, rootPath] = await settleAll([
      canonicalPathForComparison(candidate.oldWorktreePath),
      canonicalPathForComparison(root),
    ]);
    if (checkoutPath !== rootPath) {
      throw new Error(
        `${messages.notWorktreeRoot} ${candidate.oldWorktreePath}.`,
      );
    }
  }
}

export async function migratePipelineExecutions(params: {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  destinationWorkspaceId: string;
  destinationWorktreeId: string;
  rewrites: Array<{ fromRoot: string; toRoot: string }>;
}): Promise<Map<string, ExecutionState>> {
  const executionsDir = createElectronExecutionRuntime().executionsDir;
  const summaries = await listExecutionSummaries(executionsDir);
  const snapshots = new Map<string, ExecutionState>();
  try {
    for (const summary of summaries) {
      if (
        summary.project_id !== params.sourceWorkspaceId ||
        summary.worktree_id !== params.sourceWorktreeId
      ) {
        continue;
      }
      const state = await loadExecutionState(summary.id, executionsDir);
      if (!state) {
        continue;
      }
      snapshots.set(summary.id, structuredClone(state));
      await saveExecutionState(
        {
          ...relocateExecutionCheckout(state, params),
          project_id: params.destinationWorkspaceId,
          worktree_id: params.destinationWorktreeId,
        },
        executionsDir,
      );
    }
  } finally {
    if (snapshots.size > 0) {
      notifyDurablePausedPipelinesChanged(Array.from(snapshots.keys()));
    }
  }
  return snapshots;
}

export async function restorePipelineSnapshots(
  snapshots: Map<string, ExecutionState>,
): Promise<void> {
  const executionsDir = createElectronExecutionRuntime().executionsDir;
  try {
    await settleAll(
      Array.from(snapshots.values()).map((state) =>
        saveExecutionState(state, executionsDir),
      ),
    );
  } finally {
    if (snapshots.size > 0) {
      notifyDurablePausedPipelinesChanged(Array.from(snapshots.keys()));
    }
  }
}

export interface PersistedWorktreeRow {
  workspaceId: string;
  worktree: { uuid: string; storageKey?: string; createdAt: string };
}

export function worktreeLedgerReference(
  worktree: Pick<WorktreeData, 'uuid' | 'storageKey' | 'createdAt'>,
): PersistedWorktreeRow['worktree'] {
  return {
    uuid: worktree.uuid,
    ...(worktree.storageKey === undefined
      ? {}
      : { storageKey: worktree.storageKey }),
    createdAt: worktree.createdAt,
  };
}

export interface LedgerWorktreeMove {
  from: PersistedWorktreeRow;
  to: PersistedWorktreeRow;
}

export const LEDGER_COMBINE_NOT_SAVED_MESSAGE =
  "Couldn't combine the projects. Try again.";

export const LEDGER_JOIN_NOT_SAVED_MESSAGE =
  "Couldn't join the worktree. Try again.";

export async function recordLedgerIntentOfWorktreeMove(
  move: LedgerWorktreeMove,
): Promise<boolean> {
  try {
    const recording = await recordLedgerMoveIntent(
      worktreeLedgerIncarnation(move.from.workspaceId, move.from.worktree),
      worktreeLedgerIncarnation(move.to.workspaceId, move.to.worktree),
      { waitMs: LEDGER_INTENT_REFUSING_WAIT_MS },
    );
    return recording !== 'not_durable';
  } catch {
    return false;
  }
}

export function discardLedgerIntentOfWorktreeMove(
  move: LedgerWorktreeMove,
): void {
  try {
    discardLedgerMoveIntent(
      worktreeLedgerIncarnation(move.from.workspaceId, move.from.worktree),
      worktreeLedgerIncarnation(move.to.workspaceId, move.to.worktree),
    );
  } catch {}
}

export function notifyLedgerOfWorktreeMove(move: LedgerWorktreeMove): void {
  try {
    notifyLedgerContainerMoved(
      worktreeLedgerIncarnation(move.from.workspaceId, move.from.worktree),
      worktreeLedgerIncarnation(move.to.workspaceId, move.to.worktree),
    );
  } catch {}
}

export async function findExistingAdhocDestination(
  sourceWorkspaceId: string,
  sourceWorktreeId: string,
  readOptions?: { persistRemovalCleanup?: false },
): Promise<{ workspace: MultiRepoSidebarItem; worktree: WorktreeData } | null> {
  const items = readOptions
    ? await listWorkspaceItems(readOptions)
    : await listWorkspaceItems();
  for (const item of items) {
    if (item.type !== 'multi-repo') {
      continue;
    }
    const worktree = item.worktrees.find(
      (entry) =>
        entry.adhocTransitionSource?.sourceWorkspaceId === sourceWorkspaceId &&
        entry.adhocTransitionSource?.sourceWorktreeId === sourceWorktreeId,
    );
    if (worktree) {
      return { workspace: item, worktree };
    }
  }
  return null;
}

export function buildExistingDestinationMigrationPayload(existingDestination: {
  workspace: MultiRepoSidebarItem;
  worktree: WorktreeData;
}): Pick<
  AdhocMultiRepoCombineResponse,
  | 'repoMappings'
  | 'selectedRepoIdRewrites'
  | 'sourceRootRepoIdRewrite'
  | 'filePathRewrites'
> {
  const transition = existingDestination.worktree.adhocTransitionSource;
  if (
    transition?.repoMappings &&
    transition.selectedRepoIdRewrites &&
    transition.filePathRewrites
  ) {
    return {
      repoMappings: transition.repoMappings,
      selectedRepoIdRewrites: transition.selectedRepoIdRewrites,
      sourceRootRepoIdRewrite: transition.sourceRootRepoIdRewrite,
      filePathRewrites: transition.filePathRewrites,
    };
  }

  const reposById = new Map(
    existingDestination.workspace.repos.map((repo) => [repo.id, repo]),
  );
  const repoMappings: AdhocMultiRepoRepoMapping[] = [];
  for (const link of existingDestination.worktree.compatibilitySymlinks ?? []) {
    if (link.repoId) {
      const repo = reposById.get(link.repoId);
      if (!repo) {
        continue;
      }
      const sourceRepoId =
        transition?.sourceRepoIds.find((repoId) => repoId === repo.id) ??
        (transition?.sourceRepoIds.length === 1
          ? transition.sourceRepoIds[0]
          : repo.id);
      repoMappings.push({
        sourceRepoId,
        destinationRepoId: repo.id,
        repoName: repo.name,
        repoPath: repo.repoPath,
        oldWorktreePath: link.path,
        newWorktreePath: link.targetPath,
      });
      continue;
    }

    for (const sourceRepoId of transition?.sourceRepoIds ?? []) {
      const repo = reposById.get(sourceRepoId);
      if (!repo) {
        continue;
      }
      repoMappings.push({
        sourceRepoId,
        destinationRepoId: repo.id,
        repoName: repo.name,
        repoPath: repo.repoPath,
        oldWorktreePath: resolve(link.path, 'repos', sourceRepoId),
        newWorktreePath: getWorkspaceWorktreeRepoDir(
          existingDestination.workspace.id,
          existingDestination.worktree.uuid,
          repo.id,
        ),
      });
    }
  }

  const selectedRepoIdRewrites = buildRepoIdRewrites(repoMappings);
  const hasRepoScopedCompatibilityLink = (
    existingDestination.worktree.compatibilitySymlinks ?? []
  ).some((link) => link.repoId !== undefined);
  return {
    repoMappings,
    selectedRepoIdRewrites,
    sourceRootRepoIdRewrite:
      hasRepoScopedCompatibilityLink && repoMappings.length === 1
        ? repoMappings[0].destinationRepoId
        : undefined,
    filePathRewrites: buildFilePathRewrites(repoMappings),
  };
}

export async function getEmptyTemporaryWorkspaceId(
  workspaceId: string,
): Promise<string | undefined> {
  const config = await readWorkspaceConfig(workspaceId).catch(() => null);
  if (config?.temporary !== true) {
    return undefined;
  }
  const worktrees = await readWorkspaceWorktrees(workspaceId);
  if (worktrees.length > 0) {
    return undefined;
  }
  const { countArchivedContainers } = await import('./archived-containers');
  if ((await countArchivedContainers(workspaceId).catch(() => 0)) > 0) {
    return undefined;
  }
  return workspaceId;
}

export function buildRepoMapping(
  candidate: RepoCandidate,
  repo: WorkspaceRepoData,
  destinationWorkspaceId: string,
  destinationWorktreeId: string,
): AdhocMultiRepoRepoMapping {
  return {
    sourceRepoId: candidate.sourceRepoId,
    destinationRepoId: repo.id,
    repoName: repo.name,
    repoPath: repo.repoPath,
    oldWorktreePath: candidate.oldWorktreePath,
    newWorktreePath: getWorkspaceWorktreeRepoDir(
      destinationWorkspaceId,
      destinationWorktreeId,
      repo.id,
    ),
  };
}

export function buildRepoIdRewrites(
  repoMappings: AdhocMultiRepoRepoMapping[],
): Record<string, string> {
  const rewrites: Record<string, string> = {};
  for (const mapping of repoMappings) {
    if (mapping.sourceRepoId !== undefined) {
      rewrites[mapping.sourceRepoId] = mapping.destinationRepoId;
    }
  }
  return rewrites;
}

export function buildSourceRootRepoIdRewrite(
  sourceWorkspace: SidebarItem,
  repoMappings: AdhocMultiRepoRepoMapping[],
): string | undefined {
  if (sourceWorkspace.type !== 'single-repo') {
    return undefined;
  }
  return repoMappings.find((mapping) => mapping.oldWorktreePath !== undefined)
    ?.destinationRepoId;
}

export function buildFilePathRewrites(
  repoMappings: AdhocMultiRepoRepoMapping[],
  rootRewrite?: { fromRoot: string; toRoot: string },
): Array<{ fromRoot: string; toRoot: string }> {
  const rewrites = repoMappings.flatMap((mapping) => {
    if (mapping.oldWorktreePath === undefined) {
      return [];
    }
    return [
      {
        fromRoot: mapping.oldWorktreePath,
        toRoot: mapping.newWorktreePath,
      },
    ];
  });
  if (rootRewrite) {
    rewrites.push(rootRewrite);
  }
  return rewrites.sort(
    (left, right) => right.fromRoot.length - left.fromRoot.length,
  );
}

export async function buildUpdatedSourceWorkspaceResponse(params: {
  sourceWorkspaceId: string;
  sourceWorktreeId: string;
  sourceWorkspace: SidebarItem;
  fallbackWorktree: WorktreeData;
  finalCandidates: RepoCandidate[];
}): Promise<AdhocMultiRepoCombineResponse> {
  const refreshedItems = await listWorkspaceItems();
  const destinationWorkspace = findWorkspace(
    refreshedItems,
    params.sourceWorkspaceId,
  );
  if (destinationWorkspace?.type !== 'multi-repo') {
    throw new Error('Updated project could not be reloaded');
  }
  const destinationWorktree =
    destinationWorkspace.worktrees.find(
      (worktree) => worktree.uuid === params.sourceWorktreeId,
    ) ?? params.fallbackWorktree;
  const mapped = await mapCandidatesToDestinationRepos(
    params.finalCandidates,
    destinationWorkspace,
  );
  const repoMappings = mapped.map(({ candidate, repo }) =>
    buildRepoMapping(
      candidate,
      repo,
      params.sourceWorkspaceId,
      params.sourceWorktreeId,
    ),
  );
  return {
    sourceWorkspaceId: params.sourceWorkspaceId,
    sourceWorktreeId: params.sourceWorktreeId,
    destinationWorkspaceId: params.sourceWorkspaceId,
    destinationWorktreeId: params.sourceWorktreeId,
    destinationWorkspace,
    destinationWorktree,
    repoMappings,
    selectedRepoIdRewrites: buildRepoIdRewrites(repoMappings),
    sourceRootRepoIdRewrite: buildSourceRootRepoIdRewrite(
      params.sourceWorkspace,
      repoMappings,
    ),
    filePathRewrites: buildFilePathRewrites(repoMappings),
    compatibilitySymlinks: [],
    createdTemporaryWorkspace: false,
    reusedWorkspace: true,
    removedSourceWorktree: false,
  };
}

async function consumedRoot(
  action: CombineAction,
  workspace: MultiRepoSidebarItem,
  worktreeId: string,
): Promise<OwnedFolder> {
  const path = getWorkspaceWorktreeDir(workspace.id, worktreeId);
  const source = workspace.sourceRepoPath;
  return {
    action,
    path,
    ...(source && !(await isPlainRoot(source, path))
      ? { repoPath: source }
      : {}),
    isRoot: true,
    workspaceId: workspace.id,
    workspaceName: workspace.name,
  };
}

interface CombinedProject {
  name: string;
  candidates: readonly RepoCandidate[];
}

function sameRepositoryRefusal(
  action: CombineAction,
  projects: readonly CombinedProject[],
  pair: readonly [RepoCandidate, RepoCandidate],
): CombineRefusedError {
  const [first, second] = pair.map((candidate) => {
    const project = projects.find(({ candidates }) =>
      candidates.includes(candidate),
    );
    return `"${candidate.name}" in the project "${project?.name ?? ''}" (at "${candidate.oldWorktreePath ?? candidate.repoPath}")`;
  });
  return new CombineRefusedError(
    'same-repository',
    `Couldn't ${action} because ${first} and ${second} are checkouts of the same repository, and a combined worktree can have only one. ${NOTHING_CHANGED} Decide which one to keep. Move the other one's folder out of its worktree and remove it from its project, then try again.`,
    NOTHING_CHANGED,
  );
}

export async function assertWorktreeRootCanBeConsumed(params: {
  action: CombineAction;
  workspace: SidebarItem;
  worktreeId: string;
  candidates: RepoCandidate[];
  leaving: RepoCandidate[];
  projects: readonly CombinedProject[];
}): Promise<void> {
  const { action, workspace, candidates } = params;
  const staying = candidates.find(
    (candidate) => !params.leaving.includes(candidate),
  );
  if (staying) {
    const chosen = params.leaving.find((candidate) =>
      identitiesMatch(candidate.identity, staying.identity),
    );
    throw sameRepositoryRefusal(action, params.projects, [
      chosen ?? staying,
      staying,
    ]);
  }
  if (workspace.type !== 'multi-repo') return;
  await assertNothingToLose(
    {
      ...(await consumedRoot(action, workspace, params.worktreeId)),
      leaving: params.leaving.flatMap(({ oldWorktreePath }) =>
        oldWorktreePath ? [oldWorktreePath] : [],
      ),
    },
    NOTHING_CHANGED,
  );
}

export type { MovedCheckout } from './combine-set-aside';

export async function moveCheckoutToFreePath(
  action: CombineAction,
  move: MovedCheckout,
  moved: MovedCheckout[],
  setAside: CombineSetAside,
): Promise<void> {
  await mkdir(dirname(move.newPath), { recursive: true });
  if (!(await isMissingPath(move.newPath)))
    throw new CombineRefusedError(
      'destination-taken',
      `Couldn't ${action} because something is already at "${move.newPath}". ${DESTINATION_KEPT} Try again.`,
      DESTINATION_KEPT,
    );
  await setAside.recordMove(move);
  await moveWorktree(move.repoPath, move.oldPath, move.newPath);
  moved.push(move);
}

export async function consumeWorktreeRootWithSymlink(params: {
  action: CombineAction;
  workspace: SidebarItem;
  workspaceId: string;
  worktreeId: string;
  repoMappings: AdhocMultiRepoRepoMapping[];
  destinationRoot: string;
  setAside: CombineSetAside;
  onRootConsumed: (taken: SetAsideFolder) => void;
}): Promise<WorktreeCompatibilitySymlink | null> {
  if (params.workspace.type === 'single-repo') {
    const mapping = params.repoMappings.find(
      (entry) => entry.oldWorktreePath !== undefined,
    );
    if (!mapping?.oldWorktreePath) {
      return null;
    }
    return replacePathWithCompatibilitySymlink(
      mapping.oldWorktreePath,
      mapping.newWorktreePath,
      {
        sourceWorkspaceId: params.workspaceId,
        sourceWorktreeId: params.worktreeId,
        repoId: mapping.destinationRepoId,
      },
    );
  }

  if (params.workspace.type === 'cowork') {
    throw new Error(
      'Cannot consume a worktree root symlink for a cowork project.',
    );
  }

  const root = await consumedRoot(
    params.action,
    params.workspace,
    params.worktreeId,
  );
  const taken = await params.setAside.take(root);
  if (taken) params.onRootConsumed(taken);
  return replacePathWithCompatibilitySymlink(
    root.path,
    params.destinationRoot,
    {
      sourceWorkspaceId: params.workspaceId,
      sourceWorktreeId: params.worktreeId,
    },
  );
}

interface DestinationClaim {
  made: boolean;
}

export async function scaffoldDestinationRoot(
  destinationRoot: string,
  workspaceName: string,
  claim: DestinationClaim,
): Promise<void> {
  await mkdir(dirname(destinationRoot), { recursive: true });
  await mkdir(destinationRoot).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'EEXIST')
      throw new Error(
        `Couldn't combine because the folder "${basename(destinationRoot)}" already exists in the combined project. Nothing was moved or removed. Try again.`,
      );
    throw error;
  });
  claim.made = true;
  await mkdir(`${destinationRoot}/repos`);
  await scaffoldWorkspaceInstructions(
    {
      content: getDefaultWorkspaceClaudeMd(workspaceName),
      agentsMdAlias: true,
    },
    {
      writeClaudeMd: (content) =>
        writeFile(`${destinationRoot}/CLAUDE.md`, content, 'utf8'),
      ensureAgentsMdAlias: () => ensureAgentsMdSymlink(destinationRoot),
    },
  );
}

export async function restoreConsumedRoot(
  taken: SetAsideFolder | undefined,
  rollbackErrors: unknown[],
): Promise<void> {
  if (taken) await putBackSetAside(taken, rollbackErrors);
}

export async function reverseMovedCheckouts(
  moved: MovedCheckout[],
  rollbackErrors: unknown[],
): Promise<void> {
  for (const entry of [...moved].reverse()) {
    if (!(await pathExists(entry.newPath))) {
      continue;
    }
    if (await pathExists(entry.oldPath)) {
      rollbackErrors.push(
        new Error(
          `Cannot move ${entry.newPath} back because ${entry.oldPath} already exists`,
        ),
      );
      continue;
    }
    await mkdir(dirname(entry.oldPath), { recursive: true }).catch(
      (rollbackError) => rollbackErrors.push(rollbackError),
    );
    await moveWorktree(entry.repoPath, entry.newPath, entry.oldPath).catch(
      (rollbackError) => rollbackErrors.push(rollbackError),
    );
  }
}

export function logCleanupKept(error: unknown): void {
  logMainProcessWarn('[combine] A failed combine left something in place', {
    reason: error instanceof Error ? error.message : String(error),
  });
}

export async function cleanupFailedDestination(params: {
  createdTemporaryWorkspace: boolean;
  destinationWorkspaceId: string;
  destinationWorkspaceName: string;
  destinationWorktreeId: string;
  destinationRoot: string;
  claim: DestinationClaim;
  onCleanupError?: (error: unknown) => void;
}): Promise<void> {
  if (!params.createdTemporaryWorkspace && !params.claim.made) return;
  const report = (error: unknown): void => {
    logCleanupKept(error);
    params.onCleanupError?.(error);
  };
  const others = await readOtherRows(params, report);
  if (!others) return;
  const name = basename(params.destinationRoot);
  if (params.claim.made) {
    if (others.some((row) => worktreeNameOf(row) === name))
      report(new Error('Kept the combine folder: another worktree uses it'));
    else
      await removeConsumedFolder({
        action: 'combine',
        path: params.destinationRoot,
        isRoot: true,
        workspaceId: params.destinationWorkspaceId,
        workspaceName: params.destinationWorkspaceName,
      }).catch(report);
  }
  if (!params.createdTemporaryWorkspace) return;
  const folders = await readFolderNames(dirname(params.destinationRoot)).catch(
    (error: unknown) => {
      report(error);
      return undefined;
    },
  );
  if (!folders) return;
  if (folders.length > 0) {
    report(new Error('Kept the new project: it has a worktree folder'));
    return;
  }
  const latest = await readOtherRows(params, report);
  if (!latest) return;
  if (latest.length > 0) {
    report(new Error('Kept the new project: it lists another worktree'));
    return;
  }
  await cleanupCompositionDestination(
    {
      source: 'workspace_combine',
      workspaceId: params.destinationWorkspaceId,
    },
    report,
  );
}

async function readOtherRows(
  params: {
    createdTemporaryWorkspace: boolean;
    destinationWorkspaceId: string;
    destinationWorktreeId: string;
  },
  report: (error: unknown) => void,
): Promise<WorktreeData[] | undefined> {
  const list = await readWorkspaceWorktreesDetailed(
    params.destinationWorkspaceId,
    { persistRemovalCleanup: false },
  ).catch((error: unknown) => {
    report(error);
    return undefined;
  });
  if (!list) return undefined;
  if (
    list.authority === 'unreadable' ||
    list.authority === 'partial' ||
    (list.authority === 'absent' && params.createdTemporaryWorkspace)
  ) {
    report(
      list.unserved ??
        new Error(
          `Kept the combine destination: its worktree list is ${list.authority}`,
        ),
    );
    return undefined;
  }
  return list.worktrees.filter(
    (row) => row.uuid !== params.destinationWorktreeId,
  );
}

export function buildRollbackFailureError(
  originalError: unknown,
  rollbackErrors: unknown[],
  prefix: string,
  preservedDestinationRoot?: string,
): Error {
  const original =
    originalError instanceof Error
      ? originalError
      : new Error(String(originalError));
  const rollbackDetails = rollbackErrors
    .map((rollbackError) =>
      rollbackError instanceof Error
        ? rollbackError.message
        : String(rollbackError),
    )
    .join('; ');
  logMainProcessWarn('[combine] A rollback could not put everything back', {
    reason: rollbackDetails,
  });
  const preservedSuffix = preservedDestinationRoot
    ? ` Destination was left in place at ${preservedDestinationRoot} to preserve checkouts.`
    : '';
  const message = `${prefix}: ${original.message}. Rollback errors: ${rollbackDetails}${preservedSuffix}`;
  return original instanceof CombineRefusedError &&
    original.reason === 'removal-stopped'
    ? classifyError(
        new CombineRefusedError(original.reason, message),
        'app.unexpected',
      )
    : new Error(message);
}
