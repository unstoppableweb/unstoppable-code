import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { readDesktopLocalSandboxEnabled } from '@canopy/core-platform/local-sandbox/labs-choice';
import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/state-files';
import {
  captureNewWorktreeKeys,
  runWithCapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  MultiRepoWorktreeCreateHostPorts,
  SingleRepoWorktreeCreatePorts,
  WorktreeCreateLifecyclePort,
  WorktreeCreateReservationPorts,
  WorktreeCreateBranchFacts,
  WorktreeCreateGitPort,
  WorktreeCreateTarget,
} from '@canopy/core-runtime/node/worktree/create-orchestration';
import {
  createWorktreeCreateReservationPorts,
  reserveWorktreeMetadataDir as reserveCoreWorktreeMetadataDir,
  selectUnusedRestoredWorktreeUuid as selectUnusedRestoredUuid,
  type MetadataWorktreeClaim,
  type ReservedWorktreeMetadataDir,
  type WorktreeMetadataNaming,
} from '@canopy/core-runtime/node/worktree/create-reservation-ports';
import { claimWorktreeMetadataDirectory } from './worktree-metadata-reservation';
import {
  readRecordedCheckouts,
  recordedMemberCheckoutDirName,
  type MemberCheckoutRepo,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
import {
  collectReservedWorktreeNames,
  type WorktreeNameGitProbe,
} from '@canopy/desktop-shared/node/lib/worktree-name-reservations';
import type { DesktopW5LifecycleTypes } from '@canopy/desktop-shared/node/worktree-record-decisions';
import {
  WORKSPACE_ROOT_REPO_ID,
  type WorkspaceWorktreeRepairIssue,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { addCreatedWorktree } from '../canopy-runtime/worker-git-worktree-adapter';
import { generateUniqueAnimalName, isClaimableWorktreeId } from './animals';
import {
  isRegisteredWorktreePath,
  listRegisteredWorktreePaths,
  doesLocalBranchExist,
  doesRemoteBranchExist,
  fetchOrigin,
  isOriginAbsent,
  resolveSharedAvailableBranchName,
} from './git';
import {
  getDataDir,
  getWorkspaceWorktreesRootDir,
  getWorktreeDataDir,
} from './paths';
import { isRestoredWorktreeStorageClean } from './restored-worktree-storage';
import { afterW5Commit } from './w5-commit-scope';
import type { W5CommitOptions } from './w5-commit-log-file-store';
import {
  commitW5BoundaryStep,
  w5CompositionLocks,
} from './w5-composition-operation';
import { withW5RepositoryLocks } from './w5-repository-locks';
import {
  readWorkspaceWorktrees,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';
import { publishCreatedWorktreeCheckoutDirs } from './workspace-registry';
import {
  repairWorkspaceRootWorktree,
  validateWorkspaceRootWorktree,
} from './workspace-source-control';
import {
  applyReservedWorktreeRecord,
  applyWorktreeCreationReservation,
  applyWorktreeSetupRecord,
} from './worktree-creation-decision-port';
import { canonicalizePossiblyMissingPath } from './worktree-registration-removal';

/*
 * The desktop host's worktree create ports (CAN-4097 L5-2b), bound per call
 * for the core orchestration in
 * `@canopy/core-runtime/node/worktree/create-orchestration`: the metadata
 * claim, the reserved row, the reservation step and its P0 decision, the
 * create-scoped `worker.git.worktree.add` bridge, and the checkout paths. The
 * service's own branch reads and lifecycle hooks are passed in.
 */

/** A claimed worktree's metadata directory, which only its create removes. */
export type DesktopWorktreeClaim = MetadataWorktreeClaim;

/** Select a restore identity without confusing a legacy row's missing field with absence. */
/**
 * CAN-10906: whether `branchName` is local or on origin after a fetch of
 * origin, and whether that fetch refreshed origin. A repository with no
 * origin has nothing to refresh. `reportFailure` makes a failed fetch, or a
 * failed in-flight one this call joins, reach this call instead of being
 * awaited away, while the fetch stays shared and unbounded as before.
 */
export async function readBranchFactsAfterFetch(
  repoPath: string,
  branchName: string,
  options: { backgroundPriority?: boolean } = {},
): Promise<{ local: boolean; remote: boolean; originRefreshed: boolean }> {
  let originRefreshed = true;
  try {
    await fetchOrigin(repoPath, { ...options, reportFailure: true });
  } catch {
    originRefreshed = await isOriginAbsent(repoPath);
  }
  const [local, remote] = await settleAll([
    doesLocalBranchExist(repoPath, branchName),
    doesRemoteBranchExist(repoPath, branchName),
  ]);
  return { local, remote, originRefreshed };
}

export function selectUnusedRestoredWorktreeUuid(
  workspaceId: string,
  offeredUuid: unknown,
  worktrees: readonly WorktreeData[],
): string | undefined {
  return selectUnusedRestoredUuid(offeredUuid, worktrees);
}

/** The desktop's worktree naming: animal names and its storage paths. */
function desktopMetadataNaming(workspaceId: string): WorktreeMetadataNaming {
  return {
    workspaceId,
    generateName: generateUniqueAnimalName,
    isStorageClean: (worktreeId) =>
      isRestoredWorktreeStorageClean(workspaceId, worktreeId),
    prepareMetadataDir: async (worktreeId, displayName) => {
      const metadataDir = runWithCapturedWorktreeKeys(
        captureNewWorktreeKeys(workspaceId, worktreeId, displayName),
        () => getWorktreeDataDir(workspaceId, worktreeId),
      );
      await mkdir(dirname(metadataDir), { recursive: true });
      // The claim reuses this path: its root can change with the registry.
      return {
        metadataDir,
        claim: (onReserved, captureIdentity) =>
          claimWorktreeMetadataDirectory(
            metadataDir,
            onReserved,
            captureIdentity,
          ),
      };
    },
  };
}

export function reserveWorktreeMetadataDir(
  workspaceId: string,
  candidateNames: Set<string>,
  preferredUuid?: string,
  restoring = false,
  claimedName?: string,
  onReserved?: () => void,
  captureIdentity = false,
): Promise<ReservedWorktreeMetadataDir> {
  return reserveCoreWorktreeMetadataDir(
    desktopMetadataNaming(workspaceId),
    candidateNames,
    preferredUuid,
    restoring,
    claimedName,
    onReserved,
    captureIdentity,
  );
}

async function isRegisteredCreationCheckoutPath(
  repositoryPath: string,
  checkoutPath: string,
): Promise<boolean> {
  if (await isRegisteredWorktreePath(repositoryPath, checkoutPath)) return true;
  // Missing-parent evidence supplements the legacy probe; its unavailability
  // must not become a new admission refusal.
  const registeredPaths = await listRegisteredWorktreePaths(
    repositoryPath,
  ).catch(() => new Set<string>());
  if (registeredPaths.size === 0) return false;
  if (registeredPaths.has(checkoutPath)) return true;
  const canonicalCheckout = await canonicalizePossiblyMissingPath(
    checkoutPath,
  ).catch(() => checkoutPath);
  for (const registeredPath of Array.from(registeredPaths)) {
    // A missing checkout can still be registered under a replaced parent.
    const canonicalRegistered = await canonicalizePossiblyMissingPath(
      registeredPath,
    ).catch(() => registeredPath);
    if (canonicalRegistered === canonicalCheckout) return true;
  }
  return false;
}

/**
 * Each member whose folder in the reserved row's recorded checkouts is not
 * its own id, by the rule every reader shares.
 */
function recordedMemberCheckoutDirs(
  members: readonly MemberCheckoutRepo[],
  worktree: WorktreeData,
): Map<string, string> {
  const recorded = readRecordedCheckouts(worktree.creation);
  const dirs = new Map<string, string>();
  for (const { id } of members) {
    const dirName = recordedMemberCheckoutDirName(members, id, recorded);
    if (dirName !== id) dirs.set(id, dirName);
  }
  return dirs;
}

export interface WorktreeCreateReservationBinding {
  workspaceId: string;
  /** A keyed create: reads skip tombstone cleanup and collisions write nothing. */
  keyed: boolean;
  /** Read the list without tombstone cleanup (keyed or revision-checked). */
  readWithoutRemovalCleanup: boolean;
  boundaryCommit?: W5CommitOptions;
  /** An archive restore's offered UUID, as the request carried it. */
  restoreWorktreeUuid?: string;
  gitProbe: WorktreeNameGitProbe;
  buildWorktree: (worktreeId: string, displayName: string) => WorktreeData;
  isCandidateUsable?: (displayName: string) => Promise<boolean>;
  /**
   * A multi-repo create's members (the list it grouped). The reserved row's
   * recorded checkouts are published to the workspace registry, so member
   * folder lookups serve them before the next sidebar read (CAN-8383 item 3).
   */
  memberRepos?: readonly MemberCheckoutRepo[];
}

/** The claim, row, reservation step and reservation decision of one create. */
export function worktreeCreateReservationPorts(
  binding: WorktreeCreateReservationBinding,
): WorktreeCreateReservationPorts<
  DesktopW5LifecycleTypes,
  DesktopWorktreeClaim
> {
  const { workspaceId, boundaryCommit, memberRepos, isCandidateUsable } =
    binding;
  return createWorktreeCreateReservationPorts<DesktopW5LifecycleTypes>({
    ...desktopMetadataNaming(workspaceId),
    keyed: binding.keyed,
    readWithoutRemovalCleanup: binding.readWithoutRemovalCleanup,
    restoreWorktreeUuid: binding.restoreWorktreeUuid,
    readList: (options) => readWorkspaceWorktrees(workspaceId, options),
    readListDetailed: () => readWorkspaceWorktreesDetailed(workspaceId),
    collectReservedNames: (rows, probe) =>
      collectReservedWorktreeNames(
        workspaceId,
        getWorkspaceWorktreesRootDir(workspaceId),
        rows,
        probe ? binding.gitProbe : undefined,
      ),
    nameOf: worktreeNameOf,
    isClaimableName: isClaimableWorktreeId,
    withListLock: (body) =>
      withW5RepositoryLocks(w5CompositionLocks({ lists: [workspaceId] }), body),
    buildWorktree: binding.buildWorktree,
    withCapturedKeys: (worktreeId, displayName, body) =>
      runWithCapturedWorktreeKeys(
        captureNewWorktreeKeys(workspaceId, worktreeId, displayName),
        body,
      ),
    ...(isCandidateUsable ? { isCandidateUsable } : {}),
    isRegisteredCheckoutPath: isRegisteredCreationCheckoutPath,
    readSandboxEnabled: () => readDesktopLocalSandboxEnabled(getDataDir()),
    commitBoundary: (reserve) =>
      commitW5BoundaryStep(
        boundaryCommit,
        boundaryCommit ? w5CompositionLocks({ lists: [workspaceId] }) : [],
        reserve,
      ),
    // Inside a containing commit, only once that commit applies.
    ...(memberRepos
      ? {
          afterReserved: (row: WorktreeData): Promise<void> =>
            afterW5Commit(() => {
              publishCreatedWorktreeCheckoutDirs(
                workspaceId,
                row.uuid,
                recordedMemberCheckoutDirs(memberRepos, row),
              );
            }),
        }
      : {}),
    isLocalSandboxRefusal: (error) => error instanceof LocalSandboxStateError,
    applyReservation: applyWorktreeCreationReservation,
  });
}

/** A checkout's host paths: the repository and the checkout Git adds. */
export interface WorktreeCreateCheckoutPaths {
  readonly target: WorktreeCreateTarget;
  readonly repoPath: string;
  readonly worktreePath: string;
  /** The path text the shared branch-name probe reads; `repoPath` when absent. */
  readonly branchNameProbeRepoPath?: string;
}

function sameTarget(
  left: WorktreeCreateTarget,
  right: WorktreeCreateTarget,
): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.worktreeId === right.worktreeId &&
    left.repoId === right.repoId
  );
}

/**
 * The commits this create's adds made their branches at, keyed by
 * repository and branch (`addedBranchCommitKey`): a cancel deletes a branch
 * only while it still points at its add's commit (CAN-10710). `null` is a
 * branch the add made without answering its commit, which a cancel keeps.
 */
export type AddedBranchCommits = Map<string, string | null>;

/** The `AddedBranchCommits` key of `branchName` in `repoPath`. */
export function addedBranchCommitKey(
  repoPath: string,
  branchName: string,
): string {
  return JSON.stringify([resolve(repoPath), branchName]);
}

/**
 * The create-scoped add of each bound checkout, at today's paths as its
 * trusted projection. Deferred setup adds at background priority. A branch
 * the add made is recorded in `addedCommits` with its commit (CAN-10710).
 */
function worktreeCreateCheckouts(
  checkouts: readonly WorktreeCreateCheckoutPaths[],
  backgroundPriority: boolean,
  addedCommits: AddedBranchCommits | undefined,
): {
  paths: (target: WorktreeCreateTarget) => WorktreeCreateCheckoutPaths;
  git: WorktreeCreateGitPort;
} {
  const paths = (target: WorktreeCreateTarget): WorktreeCreateCheckoutPaths => {
    const checkout = checkouts.find((entry) =>
      sameTarget(entry.target, target),
    );
    if (!checkout) throw new Error('The worktree checkout was not admitted.');
    return checkout;
  };
  return {
    paths,
    git: {
      add: async (target, branch, mode) => {
        const { repoPath, worktreePath } = paths(target);
        const added = await addCreatedWorktree(
          {
            // A multi-repo root's checkout is the worktree's, with no repoId.
            scope: {
              workspaceId: target.workspaceId,
              worktreeId: target.worktreeId,
              ...(target.repoId === undefined ||
              target.repoId === WORKSPACE_ROOT_REPO_ID
                ? {}
                : { repoId: target.repoId }),
            },
            repoPath,
            worktreePath,
          },
          branch,
          {
            ...(backgroundPriority ? { backgroundPriority: true } : {}),
            ...(mode === undefined ? {} : { mode }),
          },
        );
        if (added.created === true)
          addedCommits?.set(
            addedBranchCommitKey(repoPath, added.branch),
            added.commit ?? null,
          );
        return added.branch;
      },
    },
  };
}

export interface SingleRepoWorktreeCreateBinding<Response> {
  checkout: WorktreeCreateCheckoutPaths;
  /** Deferred setup: Git runs at background priority. */
  deferred: boolean;
  branchFacts: Pick<
    WorktreeCreateBranchFacts,
    'suggestedExists' | 'assertCreatable' | 'reresolveExactBase'
  >;
  lifecycle: WorktreeCreateLifecyclePort<DesktopW5LifecycleTypes, Response>;
  /** Where the add records the commit it made its branch at (CAN-10710). */
  addedCommits?: AddedBranchCommits;
}

/** A single-repository create's setup ports. */
export function singleRepoWorktreeCreatePorts<Response>(
  binding: SingleRepoWorktreeCreateBinding<Response>,
): SingleRepoWorktreeCreatePorts<DesktopW5LifecycleTypes, Response> {
  const { paths, git } = worktreeCreateCheckouts(
    [binding.checkout],
    binding.deferred,
    binding.addedCommits,
  );
  return {
    decisions: { applyReservedWorktreeRecord, applyWorktreeSetupRecord },
    git,
    branchFacts: binding.branchFacts,
    dirs: {
      prepareParent: async (target) => {
        await mkdir(dirname(paths(target).worktreePath), { recursive: true });
      },
    },
    lifecycle: binding.lifecycle,
  };
}

/** A multi-repository root: its repository only when the project has a source. */
export interface MultiRepoWorktreeCreateRoot {
  readonly target: WorktreeCreateTarget;
  readonly worktreePath: string;
  readonly repoPath?: string;
}

export interface MultiRepoWorktreeCreateBinding {
  root: MultiRepoWorktreeCreateRoot;
  /** Each checkout group's folder, at its owner member's repository. */
  members: readonly WorktreeCreateCheckoutPaths[];
  /** Deferred setup: Git runs at background priority. */
  deferred: boolean;
  branchFacts: Pick<
    WorktreeCreateBranchFacts,
    'suggestedExists' | 'assertCreatable'
  >;
  /** Where each add records the commit it made its branch at (CAN-10710). */
  addedCommits?: AddedBranchCommits;
}

/**
 * A multi-repository create's host effects for the root and each group's
 * checkout. The root without a source repository is a plain folder: it has
 * paths but no repository, so only its directory ports serve it.
 */
export function multiRepoWorktreeCreateHostPorts(
  binding: MultiRepoWorktreeCreateBinding,
): MultiRepoWorktreeCreateHostPorts<
  DesktopW5LifecycleTypes,
  WorkspaceWorktreeRepairIssue
> {
  const { root } = binding;
  const { paths, git } = worktreeCreateCheckouts(
    root.repoPath === undefined
      ? binding.members
      : [
          {
            target: root.target,
            repoPath: root.repoPath,
            worktreePath: root.worktreePath,
          },
          ...binding.members,
        ],
    binding.deferred,
    binding.addedCommits,
  );
  const worktreePath = (target: WorktreeCreateTarget): string =>
    sameTarget(target, root.target)
      ? root.worktreePath
      : paths(target).worktreePath;
  return {
    decisions: { applyReservedWorktreeRecord, applyWorktreeSetupRecord },
    git,
    branchFacts: {
      ...binding.branchFacts,
      existsAfterFetch: (target, branch) =>
        readBranchFactsAfterFetch(
          paths(target).repoPath,
          branch,
          binding.deferred ? { backgroundPriority: true } : {},
        ),
      sharedAvailableName: (targets, name) =>
        resolveSharedAvailableBranchName(
          targets.map((target) => {
            const checkout = paths(target);
            return checkout.branchNameProbeRepoPath ?? checkout.repoPath;
          }),
          name,
        ),
    },
    dirs: {
      prepareParent: async (target) => {
        await mkdir(dirname(worktreePath(target)), { recursive: true });
      },
      createEmptyRoot: async (target) => {
        await mkdir(worktreePath(target), { recursive: true });
      },
    },
    rootFiles: {
      validate: (target) =>
        validateWorkspaceRootWorktree(target.workspaceId, target.worktreeId),
      repair: (target, restoreClaudeMd) =>
        repairWorkspaceRootWorktree(
          target.workspaceId,
          target.worktreeId,
          restoreClaudeMd,
        ),
    },
  };
}
