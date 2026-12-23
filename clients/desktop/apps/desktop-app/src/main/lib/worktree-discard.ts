import {
  matchesRecordedDirectoryIdentity,
  directoryStatIdentity,
} from '@canopy/core-runtime/node/w5/recorded-directory-identity';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { discardWorktreeInCore } from '@canopy/core-runtime/node/w5/worktree-removal';
import {
  REMOVAL_ORDER,
  missingRowSourceScope,
  recordedGitCleanup,
} from '@canopy/core-runtime/node/w5/worktree-discard-journal';
import {
  captureAutoDeleteAttention,
  resolveAutoDeleteAttention,
} from './auto-delete-attention';
import type { WorktreeRecoveryRequest } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import {
  LIFECYCLE_JOURNAL_DIRECTORY_UNREADABLE_REFUSAL,
  LIFECYCLE_JOURNAL_UNREADABLE_REFUSAL,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal-refusal';
import {
  describeWorktreeRecovery,
  recoveryFromRefusal,
  type WorktreeRecoveryContext,
} from './worktree-recovery-description';
import {
  withArchiveFailureTelemetry,
  recordArchiveRefusal,
  type ArchiveTrigger,
} from './archive-failure-telemetry';
import { logMainProcessWarn } from './main-process-logging';
import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  ArchiveWorktreeResponse,
  WorkspaceConfigFile,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import type {
  WorktreeArchiveTypedRefusal,
  WorktreeDiscardCause,
  WorktreeDiscardDescription,
  WorktreeDiscardRefusal,
  WorktreeDiscardResult,
  WorktreeDiscardRetry,
  WorktreeDiscardSource,
  WorktreeDiscardTarget,
  WorktreeDiscardTargetKind,
} from '@canopy/protocol/remote-control/shell';
import {
  captureWorktreeKeys,
  runWithCapturedWorktreeKeys,
  worktreeSavedReferences,
  type CapturedWorktreeKeys,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { archivedContainerIdOfWorktree } from './archived-container-of-worktree';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import { isSavedReferenceOfWorktreeRow } from '@canopy/desktop-shared/lib/worktree-saved-references';
import { runArchiveIoRequest } from '../archive/archive-io-runner';
import {
  areOwnedPathsUnreplaced,
  canFinishArchiveCleanup,
  canResumeInterruptedArchive,
  isInterruptedArchiveGitCapture,
  hasUnfinishedWorkspaceDeletion,
  isDestructiveRecoveryOwnerless,
  isResumableChildArchiveFailure,
  isVerifiedProtectedPathIdentity,
  isWorktreeDiscardRecord,
  probeProtectedPathIdentity,
  readDestructiveRecovery,
  readDirectoryStatIdentity,
  readWorkspaceDestructiveRecoveries,
  statIdentityOf,
  matchesDiscardDirectoryIdentity,
  type DestructiveRecoveryRecord,
} from './w5-destructive-recovery';
import { destructiveFailureRecord } from './destructive-failure-context';
import {
  isArchivedContainerSnapshotRef,
  deleteArchivedContainerSnapshotRef,
  inspectArchivedContainerSnapshotRef,
  readArchivedGitStagedDescriptor,
  type ArchivedGitStagedDescriptor,
} from './archived-container-git';
import {
  isWorktreeArchiveSourceUnavailable,
  readArchivedContainerRecoveryJournal,
  readConfiguredWorktreeSourceCandidates,
} from './archived-container-recovery';
import { readArchivedContainerManifestIncludingExpired } from './archived-containers';
import { getGitCommonDir } from './git';
import {
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
  getArchivedContainersRootDir,
  getWorkspaceDir,
  getWorkspaceWorktreesRootDir,
} from './paths';
import { isPathInside } from './path-safety';
import { isWritableScope } from './read-only-scope';
import { isErrnoException } from './type-guards';
import { validateId } from './validation';
import {
  loadWorkspaceWorktreeCheckoutRoot,
  resolveWorkspaceWorktreeDir,
  readWorkspaceConfigDetailed,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';
import { WorktreeArchiveRefusedError } from './worktree-archive-refusal';
import {
  gitCleanupFactsBefore,
  gitCleanupOutcomeOf,
  gitCleanupRuns,
  gitResidueOf,
  predictedGitCleanupFacts,
  type GitCleanupFacts,
  type GitCleanupOutcome,
  type GitRefEvidence,
  type GitSourceObservation,
} from './worktree-discard-git-residue';
import {
  hasWorktreeRegistration,
  removeAbsentWorktreeRegistrations,
} from './worktree-registration-removal';
import {
  inspectRetainedArchiveDiscard,
  type RetainedArchivePlan,
} from './retained-archive-discard';
import {
  classifyWorktreeSource,
  isGitUsable,
  readUncommittedChanges,
} from './worktree-source-classification';

/**
 * CAN-5334: the user-only discard of one listed live worktree whose ordinary
 * removal cannot finish. Describe is read-only and never enters the deletion
 * envelope (which hides the row). The discard re-describes under that
 * envelope and the archive lock, binds to the confirmed description, verifies
 * before its first journal write, and then removes only the confirmed
 * targets. It is unkeyed, and never reached from Auto Delete, automations,
 * boot recovery or a failed agent deletion (see the import-boundary test).
 */

/** The interface a discard came from; both are user-only. */
export type WorktreeDiscardSourceInterface = 'desktop-ui' | 'portal-ui';

interface PlannedTarget {
  kind: WorktreeDiscardTargetKind;
  path: string;
  /** Where the removal moves it first; an interrupted one may leave it there. */
  asidePath: string;
  /** `path` or `asidePath`: where the target is now. */
  location: string;
  identity: string;
  allowedRoot: string;
}

interface PlannedSource {
  repoId: string;
  path: string;
  relativePath: string;
  state: WorktreeDiscardSource['state'];
  gitCommonDir?: string;
}

type RecordedRepository = ArchivedGitStagedDescriptor['repositories'][number];

/** One source's entries in the staged descriptor. */
interface RecordedRefs {
  /** Those naming the snapshot ref the host derives for this worktree. */
  own: RecordedRepository[];
  /** How many name any other ref, which is kept and never read (review r8). */
  foreign: number;
}

/**
 * The descriptor is shape-checked only, so each named ref is compared with
 * the host-derived one for the bound workspace, worktree and source.
 */
function recordedRefsOf(
  descriptor: ArchivedGitStagedDescriptor | null,
  workspaceId: string,
  worktreeId: string,
): (repoId: string) => RecordedRefs {
  return (repoId) => {
    const named = (descriptor?.repositories ?? []).filter(
      (repository) => repository.repoId === repoId,
    );
    const own = named.filter((repository) =>
      isArchivedContainerSnapshotRef(
        workspaceId,
        worktreeId,
        repoId,
        repository.snapshotRef,
      ),
    );
    return { own, foreign: named.length - own.length };
  };
}

interface CheckoutPaths {
  canonicalPath: string;
  quarantinePath: string;
}

/** The host-derived paths Git may have registered this source's checkout at. */
function registeredCheckoutsOf(
  source: PlannedSource,
  paths: CheckoutPaths,
): string[] {
  return [paths.canonicalPath, paths.quarantinePath].map((root) =>
    source.relativePath === '.' ? root : join(root, source.relativePath),
  );
}

/**
 * Read-only, and the same look for the description and the cleanup. A source
 * repointed since the capture, or replaced by another repository at the same
 * path, is not the recorded repository: its metadata stays where it was.
 * Registrations are read from the source repository's own entries, never
 * from a checkout's `.git`. `earlierCleaned`: an earlier attempt of this
 * discard recorded `cleaned` for the source.
 */
async function observeGitSource(
  source: PlannedSource,
  recorded: RecordedRefs,
  paths: CheckoutPaths,
  earlierCleaned: boolean,
): Promise<{
  observed: GitSourceObservation;
  gitCommonDir: string | null;
  error?: string;
}> {
  const unreached: GitSourceObservation = {
    reachable: false,
    recordedHere: true,
    registered: false,
    refsNamed: recorded.own.length + recorded.foreign,
    refsForeign: recorded.foreign,
    refsDeletable: 0,
    gitFailed: false,
  };
  if (source.state !== 'available' || !source.gitCommonDir)
    return { observed: unreached, gitCommonDir: null };
  try {
    const common = await getGitCommonDir(source.path);
    if (common !== source.gitCommonDir)
      return { observed: unreached, gitCommonDir: null };
    const registered =
      earlierCleaned ||
      (await hasWorktreeRegistration(
        common,
        registeredCheckoutsOf(source, paths),
      ));
    let recordedHere = true;
    let refsDeletable = 0;
    for (const repository of recorded.own) {
      const recordedCommon = await getGitCommonDir(
        repository.referenceRepoPath,
      ).catch(() => null);
      if (recordedCommon !== common) {
        recordedHere = false;
        continue;
      }
      // The same path can hold another repository: only the captured one has
      // the snapshot commit.
      const snapshot = await inspectArchivedContainerSnapshotRef({
        repoPath: source.path,
        refName: repository.snapshotRef,
        expectedCommit: repository.worktreeSnapshotCommit,
      });
      if (!snapshot.commitPresent) recordedHere = false;
      if (snapshot.ref !== 'other') refsDeletable += 1;
    }
    return {
      observed: {
        ...unreached,
        reachable: true,
        recordedHere,
        registered,
        refsDeletable,
      },
      gitCommonDir: common,
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      observed: { ...unreached, reachable: true, gitFailed: true },
      gitCommonDir: null,
    };
  }
}

/** The description's per-source prediction, from `observeGitSource`. */
async function predictGitCleanup(
  sources: readonly PlannedSource[],
  recordedOf: (repoId: string) => RecordedRefs,
  paths: CheckoutPaths,
  earlier: ReadonlyMap<string, GitCleanupOutcome> = new Map(),
): Promise<{ repoId: string; facts: GitCleanupFacts }[]> {
  const predicted: { repoId: string; facts: GitCleanupFacts }[] = [];
  for (const source of sources) {
    const { observed } = await observeGitSource(
      source,
      recordedOf(source.repoId),
      paths,
      earlier.get(source.repoId) === 'cleaned',
    );
    predicted.push({
      repoId: source.repoId,
      facts: predictedGitCleanupFacts(observed),
    });
  }
  return predicted;
}

function gitRefEvidenceOf(
  descriptor: ArchivedGitStagedDescriptor | null,
): GitRefEvidence {
  return descriptor
    ? {
        state: 'read',
        repoIds: descriptor.repositories.map((repository) => repository.repoId),
      }
    : { state: 'absent' };
}

export interface DiscardPlan {
  createdAt: string;
  row: WorktreeData | null;
  captured: CapturedWorktreeKeys;
  /** The stranded record a fresh discard supersedes. */
  supersede?: DestructiveRecoveryRecord;
  /** The interrupted discard a retry resumes. */
  resume?: DestructiveRecoveryRecord;
  targets: PlannedTarget[];
  /** Paths that must stay absent (identity null). */
  protectedPaths: { path: string; identity: null }[];
  sources: PlannedSource[];
  canonicalPath: string;
  quarantinePath: string;
  /** Where this worktree's archive artifacts sit; see `discardContainerIdOf`. */
  containerId: string;
}

export interface Inspection {
  description: WorktreeDiscardDescription;
  plan?: DiscardPlan;
  /** CAN-5338: a retained archive's discard, described only on opt-in. */
  retained?: RetainedArchivePlan;
}

function quarantinePathOf(canonicalPath: string): string {
  return join(
    dirname(canonicalPath),
    `.${basename(canonicalPath)}.archive-quarantine`,
  );
}

/**
 * A target's aside: a sibling only its discard uses (see `removeTarget`),
 * named after the checkout like the quarantine, so name reservations hold
 * it and a discard begun before UUID IDs resumes onto the same aside.
 */
function discardAsidePathOf(
  path: string,
  checkoutName: string,
  kind: WorktreeDiscardTargetKind,
): string {
  return join(dirname(path), `.${checkoutName}.discard-aside-${kind}`);
}

function statIdentity(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
}

function parseStatIdentity(
  identity: string,
): { dev: number; ino: number; birthtimeMs: number } | null {
  const parts = identity.split(':');
  if (parts.length !== 3) return null;
  const [dev, ino, birthtimeMs] = parts.map(Number);
  return [dev, ino, birthtimeMs].every(Number.isFinite)
    ? { dev, ino, birthtimeMs }
    : null;
}

export async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

/** JSON with sorted object keys, so equal descriptions hash equally. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** Binds every field the user was shown, including sibling dirty flags. */
function confirmationOf(
  description: Omit<WorktreeDiscardDescription, 'confirmation'>,
  plan: DiscardPlan | undefined,
): string {
  return createHash('sha256')
    .update(
      canonicalJson([
        description,
        plan?.supersede?.operationId ?? null,
        plan?.supersede?.steps.length ?? null,
        plan?.resume?.operationId ?? null,
        plan?.resume?.steps.length ?? null,
      ]),
    )
    .digest('hex');
}

export function finish(
  description: Omit<WorktreeDiscardDescription, 'confirmation'>,
  plan?: DiscardPlan,
): Inspection {
  return {
    description: {
      ...description,
      confirmation: confirmationOf(description, plan),
    },
    ...(description.status === 'discardable' && plan ? { plan } : {}),
  };
}

/**
 * Every included source: the configured candidates, each classified. `scope`
 * narrows them to the repositories a resumed discard recorded.
 */
async function classifySources(
  workspaceId: string,
  worktree: WorktreeData,
  config: WorkspaceConfigFile,
  scope: ReadonlySet<string> | null,
): Promise<PlannedSource[]> {
  const candidates = (
    await readConfiguredWorktreeSourceCandidates(workspaceId, worktree, config)
  ).filter((candidate) => !scope || scope.has(candidate.repoId));
  const gitUsable = await isGitUsable();
  const sources: PlannedSource[] = [];
  for (const candidate of candidates) {
    const classified = gitUsable
      ? await classifyWorktreeSource(candidate.referenceRepoPath)
      : { state: 'unverified' as const };
    sources.push({
      repoId: candidate.repoId,
      path: candidate.referenceRepoPath,
      relativePath: candidate.relativePath,
      state: classified.state,
      ...(classified.gitCommonDir
        ? { gitCommonDir: classified.gitCommonDir }
        : {}),
    });
  }
  return sources;
}

function publicSources(sources: PlannedSource[]): WorktreeDiscardSource[] {
  return sources.map(({ repoId, path, state }) => ({ repoId, path, state }));
}

/**
 * A row-absent discard journal that only its cleanup tail has left. An attempt
 * journals the row removal only after all of its own `discard:*` steps
 * finished; an earlier failed attempt's pending steps stay in the record.
 */
function isMissingRowResume(record: DestructiveRecoveryRecord): boolean {
  return record.steps.some((step) => step.phase === 'canonical-row-removal');
}

function targetKindOfOwnedPath(
  path: string,
  plan: Pick<DiscardPlan, 'canonicalPath' | 'quarantinePath'>,
  workspaceId: string,
  containerId: string,
  record: DestructiveRecoveryRecord,
): WorktreeDiscardTargetKind | null {
  if (path === plan.quarantinePath) return 'git-quarantine';
  if (path === getArchivedContainerDir(workspaceId, containerId))
    return 'files-only-recovery';
  if (path !== plan.canonicalPath) return null;
  return record.ownedPaths.some(
    (owned) => owned.path === plan.quarantinePath && owned.identity !== null,
  )
    ? 'recreated-checkout-path'
    : 'live-checkout';
}

const TARGET_REASON_PREFERENCE: Record<
  WorktreeDiscardTargetKind,
  readonly WorktreeDiscardCause[]
> = {
  'git-quarantine': ['pending-checkout-quarantine', 'stranded-removal-journal'],
  'recreated-checkout-path': [
    'pending-checkout-quarantine',
    'stranded-removal-journal',
  ],
  'live-checkout': ['stranded-removal-journal', 'source-gone'],
  'files-only-recovery': ['stranded-removal-journal', 'source-gone'],
  // CAN-5338: described by `retained-archive-discard.ts`, never here.
  'retained-archive': ['source-gone', 'archive-recovery-unverified'],
};

/** The cause a target blocks under: the most specific one present. */
function targetReason(
  kind: WorktreeDiscardTargetKind,
  causes: readonly WorktreeDiscardCause[],
): WorktreeDiscardCause {
  if (causes.includes('interrupted-discard')) return 'interrupted-discard';
  return (
    TARGET_REASON_PREFERENCE[kind].find((cause) => causes.includes(cause)) ??
    causes[0] ??
    'stranded-removal-journal'
  );
}

function allowedRootOf(
  kind: WorktreeDiscardTargetKind,
  workspaceId: string,
): string {
  return kind === 'files-only-recovery'
    ? getArchivedContainersRootDir(workspaceId)
    : getWorkspaceWorktreesRootDir(workspaceId);
}

async function describeRepositories(
  target: string,
  sources: PlannedSource[],
): Promise<NonNullable<WorktreeDiscardTarget['repositories']>> {
  const repositories: NonNullable<WorktreeDiscardTarget['repositories']> = [];
  for (const source of sources) {
    const path =
      source.relativePath === '.' ? target : join(target, source.relativePath);
    const present = await lstatOrNull(path).catch(() => null);
    if (!present?.isDirectory()) continue;
    repositories.push({
      repoId: source.repoId,
      relativePath: source.relativePath,
      ...(source.state === 'available'
        ? { uncommittedChanges: await readUncommittedChanges(path) }
        : {}),
    });
  }
  return repositories;
}

interface WorktreeDiscardDescribeOptions {
  readonly recovery?: WorktreeRecoveryRequest;
  /** Enumeration already has the diagnosis; it only needs Discard admission. */
  readonly includeRecoveryDiagnosis?: boolean;
  /**
   * CAN-5337: describe as if the project's interrupted deletion were already
   * superseded; for the project-level description only, after it verified
   * that journal. A discard never takes it: it refuses until that journal is
   * gone, and the description's token does not cover it.
   */
  readonly ignoreInterruptedDeletion?: boolean;
  /**
   * CAN-5338: with no row and no unfinished journal, describe the retained
   * archive of this id instead of refusing `not-found`. Only a caller that
   * renders its targets opts in; without it nothing here changes.
   */
  readonly retainedArchives?: boolean;
}

/**
 * The container of this worktree's archive artifacts. An interrupted discard
 * binds the container it recorded among its owned paths, which it may already
 * have moved aside; otherwise `archivedContainerIdOfWorktree` decides.
 */
function discardContainerIdOf(
  workspaceId: string,
  worktreeId: string,
  captured: CapturedWorktreeKeys,
  unfinished: DestructiveRecoveryRecord | null,
): Promise<string> {
  return runWithCapturedWorktreeKeys(captured, () => {
    if (unfinished && isWorktreeDiscardRecord(unfinished)) {
      const recorded = worktreeSavedReferences(workspaceId, worktreeId).find(
        (reference) =>
          unfinished.ownedPaths.some(
            (owned) =>
              owned.path === getArchivedContainerDir(workspaceId, reference),
          ),
      );
      return recorded !== undefined
        ? Promise.resolve(recorded)
        : archivedContainerIdOfWorktree(workspaceId, worktreeId);
    }
    return archivedContainerIdOfWorktree(workspaceId, worktreeId, unfinished);
  });
}

/** The read-only description, also the discard's binding (CAN-5334 §2). */
export async function inspectWorktreeDiscard(
  workspaceId: string,
  worktreeId: string,
  options: WorktreeDiscardDescribeOptions = {},
): Promise<Inspection> {
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  // Discard targets broken removals, which can be inspected before anything
  // read this project's manifest; the manifest names the checkout root.
  await loadWorkspaceWorktreeCheckoutRoot(workspaceId);
  const base: Omit<WorktreeDiscardDescription, 'confirmation'> = {
    version: 1,
    workspaceId,
    worktreeId,
    createdAt: '',
    status: 'refused',
    causes: [],
    sources: [],
    targets: [],
    alsoDeleted: [],
    preserved: ['source-working-files', 'branches'],
    mayRemain: [],
  };
  const refuse = (
    reason: WorktreeDiscardRefusal,
    extra: Partial<Omit<WorktreeDiscardDescription, 'confirmation'>> = {},
    retry?: WorktreeDiscardRetry,
  ): Inspection =>
    finish({
      ...base,
      ...extra,
      status: 'refused',
      refusal: { reason, ...(retry ? { retry } : {}) },
    });
  if (!isWritableScope(workspaceId)) return refuse('read-only-scope');

  let journal: DestructiveRecoveryRecord | null;
  try {
    journal = await readDestructiveRecovery(workspaceId, worktreeId);
  } catch {
    return refuse('evidence-unreadable');
  }
  const unfinished =
    journal !== null && journal.state !== 'completed' ? journal : null;
  let list: Awaited<ReturnType<typeof readWorkspaceWorktreesDetailed>>;
  try {
    list = await readWorkspaceWorktreesDetailed(workspaceId, {
      persistRemovalCleanup: false,
    });
  } catch {
    return refuse('list-unreadable');
  }
  if (list.authority !== 'ok' && list.authority !== 'absent')
    return refuse('list-unreadable');
  const row = list.worktrees.find((worktree) => worktree.uuid === worktreeId);
  const interrupted =
    unfinished !== null && isWorktreeDiscardRecord(unfinished)
      ? unfinished
      : null;
  if (!row && unfinished === null && options.retainedArchives === true) {
    const retained = await inspectRetainedArchiveDiscard(
      workspaceId,
      worktreeId,
      options,
    );
    return {
      description: retained.description,
      ...(retained.plan ? { retained: retained.plan } : {}),
    };
  }
  if (!row && !(interrupted && isMissingRowResume(interrupted)))
    return refuse('not-found');
  // A journal without captured keys predates them: its saved ID, the old
  // name, was then both the storage key and the checkout name.
  const interruptedKeyFallback = interrupted?.worktreeId ?? worktreeId;
  const captured: CapturedWorktreeKeys = interrupted
    ? {
        workspaceId,
        worktreeId,
        storageKey:
          interrupted.capturedKeys?.storageKey ?? interruptedKeyFallback,
        checkoutName:
          interrupted.capturedKeys?.checkoutName ?? interruptedKeyFallback,
      }
    : row
      ? captureWorktreeKeys(workspaceId, row)
      : {
          workspaceId,
          worktreeId,
          storageKey: worktreeId,
          checkoutName: worktreeId,
        };
  // Inspection decides whether the checkout is gone, so a project whose
  // manifest can't name the checkout root is checked under both roots.
  const { canonicalPath, quarantinePath } = await runWithCapturedWorktreeKeys(
    captured,
    async () => {
      const canonicalPath = resolve(
        await resolveWorkspaceWorktreeDir(workspaceId, worktreeId),
      );
      return {
        canonicalPath,
        quarantinePath: quarantinePathOf(canonicalPath),
      };
    },
  );
  let containerId: string;
  try {
    containerId = await discardContainerIdOf(
      workspaceId,
      worktreeId,
      captured,
      unfinished,
    );
  } catch {
    return refuse('evidence-unreadable');
  }
  const createdAt = row?.createdAt ?? interrupted?.createdAt ?? '';
  const known = { createdAt };
  // Non-exact probes retain sidebar admission; only an exact review binds an operation.
  if (
    options.recovery?.operationId !== undefined &&
    options.recovery.expectedCreatedAt !== null
  ) {
    if (options.recovery.expectedCreatedAt !== createdAt)
      return refuse('other-incarnation', known);
    if (options.recovery.operationId !== journal?.operationId)
      return refuse('evidence-mismatch', known);
  }
  if (unfinished && unfinished.createdAt !== createdAt)
    return refuse('other-incarnation', known);
  if (unfinished && !isDestructiveRecoveryOwnerless(unfinished))
    return refuse('busy', known);

  let config: WorkspaceConfigFile;
  try {
    const detail = await readWorkspaceConfigDetailed(workspaceId);
    if (detail.authority !== 'ok')
      return refuse('configuration-unreadable', known);
    config = detail.config;
  } catch {
    return refuse('configuration-unreadable', known);
  }
  if (config.type === 'cowork') return refuse('unsupported-workspace', known);
  if (config.type === 'single-repo' && !config.repoPath)
    return refuse('configuration-unreadable', known);
  try {
    // Every scanner parses every journal; an unreadable one refuses here too.
    await readWorkspaceDestructiveRecoveries(workspaceId);
    if (
      options.ignoreInterruptedDeletion !== true &&
      (await hasUnfinishedWorkspaceDeletion(workspaceId))
    )
      return refuse('project-deletion-pending', known);
  } catch {
    return refuse('evidence-unreadable', known);
  }

  // Without its row, a resume names only the sources its journal recorded.
  const worktree: WorktreeData = row ?? {
    uuid: worktreeId,
    displayName: interrupted?.capturedKeys?.checkoutName ?? worktreeId,
    branchName: '',
    createdAt,
  };
  const scope = !row && interrupted ? missingRowSourceScope(interrupted) : null;
  let sources: PlannedSource[];
  try {
    sources = await classifySources(workspaceId, worktree, config, scope);
  } catch {
    return refuse('configuration-unreadable', known);
  }
  const described = { ...base, ...known, sources: publicSources(sources) };
  // A checkout or quarantine lists its repositories and their dirty flags,
  // which the confirmation then binds, on a resume too.
  const publicTargetOf = async (
    target: PlannedTarget,
    reason: WorktreeDiscardCause,
  ): Promise<WorktreeDiscardTarget> => ({
    kind: target.kind,
    path: target.location,
    identity: target.identity,
    identityVerified: target.kind === 'recreated-checkout-path',
    reason,
    ...(target.kind === 'files-only-recovery'
      ? {}
      : { repositories: await describeRepositories(target.location, sources) }),
  });
  const targetOf = (
    kind: WorktreeDiscardTargetKind,
    path: string,
    identity: string,
  ): PlannedTarget => ({
    kind,
    path,
    asidePath: discardAsidePathOf(path, captured.checkoutName, kind),
    location: path,
    identity,
    allowedRoot: allowedRootOf(kind, workspaceId),
  });
  const deletedData: WorktreeDiscardDescription['alsoDeleted'] = [
    'chats',
    'plans',
    'attachments',
    'cost-history',
  ];

  if (interrupted) {
    // §1.14: the discard journal and the superseded copy are the only
    // evidence; half-removed domain journals are never re-read.
    const targets: PlannedTarget[] = [];
    for (const owned of interrupted.ownedPaths) {
      const kind = targetKindOfOwnedPath(
        owned.path,
        { canonicalPath, quarantinePath },
        workspaceId,
        containerId,
        interrupted,
      );
      const asidePath = kind
        ? discardAsidePathOf(owned.path, captured.checkoutName, kind)
        : null;
      let actual: string | null;
      let aside: string | null;
      try {
        actual = await readDirectoryStatIdentity(owned.path);
        aside = asidePath ? await readDirectoryStatIdentity(asidePath) : null;
      } catch {
        return refuse('unverifiable-target', described);
      }
      if (actual === null && aside === null) continue;
      // Moved aside by the interrupted removal, or still in place; never both.
      const expected = owned.identity;
      if (
        expected === null ||
        (actual !== null &&
          !matchesDiscardDirectoryIdentity(expected, actual)) ||
        (aside !== null && !matchesDiscardDirectoryIdentity(expected, aside))
      )
        return refuse('unverifiable-target', described);
      const observed = aside ?? actual;
      if (!kind || !asidePath || observed === null) continue;
      targets.push({
        // Historical admission is tolerant; execution binds to today's exact observation.
        ...targetOf(kind, owned.path, observed),
        location: aside !== null ? asidePath : owned.path,
      });
    }
    const plan: DiscardPlan = {
      createdAt,
      row: row ?? null,
      captured,
      resume: interrupted,
      targets,
      protectedPaths: [],
      sources,
      canonicalPath,
      quarantinePath,
      containerId,
    };
    const resumedTargets: WorktreeDiscardTarget[] = [];
    for (const target of targets)
      resumedTargets.push(await publicTargetOf(target, 'interrupted-discard'));
    // Read only to name the refs that may remain, never to refuse (§1.14).
    // Once the recovery data's removal started, an absent descriptor may have
    // named refs too.
    const read = await readGitRefEvidence(workspaceId, containerId);
    let { evidence } = read;
    if (
      evidence.state === 'absent' &&
      interrupted.steps.some(
        (step) => step.phase === 'discard:target:files-only-recovery',
      )
    )
      evidence = { state: 'unknown' };
    const gitCleanupDone = interrupted.steps.some(
      (step) => step.phase === 'discard:git-cleanup' && step.state === 'done',
    );
    return finish(
      {
        ...described,
        status: 'discardable',
        causes: ['interrupted-discard'],
        targets: resumedTargets,
        alsoDeleted: [
          ...deletedData,
          ...(targets.some((target) => target.kind === 'files-only-recovery')
            ? (['retained-payload-copy'] as const)
            : []),
        ],
        mayRemain: gitResidueOf(
          await predictGitCleanup(
            sources,
            recordedRefsOf(read.descriptor, workspaceId, containerId),
            { canonicalPath, quarantinePath },
            recordedGitCleanup(interrupted),
          ),
          evidence,
          gitCleanupDone ? recordedGitCleanup(interrupted) : undefined,
        ),
      },
      plan,
    );
  }
  if (!row) return refuse('not-found', described);

  let descriptor: ArchivedGitStagedDescriptor | null;
  let recoveryJournal: Awaited<
    ReturnType<typeof readArchivedContainerRecoveryJournal>
  >;
  let canonical: Stats | null;
  let quarantine: Stats | null;
  let container: Stats | null;
  let manifestPresent: boolean;
  let asideOccupied: boolean;
  try {
    descriptor = await readArchivedGitStagedDescriptor(
      workspaceId,
      containerId,
      {
        readOnly: true,
        recoveryOnly: true,
      },
    );
    recoveryJournal = await readArchivedContainerRecoveryJournal(
      workspaceId,
      containerId,
    );
    [canonical, quarantine, container] = await Promise.all([
      lstatOrNull(canonicalPath),
      lstatOrNull(quarantinePath),
      lstatOrNull(getArchivedContainerDir(workspaceId, containerId)),
    ]);
    manifestPresent =
      (await lstatOrNull(
        getArchivedContainerManifestPath(workspaceId, containerId),
      )) !== null;
    const asides = await Promise.all(
      REMOVAL_ORDER.map((kind) =>
        lstatOrNull(
          discardAsidePathOf(
            kind === 'files-only-recovery'
              ? getArchivedContainerDir(workspaceId, containerId)
              : kind === 'git-quarantine'
                ? quarantinePath
                : canonicalPath,
            captured.checkoutName,
            kind,
          ),
        ),
      ),
    );
    asideOccupied = asides.some((aside) => aside !== null);
  } catch {
    return refuse('evidence-unreadable', described);
  }
  // Only an interrupted discard leaves an aside; any other occupant is foreign.
  if (asideOccupied) return refuse('unverifiable-target', described);
  const teardown = descriptor?.teardown;
  if (
    (teardown &&
      (resolve(teardown.canonicalPath) !== canonicalPath ||
        resolve(teardown.quarantinePath) !== quarantinePath)) ||
    (recoveryJournal && recoveryJournal.createdAt !== createdAt) ||
    descriptor?.repositories.some((repository) => {
      // A repointed source disagrees with its capture: conservative refusal.
      const source = sources.find(
        (candidate) => candidate.repoId === repository.repoId,
      );
      return (
        !source ||
        resolve(source.path) !== resolve(repository.referenceRepoPath)
      );
    }) === true
  )
    return refuse('evidence-mismatch', described);

  if (manifestPresent) {
    // Q4 A: a committed archive is F's (CAN-5345), or its verified cleanup's.
    const manifest = await readArchivedContainerManifestIncludingExpired(
      workspaceId,
      containerId,
    ).catch(() => null);
    if (
      unfinished &&
      (manifest?.version === 2 || manifest?.version === 3) &&
      manifest.kind === 'worktree' &&
      manifest.createdAt === createdAt &&
      (await canFinishArchiveCleanup(unfinished, createdAt, manifest.version))
    )
      return refuse('retry-available', described, 'finish-archive-cleanup');
    return refuse('retained-archive', described);
  }
  if (sources.some((source) => source.state === 'unverified'))
    return refuse('source-unverified', described);

  const causes: WorktreeDiscardCause[] = [];
  if (unfinished) causes.push('stranded-removal-journal');
  const recordedCheckoutEntry = unfinished?.ownedPaths.find(
    (owned) => owned.path === canonicalPath,
  );
  const recordedCheckout = recordedCheckoutEntry?.identity;
  const quarantineIdentity = quarantine ? statIdentity(quarantine) : null;
  const recordedQuarantine = teardown?.quarantineIdentity;
  const quarantineBound =
    quarantine !== null &&
    quarantine.isDirectory() &&
    !quarantine.isSymbolicLink() &&
    ((recordedCheckout != null &&
      matchesDiscardDirectoryIdentity(
        recordedCheckout,
        quarantineIdentity ?? '',
      )) ||
      (recordedQuarantine !== undefined &&
        matchesRecordedDirectoryIdentity(
          directoryStatIdentity(recordedQuarantine),
          directoryStatIdentity(quarantine),
          hostOperatingSystem(),
        ) &&
        // Q5 A: without a journal, only a quarantine entered by this incarnation.
        (unfinished !== null ||
          (teardown !== undefined &&
            Date.parse(teardown.enteredAt) >= Date.parse(createdAt)))));
  if (quarantine && !quarantineBound)
    return refuse('unverifiable-target', described);
  if (teardown?.phase === 'quarantine-pending' && quarantine)
    causes.push('pending-checkout-quarantine');
  const someGone = sources.some(
    (source) =>
      source.state === 'gone-absent' ||
      source.state === 'gone-not-a-repository',
  );
  if (
    someGone &&
    (await isWorktreeArchiveSourceUnavailable(workspaceId, row, config.type))
  )
    causes.push('source-gone');

  let verifyAtDiscard: WorktreeDiscardDescription['verifyAtDiscard'];
  if (unfinished) {
    // Source admission (CAN-5158) and owned-path guards can refuse that redo.
    // CAN-5717 admission alone must not hide an existing discard escape hatch.
    // CAN-6776: a capture that keeps failing must not lose discard either.
    if (
      canResumeInterruptedArchive(unfinished) &&
      !isInterruptedArchiveGitCapture(unfinished) &&
      (await areOwnedPathsUnreplaced(unfinished).catch(() => false)) &&
      !causes.includes('source-gone')
    )
      return refuse('retry-available', described, 'remove-worktree');
    if (isResumableChildArchiveFailure(unfinished, 'workspace-delete')) {
      const redoRefused =
        !(await areOwnedPathsUnreplaced(unfinished).catch(() => false)) ||
        (teardown?.phase === 'quarantine-pending' &&
          (canonical !== null) === (quarantine !== null)) ||
        causes.includes('source-gone');
      if (!redoRefused) {
        if (
          teardown?.phase === 'quarantine-pending' &&
          quarantine !== null &&
          canonical === null
        )
          verifyAtDiscard = 'quarantine-against-snapshots';
        else return refuse('retry-available', described, 'delete-project');
      }
    }
  }
  if (causes.length === 0) return refuse('no-broken-removal', described);

  const targets: PlannedTarget[] = [];
  const protectedPaths: DiscardPlan['protectedPaths'] = [];
  if (canonical) {
    if (!canonical.isDirectory() || canonical.isSymbolicLink())
      return refuse('unverifiable-target', described);
    if (quarantine) {
      // Q3 B: a real directory recreated at the managed checkout path, inside
      // the app's workspace root, with a verified CAN-5024 identity.
      const [parent, root, project] = await Promise.all([
        realpath(dirname(canonicalPath)),
        realpath(getWorkspaceWorktreesRootDir(workspaceId)),
        realpath(getWorkspaceDir(workspaceId)),
      ]).catch(() => [null, null, null]);
      const identity = await probeProtectedPathIdentity(
        canonicalPath,
        workspaceId,
      ).catch(() => null);
      if (
        parent === null ||
        parent !== root ||
        project === null ||
        !isPathInside(project, join(parent, basename(canonicalPath))) ||
        identity === null ||
        !isVerifiedProtectedPathIdentity(identity) ||
        identity !== statIdentity(canonical)
      )
        return refuse('unverifiable-target', described);
      targets.push(
        targetOf('recreated-checkout-path', canonicalPath, identity),
      );
    } else {
      // A journal binds the checkout it recorded; never a later occupant, nor
      // one where it recorded none.
      if (
        recordedCheckoutEntry !== undefined &&
        (recordedCheckout == null ||
          !matchesDiscardDirectoryIdentity(
            recordedCheckout,
            statIdentity(canonical),
          ))
      )
        return refuse('unverifiable-target', described);
      targets.push(
        targetOf('live-checkout', canonicalPath, statIdentity(canonical)),
      );
    }
  } else protectedPaths.push({ path: canonicalPath, identity: null });
  if (quarantine && quarantineIdentity)
    targets.push(
      targetOf('git-quarantine', quarantinePath, quarantineIdentity),
    );
  if (container) {
    if (!container.isDirectory() || container.isSymbolicLink())
      return refuse('unverifiable-target', described);
    targets.push(
      targetOf(
        'files-only-recovery',
        getArchivedContainerDir(workspaceId, containerId),
        statIdentity(container),
      ),
    );
  }

  const publicTargets: WorktreeDiscardTarget[] = [];
  for (const target of targets)
    publicTargets.push(
      await publicTargetOf(target, targetReason(target.kind, causes)),
    );
  const plan: DiscardPlan = {
    createdAt,
    row,
    captured,
    ...(unfinished ? { supersede: unfinished } : {}),
    targets,
    protectedPaths,
    sources,
    canonicalPath,
    quarantinePath,
    containerId,
  };
  return finish(
    {
      ...described,
      status: 'discardable',
      causes,
      targets: publicTargets,
      alsoDeleted: [
        ...deletedData,
        ...(container ? (['retained-payload-copy'] as const) : []),
      ],
      mayRemain: gitResidueOf(
        await predictGitCleanup(
          sources,
          recordedRefsOf(descriptor, workspaceId, containerId),
          { canonicalPath, quarantinePath },
        ),
        gitRefEvidenceOf(descriptor),
      ),
      ...(verifyAtDiscard ? { verifyAtDiscard } : {}),
    },
    plan,
  );
}

/** Read-only. Its CAN-5024 probe of a recreated path creates and removes `.w5-birth-order-*`. */
export async function describeWorktreeDiscard(
  workspaceId: string,
  worktreeId: string,
  options?: WorktreeDiscardDescribeOptions,
): Promise<WorktreeDiscardDescription> {
  const description = inspectWorktreeDiscard(
    workspaceId,
    worktreeId,
    options,
  ).then((inspection) => inspection.description);
  if (!options?.recovery) return description;
  if (options.includeRecoveryDiagnosis === false)
    return description.catch(() =>
      unavailableDiscardDescription(workspaceId, worktreeId),
    );
  return withDiscardRecoveryDiagnosis(
    workspaceId,
    worktreeId,
    options.recovery,
    description,
  );
}

/** Recovery is an optional desktop projection. A failed inspection never
 * authorizes discard or retries inspection against a different host. */
export async function withDiscardRecoveryDiagnosis(
  workspaceId: string,
  worktreeId: string,
  recovery: WorktreeRecoveryRequest,
  inspection: Promise<WorktreeDiscardDescription>,
): Promise<WorktreeDiscardDescription> {
  const description = await inspection.catch(() =>
    unavailableDiscardDescription(workspaceId, worktreeId),
  );
  const request = { workspaceId, worktreeId, ...recovery };
  return {
    ...description,
    recovery: await describeWorktreeRecovery(request, description).catch(() =>
      recoveryFromRefusal(request),
    ),
  };
}

/**
 * The worker moves the target to its aside before removing it, so a directory
 * that reoccupies the path during the walk is never reached (review r1
 * finding 1). A retry after a crash between the move and the removal finds the
 * target at its aside and finishes it there.
 */
export async function removeTarget(
  workspaceId: string,
  worktreeId: string,
  createdAt: string,
  target: PlannedTarget,
): Promise<void> {
  const [actual, aside] = await Promise.all([
    readDirectoryStatIdentity(target.path),
    readDirectoryStatIdentity(target.asidePath),
  ]);
  if (actual === null && aside === null) return;
  const expected = statIdentityOf(target.identity);
  const expectedIdentity = parseStatIdentity(expected);
  if (
    (actual !== null && actual !== expected) ||
    (aside !== null && aside !== expected) ||
    !expectedIdentity
  )
    throw new Error('A discard target changed identity; it was preserved.');
  await runArchiveIoRequest({
    version: 1,
    type: 'remove-directory',
    requestId: randomUUID(),
    operationId: `discard:${workspaceId}:${worktreeId}:${target.kind}`,
    projectId: workspaceId,
    containerId: worktreeId,
    expectedCreatedAt: createdAt,
    input: {
      path: target.path,
      allowedRoot: target.allowedRoot,
      expectedIdentity,
      asidePath: target.asidePath,
    },
  });
}

/** Read-only and never refusing: an unreadable descriptor is `unknown` evidence. */
async function readGitRefEvidence(
  workspaceId: string,
  containerId: string,
): Promise<{
  evidence: GitRefEvidence;
  descriptor: ArchivedGitStagedDescriptor | null;
}> {
  try {
    const descriptor = await readArchivedGitStagedDescriptor(
      workspaceId,
      containerId,
      { readOnly: true, recoveryOnly: true },
    );
    return { evidence: gitRefEvidenceOf(descriptor), descriptor };
  } catch {
    return { evidence: { state: 'unknown' }, descriptor: null };
  }
}

interface GitCleanupResult {
  error?: string;
  repoId: string;
  outcome: GitCleanupOutcome;
}

/**
 * Best effort and never `cleanupRequired`: Git's own entries for the removed
 * paths and this container's snapshot refs, in the recorded repository only,
 * from the configured path. It deletes only refs equal to the host-derived
 * name (`recordedRefsOf`); never branches, `prune` or `worktree remove
 * --force`. Each source's outcome comes from its facts alone.
 */
export async function cleanUpGitMetadata(
  workspaceId: string,
  worktreeId: string,
  plan: DiscardPlan,
): Promise<GitCleanupResult[]> {
  const { evidence, descriptor } = await readGitRefEvidence(
    workspaceId,
    plan.containerId,
  );
  const earlier = plan.resume
    ? recordedGitCleanup(plan.resume)
    : new Map<string, GitCleanupOutcome>();
  const recordedOf = recordedRefsOf(descriptor, workspaceId, plan.containerId);
  const results: GitCleanupResult[] = [];
  for (const source of plan.sources) {
    const recorded = recordedOf(source.repoId);
    const checkouts = registeredCheckoutsOf(source, plan);
    const {
      observed,
      gitCommonDir,
      error: observationError,
    } = await observeGitSource(
      source,
      recorded,
      plan,
      earlier.get(source.repoId) === 'cleaned',
    );
    const facts = gitCleanupFactsBefore(observed);
    let failure = observationError;
    if (gitCleanupRuns(observed) && gitCommonDir !== null) {
      try {
        await removeAbsentWorktreeRegistrations(gitCommonDir, checkouts);
        facts.registrationsRemoved = !(await hasWorktreeRegistration(
          gitCommonDir,
          checkouts,
        ));
        for (const repository of recorded.own) {
          // Verifies the ref is absent afterwards, or throws.
          await deleteArchivedContainerSnapshotRef({
            repoPath: source.path,
            refName: repository.snapshotRef,
            expectedCommit: repository.worktreeSnapshotCommit,
          });
          facts.refsDeleted += 1;
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        facts.gitFailed = true;
      }
    }
    const outcome = gitCleanupOutcomeOf(evidence, facts);
    if (outcome === 'failed') {
      failure ??= !facts.registrationsRemoved
        ? 'Git registration remains after targeted cleanup'
        : 'Snapshot refs could not be safely removed';
      logMainProcessWarn('Worktree discard Git metadata cleanup failed', {
        workspaceId,
        worktreeId,
        repoId: source.repoId,
        error: failure,
      });
    }
    results.push({
      ...(failure ? { error: failure.slice(0, 4096) } : {}),
      repoId: source.repoId,
      outcome,
    });
  }
  return results;
}

/**
 * The user-only discard (CAN-5334), orchestrated by core-runtime (CAN-4098
 * L6b-1). Resolves with a typed refusal instead of throwing one; an
 * unexpected failure still rejects. `source` records which user interface
 * asked.
 */
export async function discardWorktree(request: {
  workspaceId: string;
  worktreeId: string;
  confirmation: string;
  source: WorktreeDiscardSourceInterface;
  /** CAN-5338: the confirmed description lists a retained archive. */
  retainedArchives?: boolean;
}): Promise<WorktreeDiscardResult> {
  const { workspaceId, worktreeId, confirmation } = request;
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  const { electronDiscardPorts } = await import('./worktree-removal-host');
  return discardWorktreeInCore(electronDiscardPorts(), {
    workspaceId,
    worktreeId,
    confirmation,
    ...(request.retainedArchives === true ? { retainedArchives: true } : {}),
  });
}

/** A refusal of an archive or delete that the discard description travels with. */
export function isDiscardDescribedArchiveRefusal(error: unknown): boolean {
  return (
    error instanceof WorktreeArchiveRefusedError ||
    (error instanceof W5CommitRefusedError &&
      error.reason === 'recovery-required')
  );
}

const INTERRUPTED_ARCHIVE_REFUSAL =
  'An interrupted archive needs manual recovery. Preserve its remaining checkout, retained payload and journals.';

/**
 * A failure of this worktree's own archive or delete whose journal, as saved,
 * is still that failure's, recovery-required and owned by no running
 * lifecycle. The failure's remembered copy predates its recovery-required
 * save, so the saved journal decides. A retry resumes such a capture, so
 * without this a persistent failure never reaches the typed path.
 */
async function isStrandedOwnLifecycleFailure(
  error: unknown,
  request: { workspaceId: string; worktreeId: string },
  expectedCreatedAt: string | undefined,
): Promise<boolean> {
  const failed = destructiveFailureRecord(error);
  if (failed === undefined || expectedCreatedAt === undefined) return false;
  const record = await readDestructiveRecovery(
    request.workspaceId,
    request.worktreeId,
  ).catch(() => null);
  return (
    record !== null &&
    record.operationId === failed.operationId &&
    record.state === 'recovery-required' &&
    (record.operation === 'worktree-archive' ||
      record.operation === 'worktree-delete') &&
    record.workspaceId === request.workspaceId &&
    record.worktreeId !== undefined &&
    worktreeSavedReferences(request.workspaceId, request.worktreeId).includes(
      record.worktreeId,
    ) &&
    record.createdAt === expectedCreatedAt &&
    isDestructiveRecoveryOwnerless(record)
  );
}

/** A refused shape for legacy clients when secondary inspection itself fails. */
function unavailableDiscardDescription(
  workspaceId: string,
  worktreeId: string,
): WorktreeDiscardDescription {
  return {
    version: 1,
    workspaceId,
    worktreeId,
    createdAt: '',
    status: 'refused',
    refusal: { reason: 'evidence-unreadable' },
    causes: [],
    sources: [],
    targets: [],
    alsoDeleted: [],
    preserved: [],
    mayRemain: [],
    confirmation: 'unavailable',
  };
}

/** Opted-in recovery-required refusals always resolve; legacy calls still throw. */
export async function withTypedArchiveRefusal<
  T extends ArchiveWorktreeResponse,
>(
  request: {
    typedRefusal?: boolean;
    workspaceId: string;
    worktreeId: string;
    archiveTrigger?: ArchiveTrigger;
    intent?: WorktreeRecoveryRequest['intent'];
    expectedCreatedAt?: string;
  },
  run: () => Promise<T>,
  describe: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<WorktreeDiscardDescription> = describeWorktreeDiscard,
): Promise<
  T | (ArchiveWorktreeResponse & { refusal: WorktreeArchiveTypedRefusal })
> {
  return withArchiveFailureTelemetry(request, async () => {
    const attentionGenerations = await captureAutoDeleteAttention(
      request.workspaceId,
    ).catch((error: unknown) => {
      logMainProcessWarn('Could not read Auto Delete attention', error);
      return [];
    });
    // Committed cleanup may remove the row before refusing; capture its incarnation first.
    const expectedCreatedAt =
      request.expectedCreatedAt ??
      (await readWorkspaceWorktreesDetailed(request.workspaceId, {
        persistRemovalCleanup: false,
      })
        .then((list) =>
          list.authority === 'ok'
            ? list.worktrees.find((row) =>
                isSavedReferenceOfWorktreeRow(row, request.worktreeId),
              )?.createdAt
            : undefined,
        )
        .catch(() => undefined));
    try {
      const result = await run();
      if (result.success && expectedCreatedAt)
        await resolveAutoDeleteAttention(
          request.workspaceId,
          request.worktreeId,
          expectedCreatedAt,
          false,
          attentionGenerations,
        ).catch((error: unknown) =>
          logMainProcessWarn('Could not resolve Auto Delete attention', error),
        );
      return result;
    } catch (error) {
      const refusedRecoveryRequired =
        error instanceof W5CommitRefusedError &&
        error.reason === 'recovery-required';
      const stranded =
        request.typedRefusal === true &&
        !refusedRecoveryRequired &&
        !isDiscardDescribedArchiveRefusal(error) &&
        (await isStrandedOwnLifecycleFailure(
          error,
          request,
          expectedCreatedAt,
        ));
      const recoveryRequired = refusedRecoveryRequired || stranded;
      const recoveryRequest: WorktreeRecoveryContext = {
        workspaceId: request.workspaceId,
        worktreeId: request.worktreeId,
        intent: request.intent ?? 'archive',
        expectedCreatedAt: expectedCreatedAt ?? null,
      };
      const fallback = recoveryFromRefusal(recoveryRequest, error);
      const discard = await describe(
        request.workspaceId,
        request.worktreeId,
      ).catch(() => null);
      const offered =
        request.typedRefusal === true &&
        isDiscardDescribedArchiveRefusal(error) &&
        discard?.status === 'discardable';
      recordArchiveRefusal(error, discard, offered);
      if (!offered && !(request.typedRefusal === true && recoveryRequired))
        throw error;
      const described =
        discard ??
        unavailableDiscardDescription(request.workspaceId, request.worktreeId);
      const recovery = recoveryRequired
        ? await describeWorktreeRecovery(
            recoveryRequest,
            described,
            error,
          ).catch(() => fallback)
        : undefined;
      // Legacy classifiers must keep an unreadable journal on its review route,
      // even if a concurrent repair made a secondary discard inspect eligible.
      const journalReview = recovery?.destination.kind === 'journal-review';
      if (journalReview) recordArchiveRefusal(error, discard, false);
      return {
        success: false,
        warnings: [],
        refusal: {
          reason:
            error instanceof WorktreeArchiveRefusedError ||
            error instanceof W5CommitRefusedError
              ? error.reason
              : 'recovery-required',
          message:
            recovery?.destination.kind === 'journal-review'
              ? recovery.destination.reason === 'unreadable-entry'
                ? LIFECYCLE_JOURNAL_UNREADABLE_REFUSAL
                : LIFECYCLE_JOURNAL_DIRECTORY_UNREADABLE_REFUSAL
              : stranded
                ? INTERRUPTED_ARCHIVE_REFUSAL
                : error instanceof Error
                  ? error.message
                  : String(error),
          discard: journalReview
            ? unavailableDiscardDescription(
                request.workspaceId,
                request.worktreeId,
              )
            : described,
          ...(recovery ? { recovery } : {}),
        },
      };
    }
  });
}
