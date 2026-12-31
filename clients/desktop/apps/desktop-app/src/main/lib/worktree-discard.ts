import { journalComparisonPath } from '@canopy/core-runtime/node/worktree/discard-paths';
import {
  matchesRecordedDirectoryIdentity,
  directoryStatIdentity,
} from '@canopy/core-runtime/node/w5/recorded-directory-identity';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { discardWorktreeInCore } from '@canopy/core-runtime/node/w5/worktree-removal';
import {
  REMOVAL_ORDER,
  discardKeyRefusal,
  missingRowSourceScope,
  recordedGitCleanup,
  refusedQuarantineContents,
  savedKeysDifferFromRow,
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
import { runArchiveIoRequest } from '../archive/desktop-archive-io-runner';
import {
  assertRemovalAuthorized,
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
  discardTargetDisplayPath,
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
  getArchivedContainersRootDir,
  getDataDir,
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
} from '@canopy/core-runtime/node/git/worktree-registration-removal';
import {
  inspectRetainedArchiveDiscard,
  type RetainedArchivePlan,
} from './retained-archive-discard';
import {
  classifyWorktreeSource,
  isGitUsable,
  readUncommittedChanges,
} from './worktree-source-classification';

export type WorktreeDiscardSourceInterface = 'desktop-ui' | 'portal-ui';

interface PlannedTarget {
  kind: WorktreeDiscardTargetKind;
  path: string;
  asidePath: string;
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

interface RecordedRefs {
  own: RecordedRepository[];
  foreign: number;
}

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

function registeredCheckoutsOf(
  source: PlannedSource,
  paths: CheckoutPaths,
): string[] {
  return [paths.canonicalPath, paths.quarantinePath].map((root) =>
    source.relativePath === '.' ? root : join(root, source.relativePath),
  );
}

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
  supersede?: DestructiveRecoveryRecord;
  resume?: DestructiveRecoveryRecord;
  targets: PlannedTarget[];
  protectedPaths: { path: string; identity: null }[];
  sources: PlannedSource[];
  canonicalPath: string;
  quarantinePath: string;
  containerId: string;
}

export interface Inspection {
  description: WorktreeDiscardDescription;
  plan?: DiscardPlan;
  retained?: RetainedArchivePlan;
}

function quarantinePathOf(canonicalPath: string): string {
  return join(
    dirname(canonicalPath),
    `.${basename(canonicalPath)}.archive-quarantine`,
  );
}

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

function isMissingRowResume(record: DestructiveRecoveryRecord): boolean {
  return record.steps.some((step) => step.phase === 'canonical-row-removal');
}

function targetOfOwnedPath(
  path: string,
  plan: Pick<DiscardPlan, 'canonicalPath' | 'quarantinePath'>,
  workspaceId: string,
  containerId: string,
  ownedPaths: DestructiveRecoveryRecord['ownedPaths'],
): Pick<PlannedTarget, 'kind' | 'path'> | null {
  if (path === plan.quarantinePath)
    return { kind: 'git-quarantine', path: plan.quarantinePath };
  const container = getArchivedContainerDir(workspaceId, containerId);
  if (path === container)
    return { kind: 'files-only-recovery', path: container };
  if (path !== plan.canonicalPath) return null;
  const hasQuarantine = ownedPaths.some(
    (owned) => owned.path === plan.quarantinePath && owned.identity !== null,
  );
  return {
    kind: hasQuarantine ? 'recreated-checkout-path' : 'live-checkout',
    path: plan.canonicalPath,
  };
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
  'retained-archive': ['source-gone', 'archive-recovery-unverified'],
};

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
  readonly includeRecoveryDiagnosis?: boolean;
  readonly ignoreInterruptedDeletion?: boolean;
  readonly retainedArchives?: boolean;
}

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

export async function inspectWorktreeDiscard(
  workspaceId: string,
  worktreeId: string,
  options: WorktreeDiscardDescribeOptions = {},
): Promise<Inspection> {
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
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
  const ownedPaths: DestructiveRecoveryRecord['ownedPaths'] = [];
  try {
    for (const owned of unfinished?.ownedPaths ?? []) {
      const path = await journalComparisonPath(
        getDataDir(),
        workspaceId,
        owned.path,
      );
      if (path === null) return refuse('evidence-unreadable');
      ownedPaths.push({ ...owned, path });
    }
  } catch {
    return refuse('evidence-unreadable');
  }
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
  const createdAt = row?.createdAt ?? interrupted?.createdAt ?? '';
  const known = { createdAt };
  const keyRefusal = discardKeyRefusal(
    captured,
    interrupted ? list.worktrees : [],
  );
  if (keyRefusal) return refuse(keyRefusal, known);
  if (savedKeysDifferFromRow(interrupted?.capturedKeys, row))
    return refuse('evidence-mismatch', known);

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
      unfinished ? { ...unfinished, ownedPaths } : null,
    );
  } catch {
    return refuse('evidence-unreadable');
  }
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
    await readWorkspaceDestructiveRecoveries(workspaceId);
    if (
      options.ignoreInterruptedDeletion !== true &&
      (await hasUnfinishedWorkspaceDeletion(workspaceId))
    )
      return refuse('project-deletion-pending', known);
  } catch {
    return refuse('evidence-unreadable', known);
  }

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
  const publicTargetsOf = async (
    planned: readonly PlannedTarget[],
    reasons: readonly WorktreeDiscardCause[],
  ): Promise<WorktreeDiscardTarget[] | null> => {
    const result: WorktreeDiscardTarget[] = [];
    for (const target of planned) {
      const path = await discardTargetDisplayPath(target.location);
      if (path === null) return null;
      result.push({
        kind: target.kind,
        path,
        identity: target.identity,
        identityVerified: target.kind === 'recreated-checkout-path',
        reason: targetReason(target.kind, reasons),
        ...(target.kind === 'files-only-recovery'
          ? {}
          : {
              repositories: await describeRepositories(
                target.location,
                sources,
              ),
            }),
      });
    }
    return result;
  };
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
    const targets: PlannedTarget[] = [];
    for (const owned of ownedPaths) {
      const target = targetOfOwnedPath(
        owned.path,
        { canonicalPath, quarantinePath },
        workspaceId,
        containerId,
        ownedPaths,
      );
      const kind = target?.kind;
      const targetPath = target?.path ?? owned.path;
      const asidePath = kind
        ? discardAsidePathOf(targetPath, captured.checkoutName, kind)
        : null;
      let actual: string | null;
      let aside: string | null;
      try {
        actual = await readDirectoryStatIdentity(targetPath);
        aside = asidePath ? await readDirectoryStatIdentity(asidePath) : null;
      } catch {
        return refuse('unverifiable-target', described);
      }
      if (actual === null && aside === null) continue;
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
        ...targetOf(kind, targetPath, observed),
        location: aside !== null ? asidePath : targetPath,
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
    const resumedTargets = await publicTargetsOf(targets, [
      'interrupted-discard',
    ]);
    if (resumedTargets === null)
      return refuse('evidence-unreadable', described);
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
  if (asideOccupied) return refuse('unverifiable-target', described);
  const teardown = descriptor?.teardown;
  if (teardown) {
    try {
      const root = getDataDir();
      const [checkout, staged] = await Promise.all([
        journalComparisonPath(root, workspaceId, teardown.canonicalPath),
        journalComparisonPath(root, workspaceId, teardown.quarantinePath),
      ]);
      if (checkout === null || staged === null)
        return refuse('evidence-unreadable', described);
      if (checkout !== canonicalPath || staged !== quarantinePath)
        return refuse('evidence-mismatch', described);
    } catch {
      return refuse('evidence-mismatch', described);
    }
  }
  if (
    (recoveryJournal && recoveryJournal.createdAt !== createdAt) ||
    descriptor?.repositories.some((repository) => {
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
  const recordedCheckoutEntry = ownedPaths.find(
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
    const contentsRefused =
      quarantine !== null && refusedQuarantineContents(unfinished);
    if (
      canResumeInterruptedArchive(unfinished) &&
      !isInterruptedArchiveGitCapture(unfinished) &&
      (await areOwnedPathsUnreplaced(unfinished).catch(() => false)) &&
      !causes.includes('source-gone')
    ) {
      if (!contentsRefused)
        return refuse('retry-available', described, 'remove-worktree');
      verifyAtDiscard = 'quarantine-against-snapshots';
    }
    if (isResumableChildArchiveFailure(unfinished, 'workspace-delete')) {
      const redoRefused =
        !(await areOwnedPathsUnreplaced(unfinished).catch(() => false)) ||
        (teardown?.phase === 'quarantine-pending' &&
          (canonical !== null) === (quarantine !== null)) ||
        causes.includes('source-gone');
      if (!redoRefused) {
        if (
          contentsRefused ||
          (teardown?.phase === 'quarantine-pending' &&
            quarantine !== null &&
            canonical === null)
        )
          verifyAtDiscard = 'quarantine-against-snapshots';
        else return refuse('retry-available', described, 'delete-project');
      }
    }
  }
  if (causes.length === 0) return refuse('no-broken-removal', described);
  const sharedKeyRefusal = discardKeyRefusal(captured, list.worktrees);
  if (sharedKeyRefusal) return refuse(sharedKeyRefusal, described);

  const targets: PlannedTarget[] = [];
  const protectedPaths: DiscardPlan['protectedPaths'] = [];
  if (canonical) {
    if (!canonical.isDirectory() || canonical.isSymbolicLink())
      return refuse('unverifiable-target', described);
    if (quarantine) {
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

  const publicTargets = await publicTargetsOf(targets, causes);
  if (publicTargets === null) return refuse('evidence-unreadable', described);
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

export async function discardWorktree(request: {
  workspaceId: string;
  worktreeId: string;
  confirmation: string;
  source: WorktreeDiscardSourceInterface;
  retainedArchives?: boolean;
  assertCanRemove?: () => void;
}): Promise<WorktreeDiscardResult> {
  const { workspaceId, worktreeId, confirmation, assertCanRemove } = request;
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  const { electronDiscardPorts } = await import('./worktree-removal-host');
  return discardWorktreeInCore(electronDiscardPorts(), {
    workspaceId,
    worktreeId,
    confirmation,
    ...(request.retainedArchives === true ? { retainedArchives: true } : {}),
    ...(assertCanRemove
      ? { admit: () => assertRemovalAuthorized(assertCanRemove) }
      : {}),
  });
}

export function isDiscardDescribedArchiveRefusal(error: unknown): boolean {
  return (
    error instanceof WorktreeArchiveRefusedError ||
    (error instanceof W5CommitRefusedError &&
      error.reason === 'recovery-required')
  );
}

const INTERRUPTED_ARCHIVE_REFUSAL =
  'An interrupted archive needs manual recovery. Preserve its remaining checkout, retained payload and journals.';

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
      if (
        request.typedRefusal !== true ||
        !(recoveryRequired || error instanceof WorktreeArchiveRefusedError)
      )
        throw error;
      const shown = recoveryRequired || discard?.status === 'discardable';
      const described =
        (shown ? discard : null) ??
        unavailableDiscardDescription(request.workspaceId, request.worktreeId);
      const recovery = recoveryRequired
        ? await describeWorktreeRecovery(
            recoveryRequest,
            described,
            error,
          ).catch(() => fallback)
        : undefined;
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
