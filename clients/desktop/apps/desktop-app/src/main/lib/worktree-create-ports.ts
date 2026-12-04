import { channel } from 'node:diagnostics_channel';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readDesktopLocalSandboxEnabled } from '@canopy/core-platform/local-sandbox/labs-choice';
import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/state-files';
import { newWorktreeId } from '@canopy/core-runtime/node/w5/worktree-identity';
import {
  captureNewWorktreeKeys,
  runWithCapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  MultiRepoWorktreeCreateHostPorts,
  SingleRepoWorktreeCreatePorts,
  WorktreeClaim,
  WorktreeCreateLifecyclePort,
  WorktreeCreateReservationPorts,
  WorktreeCreateBranchFacts,
  WorktreeCreateGitPort,
  WorktreeCreateTarget,
} from '@canopy/core-runtime/node/worktree/create-orchestration';
import {
  readRecordedCheckouts,
  recordedMemberCheckoutDirName,
  type MemberCheckoutRepo,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
import {
  collectReservedWorktreeNames,
  type WorktreeNameGitProbe,
} from '@canopy/desktop-shared/node/lib/worktree-name-reservations';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import type { DesktopW5LifecycleTypes } from '@canopy/desktop-shared/node/worktree-record-decisions';
import {
  WORKSPACE_ROOT_REPO_ID,
  type WorkspaceWorktreeRepairIssue,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { addCreatedWorktree } from '../canopy-runtime/worker-git-worktree-adapter';
import { generateUniqueAnimalName, isClaimableWorktreeId } from './animals';
import {
  doesLocalBranchExist,
  doesRemoteBranchExist,
  fetchOrigin,
  isRegisteredWorktreePath,
  listRegisteredWorktreePaths,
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
import {
  claimWorktreeMetadataDirectory,
  removeEmptyWorktreeMetadataDirectory,
  type WorktreeMetadataIdentity,
} from './worktree-metadata-reservation';
import { canonicalizePossiblyMissingPath } from './worktree-registration-removal';

/*
 * The desktop host's worktree create ports (CAN-4097 L5-2b), bound per call
 * for the core orchestration in
 * `@canopy/core-runtime/node/worktree/create-orchestration`: the metadata
 * claim, the reserved row, the reservation step and its P0 decision, the
 * create-scoped `worker.git.worktree.add` bridge, and the checkout paths. The
 * service's own branch reads and lifecycle hooks are passed in.
 */

const MAX_RESERVATION_ATTEMPTS = 8;

/** A claimed worktree's metadata directory, which only its create removes. */
export interface DesktopWorktreeClaim extends WorktreeClaim {
  readonly metadataDir: string;
  readonly metadataIdentity?: WorktreeMetadataIdentity;
}

interface ReservedWorktreeMetadataDir {
  id: string;
  displayName: string;
  metadataDir: string;
  metadataIdentity?: WorktreeMetadataIdentity;
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === code
  );
}

/** Select a restore identity without confusing a legacy row's missing field with absence. */
export function selectUnusedRestoredWorktreeUuid(
  workspaceId: string,
  offeredUuid: unknown,
  worktrees: readonly WorktreeData[],
): string | undefined {
  if (!isWorktreeUuid(offeredUuid)) return undefined;
  return worktrees.some((worktree) => worktree.uuid === offeredUuid)
    ? undefined
    : offeredUuid;
}

export async function reserveWorktreeMetadataDir(
  workspaceId: string,
  candidateNames: Set<string>,
  preferredUuid?: string,
  restoring = false,
  claimedName?: string,
  onReserved?: () => void,
  captureIdentity = false,
): Promise<ReservedWorktreeMetadataDir> {
  let reservedUuid = preferredUuid;
  for (let attempt = 0; attempt < MAX_RESERVATION_ATTEMPTS; attempt += 1) {
    // A client's name claim names the checkout folder on the first attempt
    // only; once it is taken the generator names the worktree instead.
    const displayName =
      attempt === 0 &&
      claimedName !== undefined &&
      !candidateNames.has(claimedName)
        ? claimedName
        : generateUniqueAnimalName(candidateNames);
    const id = reservedUuid ?? newWorktreeId();
    const preferred = reservedUuid !== undefined;
    reservedUuid = undefined;
    // A restored or claimed identity never adopts leftover owned storage.
    if (
      (restoring || preferred) &&
      !(await isRestoredWorktreeStorageClean(workspaceId, id))
    )
      continue;
    const metadataDir = runWithCapturedWorktreeKeys(
      captureNewWorktreeKeys(workspaceId, id, displayName),
      () => getWorktreeDataDir(workspaceId, id),
    );
    await mkdir(dirname(metadataDir), { recursive: true });
    try {
      const metadataIdentity = await claimWorktreeMetadataDirectory(
        metadataDir,
        onReserved,
        captureIdentity,
      );
      return { id, displayName, metadataDir, metadataIdentity };
    } catch (error) {
      if (isNodeErrorCode(error, 'EEXIST')) {
        // A writer can still win the metadata mkdir after the clean probe.
        candidateNames.add(displayName);
        continue;
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  throw new Error('Failed to reserve a unique worktree id after 8 attempts');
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

const reservationTiming = channel('canopy:worktree-reservation-timing');

function toClaim(reserved: ReservedWorktreeMetadataDir): DesktopWorktreeClaim {
  return {
    worktreeId: reserved.id,
    displayName: reserved.displayName,
    metadataDir: reserved.metadataDir,
    ...(reserved.metadataIdentity
      ? { metadataIdentity: reserved.metadataIdentity }
      : {}),
  };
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

interface ReservationAttempt {
  sandboxEnabled: boolean;
  timing?: { settingsReadMs: number; listLockHeldMs: number };
  /** The row this attempt reserved. */
  reserved?: WorktreeData;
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
  const { workspaceId } = binding;
  const restoring = isWorktreeUuid(binding.restoreWorktreeUuid);
  // One reservation attempt's settings read, timing and write marker.
  let writeStarted = false;
  let attempt: ReservationAttempt | undefined;
  const { buildWorktree, isCandidateUsable } = binding;
  return {
    claim: {
      readTaken: async () => {
        // A keyed create reads without tombstone cleanup, so a refused create
        // writes nothing before its key is released (CAN-7251).
        const persisted = await readWorkspaceWorktrees(
          workspaceId,
          binding.readWithoutRemovalCleanup
            ? { persistRemovalCleanup: false }
            : undefined,
        );
        return {
          listedWorktreeIds: new Set(persisted.map(({ uuid }) => uuid)),
          listedNames: persisted.map((worktree) => worktreeNameOf(worktree)),
          reservedNames: await collectReservedWorktreeNames(
            workspaceId,
            getWorkspaceWorktreesRootDir(workspaceId),
            persisted,
            restoring ? undefined : binding.gitProbe,
          ),
        };
      },
      isClaimableName: isClaimableWorktreeId,
      claim: async (request, onAcquired) => {
        const { restoreWorktreeId } = request;
        if (restoreWorktreeId === undefined)
          return toClaim(
            await reserveWorktreeMetadataDir(
              workspaceId,
              request.candidateNames,
              request.preferredWorktreeId,
              false,
              request.claimedName,
              onAcquired,
              request.captureIdentity,
            ),
          );
        return withW5RepositoryLocks(
          w5CompositionLocks({ lists: [workspaceId] }),
          async () => {
            const current = await readWorkspaceWorktrees(workspaceId, {
              persistRemovalCleanup: false,
            });
            const currentNames = await collectReservedWorktreeNames(
              workspaceId,
              getWorkspaceWorktreesRootDir(workspaceId),
              current,
            );
            for (const name of currentNames) request.candidateNames.add(name);
            const preferredUuid = selectUnusedRestoredWorktreeUuid(
              workspaceId,
              restoreWorktreeId,
              current,
            );
            return toClaim(
              await reserveWorktreeMetadataDir(
                workspaceId,
                request.candidateNames,
                preferredUuid,
                true,
                undefined,
                onAcquired,
                request.captureIdentity,
              ),
            );
          },
        );
      },
      remove: (claim) =>
        rm(claim.metadataDir, { recursive: true, force: true }),
      removeEmpty: (claim) =>
        removeEmptyWorktreeMetadataDirectory(
          claim.metadataDir,
          claim.metadataIdentity,
        ),
      removeIfUnregistered: async (claim) => {
        let unregistered = false;
        try {
          const current = await readWorkspaceWorktreesDetailed(workspaceId);
          // A partial read leaves out rows it cannot read, which could be
          // this reservation's.
          unregistered =
            (current.authority === 'ok' || current.authority === 'absent') &&
            !current.worktrees.some((entry) => entry.uuid === claim.worktreeId);
        } catch {
          // Unknown registry state must retain potentially registered metadata.
        }
        if (unregistered)
          await rm(claim.metadataDir, { recursive: true, force: true });
      },
    },
    row: {
      build: async (claim) => {
        const capturedKeys = captureNewWorktreeKeys(
          workspaceId,
          claim.worktreeId,
          claim.displayName,
        );
        const worktree = await runWithCapturedWorktreeKeys(
          capturedKeys,
          async () => {
            const createdWorktree = buildWorktree(
              claim.worktreeId,
              claim.displayName,
            );
            if (createdWorktree.creation) {
              for (const checkout of createdWorktree.creation.checkouts) {
                // A metadata reservation proves nothing about an existing
                // checkout.
                const exists = await lstat(checkout.checkoutPath).then(
                  () => true,
                  (error: unknown) => {
                    if (isNodeErrorCode(error, 'ENOENT')) return false;
                    throw error;
                  },
                );
                if (
                  exists ||
                  (await isRegisteredCreationCheckoutPath(
                    checkout.repositoryPath,
                    checkout.checkoutPath,
                  ))
                )
                  return undefined;
              }
            }
            return createdWorktree;
          },
        );
        return worktree ?? 'occupied';
      },
      ...(isCandidateUsable ? { isCandidateUsable } : {}),
    },
    step: {
      commit: async (reserve) => {
        writeStarted = false;
        attempt = undefined;
        const dataRoot = getDataDir();
        const timing = reservationTiming.hasSubscribers
          ? { settingsReadMs: 0, listLockHeldMs: 0 }
          : undefined;
        const settingsStartedAt = timing ? performance.now() : 0;
        const sandboxEnabled = await readDesktopLocalSandboxEnabled(dataRoot);
        if (timing)
          timing.settingsReadMs = performance.now() - settingsStartedAt;
        const current: ReservationAttempt = { sandboxEnabled, timing };
        attempt = current;
        const { boundaryCommit } = binding;
        const reserved = await commitW5BoundaryStep(
          boundaryCommit,
          boundaryCommit ? w5CompositionLocks({ lists: [workspaceId] }) : [],
          reserve,
        );
        if (reserved.status === 'collision') return reserved;
        if (timing) reservationTiming.publish(timing);
        const row = current.reserved;
        const { memberRepos } = binding;
        // Inside a containing commit, only once that commit applies.
        if (memberRepos && row)
          await afterW5Commit(() => {
            publishCreatedWorktreeCheckoutDirs(
              workspaceId,
              row.uuid,
              recordedMemberCheckoutDirs(memberRepos, row),
            );
          });
        return reserved;
      },
      writeStarted: () => writeStarted,
      isLocalSandboxRefusal: (error) => error instanceof LocalSandboxStateError,
    },
    decisions: {
      applyWorktreeCreationReservation: async (
        reservedWorkspaceId,
        decision,
        preconditions,
      ) => {
        const current = attempt;
        const reserved = await applyWorktreeCreationReservation(
          reservedWorkspaceId,
          decision,
          preconditions,
          () => {
            writeStarted = true;
          },
          {
            localSandboxEnabled: current?.sandboxEnabled,
            persistCollisionCleanup: binding.keyed ? false : undefined,
            onListLockHeld: current?.timing
              ? (elapsedMs): void => {
                  if (current.timing) current.timing.listLockHeldMs = elapsedMs;
                }
              : undefined,
          },
        );
        if (current && reserved.status === 'reserved')
          current.reserved = decision.worktree;
        return reserved;
      },
    },
  };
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
 * The create-scoped add of each bound checkout, at today's paths as its
 * trusted projection. Deferred setup adds at background priority.
 */
function worktreeCreateCheckouts(
  checkouts: readonly WorktreeCreateCheckoutPaths[],
  backgroundPriority: boolean,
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
      add: (target, branch, mode) => {
        const { repoPath, worktreePath } = paths(target);
        return addCreatedWorktree(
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
}

/** A single-repository create's setup ports. */
export function singleRepoWorktreeCreatePorts<Response>(
  binding: SingleRepoWorktreeCreateBinding<Response>,
): SingleRepoWorktreeCreatePorts<DesktopW5LifecycleTypes, Response> {
  const { paths, git } = worktreeCreateCheckouts(
    [binding.checkout],
    binding.deferred,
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
      existsAfterFetch: async (target, branch) => {
        const { repoPath } = paths(target);
        await (binding.deferred
          ? fetchOrigin(repoPath, { backgroundPriority: true })
          : fetchOrigin(repoPath));
        const [local, remote] = await settleAll([
          doesLocalBranchExist(repoPath, branch),
          doesRemoteBranchExist(repoPath, branch),
        ]);
        return { local, remote };
      },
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
