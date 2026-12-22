import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, type Dirent, type Stats } from 'node:fs';
import {
  access,
  lstat,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { CanopyOperationError } from '../../runtime/errors';
import { isValidId } from '../identifiers';
import { isPathInside, resolveContainedRealPath } from '../path-safety';
import type { CanopyJsonSourcePort } from '../script/canopy-json-port';
import {
  inspectDestructiveJournals,
  lifecycleJournalSlotName,
} from '../w5/destructive-journal';
import type { W5DestructiveStepPhase } from '../w5/destructive-step-runner';
import { isBornBeforeLaterDirectories } from '../w5/destructive-journal-move-aside';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import {
  directoryStatIdentity,
  matchesRecordedDirectoryIdentity,
  matchesRecordedRepositoryIdentity,
} from '../w5/recorded-directory-identity';
import {
  REMOVAL_ORDER,
  missingRowSourceScope,
  recordedGitCleanup,
  type GitCleanupOutcome,
} from '../w5/worktree-discard-journal';
import type { CoreWorktreeDiscardDescribeParams } from '@canopy/protocol/canopy-core';
import { readWorktreeRowIdentity } from '../w5/worktree-identity';
import {
  captureWorktreeKeys,
  worktreeSavedReferencesOfRow,
} from '../w5/worktree-storage-keys';
import {
  readWorkspaceManifest,
  readWorktreeList,
  type WorkspaceFileRead,
  type WorkspaceWorktreeReadRow,
} from '../workspace/read-formats';
import {
  normalizeSuppressedRepoIds,
  overlaySourceRepos,
} from '../workspace/source-overlay';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import type {
  ProjectDeletionDiscardDescription,
  ProjectDeletionDiscardItem,
  ProjectDeletionInterruptedDeletion,
  ProjectDeletionPendingRecovery,
} from '@canopy/protocol/remote-control/shell/project-deletion-discard';
import type {
  WorktreeDiscardCause,
  WorktreeDiscardDescription,
  WorktreeDiscardRefusal,
  WorktreeDiscardResult,
  WorktreeDiscardRetry,
  WorktreeDiscardSource,
  WorktreeDiscardSourceState,
  WorktreeDiscardTarget,
  WorktreeDiscardTargetKind,
} from '@canopy/protocol/remote-control/shell/worktree-discard';
import {
  journalSchema,
  type DestructiveRecoveryRecord,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';

/*
 * CAN-9912 L6: core-runtime worktree discard description, project deletion
 * discard description, and confirmed worktree discard execution boundary.
 *
 * Preserves every safety guard of Electron main (CAN-5334, CAN-5337, CAN-5338):
 * - Reads the canonical W5 workspace index at `<data>/workspaces/index.json`
 *   via `createW5RecordImageReaders` / `w5IndexImagePath`.
 * - Resolves single-repo (`__single_repo__`) and multi-repo (`repos` +
 *   effective `canopy.json` overlay + `__workspace_root__`, preserving
 *   explicit empty `includedRepoIds`) identically to main so confirmation
 *   tokens match `discardWorktreeInCore` byte-for-byte.
 * - Reads and qualifies canonical archive recovery receipts under
 *   `<data>/w5/archive-recovery/<workspaceId>/<operationId>/receipt.json`,
 *   enforcing same-worktree refusal and confirmed-resolution semantics.
 * - Recognizes only the canonical `refs/app/archived-containers/` snapshot
 *   ref contract (including `__generations__/<uuidv4>/` refs) and preserves
 *   archive recovery holds.
 * - Propagates `AbortSignal` through inspection, Git probes, birth-order
 *   probes, and lock acquisition.
 * - Fails closed on `core.worktree.discard` execution until authoritative W5
 *   removal envelope, live-resource drain, and finalization ports are supplied.
 */

const ABSENT_ERRNO_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);
const NOT_A_REPOSITORY =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/m;
const DUBIOUS_OWNERSHIP = /dubious ownership|safe\.directory/;
const CLEANUP_LOCK_REASON = 'canopy: removing stale registration';
const ARCHIVED_GIT_REF_PREFIX = 'refs/app/archived-containers';
const UUID_V4_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const INCARNATION_MARKER = '.w5-incarnation';
const RECEIPT_TEMPORARY_NAME = /^\.receipt\.json\.\d+\.[a-f0-9-]{36}\.tmp$/;
const RECOVERY_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/;
const RECOVERY_UUID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const NO_FOLLOW_FLAG: number =
  'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
const NON_BLOCK_FLAG: number =
  'O_NONBLOCK' in fsConstants ? fsConstants.O_NONBLOCK : 0;

interface ChildArchiveStepRule {
  readonly resume: 'redo' | 'redo-or-tolerate' | 'redo-while-pending' | 'never';
  readonly subsumedAfterRowRemoval?: true;
}

const CHILD_ARCHIVE_STEP_RULES: Record<
  W5DestructiveStepPhase,
  ChildArchiveStepRule
> = {
  'teardown-script': { resume: 'redo' },
  'live-state-teardown': { resume: 'redo' },
  'retained-payload-capture': { resume: 'redo' },
  'git-capture': { resume: 'redo-or-tolerate' },
  'provider-capture': { resume: 'redo' },
  'checkout-quarantine': { resume: 'redo' },
  'git-worktree-removal': { resume: 'redo' },
  'quarantine-directory-removal': { resume: 'redo' },
  'branch-deletion': { resume: 'redo' },
  'branch-delete-ref': { resume: 'redo-or-tolerate' },
  'file-quarantine': { resume: 'redo' },
  'retained-git-cleanup': { resume: 'redo' },
  'pipeline-cleanup': { resume: 'redo' },
  'turn-diff-cleanup': { resume: 'redo-or-tolerate' },
  'retained-manifest-commit': { resume: 'redo' },
  'git-capture-completion': { resume: 'redo' },
  'sidecar-cleanup': { resume: 'redo' },
  'compatibility-symlinks': { resume: 'redo' },
  'canonical-row-removal': { resume: 'redo-while-pending' },
  'browser-retirement': { resume: 'redo', subsumedAfterRowRemoval: true },
  'deferred-browser-retirement': {
    resume: 'never',
    subsumedAfterRowRemoval: true,
  },
  'watcher-commit': { resume: 'never', subsumedAfterRowRemoval: true },
  'temporary-workspace-cleanup': {
    resume: 'never',
    subsumedAfterRowRemoval: true,
  },
  'checkout-removal': { resume: 'never' },
  'directory-removal': { resume: 'never' },
  'git-worktree-unregister': { resume: 'never' },
  'checkout-directory-removal': { resume: 'never' },
  'checkout-native-removal': { resume: 'never' },
  'session-teardown': { resume: 'never' },
  'cowork-deletion': { resume: 'never' },
  'cowork-summaries-removal': { resume: 'never' },
  'workspace-directory-removal': { resume: 'never' },
  'workspace-non-w5-children-removal': { resume: 'never' },
  'managed-repository-removal': { resume: 'never' },
  'canonical-index-removal': { resume: 'never' },
  'archived-git-refs': { resume: 'never' },
  'archive-recovery-holds': { resume: 'never' },
  'chat-search-rows': { resume: 'never' },
};

const CHILD_ARCHIVE_STEP_RULES_MAP: ReadonlyMap<string, ChildArchiveStepRule> =
  new Map(Object.entries(CHILD_ARCHIVE_STEP_RULES));

const PRE_GIT_CAPTURE_ARCHIVE_PHASES: ReadonlySet<string> = new Set([
  'teardown-script',
  'live-state-teardown',
  'retained-payload-capture',
]);

// Matches packages/desktop-shared/src/node/archive-recovery-store.ts field order
// byte-for-byte so JSON.stringify confirmation hashes match Electron main.
const COPY_NAME_RE = /^(?:[a-f0-9]{64}|[a-f0-9-]{36})\.json$/;
function isReceiptStage(
  value: unknown,
): value is ArchiveRecoveryReceiptRecord['stage'] {
  return (
    value === 'prepared' ||
    value === 'retention-intent' ||
    value === 'retained' ||
    value === 'reset-intent' ||
    value === 'staging-reset' ||
    value === 'withdrawal-intent' ||
    value === 'withdrawn' ||
    value === 'completed'
  );
}

interface ArchiveRecoveryInventoryEntry {
  readonly path: string;
  readonly kind: 'directory' | 'file' | 'symlink';
  readonly digest?: string;
  readonly size?: number;
}

interface ArchiveRecoveryInventory {
  readonly identity: string;
  readonly entries: ArchiveRecoveryInventoryEntry[];
}

interface ArchiveRecoveryRepositoryRecord {
  readonly repoId: string;
  readonly referenceRepoPath: string;
  readonly commonDir: string;
  readonly identity: string;
  readonly refs: Array<{ readonly name: string; readonly objectId: string }>;
}

export interface ArchiveRecoveryReceiptRecord {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly operationId: string;
  readonly action: 'keep-worktree' | 'release';
  readonly revision: string;
  readonly createdAt: string;
  readonly copies: Array<{
    readonly name: string;
    readonly contents: string;
    readonly digest: string;
  }>;
  readonly sourceRecord: Record<string, unknown>;
  readonly repositories: ArchiveRecoveryRepositoryRecord[];
  readonly capture: 'complete' | 'partial' | 'unpublished' | 'none';
  readonly version: 1;
  readonly retention?: 'deleting' | 'deleted';
  readonly cancelled?: true;
  readonly stage:
    | 'prepared'
    | 'retention-intent'
    | 'retained'
    | 'reset-intent'
    | 'staging-reset'
    | 'withdrawal-intent'
    | 'withdrawn'
    | 'completed';
  readonly staging: ArchiveRecoveryInventory | null;
}

function isIsoDatetime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function parseArchiveRecoveryInventory(
  value: unknown,
): ArchiveRecoveryInventory {
  if (
    !isRecord(value) ||
    typeof value.identity !== 'string' ||
    !Array.isArray(value.entries)
  ) {
    throw new Error('Malformed archive recovery inventory.');
  }
  const entries: ArchiveRecoveryInventoryEntry[] = [];
  for (const item of value.entries) {
    if (
      !isRecord(item) ||
      typeof item.path !== 'string' ||
      (item.kind !== 'directory' &&
        item.kind !== 'file' &&
        item.kind !== 'symlink') ||
      (item.digest !== undefined &&
        (typeof item.digest !== 'string' || !SHA256_RE.test(item.digest))) ||
      (item.size !== undefined &&
        (typeof item.size !== 'number' || !Number.isFinite(item.size)))
    ) {
      throw new Error('Malformed archive recovery inventory entry.');
    }
    entries.push({
      path: item.path,
      kind: item.kind,
      ...(item.digest !== undefined ? { digest: item.digest } : {}),
      ...(item.size !== undefined ? { size: item.size } : {}),
    });
  }
  return { identity: value.identity, entries };
}

function parseArchiveRecoveryReceipt(
  value: unknown,
): ArchiveRecoveryReceiptRecord {
  if (!isRecord(value)) {
    throw new Error('Malformed archive recovery receipt.');
  }
  if (
    typeof value.workspaceId !== 'string' ||
    !RECOVERY_ID_RE.test(value.workspaceId) ||
    typeof value.worktreeId !== 'string' ||
    !RECOVERY_ID_RE.test(value.worktreeId) ||
    typeof value.operationId !== 'string' ||
    !RECOVERY_UUID_RE.test(value.operationId) ||
    (value.action !== 'keep-worktree' && value.action !== 'release') ||
    typeof value.revision !== 'string' ||
    !SHA256_RE.test(value.revision) ||
    !isIsoDatetime(value.createdAt) ||
    !Array.isArray(value.copies) ||
    !isRecord(value.sourceRecord) ||
    !Array.isArray(value.repositories) ||
    (value.capture !== 'complete' &&
      value.capture !== 'partial' &&
      value.capture !== 'unpublished' &&
      value.capture !== 'none') ||
    value.version !== 1 ||
    (value.retention !== undefined &&
      value.retention !== 'deleting' &&
      value.retention !== 'deleted') ||
    (value.cancelled !== undefined && value.cancelled !== true) ||
    !isReceiptStage(value.stage)
  ) {
    throw new Error('Malformed archive recovery receipt fields.');
  }
  const copies: ArchiveRecoveryReceiptRecord['copies'] = [];
  for (const item of value.copies) {
    if (
      !isRecord(item) ||
      typeof item.name !== 'string' ||
      !COPY_NAME_RE.test(item.name) ||
      typeof item.contents !== 'string' ||
      typeof item.digest !== 'string' ||
      !SHA256_RE.test(item.digest)
    ) {
      throw new Error('Malformed archive recovery copy.');
    }
    copies.push({
      name: item.name,
      contents: item.contents,
      digest: item.digest,
    });
  }
  const repositories: ArchiveRecoveryRepositoryRecord[] = [];
  for (const repo of value.repositories) {
    if (
      !isRecord(repo) ||
      typeof repo.repoId !== 'string' ||
      typeof repo.referenceRepoPath !== 'string' ||
      typeof repo.commonDir !== 'string' ||
      typeof repo.identity !== 'string' ||
      !Array.isArray(repo.refs)
    ) {
      throw new Error('Malformed archive recovery repository.');
    }
    const refs: Array<{ readonly name: string; readonly objectId: string }> =
      [];
    for (const ref of repo.refs) {
      if (
        !isRecord(ref) ||
        typeof ref.name !== 'string' ||
        typeof ref.objectId !== 'string' ||
        !GIT_OBJECT_ID_RE.test(ref.objectId)
      ) {
        throw new Error('Malformed archive recovery ref.');
      }
      refs.push({ name: ref.name, objectId: ref.objectId });
    }
    repositories.push({
      repoId: repo.repoId,
      referenceRepoPath: repo.referenceRepoPath,
      commonDir: repo.commonDir,
      identity: repo.identity,
      refs,
    });
  }
  const staging =
    value.staging === null
      ? null
      : parseArchiveRecoveryInventory(value.staging);
  return {
    workspaceId: value.workspaceId,
    worktreeId: value.worktreeId,
    operationId: value.operationId,
    action: value.action,
    revision: value.revision,
    createdAt: value.createdAt,
    copies,
    sourceRecord: value.sourceRecord,
    repositories,
    capture: value.capture,
    version: 1,
    ...(value.retention !== undefined ? { retention: value.retention } : {}),
    ...(value.cancelled === true ? { cancelled: true as const } : {}),
    stage: value.stage,
    staging,
  };
}

interface ArchiveRecoveryEvidence {
  readonly receipt: ArchiveRecoveryReceiptRecord;
  readonly reset: 'unperformed' | 'performed' | 'conflict';
  readonly copies: ('original' | 'retired' | 'conflict')[];
  readonly payload: 'exact' | 'subset' | 'absent' | 'conflict';
  readonly effectFree: boolean;
  readonly conflict: boolean;
}

export interface WorktreeDiscardGitProbeResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface WorktreeDiscardSnapshotInspection {
  readonly ref: 'expected' | 'absent' | 'other';
  readonly commitPresent: boolean;
}

export interface WorktreeDiscardGitPort {
  isGitUsable(signal?: AbortSignal): Promise<boolean>;
  probeGitCommonDir(
    repoPath: string,
    ceiling: boolean,
    signal?: AbortSignal,
  ): Promise<WorktreeDiscardGitProbeResult | null>;
  readUncommittedChanges(
    checkoutPath: string,
    signal?: AbortSignal,
  ): Promise<boolean | 'unknown'>;
  readRef?(
    repoPath: string,
    refName: string,
    signal?: AbortSignal,
  ): Promise<string | null>;
  inspectSnapshotRef(input: {
    repoPath: string;
    refName: string;
    expectedCommit: string;
    signal?: AbortSignal;
  }): Promise<WorktreeDiscardSnapshotInspection>;
  deleteSnapshotRef(input: {
    repoPath: string;
    refName: string;
    expectedCommit: string;
    signal?: AbortSignal;
  }): Promise<void>;
}

/**
 * Authoritative discard execution port (supplied only once core-daemon hosts
 * W5 removal envelope, live-resource drain, session/split admission, watcher
 * fence, persisted-data finalization, and W5 commit-log row removal).
 */
export type WorktreeDiscardExecutorPort = (request: {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly confirmation: string;
  readonly retainedArchives?: boolean;
  readonly inFlightOperationIds?: readonly string[];
  readonly signal?: AbortSignal;
}) => Promise<WorktreeDiscardResult>;

export interface WorktreeDiscardServiceOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly git: WorktreeDiscardGitPort;
  readonly canopyJson?: CanopyJsonSourcePort;
  readonly resolveReferenceRepoPath?: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string>;
  readonly executeDiscard?: WorktreeDiscardExecutorPort;
}

interface ParsedStagedRepository {
  readonly repoId: string;
  readonly referenceRepoPath: string;
  readonly snapshotRef: string;
  readonly worktreeSnapshotCommit: string;
}

interface ParsedStagedDescriptor {
  readonly status?: string;
  readonly repositories: readonly ParsedStagedRepository[];
  readonly teardown?: {
    readonly phase?: string;
    readonly canonicalPath: string;
    readonly quarantinePath: string;
    readonly quarantineIdentity?: string;
    readonly enteredAt: string;
  };
}

interface ParsedRecoveryRepository {
  readonly referenceRepoPath: string;
  readonly repositoryIdentity: {
    readonly path: string;
    readonly dev: number;
    readonly ino: number;
    readonly birthtimeMs: number;
  } | null;
  readonly relativePath: string;
  readonly worktreePaths: readonly string[];
}

interface ParsedRecoveryJournal {
  readonly version: 1;
  readonly createdAt: string;
  readonly phase: 'captured' | 'verified' | 'removed';
  readonly sourceDigest?: string;
  readonly recovery: {
    readonly digest: string;
    readonly payloadId: string;
    readonly source: 'retained' | 'partial' | 'absent';
    readonly gitCleanupPending?: boolean;
  };
  readonly identity?: {
    readonly dev: number;
    readonly ino: number;
    readonly birthtimeMs: number;
  };
  readonly repositories?: readonly ParsedRecoveryRepository[] | null;
}

interface ParsedArchivedManifest {
  readonly version: 2 | 3;
  readonly kind: 'worktree';
  readonly id: string;
  readonly projectId: string;
  readonly name?: string;
  readonly label?: string;
  readonly createdAt: string;
  readonly archivedAt: string;
  readonly restoredTo?: unknown;
  readonly restoreStaging?: unknown;
  readonly originalWorktree: {
    readonly uuid: string;
    readonly displayName?: string;
    readonly branchName?: string;
    readonly createdAt?: string;
    readonly includedRepoIds?: readonly string[];
  };
  readonly gitState?: {
    readonly repositories: readonly ParsedStagedRepository[];
  };
  readonly recovery?: {
    readonly payloadId: string;
    readonly gitCleanupPending?: boolean;
  };
}

interface ConfiguredSourceCandidate {
  readonly repoId: string;
  readonly referenceRepoPath: string;
  readonly relativePath: string;
}

interface PlannedTarget {
  readonly kind: WorktreeDiscardTargetKind;
  readonly path: string;
  readonly asidePath: string;
  readonly location: string;
  readonly identity: string;
  readonly allowedRoot: string;
}

interface PlannedSource {
  readonly repoId: string;
  readonly path: string;
  readonly relativePath: string;
  readonly state: WorktreeDiscardSourceState;
  readonly gitCommonDir?: string;
}

interface RetainedSource {
  readonly repoId: string;
  readonly path: string;
  readonly relativePath: string;
  readonly state: WorktreeDiscardSourceState;
  readonly gitCommonDir?: string;
  readonly refs: { snapshotRef: string; worktreeSnapshotCommit: string }[];
  readonly registrations: boolean;
  readonly cleanupBlocked: boolean;
}

interface RetainedArchivePlan {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly manifest: ParsedArchivedManifest;
  readonly containerPath: string;
  readonly containerIdentity: { dev: number; ino: number; birthtimeMs: number };
  readonly sources: readonly RetainedSource[];
  readonly targets: readonly {
    kind: WorktreeDiscardTargetKind;
    path: string;
  }[];
  readonly canonicalPath: string;
  readonly quarantinePath: string;
}

interface DiscardPlan {
  readonly createdAt: string;
  readonly row: WorkspaceWorktreeReadRow | null;
  readonly captured: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly storageKey: string;
    readonly checkoutName: string;
  };
  readonly supersede?: DestructiveRecoveryRecord;
  readonly resume?: DestructiveRecoveryRecord;
  readonly targets: readonly PlannedTarget[];
  readonly protectedPaths: readonly { path: string; identity: null }[];
  readonly sources: readonly PlannedSource[];
  readonly canonicalPath: string;
  readonly quarantinePath: string;
  readonly containerId: string;
}

interface DiscardInspection {
  readonly description: WorktreeDiscardDescription;
  readonly plan?: DiscardPlan;
  readonly retained?: RetainedArchivePlan;
}

type GitRefEvidence =
  | { readonly state: 'read'; readonly repoIds: readonly string[] }
  | { readonly state: 'absent' }
  | { readonly state: 'unknown' };

interface GitSourceObservation {
  readonly reachable: boolean;
  readonly recordedHere: boolean;
  readonly registered: boolean;
  readonly refsNamed: number;
  readonly refsForeign: number;
  readonly refsDeletable: number;
  readonly gitFailed: boolean;
}

interface GitCleanupFacts extends Omit<
  GitSourceObservation,
  'refsDeletable' | 'gitFailed'
> {
  gitFailed: boolean;
  registrationsRemoved: boolean;
  refsDeleted: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

function cancelledError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'cancelled',
    message: 'The worktree discard operation was cancelled.',
    retry: { kind: 'never' },
  });
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw cancelledError();
  }
}

function isCancelledError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'cancelled'
  ) {
    return true;
  }
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || errnoCode(error) === 'ABORT_ERR')
  );
}

function rethrowIfCancelled(error: unknown, signal?: AbortSignal): void {
  if (isCancelledError(error, signal)) {
    throw cancelledError();
  }
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  );
}

async function lstatOrNull(filePath: string): Promise<Stats | null> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT' || errnoCode(error) === 'ENOTDIR')
      return null;
    throw error;
  }
}

async function readFileState(filePath: string): Promise<WorkspaceFileRead> {
  try {
    return { state: 'present', raw: await readFile(filePath, 'utf8') };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'unreadable' };
  }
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

function statIdentityOf(recorded: string): string {
  const separator = recorded.indexOf('|');
  return separator === -1 ? recorded : recorded.slice(0, separator);
}

function matchesDiscardDirectoryIdentity(
  recorded: string,
  actual: string,
  os: PlatformOperatingSystem,
): boolean {
  const stripped = statIdentityOf(recorded);
  return matchesRecordedDirectoryIdentity(stripped, actual, os);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function discardConfirmationOf(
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

function retainedConfirmationOf(
  description: Omit<WorktreeDiscardDescription, 'confirmation'>,
  manifest: ParsedArchivedManifest | null,
): string {
  return createHash('sha256')
    .update(
      canonicalJson([
        description,
        manifest && {
          version: manifest.version,
          createdAt: manifest.createdAt,
          archivedAt: manifest.archivedAt,
          payloadId:
            manifest.version === 3
              ? (manifest.recovery?.payloadId ?? null)
              : null,
          restoredTo: manifest.restoredTo ?? null,
        },
      ]),
    )
    .digest('hex');
}

function finishInspection(
  description: Omit<WorktreeDiscardDescription, 'confirmation'>,
  plan?: DiscardPlan,
): DiscardInspection {
  return {
    description: {
      ...description,
      confirmation: discardConfirmationOf(description, plan),
    },
    ...(description.status === 'discardable' && plan ? { plan } : {}),
  };
}

/**
 * Matches `isArchivedGitSnapshotRef` in
 * `packages/desktop-shared/src/lib/archived-container-contracts.ts`: accepts
 * both pre-generation (`refs/app/archived-containers/<ws>/<id>/<repoId>`) and
 * generation-qualified (`refs/app/archived-containers/<ws>/<id>/__generations__/<uuidv4>/<repoId>`)
 * snapshot refs. Never admits branches or foreign refs.
 */
export function isArchivedContainerSnapshotRef(
  workspaceId: string,
  containerId: string,
  repoId: string,
  refName: string,
): boolean {
  const prefix = `${ARCHIVED_GIT_REF_PREFIX}/${workspaceId}/${containerId}/`;
  if (refName === `${prefix}${repoId}`) return true;
  if (!refName.startsWith(`${prefix}__generations__/`)) return false;
  const suffix = refName.slice(`${prefix}__generations__/`.length).split('/');
  return (
    suffix.length === 2 &&
    UUID_V4_RE.test(suffix[0] ?? '') &&
    suffix[1] === repoId
  );
}

export async function canonicalizePossiblyMissingPath(
  pathValue: string,
): Promise<string> {
  let existingAncestor = resolve(pathValue);
  const missingSegments: string[] = [];
  while (true) {
    try {
      return join(await realpath(existingAncestor), ...missingSegments);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error;
      const parent = dirname(existingAncestor);
      if (parent === existingAncestor) return resolve(pathValue);
      missingSegments.unshift(basename(existingAncestor));
      existingAncestor = parent;
    }
  }
}

function checkoutOfGitdir(
  registrationEntry: string,
  gitdir: string,
): string | null {
  const dotGit = resolve(registrationEntry, gitdir.replace(/\r?\n$/, ''));
  return basename(dotGit) === '.git' ? dirname(dotGit) : null;
}

async function readRegisteredCheckout(
  registrationEntry: string,
): Promise<string | null> {
  try {
    return checkoutOfGitdir(
      registrationEntry,
      await readFile(join(registrationEntry, 'gitdir'), 'utf8'),
    );
  } catch {
    return null;
  }
}

/** Read-only check whether `gitCommonDir/worktrees/*` registers any of `checkouts`. */
export async function hasWorktreeRegistration(
  gitCommonDir: string,
  checkouts: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfCancelled(signal);
  const registrationEntries = join(gitCommonDir, 'worktrees');
  let entries: Dirent[];
  try {
    entries = (
      await readdir(registrationEntries, { withFileTypes: true })
    ).filter((entry) => entry.isDirectory());
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return false;
    throw error;
  }
  if (entries.length === 0) return false;
  const comparableCheckouts = await Promise.all(
    checkouts.map((checkout) => canonicalizePossiblyMissingPath(checkout)),
  );
  let found = false;
  for (const entry of entries) {
    throwIfCancelled(signal);
    const registrationEntry = join(registrationEntries, entry.name);
    let gitdir: string;
    try {
      gitdir = await readFile(join(registrationEntry, 'gitdir'), 'utf8');
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') continue;
      throw error;
    }
    const checkout = checkoutOfGitdir(registrationEntry, gitdir);
    if (checkout === null) continue;
    const comparable = await canonicalizePossiblyMissingPath(checkout).catch(
      () => null,
    );
    if (comparable !== null && comparableCheckouts.includes(comparable))
      found = true;
  }
  return found;
}

async function readLockReason(
  registrationEntry: string,
): Promise<string | null> {
  try {
    return await readFile(join(registrationEntry, 'locked'), 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function registersAbsentCheckout(
  registrationEntry: string,
  comparableCheckouts: readonly string[],
): Promise<boolean> {
  const checkout = await readRegisteredCheckout(registrationEntry);
  if (checkout === null) return false;
  const comparable = await canonicalizePossiblyMissingPath(checkout).catch(
    () => null,
  );
  return (
    comparable !== null &&
    comparableCheckouts.includes(comparable) &&
    (await lstatOrNull(checkout)) === null
  );
}

/**
 * Targeted removal of `$GIT_COMMON_DIR/worktrees/<id>` entries whose checkout
 * is absent. Locks each entry, renames it aside, re-verifies inode + lock +
 * absent checkout, and only then removes it. Never runs `git worktree prune`
 * or `git worktree remove --force`.
 */
export async function removeAbsentWorktreeRegistrations(
  gitCommonDir: string,
  checkouts: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  throwIfCancelled(signal);
  if (checkouts.length === 0) return;
  const registrationEntries = join(gitCommonDir, 'worktrees');
  let entries: Dirent[] = [];
  try {
    entries = (
      await readdir(registrationEntries, { withFileTypes: true })
    ).filter((entry) => entry.isDirectory());
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }
  const comparableCheckouts = entries.length
    ? (
        await Promise.all(
          checkouts.map((checkout) =>
            canonicalizePossiblyMissingPath(checkout).catch(() => null),
          ),
        )
      ).filter((checkout): checkout is string => checkout !== null)
    : [];
  for (const entry of comparableCheckouts.length ? entries : []) {
    throwIfCancelled(signal);
    const registrationEntry = join(registrationEntries, entry.name);
    if (
      !(await registersAbsentCheckout(registrationEntry, comparableCheckouts))
    )
      continue;
    const reason = `${CLEANUP_LOCK_REASON} ${randomUUID()}\n`;
    let lock: { reason: string; own: boolean } | null = null;
    try {
      await writeFile(join(registrationEntry, 'locked'), reason, {
        flag: 'wx',
      });
      lock = { reason, own: true };
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT') continue;
      if (code !== 'EEXIST') throw error;
      const held = await readLockReason(registrationEntry);
      if (held === null) continue;
      lock = { reason: held, own: false };
    }
    const releaseOwnLock = async (): Promise<void> => {
      if (lock.own && (await readLockReason(registrationEntry)) === lock.reason)
        await rm(join(registrationEntry, 'locked'), { force: true });
    };
    try {
      const checked = await lstatOrNull(registrationEntry);
      if (
        checked !== null &&
        (await registersAbsentCheckout(
          registrationEntry,
          comparableCheckouts,
        )) &&
        (await readLockReason(registrationEntry)) === lock.reason
      ) {
        const aside = join(
          dirname(registrationEntry),
          `.canopy-removing-${basename(registrationEntry)}-${randomUUID()}`,
        );
        try {
          await rename(registrationEntry, aside);
        } catch (error) {
          if (errnoCode(error) === 'ENOENT') continue;
          throw error;
        }
        let verified = false;
        try {
          const moved = await lstat(aside);
          verified =
            moved.dev === checked.dev &&
            moved.ino === checked.ino &&
            (await readLockReason(aside)) === lock.reason &&
            (await registersAbsentCheckout(aside, comparableCheckouts));
        } catch (error) {
          if ((await lstatOrNull(registrationEntry)) === null) {
            await rename(aside, registrationEntry).catch(() => undefined);
          }
          throw error;
        }
        if (verified) {
          await rm(aside, { recursive: true, force: true });
          continue;
        }
        if ((await lstatOrNull(registrationEntry)) === null) {
          await rename(aside, registrationEntry);
        }
      }
    } catch (error) {
      await releaseOwnLock().catch(() => undefined);
      throw error;
    }
    await releaseOwnLock();
  }
}

/**
 * Moves a target directory to its sibling discard-aside path after verifying
 * exact current-attempt physical stat identity and trusted-workspace
 * confinement (refusing symlinked/junctioned roots and targets), re-verifies
 * exact identity at the aside path, and deletes it.
 */
export async function removeTargetByVerifiedIdentity(input: {
  readonly path: string;
  readonly asidePath: string;
  readonly allowedRoot: string;
  readonly trustedWorkspaceDir?: string;
  readonly expectedIdentity: string;
  readonly os: PlatformOperatingSystem;
  readonly signal?: AbortSignal;
}): Promise<void> {
  throwIfCancelled(input.signal);
  const expected = statIdentityOf(input.expectedIdentity);
  const parsedExpected = parseStatIdentity(expected);
  if (!parsedExpected) {
    throw new Error('A discard target has an invalid recorded identity.');
  }
  const rootStats = await lstat(input.allowedRoot);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error('Discard allowed root is not a canonical directory.');
  }
  const realRoot = await realpath(input.allowedRoot);
  if (input.trustedWorkspaceDir) {
    await resolveContainedRealPath(
      input.trustedWorkspaceDir,
      input.allowedRoot,
    );
  }
  const verifyUnderRoot = async (candidate: string): Promise<void> => {
    const parent = dirname(candidate);
    const parentStats = await lstat(parent);
    if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
      throw new Error('A discard target parent is not a canonical directory.');
    }
    const parentReal = await realpath(parent);
    if (!isPathInside(realRoot, join(parentReal, basename(candidate)))) {
      throw new Error(
        'A discard target escaped its allowed workspace directory.',
      );
    }
  };
  await verifyUnderRoot(input.path);
  await verifyUnderRoot(input.asidePath);

  const [actualStats, asideStats] = await Promise.all([
    lstatOrNull(input.path),
    lstatOrNull(input.asidePath),
  ]);
  if (actualStats === null && asideStats === null) return;

  // Current-attempt comparisons stay exact (no device-drift tolerance).
  const checkExactStats = (stats: Stats): boolean =>
    stats.isDirectory() &&
    !stats.isSymbolicLink() &&
    statIdentity(stats) === expected;

  if (actualStats !== null && asideStats !== null) {
    throw new Error(
      'A discard target and its aside both exist; it was preserved.',
    );
  }
  if (actualStats !== null && !checkExactStats(actualStats)) {
    throw new Error('A discard target changed identity; it was preserved.');
  }
  if (asideStats !== null && !checkExactStats(asideStats)) {
    throw new Error(
      'A discard aside target changed identity; it was preserved.',
    );
  }

  throwIfCancelled(input.signal);
  if (actualStats !== null) {
    await rename(input.path, input.asidePath);
  }
  const movedStats = await lstatOrNull(input.asidePath);
  if (movedStats === null) return;
  if (!checkExactStats(movedStats)) {
    throw new Error(
      'A moved discard target changed identity; it was preserved.',
    );
  }
  await rm(input.asidePath, { recursive: true, force: true });
}

// --- Archive recovery receipt store (read-only qualification + holds) -------

function archiveRecoveryDigest(contents: string | Buffer): string {
  return createHash('sha256').update(contents).digest('hex');
}

function unchangedRecoveryFile(expected: Stats, live: Stats): boolean {
  return (
    live.isFile() &&
    live.nlink === 1 &&
    live.dev === expected.dev &&
    live.ino === expected.ino &&
    live.birthtimeMs === expected.birthtimeMs &&
    live.size === expected.size &&
    live.mtimeMs === expected.mtimeMs &&
    live.ctimeMs === expected.ctimeMs
  );
}

function unchangedRecoveryMember(expected: Stats, live: Stats): boolean {
  if (expected.isFile()) return unchangedRecoveryFile(expected, live);
  return (
    live.isSymbolicLink() === expected.isSymbolicLink() &&
    live.isDirectory() === expected.isDirectory() &&
    live.dev === expected.dev &&
    live.ino === expected.ino &&
    live.birthtimeMs === expected.birthtimeMs &&
    live.mtimeMs === expected.mtimeMs &&
    live.ctimeMs === expected.ctimeMs
  );
}

async function assertOwnedRecoveryPath(
  dataRoot: string,
  targetPath: string,
): Promise<void> {
  const suffix = relative(resolve(dataRoot), resolve(targetPath));
  if (suffix.startsWith('..') || isAbsolute(suffix)) {
    throw new Error('Recovery path escaped the data root.');
  }
  const canonicalRoot = await realpath(dataRoot).catch((error: unknown) => {
    if (errnoCode(error) === 'ENOENT') return null;
    throw error;
  });
  if (canonicalRoot === null) return;
  let current = dataRoot;
  for (const part of suffix ? suffix.split(sep) : []) {
    current = join(current, part);
    const info = await lstatOrNull(current);
    if (!info) return;
    if (
      info.isSymbolicLink() ||
      (await realpath(current)) !==
        join(canonicalRoot, relative(dataRoot, current))
    ) {
      throw new Error('Aliased recovery path.');
    }
  }
}

async function hashRecoveryFile(
  filePath: string,
  expected: Stats,
  signal?: AbortSignal,
  payload?: ReturnType<typeof createHash>,
): Promise<{ size: number; digest: string }> {
  throwIfCancelled(signal);
  const file = await open(
    filePath,
    fsConstants.O_RDONLY | NO_FOLLOW_FLAG | NON_BLOCK_FLAG,
  );
  try {
    if (!unchangedRecoveryFile(expected, await file.stat())) {
      throw new Error('Recovery payload changed.');
    }
    const buffer = Buffer.alloc(64 * 1024);
    const hash = createHash('sha256');
    let size = 0;
    for (;;) {
      throwIfCancelled(signal);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > expected.size) {
        throw new Error('Recovery payload changed.');
      }
      hash.update(buffer.subarray(0, bytesRead));
      payload?.update(buffer.subarray(0, bytesRead));
    }
    if (
      size !== expected.size ||
      !unchangedRecoveryFile(expected, await file.stat()) ||
      !unchangedRecoveryFile(expected, await lstat(filePath))
    ) {
      throw new Error('Recovery payload changed.');
    }
    return { size, digest: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

// Use the archive's workspaceRootPayloadDigest byte format, but fail
// closed on changed files and observe cancellation throughout the walk.
async function retainedPayloadMatches(
  dataRoot: string,
  root: string,
  expected: string,
  signal?: AbortSignal,
): Promise<boolean> {
  await assertOwnedRecoveryPath(dataRoot, root);
  const digest = createHash('sha256');
  async function visit(directory: string, prefix: string): Promise<void> {
    throwIfCancelled(signal);
    const before = await lstat(directory);
    if (!before.isDirectory()) throw new Error('Invalid recovery directory.');
    const names = (await readdir(directory)).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      throwIfCancelled(signal);
      const file = join(directory, name);
      const stat = await lstat(file);
      const key = prefix ? `${prefix}/${name}` : name;
      const mode = key === 'repos' ? 0 : stat.mode & 0o777;
      digest.update(`${key}\0${mode}\0`);
      if (stat.isDirectory()) {
        digest.update('directory\0');
        await visit(file, key);
      } else if (stat.isSymbolicLink()) {
        digest.update(`symlink\0${await readlink(file)}\0`);
      } else if (stat.isFile()) {
        digest.update(`file\0${stat.size}\0`);
        await hashRecoveryFile(file, stat, signal, digest);
        digest.update('\0');
      } else {
        digest.update('unsupported\0');
      }
    }
    if (!unchangedRecoveryMember(before, await lstat(directory)))
      throw new Error('Recovery directory changed.');
  }
  if (!(await lstatOrNull(root))?.isDirectory()) return false;
  await visit(root, '');
  return digest.digest('hex') === expected;
}

async function inventoryRecoveryTree(
  rootPath: string,
  signal?: AbortSignal,
): Promise<ArchiveRecoveryInventory | null> {
  throwIfCancelled(signal);
  const root = await lstatOrNull(rootPath);
  if (!root) return null;
  if (!root.isDirectory() || root.isSymbolicLink()) {
    throw new Error('Recovery staging is not a canonical directory.');
  }
  const entries: ArchiveRecoveryInventory['entries'] = [];
  const visit = async (
    directory: string,
    prefix: string,
    expected: Stats,
  ): Promise<void> => {
    throwIfCancelled(signal);
    await access(directory, fsConstants.R_OK | fsConstants.X_OK);
    const names = (await readdir(directory)).sort();
    const members: Stats[] = [];
    for (const name of names) {
      throwIfCancelled(signal);
      const rel = prefix ? `${prefix}/${name}` : name;
      const child = join(directory, name);
      const info = await lstat(child);
      members.push(info);
      if (info.isSymbolicLink()) {
        entries.push({
          path: rel,
          kind: 'symlink',
          digest: archiveRecoveryDigest(await readlink(child)),
        });
      } else if (info.isDirectory()) {
        entries.push({ path: rel, kind: 'directory' });
        await visit(child, rel, info);
      } else if (info.isFile() && info.nlink === 1) {
        await access(child, fsConstants.R_OK);
        const hashed = await hashRecoveryFile(child, info, signal);
        entries.push({
          path: rel,
          kind: 'file',
          ...hashed,
        });
      } else {
        throw new Error('Unsupported or aliased recovery payload.');
      }
    }
    if (!isDeepStrictEqual((await readdir(directory)).sort(), names)) {
      throw new Error('Recovery staging changed.');
    }
    for (const [index, name] of names.entries()) {
      const member = await lstatOrNull(join(directory, name));
      const visited = members[index];
      if (!member || !visited || !unchangedRecoveryMember(visited, member)) {
        throw new Error('Recovery staging changed.');
      }
    }
    const live = await lstat(directory);
    if (
      !live.isDirectory() ||
      live.isSymbolicLink() ||
      live.dev !== expected.dev ||
      live.ino !== expected.ino ||
      live.birthtimeMs !== expected.birthtimeMs ||
      live.mtimeMs !== expected.mtimeMs ||
      live.ctimeMs !== expected.ctimeMs
    ) {
      throw new Error('Recovery staging changed.');
    }
  };
  await visit(rootPath, '', root);
  return { identity: statIdentity(root), entries };
}

function matchesRecoveryInventory(
  recorded: ArchiveRecoveryInventory | null,
  live: ArchiveRecoveryInventory | null,
  os: PlatformOperatingSystem,
): boolean {
  if (recorded === null || live === null) return recorded === live;
  return (
    matchesRecordedDirectoryIdentity(recorded.identity, live.identity, os) &&
    isDeepStrictEqual(recorded.entries, live.entries)
  );
}

function isReusedSourceSlot(
  contents: string | null,
  operationId: string,
): boolean {
  if (contents === null) return true;
  try {
    return (
      journalSchema.parse(JSON.parse(contents)).operationId !== operationId
    );
  } catch {
    return false;
  }
}

function assertRecoveryCopies(receipt: ArchiveRecoveryReceiptRecord): void {
  if (receipt.copies.length === 0) return;
  const record = journalSchema.parse(receipt.sourceRecord);
  if (
    record.operationId !== receipt.operationId ||
    record.workspaceId !== receipt.workspaceId ||
    record.worktreeId !== receipt.worktreeId ||
    record.createdAt !== receipt.createdAt ||
    record.operation !== 'worktree-archive' ||
    (record.state !== 'recovery-required' && record.state !== 'active')
  ) {
    throw new Error('Recovery source identity mismatch.');
  }
  const slot = `${archiveRecoveryDigest(JSON.stringify([receipt.workspaceId, receipt.worktreeId]))}.json`;
  const names = new Set<string>();
  let original: unknown;
  for (const copy of receipt.copies) {
    const raw: unknown = JSON.parse(copy.contents);
    if (
      names.has(copy.name) ||
      (copy.name !== slot && copy.name !== `${receipt.operationId}.json`) ||
      archiveRecoveryDigest(copy.contents) !== copy.digest ||
      !isDeepStrictEqual(journalSchema.parse(raw), record)
    ) {
      throw new Error('Invalid recovery source copy binding.');
    }
    if (names.size === 0) original = raw;
    else if (!isDeepStrictEqual(original, raw)) {
      throw new Error('Conflicting recovery source copies.');
    }
    names.add(copy.name);
  }
}

async function readRecoveryJournalContents(
  dataRoot: string,
  filePath: string,
): Promise<string | null> {
  await assertOwnedRecoveryPath(dataRoot, filePath);
  const info = await lstatOrNull(filePath);
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
    throw new Error('Aliased source journal.');
  }
  return readFile(filePath, 'utf8');
}

function recoveryReceiptDir(
  dataRoot: string,
  workspaceId: string,
  operationId: string,
): string {
  if (!RECOVERY_ID_RE.test(workspaceId)) {
    throw new Error('Invalid recovery workspace ID.');
  }
  if (!RECOVERY_UUID_RE.test(operationId)) {
    throw new Error('Invalid recovery operation ID.');
  }
  return join(dataRoot, 'w5', 'archive-recovery', workspaceId, operationId);
}

async function readArchiveRecoveryReceipt(
  dataRoot: string,
  workspaceId: string,
  operationId: string,
  signal?: AbortSignal,
): Promise<ArchiveRecoveryReceiptRecord | null> {
  throwIfCancelled(signal);
  const filePath = join(
    recoveryReceiptDir(dataRoot, workspaceId, operationId),
    'receipt.json',
  );
  await assertOwnedRecoveryPath(dataRoot, filePath);
  const info = await lstatOrNull(filePath);
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('Aliased archive recovery receipt.');
  }
  if (info.nlink !== 1) {
    let temporaryLinks = 0;
    for (const name of await readdir(dirname(filePath))) {
      if (!RECEIPT_TEMPORARY_NAME.test(name)) continue;
      const sibling = await lstat(join(dirname(filePath), name));
      if (
        sibling.isFile() &&
        sibling.dev === info.dev &&
        sibling.ino === info.ino
      ) {
        temporaryLinks += 1;
      }
    }
    if (info.nlink !== temporaryLinks + 1) {
      throw new Error('Aliased archive recovery receipt.');
    }
  }
  const receipt = parseArchiveRecoveryReceipt(
    JSON.parse(await readFile(filePath, 'utf8')),
  );
  if (
    receipt.workspaceId !== workspaceId ||
    receipt.operationId !== operationId
  ) {
    throw new Error('Replaced archive recovery receipt.');
  }
  assertRecoveryCopies(receipt);
  return receipt;
}

export async function listArchiveRecoveryReceipts(
  dataRoot: string,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<ArchiveRecoveryReceiptRecord[]> {
  throwIfCancelled(signal);
  if (!RECOVERY_ID_RE.test(workspaceId)) {
    throw new Error('Invalid recovery workspace ID.');
  }
  const directory = join(dataRoot, 'w5', 'archive-recovery', workspaceId);
  const info = await lstatOrNull(directory);
  if (!info) return [];
  await assertOwnedRecoveryPath(dataRoot, directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Aliased recovery store.');
  }
  const receipts: ArchiveRecoveryReceiptRecord[] = [];
  for (const name of (await readdir(directory)).sort()) {
    throwIfCancelled(signal);
    const receipt = await readArchiveRecoveryReceipt(
      dataRoot,
      workspaceId,
      name,
      signal,
    );
    if (!receipt) {
      const operationDir = recoveryReceiptDir(dataRoot, workspaceId, name);
      await assertOwnedRecoveryPath(dataRoot, operationDir);
      const unpublished = await readdir(operationDir, { withFileTypes: true });
      if (
        unpublished.every(
          (entry) => entry.isFile() && RECEIPT_TEMPORARY_NAME.test(entry.name),
        )
      ) {
        continue;
      }
      throw new Error('Archive recovery receipt is missing.');
    }
    receipts.push(receipt);
  }
  return receipts;
}

async function inspectArchiveRecoveryReceipt(
  dataRoot: string,
  receipt: ArchiveRecoveryReceiptRecord,
  os: PlatformOperatingSystem,
  signal?: AbortSignal,
): Promise<ArchiveRecoveryEvidence> {
  throwIfCancelled(signal);
  const current = await readArchiveRecoveryReceipt(
    dataRoot,
    receipt.workspaceId,
    receipt.operationId,
    signal,
  );
  if (!current || !isDeepStrictEqual(current, receipt)) {
    throw new Error('Recovery receipt changed.');
  }
  const receiptDir = recoveryReceiptDir(
    dataRoot,
    receipt.workspaceId,
    receipt.operationId,
  );
  const payloadDir = join(receiptDir, 'payload');
  await assertOwnedRecoveryPath(dataRoot, payloadDir);
  const payload = await inventoryRecoveryTree(payloadDir, signal);
  const recorded = receipt.staging;
  const exact = matchesRecoveryInventory(recorded, payload, os);
  const subset =
    payload !== null &&
    matchesRecordedDirectoryIdentity(
      recorded?.identity,
      payload.identity,
      os,
    ) &&
    payload.entries.every((entry) =>
      recorded?.entries.some((original) => isDeepStrictEqual(entry, original)),
    );

  const copies: ('original' | 'retired' | 'conflict')[] = [];
  for (const copy of receipt.copies) {
    throwIfCancelled(signal);
    const retired = await readRecoveryJournalContents(
      dataRoot,
      join(receiptDir, 'journals', copy.name),
    );
    const original = await readRecoveryJournalContents(
      dataRoot,
      join(dataRoot, 'w5', 'destructive-lifecycles', copy.name),
    );
    if (retired === copy.contents) {
      copies.push(
        isReusedSourceSlot(original, receipt.operationId)
          ? 'retired'
          : 'conflict',
      );
    } else {
      copies.push(
        retired === null && original === copy.contents
          ? 'original'
          : 'conflict',
      );
    }
  }

  let reset: 'unperformed' | 'performed' | 'conflict' = 'conflict';
  if (
    receipt.stage === 'completed' ||
    receipt.stage === 'withdrawn' ||
    receipt.stage === 'withdrawal-intent' ||
    receipt.stage === 'staging-reset'
  ) {
    reset = exact ? 'performed' : 'conflict';
  } else {
    const stagingDir = join(
      dataRoot,
      'workspaces',
      receipt.workspaceId,
      'archived-containers',
      receipt.worktreeId,
    );
    await assertOwnedRecoveryPath(dataRoot, stagingDir);
    const staging = await inventoryRecoveryTree(stagingDir, signal);
    if (matchesRecoveryInventory(recorded, staging, os) && payload === null) {
      reset = 'unperformed';
    } else if (
      receipt.stage === 'reset-intent' &&
      receipt.staging !== null &&
      staging === null &&
      exact
    ) {
      reset = 'performed';
    }
  }

  const payloadEvidence: 'exact' | 'subset' | 'absent' | 'conflict' =
    payload === null
      ? 'absent'
      : exact
        ? 'exact'
        : subset
          ? 'subset'
          : 'conflict';
  const unfinished = !receipt.cancelled && receipt.stage !== 'completed';
  const conflict =
    copies.includes('conflict') ||
    payloadEvidence === 'conflict' ||
    (unfinished && reset === 'conflict');
  const effectFree =
    !receipt.retention &&
    reset === 'unperformed' &&
    receipt.copies.length > 0 &&
    copies.every((copy) => copy === 'original');

  return {
    receipt,
    reset,
    copies,
    payload: payloadEvidence,
    effectFree,
    conflict,
  };
}

async function repositoryIdentityOf(commonDir: string): Promise<string> {
  const canonical = await realpath(commonDir);
  const info = await lstat(canonical);
  if (!info.isDirectory()) {
    throw new Error('Recovery repository is not a directory.');
  }
  return `${canonical}:${info.dev}:${info.ino}:${info.birthtimeMs}`;
}

async function isArchiveRecoveryRefProtectionActive(
  dataRoot: string,
  receipt: ArchiveRecoveryReceiptRecord,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfCancelled(signal);
  if (receipt.retention === 'deleted') return false;
  if (!receipt.cancelled) return true;
  const inspected = await inspectDestructiveJournals(dataRoot);
  if (inspected.issues.length > 0) {
    throw new Error('Cancelled source-journal ownership is unreadable.');
  }
  const matching = inspected.records
    .map((entry) => entry.record)
    .filter(
      (record) =>
        record.workspaceId === receipt.workspaceId &&
        record.operationId === receipt.operationId,
    );
  if (matching.length === 0) return true;
  if (matching.some((record) => !isDeepStrictEqual(record, matching[0]))) {
    throw new Error('Cancelled source-journal copies conflict.');
  }
  return matching.some(
    (record) => record.state !== 'completed' || record.cleanupRequired === true,
  );
}

/**
 * Checks whether an active archive recovery receipt holds `refName` in
 * `repoPath` (matching `archive-recovery-refs.ts:isArchiveRecoveryRefHeld`).
 * Throws when a held repository's recorded identity changed.
 */
export async function isArchiveRecoveryRefHeld(input: {
  readonly dataRoot: string;
  readonly repoPath: string;
  readonly refName: string;
  readonly os: PlatformOperatingSystem;
  readonly git: Pick<WorktreeDiscardGitPort, 'probeGitCommonDir'>;
  readonly excludingOperationId?: string;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  throwIfCancelled(input.signal);
  const match = /^refs\/app\/archived-containers\/([^/]+)\//.exec(
    input.refName,
  );
  const workspaceId = match?.[1];
  if (!workspaceId || !RECOVERY_ID_RE.test(workspaceId)) return false;
  const holds = await listArchiveRecoveryReceipts(
    input.dataRoot,
    workspaceId,
    input.signal,
  );
  const relevant: ArchiveRecoveryReceiptRecord['repositories'] = [];
  for (const hold of holds) {
    if (hold.operationId === input.excludingOperationId) continue;
    const repos = hold.repositories.filter((repository) =>
      repository.refs.some((ref) => ref.name === input.refName),
    );
    if (
      repos.length > 0 &&
      (await isArchiveRecoveryRefProtectionActive(
        input.dataRoot,
        hold,
        input.signal,
      ))
    ) {
      relevant.push(...repos);
    }
  }
  if (relevant.length === 0) return false;
  const probe = await input.git.probeGitCommonDir(
    input.repoPath,
    false,
    input.signal,
  );
  if (!probe || probe.code !== 0) {
    throw new Error('Cannot resolve Git common directory for recovery hold.');
  }
  const commonDir = await realpath(
    resolve(input.repoPath, probe.stdout.trim()),
  );
  for (const repository of relevant) {
    throwIfCancelled(input.signal);
    const heldCommonDir = await realpath(repository.commonDir);
    if (
      !matchesRecordedRepositoryIdentity(
        repository.identity,
        await repositoryIdentityOf(heldCommonDir),
        input.os,
      )
    ) {
      throw new Error('Retained recovery repository identity changed.');
    }
    if (heldCommonDir === commonDir) return true;
  }
  return false;
}

// --- Source classification & Git residue rules ------------------------------

function isMountParent(
  pathValue: string,
  os: PlatformOperatingSystem,
): boolean {
  const resolved = resolve(pathValue);
  const root = parse(resolved).root;
  if (resolved === root) return true;
  if (os === 'win32') return false;
  const parts = resolved.slice(root.length).split(sep).filter(Boolean);
  if (parts.length === 1)
    return ['Volumes', 'media', 'mnt', 'net', 'Network'].includes(parts[0]);
  if (parts.length === 2) return parts[0] === 'media' || parts[0] === 'run';
  return parts.length === 3 && parts[0] === 'run' && parts[1] === 'media';
}

async function isUnmountedMountPoint(
  pathValue: string,
  os: PlatformOperatingSystem,
): Promise<boolean> {
  const parent = dirname(pathValue);
  if (parent === parse(parent).root || !isMountParent(parent, os)) return false;
  try {
    const [own, above] = await Promise.all([lstat(pathValue), lstat(parent)]);
    return own.dev === above.dev;
  } catch {
    return true;
  }
}

async function deepestExistingAncestor(
  pathValue: string,
): Promise<string | null> {
  for (
    let current = dirname(resolve(pathValue));
    ;
    current = dirname(current)
  ) {
    try {
      await lstat(current);
      return current;
    } catch (error) {
      const code = errnoCode(error);
      if (code === undefined || !ABSENT_ERRNO_CODES.has(code)) return null;
    }
    if (dirname(current) === current) return null;
  }
}

async function classifyWorktreeSource(
  sourcePath: string,
  git: WorktreeDiscardGitPort,
  os: PlatformOperatingSystem,
  signal?: AbortSignal,
): Promise<{ state: WorktreeDiscardSourceState; gitCommonDir?: string }> {
  throwIfCancelled(signal);
  if (!isAbsolute(sourcePath)) return { state: 'unverified' };
  let stats: Stats | null = null;
  let statError: string | undefined;
  try {
    stats = await lstat(sourcePath);
  } catch (error) {
    statError = errnoCode(error);
  }
  if (stats === null) {
    if (statError === undefined || !ABSENT_ERRNO_CODES.has(statError))
      return { state: 'unverified' };
    const ancestor = await deepestExistingAncestor(sourcePath);
    return ancestor !== null &&
      !isMountParent(ancestor, os) &&
      !(await isUnmountedMountPoint(ancestor, os))
      ? { state: 'gone-absent' }
      : { state: 'unverified' };
  }
  if (!stats.isDirectory() && !stats.isSymbolicLink()) {
    if (
      stats.isFile() ||
      stats.isFIFO() ||
      stats.isSocket() ||
      stats.isCharacterDevice() ||
      stats.isBlockDevice()
    )
      return { state: 'gone-not-a-repository' };
    return { state: 'unverified' };
  }
  let own: WorktreeDiscardGitProbeResult | null;
  try {
    own = await git.probeGitCommonDir(sourcePath, true, signal);
  } catch (error) {
    rethrowIfCancelled(error, signal);
    return { state: 'unverified' };
  }
  if (own === null) return { state: 'unverified' };
  if (own.code === 0) {
    try {
      return {
        state: 'available',
        gitCommonDir: await realpath(resolve(sourcePath, own.stdout.trim())),
      };
    } catch {
      return { state: 'unverified' };
    }
  }
  if (
    own.code !== 128 ||
    !NOT_A_REPOSITORY.test(own.stderr) ||
    DUBIOUS_OWNERSHIP.test(own.stderr)
  )
    return { state: 'unverified' };
  let enclosing: WorktreeDiscardGitProbeResult | null;
  try {
    enclosing = await git.probeGitCommonDir(sourcePath, false, signal);
  } catch (error) {
    rethrowIfCancelled(error, signal);
    return { state: 'unverified' };
  }
  if (
    enclosing === null ||
    enclosing.code !== 128 ||
    !NOT_A_REPOSITORY.test(enclosing.stderr) ||
    DUBIOUS_OWNERSHIP.test(enclosing.stderr)
  )
    return { state: 'unverified' };
  return { state: 'gone-not-a-repository' };
}

function gitCleanupRuns(observed: GitSourceObservation): boolean {
  return observed.reachable && observed.recordedHere && !observed.gitFailed;
}

function gitCleanupFactsBefore(
  observed: GitSourceObservation,
): GitCleanupFacts {
  return {
    reachable: observed.reachable,
    recordedHere: observed.recordedHere,
    registered: observed.registered,
    refsNamed: observed.refsNamed,
    refsForeign: observed.refsForeign,
    gitFailed: observed.gitFailed,
    registrationsRemoved: false,
    refsDeleted: 0,
  };
}

function predictedGitCleanupFacts(
  observed: GitSourceObservation,
): GitCleanupFacts {
  const before = gitCleanupFactsBefore(observed);
  return gitCleanupRuns(observed)
    ? {
        ...before,
        registrationsRemoved: true,
        refsDeleted: observed.refsDeletable,
      }
    : before;
}

function gitCleanupOutcomeOf(
  evidence: GitRefEvidence,
  facts: GitCleanupFacts,
): GitCleanupOutcome {
  if (facts.gitFailed) return 'failed';
  if (!facts.reachable || !facts.recordedHere) return 'skipped';
  if (!facts.registrationsRemoved || facts.refsForeign > 0) return 'failed';
  if (evidence.state === 'unknown') return 'refs-unlisted';
  if (facts.refsNamed === 0 && !facts.registered) return 'skipped';
  return facts.refsDeleted >= facts.refsNamed ? 'cleaned' : 'failed';
}

function gitResidueAfter(
  outcome: GitCleanupOutcome,
  evidence: GitRefEvidence,
  repoId: string,
): WorktreeDiscardDescription['mayRemain'] {
  const ref = { kind: 'git-ref' as const, repoId };
  const namesRef =
    evidence.state === 'unknown' ||
    (evidence.state === 'read' && evidence.repoIds.includes(repoId));
  switch (outcome) {
    case 'cleaned':
      return [];
    case 'refs-unlisted':
      return [{ kind: 'git-registration', repoId }, ref];
    case 'skipped':
    case 'failed':
      return [{ kind: 'git-registration', repoId }, ...(namesRef ? [ref] : [])];
  }
}

function gitResidueOf(
  sources: readonly { repoId: string; facts: GitCleanupFacts }[],
  evidence: GitRefEvidence,
  recorded?: ReadonlyMap<string, GitCleanupOutcome>,
): WorktreeDiscardDescription['mayRemain'] {
  return sources.flatMap((source) =>
    gitResidueAfter(
      recorded
        ? (recorded.get(source.repoId) ?? 'failed')
        : gitCleanupOutcomeOf(evidence, source.facts),
      evidence,
      source.repoId,
    ),
  );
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

// --- Canonical destructive-journal admission predicates ---------------------

function isWorktreeDiscardRecord(record: DestructiveRecoveryRecord): boolean {
  return (
    record.operation === 'worktree-delete' &&
    record.worktreeId !== undefined &&
    record.steps[0]?.phase.startsWith('discard:') === true
  );
}

function isMissingRowResume(record: DestructiveRecoveryRecord): boolean {
  return record.steps.some((step) => step.phase === 'canonical-row-removal');
}

function isStepFreeStep(
  step: DestructiveRecoveryRecord['steps'][number],
): boolean {
  return step.phase.startsWith('child:') || step.resumable === true;
}

function isPreUpgradeRetainedGitCleanup(
  step: DestructiveRecoveryRecord['steps'][number],
): boolean {
  return (
    step.phase === 'retained-git-cleanup' &&
    step.resumable === undefined &&
    step.state !== 'failed'
  );
}

function isResumableChildArchiveStep(
  step: DestructiveRecoveryRecord['steps'][number],
): boolean {
  if (step.phase.startsWith('sidecar:')) return true;
  const resume = CHILD_ARCHIVE_STEP_RULES_MAP.get(step.phase)?.resume;
  switch (step.state) {
    case 'pending':
      return (
        resume === 'redo' ||
        resume === 'redo-or-tolerate' ||
        resume === 'redo-while-pending'
      );
    case 'done':
      return resume === 'redo' || resume === 'redo-or-tolerate';
    case 'failed':
      return resume === 'redo-or-tolerate';
  }
}

function isFailedChildArchive(
  record: DestructiveRecoveryRecord,
  parentOperation: DestructiveRecoveryRecord['operation'],
  inFlightIds: ReadonlySet<string>,
): boolean {
  const isCrashed =
    record.state === 'active' && !inFlightIds.has(record.operationId);
  return (
    record.operation === 'worktree-archive' &&
    record.parentOperation === parentOperation &&
    (record.state === 'recovery-required' || isCrashed) &&
    record.worktreeId !== undefined &&
    record.createdAt !== undefined &&
    record.steps.length > 0
  );
}

function isResumableChildArchiveFailure(
  record: DestructiveRecoveryRecord,
  parentOperation: DestructiveRecoveryRecord['operation'],
  inFlightIds: ReadonlySet<string>,
): boolean {
  return (
    isFailedChildArchive(record, parentOperation, inFlightIds) &&
    record.steps.every(isResumableChildArchiveStep)
  );
}

function isSupersededChildArchiveFailure(
  record: DestructiveRecoveryRecord,
  parentOperation: DestructiveRecoveryRecord['operation'],
  inFlightIds: ReadonlySet<string>,
): boolean {
  if (!isFailedChildArchive(record, parentOperation, inFlightIds)) return false;
  const removal = record.steps.findIndex(
    (step) => step.phase === 'canonical-row-removal',
  );
  const removed = record.steps[removal];
  return (
    record.steps.some(
      (step) =>
        step.phase === 'retained-manifest-commit' && step.state === 'done',
    ) &&
    removed !== undefined &&
    removed.state === 'done' &&
    record.steps.every((step, index) =>
      index < removal
        ? step.state !== 'pending'
        : index === removal ||
          CHILD_ARCHIVE_STEP_RULES_MAP.get(step.phase)
            ?.subsumedAfterRowRemoval === true,
    )
  );
}

// Match standalone W5 retry admission after the live owner check. A
// stopped Git capture retains the discard escape hatch (CAN-6776).
const ARCHIVE_REMOVAL_RETRY = [
  'live-state-teardown',
  'retained-payload-capture',
  'git-capture',
  'provider-capture',
  'checkout-quarantine',
  'git-worktree-removal',
];

function canRetryRemovalInsteadOfDiscard(
  record: DestructiveRecoveryRecord,
  descriptor: ParsedStagedDescriptor | null,
): boolean {
  if (
    record.parentOperation !== undefined ||
    record.worktreeId === undefined ||
    record.createdAt === undefined ||
    record.steps.length === 0 ||
    (record.state !== 'active' && record.state !== 'recovery-required')
  )
    return false;
  // A standalone checkout retry does not cover stranded archive refs.
  // Keep the staged descriptor in the discard plan and predict residue.
  if (record.operation === 'worktree-delete')
    return (
      !descriptor?.repositories.length &&
      record.steps.every((step) =>
        step.phase === 'checkout-removal' ||
        step.phase === 'git-worktree-unregister'
          ? step.state !== 'done'
          : step.state === 'done' &&
            (step.phase === 'teardown-script' ||
              step.phase === 'live-state-teardown'),
      )
    );
  if (record.operation !== 'worktree-archive') return false;
  if (
    record.steps.every(
      (step) =>
        PRE_GIT_CAPTURE_ARCHIVE_PHASES.has(step.phase) &&
        step.state !== 'failed',
    )
  )
    return true;
  const [first] = record.steps;
  const steps =
    first.phase === 'teardown-script' ? record.steps.slice(1) : record.steps;
  return (
    (steps === record.steps || first.state === 'done') &&
    steps.length === ARCHIVE_REMOVAL_RETRY.length &&
    steps.every(
      (step, index) =>
        step.phase === ARCHIVE_REMOVAL_RETRY[index] &&
        step.state === (index === steps.length - 1 ? 'pending' : 'done'),
    )
  );
}

// --- Staged descriptor, recovery.staged.json, and archived manifest parsers -

function parseStagedDescriptor(raw: string): ParsedStagedDescriptor {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || !Array.isArray(parsed.repositories)) {
    throw new Error('Malformed staged Git descriptor');
  }
  const repositories: ParsedStagedRepository[] = [];
  for (const entry of parsed.repositories) {
    if (
      !isRecord(entry) ||
      typeof entry.repoId !== 'string' ||
      typeof entry.referenceRepoPath !== 'string' ||
      typeof entry.snapshotRef !== 'string' ||
      typeof entry.worktreeSnapshotCommit !== 'string'
    ) {
      throw new Error('Malformed staged repository entry');
    }
    repositories.push({
      repoId: entry.repoId,
      referenceRepoPath: entry.referenceRepoPath,
      snapshotRef: entry.snapshotRef,
      worktreeSnapshotCommit: entry.worktreeSnapshotCommit,
    });
  }
  let teardown: ParsedStagedDescriptor['teardown'];
  if (parsed.teardown !== undefined) {
    if (
      !isRecord(parsed.teardown) ||
      typeof parsed.teardown.canonicalPath !== 'string' ||
      typeof parsed.teardown.quarantinePath !== 'string' ||
      typeof parsed.teardown.enteredAt !== 'string'
    ) {
      throw new Error('Malformed staged teardown entry');
    }
    teardown = {
      ...(typeof parsed.teardown.phase === 'string'
        ? { phase: parsed.teardown.phase }
        : {}),
      canonicalPath: parsed.teardown.canonicalPath,
      quarantinePath: parsed.teardown.quarantinePath,
      ...(isRecoveryIdentity(parsed.teardown.quarantineIdentity)
        ? {
            quarantineIdentity: directoryStatIdentity(
              parsed.teardown.quarantineIdentity,
            ),
          }
        : {}),
      enteredAt: parsed.teardown.enteredAt,
    };
  }
  return {
    ...(typeof parsed.status === 'string' ? { status: parsed.status } : {}),
    repositories,
    ...(teardown ? { teardown } : {}),
  };
}

function isRecoveryIdentity(
  value: unknown,
): value is { dev: number; ino: number; birthtimeMs: number } {
  return (
    isRecord(value) &&
    typeof value.dev === 'number' &&
    typeof value.ino === 'number' &&
    typeof value.birthtimeMs === 'number'
  );
}

function isRecoveryRepository(
  value: unknown,
): value is ParsedRecoveryRepository {
  if (!isRecord(value)) return false;
  const repoId = value.repositoryIdentity;
  return (
    typeof value.referenceRepoPath === 'string' &&
    (repoId === null ||
      (isRecord(repoId) &&
        typeof repoId.path === 'string' &&
        typeof repoId.dev === 'number' &&
        typeof repoId.ino === 'number' &&
        typeof repoId.birthtimeMs === 'number')) &&
    typeof value.relativePath === 'string' &&
    Array.isArray(value.worktreePaths) &&
    value.worktreePaths.every((entry) => typeof entry === 'string')
  );
}

/** Strict parser matching `archived-container-recovery.ts:isRecoveryJournal`. */
function parseRecoveryJournal(raw: string): ParsedRecoveryJournal {
  const parsed: unknown = JSON.parse(raw);
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.createdAt !== 'string' ||
    (parsed.phase !== 'captured' &&
      parsed.phase !== 'verified' &&
      parsed.phase !== 'removed') ||
    !isRecord(parsed.recovery) ||
    parsed.recovery.kind !== 'files-only' ||
    typeof parsed.recovery.digest !== 'string' ||
    !SHA256_RE.test(parsed.recovery.digest) ||
    typeof parsed.recovery.payloadId !== 'string' ||
    !RECOVERY_UUID_RE.test(parsed.recovery.payloadId) ||
    (parsed.recovery.source !== 'retained' &&
      parsed.recovery.source !== 'partial' &&
      parsed.recovery.source !== 'absent')
  ) {
    throw new Error('Malformed archived recovery journal');
  }
  if (
    parsed.sourceDigest !== undefined &&
    (typeof parsed.sourceDigest !== 'string' ||
      !SHA256_RE.test(parsed.sourceDigest))
  ) {
    throw new Error('Malformed archived recovery journal sourceDigest');
  }
  if (parsed.identity !== undefined && !isRecoveryIdentity(parsed.identity)) {
    throw new Error('Malformed archived recovery journal identity');
  }
  if (
    parsed.repositories !== undefined &&
    parsed.repositories !== null &&
    (!Array.isArray(parsed.repositories) ||
      !parsed.repositories.every(isRecoveryRepository))
  ) {
    throw new Error('Malformed archived recovery journal repositories');
  }
  return {
    version: 1,
    createdAt: parsed.createdAt,
    phase: parsed.phase,
    ...(parsed.sourceDigest !== undefined
      ? { sourceDigest: parsed.sourceDigest }
      : {}),
    recovery: {
      digest: parsed.recovery.digest,
      payloadId: parsed.recovery.payloadId,
      source: parsed.recovery.source,
      ...(typeof parsed.recovery.gitCleanupPending === 'boolean'
        ? { gitCleanupPending: parsed.recovery.gitCleanupPending }
        : {}),
    },
    ...(parsed.identity !== undefined ? { identity: parsed.identity } : {}),
    ...(parsed.repositories !== undefined
      ? { repositories: parsed.repositories }
      : {}),
  };
}

function parseArchivedManifest(raw: string): ParsedArchivedManifest | null {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error('Malformed archived manifest');
  if (
    (parsed.version !== 2 && parsed.version !== 3) ||
    parsed.kind !== 'worktree' ||
    typeof parsed.id !== 'string' ||
    typeof parsed.projectId !== 'string' ||
    typeof parsed.createdAt !== 'string' ||
    typeof parsed.archivedAt !== 'string' ||
    !isRecord(parsed.originalWorktree)
  ) {
    return null;
  }
  const original = readWorktreeRowIdentity(
    parsed.projectId,
    parsed.originalWorktree.id === undefined ? 2 : 1,
    parsed.originalWorktree,
  );
  if (!original) return null;
  const gitRepos: ParsedStagedRepository[] = [];
  if (
    isRecord(parsed.gitState) &&
    Array.isArray(parsed.gitState.repositories)
  ) {
    for (const entry of parsed.gitState.repositories) {
      if (
        isRecord(entry) &&
        typeof entry.repoId === 'string' &&
        typeof entry.referenceRepoPath === 'string' &&
        typeof entry.snapshotRef === 'string' &&
        typeof entry.worktreeSnapshotCommit === 'string'
      ) {
        gitRepos.push({
          repoId: entry.repoId,
          referenceRepoPath: entry.referenceRepoPath,
          snapshotRef: entry.snapshotRef,
          worktreeSnapshotCommit: entry.worktreeSnapshotCommit,
        });
      }
    }
  }
  return {
    version: parsed.version,
    kind: 'worktree',
    id: parsed.id,
    projectId: parsed.projectId,
    ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
    ...(typeof parsed.label === 'string' ? { label: parsed.label } : {}),
    createdAt: parsed.createdAt,
    archivedAt: parsed.archivedAt,
    ...(parsed.restoredTo !== undefined
      ? { restoredTo: parsed.restoredTo }
      : {}),
    ...(parsed.restoreStaging !== undefined
      ? { restoreStaging: parsed.restoreStaging }
      : {}),
    originalWorktree: {
      uuid: original.uuid,
      displayName: original.displayName,
      ...(typeof parsed.originalWorktree.branchName === 'string'
        ? { branchName: parsed.originalWorktree.branchName }
        : {}),
      ...(typeof parsed.originalWorktree.createdAt === 'string'
        ? { createdAt: parsed.originalWorktree.createdAt }
        : {}),
      ...(Array.isArray(parsed.originalWorktree.includedRepoIds)
        ? {
            includedRepoIds: parsed.originalWorktree.includedRepoIds.filter(
              (entry): entry is string => typeof entry === 'string',
            ),
          }
        : {}),
    },
    ...(parsed.version === 2 ? { gitState: { repositories: gitRepos } } : {}),
    ...(parsed.version === 3 &&
    isRecord(parsed.recovery) &&
    typeof parsed.recovery.payloadId === 'string'
      ? {
          recovery: {
            payloadId: parsed.recovery.payloadId,
            ...(typeof parsed.recovery.gitCleanupPending === 'boolean'
              ? { gitCleanupPending: parsed.recovery.gitCleanupPending }
              : {}),
          },
        }
      : {}),
  };
}

/** Per-key FIFO async mutex with AbortSignal support for waiting callers. */
class AsyncKeyedLock {
  private readonly queues = new Map<string, Promise<void>>();

  async run<R>(
    key: string,
    work: () => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R> {
    throwIfCancelled(signal);
    const previous = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    const next = previous.then(() => gate);
    this.queues.set(key, next);
    let acquired = false;
    try {
      await new Promise<void>((resolveWait, rejectWait) => {
        if (signal?.aborted) {
          rejectWait(cancelledError());
          return;
        }
        const onAbort = (): void => {
          rejectWait(cancelledError());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        void previous.then(() => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            rejectWait(cancelledError());
            return;
          }
          acquired = true;
          resolveWait();
        });
      });
      throwIfCancelled(signal);
      return await work();
    } finally {
      if (acquired) {
        release();
      } else {
        // Release our slot once predecessor settles so later waiters proceed.
        void previous.then(() => release());
      }
      if (this.queues.get(key) === next) this.queues.delete(key);
    }
  }
}

export interface WorktreeDiscardService {
  describeWorktreeDiscard(params: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly retainedArchives?: boolean;
    readonly ignoreInterruptedDeletion?: boolean;
    readonly review?: CoreWorktreeDiscardDescribeParams['review'];
    readonly inFlightOperationIds?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<WorktreeDiscardDescription>;
  describeProjectDeletionDiscard(params: {
    readonly workspaceId: string;
    readonly retainedArchives?: boolean;
    readonly inFlightOperationIds?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<ProjectDeletionDiscardDescription>;
  discardWorktree(
    params: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly confirmation: string;
      readonly retainedArchives?: boolean;
      readonly inFlightOperationIds?: readonly string[];
      readonly signal?: AbortSignal;
    },
    desktopEffect?: () => Promise<WorktreeDiscardResult>,
  ): Promise<WorktreeDiscardResult>;
}

const ORDINARY_REMOVAL: ReadonlySet<WorktreeDiscardRefusal> = new Set([
  'no-broken-removal',
  'retry-available',
  'not-found',
]);

export function createWorktreeDiscardService(
  options: WorktreeDiscardServiceOptions,
): WorktreeDiscardService {
  const { dataRoot, os, git } = options;
  const workspaceLocks = new AsyncKeyedLock();
  const workspacesRoot = join(dataRoot, 'workspaces');

  const w5Readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: {
      read: async (filePath) => {
        try {
          return { state: 'present', raw: await readFile(filePath, 'utf8') };
        } catch (error) {
          const code = errnoCode(error);
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { state: 'absent' };
          }
          return {
            state: 'unreadable',
            error: error instanceof Error ? error : new Error(String(error)),
          };
        }
      },
    },
  });

  const workspaceDir = (workspaceId: string): string =>
    join(workspacesRoot, workspaceId);
  const worktreesRootDir = (
    workspaceId: string,
    manifest: Record<string, unknown> | null,
  ): string => {
    const folder =
      manifest && manifest.worktreeCheckoutRoot === 'worktrees.noindex'
        ? 'worktrees.noindex'
        : 'worktrees';
    return join(workspaceDir(workspaceId), folder);
  };
  const archivedContainersRootDir = (workspaceId: string): string =>
    join(workspaceDir(workspaceId), 'archived-containers');
  const archivedContainerDir = (
    workspaceId: string,
    containerId: string,
  ): string => join(archivedContainersRootDir(workspaceId), containerId);
  const quarantinePathOf = (canonicalPath: string): string =>
    join(
      dirname(canonicalPath),
      `.${basename(canonicalPath)}.archive-quarantine`,
    );
  const discardAsidePathOf = (
    targetPath: string,
    checkoutName: string,
    kind: WorktreeDiscardTargetKind,
  ): string =>
    join(dirname(targetPath), `.${checkoutName}.discard-aside-${kind}`);

  async function projectDirectoryIdentity(
    workspaceId: string,
  ): Promise<string | null> {
    const dirPath = workspaceDir(workspaceId);
    const stats = await lstatOrNull(dirPath);
    if (!stats || !stats.isDirectory() || stats.isSymbolicLink()) return null;
    const markerPath = join(dirPath, INCARNATION_MARKER);
    const markerStat = await lstatOrNull(markerPath);
    if (!markerStat) return statIdentity(stats);
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
      throw new Error('Project incarnation marker is invalid.');
    }
    const token = await readFile(markerPath, 'utf8');
    if (!RECOVERY_UUID_RE.test(token)) {
      throw new Error('Project incarnation marker token is invalid.');
    }
    return `${statIdentity(stats)}:${token}`;
  }

  function isRecordedProjectDirectory(
    actual: string | null,
    recorded: string | null,
  ): boolean {
    if (actual === null || recorded === null) return actual === recorded;
    return matchesRecordedDirectoryIdentity(recorded, actual, os);
  }

  async function areOwnedPathsUnreplaced(
    record: DestructiveRecoveryRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    for (const owned of record.ownedPaths) {
      throwIfCancelled(signal);
      const stats = await lstatOrNull(owned.path);
      // A quarantine move vacates the recorded path. Only an occupant
      // can be a replacement. I/O failures still refuse the retry.
      if (!stats) continue;
      if (
        owned.identity === null ||
        !stats.isDirectory() ||
        stats.isSymbolicLink() ||
        !matchesRecordedDirectoryIdentity(
          owned.identity,
          statIdentity(stats),
          os,
        )
      ) {
        return false;
      }
    }
    return true;
  }

  async function isSupersedableDeletion(
    record: DestructiveRecoveryRecord,
    inFlightIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (
      record.operation !== 'workspace-delete' ||
      record.worktreeId !== undefined ||
      record.state === 'completed' ||
      inFlightIds.has(record.operationId) ||
      !record.steps.every(
        (step) => isStepFreeStep(step) || isPreUpgradeRetainedGitCleanup(step),
      )
    ) {
      return false;
    }
    try {
      return (
        isRecordedProjectDirectory(
          await projectDirectoryIdentity(record.workspaceId),
          record.directoryIdentity,
        ) && (await areOwnedPathsUnreplaced(record, signal))
      );
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return false;
    }
  }

  async function isInterruptedIndexRemovalDeletion(
    record: DestructiveRecoveryRecord,
    inFlightIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const last = record.steps[record.steps.length - 1];
    if (
      record.operation !== 'workspace-delete' ||
      record.worktreeId !== undefined ||
      record.state === 'completed' ||
      inFlightIds.has(record.operationId) ||
      last?.phase !== 'canonical-index-removal' ||
      last.state === 'done' ||
      !record.steps
        .slice(0, -1)
        .every(
          (step) =>
            (isStepFreeStep(step) || isPreUpgradeRetainedGitCleanup(step)) &&
            (step.phase !== 'retained-git-cleanup' || step.state === 'done'),
        )
    ) {
      return false;
    }
    try {
      return (
        isRecordedProjectDirectory(
          await projectDirectoryIdentity(record.workspaceId),
          record.directoryIdentity,
        ) && (await areOwnedPathsUnreplaced(record, signal))
      );
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return false;
    }
  }

  async function isAdmittedByUserProjectDeletion(
    record: DestructiveRecoveryRecord,
    inFlightIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return (
      isResumableChildArchiveFailure(record, 'workspace-delete', inFlightIds) ||
      isSupersededChildArchiveFailure(
        record,
        'workspace-delete',
        inFlightIds,
      ) ||
      (await isSupersedableDeletion(record, inFlightIds, signal))
    );
  }

  async function readWorkspaceJournals(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<DestructiveRecoveryRecord[]> {
    throwIfCancelled(signal);
    const inspected = await inspectDestructiveJournals(dataRoot);
    if (inspected.issues.length > 0) {
      throw new Error('Destructive lifecycle journal has unreadable entries');
    }
    return inspected.records
      .map((entry) => entry.record)
      .filter((record) => record.workspaceId === workspaceId);
  }

  // A pre-UUID lifecycle is stored under the row's storage key. Only the
  // canonical slots count. A second slot or mismatched identity is ambiguous.
  async function readWorktreeJournal(
    workspaceId: string,
    references: readonly string[],
    signal?: AbortSignal,
  ): Promise<DestructiveRecoveryRecord | null> {
    throwIfCancelled(signal);
    const inspected = await inspectDestructiveJournals(dataRoot);
    let found: DestructiveRecoveryRecord | null = null;
    for (const reference of references) {
      const slot = lifecycleJournalSlotName(workspaceId, reference);
      if (
        inspected.issues.some(
          ({ path }) =>
            path === 'w5/destructive-lifecycles' ||
            path === `w5/destructive-lifecycles/${slot}`,
        )
      )
        throw new Error('Destructive lifecycle journal entry is unreadable');
      const record = inspected.records.find(
        (entry) => entry.name === slot,
      )?.record;
      if (!record) continue;
      if (
        found ||
        record.workspaceId !== workspaceId ||
        record.worktreeId !== reference
      )
        throw new Error('Ambiguous worktree journal identity');
      found = record;
    }
    return found;
  }

  async function discardContainerId(
    workspaceId: string,
    worktreeId: string,
    storageKey: string,
    createdAt: string | undefined,
    unfinished: DestructiveRecoveryRecord | null,
    signal?: AbortSignal,
  ): Promise<string> {
    if (storageKey === worktreeId) return worktreeId;
    const references = [worktreeId, storageKey];
    if (unfinished) {
      if (isWorktreeDiscardRecord(unfinished)) {
        const owned = references.find((reference) =>
          unfinished.ownedPaths.some(
            (entry) =>
              entry.path === archivedContainerDir(workspaceId, reference),
          ),
        );
        if (owned) return owned;
      } else if (
        unfinished.worktreeId &&
        references.includes(unfinished.worktreeId)
      ) {
        return unfinished.worktreeId;
      }
    }
    if (await lstatOrNull(archivedContainerDir(workspaceId, worktreeId)))
      return worktreeId;
    if (!(await lstatOrNull(archivedContainerDir(workspaceId, storageKey))))
      return worktreeId;
    const legacy = await readArchivedManifest(workspaceId, storageKey, signal);
    return legacy && createdAt !== undefined && legacy.createdAt !== createdAt
      ? worktreeId
      : storageKey;
  }

  async function hasUnfinishedWorkspaceDeletion(
    workspaceId: string,
    inFlightIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const records = await readWorkspaceJournals(workspaceId, signal);
    const record = records.find(
      (entry) =>
        entry.operation === 'workspace-delete' &&
        entry.worktreeId === undefined &&
        entry.state !== 'completed',
    );
    return (
      record !== undefined &&
      !(await isSupersedableDeletion(record, inFlightIds, signal))
    );
  }

  async function readStagedDescriptor(
    workspaceId: string,
    containerId: string,
    signal?: AbortSignal,
  ): Promise<ParsedStagedDescriptor | null> {
    throwIfCancelled(signal);
    const descriptorPath = join(
      archivedContainerDir(workspaceId, containerId),
      'git-state.staged.json',
    );
    const state = await readFileState(descriptorPath);
    if (state.state === 'absent') return null;
    if (state.state === 'unreadable') {
      throw new Error('Archived staged Git descriptor is unreadable');
    }
    return parseStagedDescriptor(state.raw);
  }

  async function readRecoveryJournal(
    workspaceId: string,
    containerId: string,
    signal?: AbortSignal,
  ): Promise<ParsedRecoveryJournal | null> {
    throwIfCancelled(signal);
    const journalPath = join(
      archivedContainerDir(workspaceId, containerId),
      'recovery.staged.json',
    );
    const state = await readFileState(journalPath);
    if (state.state === 'absent') return null;
    if (state.state === 'unreadable') {
      throw new Error('Archived recovery journal is unreadable');
    }
    return parseRecoveryJournal(state.raw);
  }

  async function readArchivedManifest(
    workspaceId: string,
    containerId: string,
    signal?: AbortSignal,
  ): Promise<ParsedArchivedManifest | null> {
    throwIfCancelled(signal);
    const manifestPath = join(
      archivedContainerDir(workspaceId, containerId),
      'container.json',
    );
    const state = await readFileState(manifestPath);
    if (state.state === 'absent') return null;
    if (state.state === 'unreadable') {
      throw new Error('Archived container manifest is unreadable');
    }
    return parseArchivedManifest(state.raw);
  }

  /**
   * Matches `readConfiguredRecoveryCandidates` in
   * `apps/desktop-app/src/main/lib/archived-container-recovery.ts:558-585`:
   * - Single-repo: `__single_repo__` at `relativePath: '.'`.
   * - Multi-repo: persisted `repos` overlaid with `canopy.json` when
   *   `sourceRepoPath` is present, plus `__workspace_root__` at `'.'`, and
   *   `repos/<id>` for each included repository (preserving explicit empty
   *   `includedRepoIds: []`).
   */
  async function resolveConfiguredSourceCandidates(
    manifest: Record<string, unknown>,
    includedRepoIds: readonly string[] | undefined,
    signal?: AbortSignal,
  ): Promise<ConfiguredSourceCandidate[]> {
    throwIfCancelled(signal);
    const type = manifest.type;
    if (type === 'single-repo') {
      return typeof manifest.repoPath === 'string' &&
        manifest.repoPath.length > 0
        ? [
            {
              repoId: '__single_repo__',
              referenceRepoPath: manifest.repoPath,
              relativePath: '.',
            },
          ]
        : [];
    }
    if (type === 'multi-repo') {
      const localRepos: Array<{
        readonly id: string;
        readonly name: string;
        readonly repoPath: string;
      }> = [];
      if (Array.isArray(manifest.repos)) {
        for (const entry of manifest.repos) {
          if (
            !isRecord(entry) ||
            typeof entry.id !== 'string' ||
            typeof entry.repoPath !== 'string'
          ) {
            continue;
          }
          localRepos.push({
            id: entry.id,
            name: typeof entry.name === 'string' ? entry.name : entry.id,
            repoPath: entry.repoPath,
          });
        }
      }
      const sourceRepoPath =
        typeof manifest.sourceRepoPath === 'string' &&
        manifest.sourceRepoPath.length > 0
          ? manifest.sourceRepoPath
          : undefined;
      const suppressedRepoIds = normalizeSuppressedRepoIds(
        manifest.suppressedRepoIds,
      );

      let effectiveRepos: readonly {
        readonly id: string;
        readonly repoPath: string;
      }[] = localRepos;
      if (sourceRepoPath && options.canopyJson) {
        const refRoot = options.resolveReferenceRepoPath
          ? await options.resolveReferenceRepoPath(sourceRepoPath, signal)
          : sourceRepoPath;
        throwIfCancelled(signal);
        const verdict = await options.canopyJson.read(refRoot);
        if (verdict.kind === 'invalid') {
          throw new Error(verdict.message);
        }
        if (
          verdict.kind === 'valid' &&
          Object.prototype.hasOwnProperty.call(verdict.file, 'repos')
        ) {
          effectiveRepos = overlaySourceRepos(
            { repos: localRepos, suppressedRepoIds },
            { repos: verdict.file.repos },
          ).repos;
        }
      }

      const included =
        includedRepoIds !== undefined ? new Set(includedRepoIds) : null;
      return [
        ...(sourceRepoPath
          ? [
              {
                repoId: '__workspace_root__',
                referenceRepoPath: sourceRepoPath,
                relativePath: '.',
              },
            ]
          : []),
        ...effectiveRepos
          .filter((repo) => !included || included.has(repo.id))
          .map((repo) => ({
            repoId: repo.id,
            referenceRepoPath: repo.repoPath,
            relativePath: `repos/${repo.id}`,
          })),
      ];
    }
    return [];
  }

  async function classifySources(
    manifest: Record<string, unknown>,
    includedRepoIds: readonly string[] | undefined,
    scope: ReadonlySet<string> | null,
    signal?: AbortSignal,
  ): Promise<PlannedSource[]> {
    const candidates = (
      await resolveConfiguredSourceCandidates(manifest, includedRepoIds, signal)
    ).filter((candidate) => !scope || scope.has(candidate.repoId));
    const gitUsable = await git.isGitUsable(signal);
    const sources: PlannedSource[] = [];
    for (const candidate of candidates) {
      throwIfCancelled(signal);
      const classified = gitUsable
        ? await classifyWorktreeSource(
            candidate.referenceRepoPath,
            git,
            os,
            signal,
          )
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

  function registeredCheckoutsOf(
    source: { relativePath: string },
    paths: { canonicalPath: string; quarantinePath: string },
  ): string[] {
    return [paths.canonicalPath, paths.quarantinePath].map((root) =>
      source.relativePath === '.' ? root : join(root, source.relativePath),
    );
  }

  function recordedRefsOf(
    descriptor: ParsedStagedDescriptor | null,
    workspaceId: string,
    containerId: string,
  ): (repoId: string) => {
    own: ParsedStagedRepository[];
    foreign: number;
  } {
    return (repoId) => {
      const named = (descriptor?.repositories ?? []).filter(
        (repository) => repository.repoId === repoId,
      );
      const own = named.filter((repository) =>
        isArchivedContainerSnapshotRef(
          workspaceId,
          containerId,
          repoId,
          repository.snapshotRef,
        ),
      );
      return { own, foreign: named.length - own.length };
    };
  }

  async function observeGitSource(
    source: PlannedSource,
    recorded: { own: ParsedStagedRepository[]; foreign: number },
    paths: { canonicalPath: string; quarantinePath: string },
    earlierCleaned: boolean,
    signal?: AbortSignal,
  ): Promise<{
    observed: GitSourceObservation;
    gitCommonDir: string | null;
    error?: string;
  }> {
    throwIfCancelled(signal);
    const unreached: GitSourceObservation = {
      reachable: false,
      recordedHere: true,
      registered: false,
      refsNamed: recorded.own.length + recorded.foreign,
      refsForeign: recorded.foreign,
      refsDeletable: 0,
      gitFailed: false,
    };
    if (source.state !== 'available' || !source.gitCommonDir) {
      return { observed: unreached, gitCommonDir: null };
    }
    try {
      const probe = await git.probeGitCommonDir(source.path, true, signal);
      if (!probe || probe.code !== 0) {
        return { observed: unreached, gitCommonDir: null };
      }
      const common = await realpath(resolve(source.path, probe.stdout.trim()));
      if (common !== source.gitCommonDir) {
        return { observed: unreached, gitCommonDir: null };
      }
      const registered =
        earlierCleaned ||
        (await hasWorktreeRegistration(
          common,
          registeredCheckoutsOf(source, paths),
          signal,
        ));
      let recordedHere = true;
      let refsDeletable = 0;
      for (const repository of recorded.own) {
        throwIfCancelled(signal);
        let recProbe: WorktreeDiscardGitProbeResult | null;
        try {
          recProbe = await git.probeGitCommonDir(
            repository.referenceRepoPath,
            true,
            signal,
          );
        } catch (error) {
          rethrowIfCancelled(error, signal);
          recProbe = null;
        }
        const recCommon =
          recProbe && recProbe.code === 0
            ? await realpath(
                resolve(repository.referenceRepoPath, recProbe.stdout.trim()),
              ).catch(() => null)
            : null;
        if (recCommon !== common) {
          recordedHere = false;
          continue;
        }
        const snapshot = await git.inspectSnapshotRef({
          repoPath: source.path,
          refName: repository.snapshotRef,
          expectedCommit: repository.worktreeSnapshotCommit,
          signal,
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
      rethrowIfCancelled(error, signal);
      return {
        error: error instanceof Error ? error.message : String(error),
        observed: { ...unreached, reachable: true, gitFailed: true },
        gitCommonDir: null,
      };
    }
  }

  async function predictGitCleanup(
    sources: readonly PlannedSource[],
    recordedOf: (repoId: string) => {
      own: ParsedStagedRepository[];
      foreign: number;
    },
    paths: { canonicalPath: string; quarantinePath: string },
    earlier: ReadonlyMap<string, GitCleanupOutcome> = new Map(),
    signal?: AbortSignal,
  ): Promise<{ repoId: string; facts: GitCleanupFacts }[]> {
    const predicted: { repoId: string; facts: GitCleanupFacts }[] = [];
    for (const source of sources) {
      const { observed } = await observeGitSource(
        source,
        recordedOf(source.repoId),
        paths,
        earlier.get(source.repoId) === 'cleaned',
        signal,
      );
      predicted.push({
        repoId: source.repoId,
        facts: predictedGitCleanupFacts(observed),
      });
    }
    return predicted;
  }

  async function describeRepositories(
    targetPath: string,
    sources: readonly {
      repoId: string;
      relativePath: string;
      state: WorktreeDiscardSourceState;
    }[],
    signal?: AbortSignal,
  ): Promise<NonNullable<WorktreeDiscardTarget['repositories']>> {
    const repositories: NonNullable<WorktreeDiscardTarget['repositories']> = [];
    for (const source of sources) {
      throwIfCancelled(signal);
      const repoPath =
        source.relativePath === '.'
          ? targetPath
          : join(targetPath, source.relativePath);
      const present = await lstatOrNull(repoPath).catch(() => null);
      if (!present?.isDirectory()) continue;
      repositories.push({
        repoId: source.repoId,
        relativePath: source.relativePath,
        ...(source.state === 'available'
          ? {
              uncommittedChanges: await git.readUncommittedChanges(
                repoPath,
                signal,
              ),
            }
          : {}),
      });
    }
    return repositories;
  }

  /** Reuses canonical `isBornBeforeLaterDirectories` (CAN-5024). */
  async function probeProtectedPathIdentity(
    targetPath: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const readDirStats = async (filePath: string): Promise<Stats | null> => {
      const stats = await lstatOrNull(filePath);
      return stats && stats.isDirectory() && !stats.isSymbolicLink()
        ? stats
        : null;
    };
    const { stat, verified } = await isBornBeforeLaterDirectories(
      targetPath,
      workspaceDir(workspaceId),
      readDirStats,
      { dataRoot, signal },
    );
    if (!stat || !verified) return null;
    return statIdentity(stat);
  }

  async function isRecoveryRepositoryBlocked(
    repository: ParsedRecoveryRepository,
    signal?: AbortSignal,
  ): Promise<boolean> {
    throwIfCancelled(signal);
    const probe = await git
      .probeGitCommonDir(repository.referenceRepoPath, true, signal)
      .catch((error: unknown) => {
        rethrowIfCancelled(error, signal);
        return null;
      });
    if (!probe || probe.code !== 0) return true;
    const commonDir = await realpath(
      resolve(repository.referenceRepoPath, probe.stdout.trim()),
    ).catch(() => null);
    if (!commonDir) return true;
    if (repository.repositoryIdentity !== null) {
      const expectedIdentity = `${repository.repositoryIdentity.path}:${repository.repositoryIdentity.dev}:${repository.repositoryIdentity.ino}:${repository.repositoryIdentity.birthtimeMs}`;
      const liveIdentity = await repositoryIdentityOf(commonDir).catch(
        () => null,
      );
      if (
        !liveIdentity ||
        !matchesRecordedRepositoryIdentity(expectedIdentity, liveIdentity, os)
      ) {
        return true;
      }
    }
    return hasWorktreeRegistration(commonDir, repository.worktreePaths, signal);
  }

  // A v3 finish can still remove a checkout or its quarantine. The
  // confirmation must include that exact occupant, even across device drift.
  async function retainedOccupant(
    workspaceId: string,
    manifest: ParsedArchivedManifest,
    journal: ParsedRecoveryJournal,
    config: Record<string, unknown>,
  ): Promise<{
    kind: 'live-checkout' | 'git-quarantine';
    path: string;
    identity: string;
  } | null> {
    if (journal.phase === 'removed') return null;
    const name =
      manifest.originalWorktree.uuid === manifest.id
        ? (manifest.originalWorktree.displayName ?? manifest.id)
        : manifest.id;
    if (!isValidId(name)) throw new Error('Invalid recovery checkout name.');
    const canonical = join(worktreesRootDir(workspaceId, config), name);
    const quarantine = quarantinePathOf(canonical);
    const source =
      journal.phase === 'captured' ? await lstatOrNull(canonical) : null;
    const aside = await lstatOrNull(quarantine);
    const current = source ?? aside;
    if (!current) return null;
    if ((source && aside) || !current.isDirectory() || !journal.identity)
      throw new Error('Unverified recovery occupant.');
    const path = source ? canonical : quarantine;
    await assertOwnedRecoveryPath(dataRoot, path);
    const identity = directoryStatIdentity(journal.identity);
    if (!matchesRecordedDirectoryIdentity(identity, statIdentity(current), os))
      throw new Error('Recovery checkout identity changed.');
    return {
      kind: source ? 'live-checkout' : 'git-quarantine',
      path,
      identity,
    };
  }

  async function inspectRetainedArchiveBlockedRepos(
    workspaceId: string,
    manifest: ParsedArchivedManifest,
    config: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{
    readonly occupant?: Awaited<ReturnType<typeof retainedOccupant>>;
    readonly blocked: readonly string[];
    readonly unverified: boolean;
    readonly journal: ParsedRecoveryJournal | null;
  }> {
    if (manifest.version !== 3 || !manifest.recovery?.gitCleanupPending) {
      return { blocked: [], unverified: false, journal: null };
    }
    const journal = await readRecoveryJournal(workspaceId, manifest.id, signal);
    if (
      !journal ||
      journal.createdAt !== manifest.createdAt ||
      journal.recovery.payloadId !== manifest.recovery.payloadId
    ) {
      return { blocked: [], unverified: true, journal: null };
    }
    const occupant = await retainedOccupant(
      workspaceId,
      manifest,
      journal,
      config,
    );
    let unverified = false;
    if (occupant) {
      const payloadDir = join(
        archivedContainerDir(workspaceId, manifest.id),
        'recovery-files',
        journal.recovery.payloadId,
      );
      unverified =
        !(await retainedPayloadMatches(
          dataRoot,
          payloadDir,
          journal.recovery.digest,
          signal,
        )) ||
        (journal.phase === 'captured' &&
          !(await retainedPayloadMatches(
            dataRoot,
            occupant.path,
            journal.sourceDigest ?? journal.recovery.digest,
            signal,
          )));
    }
    const blocked: string[] = [];
    for (const repository of journal.repositories ?? []) {
      const isBlocked = await isRecoveryRepositoryBlocked(
        repository,
        signal,
      ).catch((error: unknown) => {
        rethrowIfCancelled(error, signal);
        return true;
      });
      if (isBlocked) {
        blocked.push(repository.referenceRepoPath);
      }
    }
    return { blocked, unverified, journal, occupant };
  }

  async function inspectRetainedArchiveDiscard(
    workspaceId: string,
    worktreeId: string,
    ignoreInterruptedDeletion: boolean,
    inFlightIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<{
    description: WorktreeDiscardDescription;
    retained?: RetainedArchivePlan;
  }> {
    throwIfCancelled(signal);
    const containerPath = archivedContainerDir(workspaceId, worktreeId);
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
      manifest: ParsedArchivedManifest | null = null,
      sources: readonly RetainedSource[] = [],
    ): { description: WorktreeDiscardDescription } => {
      const desc: Omit<WorktreeDiscardDescription, 'confirmation'> = {
        ...base,
        ...(manifest ? { createdAt: manifest.createdAt } : {}),
        sources: sources.map(({ repoId, path, state }) => ({
          repoId,
          path,
          state,
        })),
        status: 'refused',
        refusal: { reason },
      };
      return {
        description: {
          ...desc,
          confirmation: retainedConfirmationOf(desc, manifest),
        },
      };
    };

    let manifest: ParsedArchivedManifest | null;
    try {
      const manifestState = await readFileState(
        join(containerPath, 'container.json'),
      );
      if (manifestState.state === 'absent') return refuse('not-found');
      if (manifestState.state === 'unreadable')
        return refuse('evidence-unreadable');
      manifest = parseArchivedManifest(manifestState.raw);
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return refuse('evidence-unreadable');
    }
    if (!manifest) return refuse('unsupported-workspace');
    if (manifest.id !== worktreeId || manifest.projectId !== workspaceId)
      return refuse('evidence-mismatch');
    if (manifest.version === 3 && manifest.restoreStaging !== undefined) {
      return refuse('busy', manifest);
    }

    const configRead = readWorkspaceManifest(
      await readFileState(join(workspaceDir(workspaceId), 'workspace.json')),
    );
    if (configRead.authority !== 'ok') {
      return refuse('configuration-unreadable', manifest);
    }
    const config = configRead.document;
    if (config.type === 'cowork') {
      return refuse('unsupported-workspace', manifest);
    }
    if (config.type === 'single-repo' && typeof config.repoPath !== 'string') {
      return refuse('configuration-unreadable', manifest);
    }

    try {
      await readWorkspaceJournals(workspaceId, signal);
      if (
        !ignoreInterruptedDeletion &&
        (await hasUnfinishedWorkspaceDeletion(workspaceId, inFlightIds, signal))
      ) {
        return refuse('project-deletion-pending', manifest);
      }
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return refuse('evidence-unreadable', manifest);
    }

    if (!(await git.isGitUsable(signal)))
      return refuse('source-unverified', manifest);

    const containerStats = await lstatOrNull(containerPath).catch(() => null);
    if (!containerStats) return refuse('not-found', manifest);
    if (!containerStats.isDirectory() || containerStats.isSymbolicLink()) {
      return refuse('unverifiable-target', manifest);
    }

    const causes: WorktreeDiscardCause[] = [];
    const blocked: {
      repoId?: string;
      path: string;
      refs: { snapshotRef: string; worktreeSnapshotCommit: string }[];
      registrations: boolean;
      cleanupBlocked: boolean;
    }[] = [];
    const mergeBlocked = (entry: (typeof blocked)[number]): void => {
      const existing = blocked.find(
        (candidate) => resolve(candidate.path) === resolve(entry.path),
      );
      if (!existing) {
        blocked.push({ ...entry, refs: [...entry.refs] });
        return;
      }
      existing.repoId ??= entry.repoId;
      existing.refs.push(...entry.refs);
      existing.registrations ||= entry.registrations;
      existing.cleanupBlocked ||= entry.cleanupBlocked;
    };

    let recoveryJournal: ParsedRecoveryJournal | null = null;
    let occupant: Awaited<ReturnType<typeof retainedOccupant>> = null;
    if (manifest.version === 2) {
      for (const repo of manifest.gitState?.repositories ?? []) {
        throwIfCancelled(signal);
        const snapshot = await git
          .inspectSnapshotRef({
            repoPath: repo.referenceRepoPath,
            refName: repo.snapshotRef,
            expectedCommit: repo.worktreeSnapshotCommit,
            signal,
          })
          .catch((error: unknown) => {
            rethrowIfCancelled(error, signal);
            return null;
          });
        if (!snapshot || snapshot.ref === 'other' || !snapshot.commitPresent) {
          mergeBlocked({
            repoId: repo.repoId,
            path: repo.referenceRepoPath,
            refs: [
              {
                snapshotRef: repo.snapshotRef,
                worktreeSnapshotCommit: repo.worktreeSnapshotCommit,
              },
            ],
            registrations: false,
            cleanupBlocked: false,
          });
        }
      }
    } else {
      let staged: ParsedStagedDescriptor | null;
      try {
        staged = await readStagedDescriptor(workspaceId, worktreeId, signal);
      } catch (error) {
        rethrowIfCancelled(error, signal);
        return refuse('evidence-unreadable', manifest);
      }
      if (manifest.recovery?.gitCleanupPending) {
        const inspected = await inspectRetainedArchiveBlockedRepos(
          workspaceId,
          manifest,
          config,
          signal,
        ).catch((error: unknown) => {
          rethrowIfCancelled(error, signal);
          return null;
        });
        if (!inspected) return refuse('unverifiable-target', manifest);
        if (!inspected.journal) return refuse('evidence-mismatch', manifest);
        recoveryJournal = inspected.journal;
        occupant = inspected.occupant ?? null;
        if (inspected.unverified) {
          causes.push('archive-recovery-unverified');
        }
        const stuck = inspected.blocked.map((entry) => resolve(entry));
        if (stuck.length > 0) {
          for (const repo of recoveryJournal?.repositories ?? []) {
            mergeBlocked({
              path: repo.referenceRepoPath,
              refs: [],
              registrations: true,
              cleanupBlocked: stuck.includes(resolve(repo.referenceRepoPath)),
            });
          }
        }
      }
      if (staged && staged.repositories.length > 0) {
        for (const repo of staged.repositories) {
          throwIfCancelled(signal);
          const snapshot = await git
            .inspectSnapshotRef({
              repoPath: repo.referenceRepoPath,
              refName: repo.snapshotRef,
              expectedCommit: repo.worktreeSnapshotCommit,
              signal,
            })
            .catch((error: unknown) => {
              rethrowIfCancelled(error, signal);
              return null;
            });
          if (
            !snapshot ||
            snapshot.ref === 'other' ||
            !snapshot.commitPresent
          ) {
            mergeBlocked({
              repoId: repo.repoId,
              path: repo.referenceRepoPath,
              refs: [
                {
                  snapshotRef: repo.snapshotRef,
                  worktreeSnapshotCommit: repo.worktreeSnapshotCommit,
                },
              ],
              registrations: false,
              cleanupBlocked: false,
            });
          }
        }
      } else if (staged && (staged.status === 'ready' || staged.teardown)) {
        return refuse('evidence-mismatch', manifest);
      }
    }

    const sources: RetainedSource[] = [];
    if (blocked.length > 0) {
      let configured: ConfiguredSourceCandidate[];
      try {
        configured = await resolveConfiguredSourceCandidates(
          config,
          undefined,
          signal,
        );
      } catch (error) {
        rethrowIfCancelled(error, signal);
        return refuse('configuration-unreadable', manifest);
      }
      for (const entry of blocked) {
        const match = configured.find(
          (candidate) =>
            resolve(candidate.referenceRepoPath) === resolve(entry.path) &&
            (entry.repoId === undefined || candidate.repoId === entry.repoId),
        );
        if (!match) return refuse('evidence-mismatch', manifest, sources);
        const existing = sources.find((s) => s.repoId === match.repoId);
        if (existing) {
          existing.refs.push(...entry.refs);
          continue;
        }
        const classified = await classifyWorktreeSource(
          match.referenceRepoPath,
          git,
          os,
          signal,
        );
        sources.push({
          repoId: match.repoId,
          path: match.referenceRepoPath,
          relativePath: match.relativePath,
          state: classified.state,
          ...(classified.gitCommonDir
            ? { gitCommonDir: classified.gitCommonDir }
            : {}),
          refs: [...entry.refs],
          registrations: entry.registrations,
          cleanupBlocked: entry.cleanupBlocked,
        });
      }
      if (sources.some((source) => source.state === 'unverified')) {
        return refuse('source-unverified', manifest, sources);
      }
      for (const source of sources) {
        if (source.state !== 'available') continue;
        if (source.cleanupBlocked) {
          return refuse('evidence-mismatch', manifest, sources);
        }
        for (const ref of source.refs) {
          const inspected = await git
            .inspectSnapshotRef({
              repoPath: source.path,
              refName: ref.snapshotRef,
              expectedCommit: ref.worktreeSnapshotCommit,
              signal,
            })
            .catch((error: unknown) => {
              rethrowIfCancelled(error, signal);
              return null;
            });
          if (!inspected) return refuse('source-unverified', manifest, sources);
          if (inspected.ref === 'other') {
            return refuse('evidence-mismatch', manifest, sources);
          }
        }
      }
      if (!sources.some((source) => source.state !== 'available')) {
        return refuse('evidence-mismatch', manifest, sources);
      }
      causes.unshift('source-gone');
    }

    if (causes.length === 0) return refuse('no-broken-removal', manifest);

    const targets: { kind: WorktreeDiscardTargetKind; path: string }[] = [
      { kind: 'retained-archive', path: containerPath },
    ];
    const describedTargets: WorktreeDiscardTarget[] = [
      {
        kind: 'retained-archive',
        path: containerPath,
        identity: statIdentity(containerStats),
        identityVerified: false,
        reason: causes[0],
      },
    ];
    if (occupant) {
      const repositories = [];
      for (const entry of recoveryJournal?.repositories ?? []) {
        const relativePath = entry.relativePath || '.';
        const path = join(occupant.path, relativePath);
        if (path !== occupant.path && !isPathInside(occupant.path, path))
          return refuse('unverifiable-target', manifest);
        if (!(await lstatOrNull(path))?.isDirectory()) continue;
        await assertOwnedRecoveryPath(dataRoot, path);
        const source = sources.find(
          (item) => item.relativePath === relativePath,
        );
        repositories.push({
          repoId: source?.repoId ?? relativePath,
          relativePath,
          ...(source?.state === 'available'
            ? {
                uncommittedChanges: await git.readUncommittedChanges(
                  path,
                  signal,
                ),
              }
            : {}),
        });
      }
      targets.unshift({ kind: occupant.kind, path: occupant.path });
      describedTargets.unshift({
        ...occupant,
        identityVerified: false,
        reason: causes.includes('archive-recovery-unverified')
          ? 'archive-recovery-unverified'
          : causes[0],
        repositories,
      });
    }
    const mayRemain: WorktreeDiscardDescription['mayRemain'] = sources
      .filter((source) => source.state !== 'available')
      .flatMap((source) => [
        ...(source.registrations
          ? [{ kind: 'git-registration' as const, repoId: source.repoId }]
          : []),
        ...(source.refs.length > 0
          ? [{ kind: 'git-ref' as const, repoId: source.repoId }]
          : []),
      ]);
    const descriptionWithoutConfirmation: Omit<
      WorktreeDiscardDescription,
      'confirmation'
    > = {
      ...base,
      createdAt: manifest.createdAt,
      status: 'discardable',
      causes,
      sources: sources.map(({ repoId, path, state }) => ({
        repoId,
        path,
        state,
      })),
      targets: describedTargets,
      alsoDeleted: [
        'chats',
        'plans',
        'attachments',
        'cost-history',
        ...(manifest.version === 3 ? (['retained-payload-copy'] as const) : []),
      ],
      mayRemain,
    };
    const checkoutName = manifest.originalWorktree.displayName ?? worktreeId;
    const checkoutRoot = worktreesRootDir(workspaceId, config);
    const canonicalPath = isSafePathSegment(checkoutName)
      ? resolve(join(checkoutRoot, checkoutName))
      : '';
    const plan: RetainedArchivePlan = {
      workspaceId,
      worktreeId,
      manifest,
      containerPath,
      containerIdentity: {
        dev: containerStats.dev,
        ino: containerStats.ino,
        birthtimeMs: containerStats.birthtimeMs,
      },
      sources,
      targets,
      canonicalPath,
      quarantinePath: canonicalPath ? quarantinePathOf(canonicalPath) : '',
    };
    return {
      description: {
        ...descriptionWithoutConfirmation,
        confirmation: retainedConfirmationOf(
          descriptionWithoutConfirmation,
          manifest,
        ),
      },
      retained: plan,
    };
  }

  async function inspectWorktreeDiscard(
    params: Parameters<WorktreeDiscardService['describeWorktreeDiscard']>[0],
  ): Promise<DiscardInspection> {
    const { workspaceId, worktreeId, signal } = params;
    throwIfCancelled(signal);
    const inFlightIds = new Set(params.inFlightOperationIds ?? []);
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
    ): DiscardInspection =>
      finishInspection({
        ...base,
        ...extra,
        status: 'refused',
        refusal: { reason, ...(retry ? { retry } : {}) },
      });

    if (!isValidId(workspaceId) || !isValidId(worktreeId)) {
      return refuse('not-found');
    }

    const listRead = readWorktreeList(
      await readFileState(join(workspaceDir(workspaceId), 'worktrees.json')),
      workspaceId,
    );
    if (listRead.authority !== 'ok' && listRead.authority !== 'absent') {
      return refuse('list-unreadable');
    }
    const worktrees = listRead.authority === 'ok' ? listRead.worktrees : [];
    const row = worktrees.find((entry) => entry.uuid === worktreeId) ?? null;
    let journal: DestructiveRecoveryRecord | null;
    try {
      journal = await readWorktreeJournal(
        workspaceId,
        row ? worktreeSavedReferencesOfRow(row) : [worktreeId],
        signal,
      );
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return refuse('evidence-unreadable');
    }
    const unfinished =
      journal !== null && journal.state !== 'completed' ? journal : null;

    const interrupted =
      unfinished !== null && isWorktreeDiscardRecord(unfinished)
        ? unfinished
        : null;

    if (!row && unfinished === null && params.retainedArchives === true) {
      const retained = await inspectRetainedArchiveDiscard(
        workspaceId,
        worktreeId,
        params.ignoreInterruptedDeletion === true,
        inFlightIds,
        signal,
      );
      return {
        description: retained.description,
        ...(retained.retained ? { retained: retained.retained } : {}),
      };
    }
    if (!row && !(interrupted && isMissingRowResume(interrupted))) {
      return refuse('not-found');
    }

    const configRead = readWorkspaceManifest(
      await readFileState(join(workspaceDir(workspaceId), 'workspace.json')),
    );
    const manifestDoc =
      configRead.authority === 'ok' ? configRead.document : null;

    // Canonical key capture: use normalized row.displayName / row.storageKey,
    // never an unvalidated raw checkoutName field.
    const interruptedKeyFallback = interrupted?.worktreeId ?? worktreeId;
    const captured = interrupted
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

    if (
      !isSafePathSegment(captured.checkoutName) ||
      !isSafePathSegment(captured.storageKey)
    ) {
      return refuse('unverifiable-target', known);
    }

    const checkoutRoot = worktreesRootDir(workspaceId, manifestDoc);
    const canonicalPath = resolve(join(checkoutRoot, captured.checkoutName));
    if (!isPathInside(checkoutRoot, canonicalPath)) {
      return refuse('unverifiable-target', known);
    }
    const quarantinePath = quarantinePathOf(canonicalPath);
    let containerId: string;
    try {
      containerId = await discardContainerId(
        workspaceId,
        worktreeId,
        captured.storageKey,
        row?.createdAt,
        unfinished,
        signal,
      );
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return refuse('evidence-unreadable', known);
    }

    if (params.review) {
      if (params.review.expectedCreatedAt !== createdAt)
        return refuse('other-incarnation', known);
      if (params.review.operationId !== journal?.operationId)
        return refuse('evidence-mismatch', known);
    }
    if (unfinished && unfinished.createdAt !== createdAt) {
      return refuse('other-incarnation', known);
    }
    if (unfinished && inFlightIds.has(unfinished.operationId)) {
      return refuse('busy', known);
    }

    if (configRead.authority !== 'ok' || !manifestDoc) {
      return refuse('configuration-unreadable', known);
    }
    if (manifestDoc.type === 'cowork') {
      return refuse('unsupported-workspace', known);
    }
    if (
      manifestDoc.type === 'single-repo' &&
      (typeof manifestDoc.repoPath !== 'string' ||
        manifestDoc.repoPath.length === 0)
    ) {
      return refuse('configuration-unreadable', known);
    }

    try {
      await readWorkspaceJournals(workspaceId, signal);
      if (
        params.ignoreInterruptedDeletion !== true &&
        (await hasUnfinishedWorkspaceDeletion(workspaceId, inFlightIds, signal))
      ) {
        return refuse('project-deletion-pending', known);
      }
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return refuse('evidence-unreadable', known);
    }

    // Verify checkoutRoot (when present) is not a symlink/junction escaping workspaceDir.
    const checkoutRootStats = await lstatOrNull(checkoutRoot).catch(() => null);
    if (checkoutRootStats !== null) {
      if (
        !checkoutRootStats.isDirectory() ||
        checkoutRootStats.isSymbolicLink()
      ) {
        return refuse('unverifiable-target', known);
      }
      const contained = await resolveContainedRealPath(
        workspaceDir(workspaceId),
        checkoutRoot,
      ).catch(() => null);
      if (contained === null) {
        return refuse('unverifiable-target', known);
      }
    }

    const rowIncludedRepoIds =
      row && Array.isArray(row.includedRepoIds)
        ? row.includedRepoIds.filter(
            (entry): entry is string => typeof entry === 'string',
          )
        : undefined;
    const scope =
      !row && interrupted ? missingRowSourceScope(interrupted) : null;
    let sources: PlannedSource[];
    try {
      sources = await classifySources(
        manifestDoc,
        rowIncludedRepoIds,
        scope,
        signal,
      );
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return refuse('configuration-unreadable', known);
    }

    const publicSources: WorktreeDiscardSource[] = sources.map(
      ({ repoId, path, state }) => ({ repoId, path, state }),
    );
    const described = { ...base, ...known, sources: publicSources };
    const allowedRootOf = (kind: WorktreeDiscardTargetKind): string =>
      kind === 'files-only-recovery'
        ? archivedContainersRootDir(workspaceId)
        : checkoutRoot;
    const targetOf = (
      kind: WorktreeDiscardTargetKind,
      targetPath: string,
      identity: string,
    ): PlannedTarget => ({
      kind,
      path: targetPath,
      asidePath: discardAsidePathOf(targetPath, captured.checkoutName, kind),
      location: targetPath,
      identity,
      allowedRoot: allowedRootOf(kind),
    });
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
        : {
            repositories: await describeRepositories(
              target.location,
              sources,
              signal,
            ),
          }),
    });
    const deletedData: WorktreeDiscardDescription['alsoDeleted'] = [
      'chats',
      'plans',
      'attachments',
      'cost-history',
    ];

    if (interrupted) {
      const targets: PlannedTarget[] = [];
      for (const owned of interrupted.ownedPaths) {
        throwIfCancelled(signal);
        let kind: WorktreeDiscardTargetKind | null = null;
        if (owned.path === quarantinePath) kind = 'git-quarantine';
        else if (owned.path === archivedContainerDir(workspaceId, containerId))
          kind = 'files-only-recovery';
        else if (owned.path === canonicalPath) {
          kind = interrupted.ownedPaths.some(
            (entry) => entry.path === quarantinePath && entry.identity !== null,
          )
            ? 'recreated-checkout-path'
            : 'live-checkout';
        }
        const asidePath = kind
          ? discardAsidePathOf(owned.path, captured.checkoutName, kind)
          : null;
        let actualStats: Stats | null;
        let asideStats: Stats | null;
        try {
          actualStats = await lstatOrNull(owned.path);
          asideStats = asidePath ? await lstatOrNull(asidePath) : null;
        } catch {
          return refuse('unverifiable-target', described);
        }
        const actual =
          actualStats &&
          actualStats.isDirectory() &&
          !actualStats.isSymbolicLink()
            ? statIdentity(actualStats)
            : null;
        const aside =
          asideStats && asideStats.isDirectory() && !asideStats.isSymbolicLink()
            ? statIdentity(asideStats)
            : null;
        if (actualStats === null && asideStats === null) continue;
        if (
          (actualStats !== null && actual === null) ||
          (asideStats !== null && aside === null)
        ) {
          return refuse('unverifiable-target', described);
        }
        const expected = owned.identity;
        if (
          expected === null ||
          (actual !== null &&
            !matchesDiscardDirectoryIdentity(expected, actual, os)) ||
          (aside !== null &&
            !matchesDiscardDirectoryIdentity(expected, aside, os))
        ) {
          return refuse('unverifiable-target', described);
        }
        const observed = aside ?? actual;
        if (!kind || !asidePath || observed === null) continue;
        targets.push({
          ...targetOf(kind, owned.path, observed),
          location: aside !== null ? asidePath : owned.path,
        });
      }
      const plan: DiscardPlan = {
        createdAt,
        row,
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
      for (const target of targets) {
        resumedTargets.push(
          await publicTargetOf(target, 'interrupted-discard'),
        );
      }
      let descriptor: ParsedStagedDescriptor | null = null;
      let evidence: GitRefEvidence = { state: 'absent' };
      try {
        descriptor = await readStagedDescriptor(
          workspaceId,
          containerId,
          signal,
        );
        evidence = descriptor
          ? {
              state: 'read',
              repoIds: descriptor.repositories.map((entry) => entry.repoId),
            }
          : { state: 'absent' };
      } catch (error) {
        rethrowIfCancelled(error, signal);
        evidence = { state: 'unknown' };
      }
      if (
        evidence.state === 'absent' &&
        interrupted.steps.some(
          (step) => step.phase === 'discard:target:files-only-recovery',
        )
      ) {
        evidence = { state: 'unknown' };
      }
      const gitCleanupDone = interrupted.steps.some(
        (step) => step.phase === 'discard:git-cleanup' && step.state === 'done',
      );
      return finishInspection(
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
              recordedRefsOf(descriptor, workspaceId, containerId),
              { canonicalPath, quarantinePath },
              recordedGitCleanup(interrupted),
              signal,
            ),
            evidence,
            gitCleanupDone ? recordedGitCleanup(interrupted) : undefined,
          ),
        },
        plan,
      );
    }

    if (!row) return refuse('not-found', described);

    let descriptor: ParsedStagedDescriptor | null;
    let recoveryJournal: ParsedRecoveryJournal | null;
    let canonical: Stats | null;
    let quarantine: Stats | null;
    let container: Stats | null;
    let manifestPresent: boolean;
    let asideOccupied: boolean;
    try {
      descriptor = await readStagedDescriptor(workspaceId, containerId, signal);
      recoveryJournal = await readRecoveryJournal(
        workspaceId,
        containerId,
        signal,
      );
      [canonical, quarantine, container] = await Promise.all([
        lstatOrNull(canonicalPath),
        lstatOrNull(quarantinePath),
        lstatOrNull(archivedContainerDir(workspaceId, containerId)),
      ]);
      manifestPresent =
        (await lstatOrNull(
          join(
            archivedContainerDir(workspaceId, containerId),
            'container.json',
          ),
        )) !== null;
      const asides = await Promise.all(
        REMOVAL_ORDER.map((kind) =>
          lstatOrNull(
            discardAsidePathOf(
              kind === 'files-only-recovery'
                ? archivedContainerDir(workspaceId, containerId)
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
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return refuse('evidence-unreadable', described);
    }

    if (asideOccupied) return refuse('unverifiable-target', described);
    const teardown = descriptor?.teardown;
    if (
      (teardown &&
        (resolve(teardown.canonicalPath) !== canonicalPath ||
          resolve(teardown.quarantinePath) !== quarantinePath)) ||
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
    ) {
      return refuse('evidence-mismatch', described);
    }

    if (manifestPresent) {
      const archivedManifest = await readArchivedManifest(
        workspaceId,
        containerId,
        signal,
      ).catch((error: unknown) => {
        rethrowIfCancelled(error, signal);
        return null;
      });
      if (
        unfinished &&
        archivedManifest &&
        archivedManifest.createdAt === createdAt &&
        unfinished.operation === 'worktree-archive'
      ) {
        return refuse('retry-available', described, 'finish-archive-cleanup');
      }
      return refuse('retained-archive', described);
    }
    if (sources.some((source) => source.state === 'unverified')) {
      return refuse('source-unverified', described);
    }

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
          os,
        )) ||
        (recordedQuarantine !== undefined &&
          matchesRecordedDirectoryIdentity(
            recordedQuarantine,
            directoryStatIdentity(quarantine),
            os,
          ) &&
          (unfinished !== null ||
            (teardown !== undefined &&
              Date.parse(teardown.enteredAt) >= Date.parse(createdAt)))));
    if (quarantine && !quarantineBound) {
      return refuse('unverifiable-target', described);
    }
    if (teardown?.phase === 'quarantine-pending' && quarantine) {
      causes.push('pending-checkout-quarantine');
    }
    const someGone = sources.some(
      (source) =>
        source.state === 'gone-absent' ||
        source.state === 'gone-not-a-repository',
    );
    if (someGone) {
      causes.push('source-gone');
    }

    let verifyAtDiscard: WorktreeDiscardDescription['verifyAtDiscard'];
    if (unfinished) {
      if (
        canRetryRemovalInsteadOfDiscard(unfinished, descriptor) &&
        (await areOwnedPathsUnreplaced(unfinished, signal).catch(
          () => false,
        )) &&
        !causes.includes('source-gone')
      ) {
        return refuse('retry-available', described, 'remove-worktree');
      }
      if (
        isResumableChildArchiveFailure(
          unfinished,
          'workspace-delete',
          inFlightIds,
        )
      ) {
        const redoRefused =
          !(await areOwnedPathsUnreplaced(unfinished, signal).catch(
            () => false,
          )) ||
          (teardown?.phase === 'quarantine-pending' &&
            (canonical !== null) === (quarantine !== null)) ||
          causes.includes('source-gone');
        if (!redoRefused) {
          if (
            teardown?.phase === 'quarantine-pending' &&
            quarantine !== null &&
            canonical === null
          ) {
            verifyAtDiscard = 'quarantine-against-snapshots';
          } else {
            return refuse('retry-available', described, 'delete-project');
          }
        }
      }
    }

    if (causes.length === 0) return refuse('no-broken-removal', described);

    const targets: PlannedTarget[] = [];
    const protectedPaths: { path: string; identity: null }[] = [];
    if (canonical) {
      if (!canonical.isDirectory() || canonical.isSymbolicLink()) {
        return refuse('unverifiable-target', described);
      }
      if (quarantine) {
        const [parentReal, rootReal, projectReal] = await Promise.all([
          realpath(dirname(canonicalPath)),
          realpath(checkoutRoot),
          realpath(workspaceDir(workspaceId)),
        ]).catch(() => [null, null, null]);
        const identity = await probeProtectedPathIdentity(
          canonicalPath,
          workspaceId,
          signal,
        ).catch((error: unknown) => {
          rethrowIfCancelled(error, signal);
          return null;
        });
        if (
          parentReal === null ||
          parentReal !== rootReal ||
          projectReal === null ||
          !isPathInside(
            projectReal,
            join(parentReal, basename(canonicalPath)),
          ) ||
          identity === null ||
          identity !== statIdentity(canonical)
        ) {
          return refuse('unverifiable-target', described);
        }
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
              os,
            ))
        ) {
          return refuse('unverifiable-target', described);
        }
        targets.push(
          targetOf('live-checkout', canonicalPath, statIdentity(canonical)),
        );
      }
    } else {
      protectedPaths.push({ path: canonicalPath, identity: null });
    }
    if (quarantine && quarantineIdentity) {
      targets.push(
        targetOf('git-quarantine', quarantinePath, quarantineIdentity),
      );
    }
    if (container) {
      if (!container.isDirectory() || container.isSymbolicLink()) {
        return refuse('unverifiable-target', described);
      }
      targets.push(
        targetOf(
          'files-only-recovery',
          archivedContainerDir(workspaceId, containerId),
          statIdentity(container),
        ),
      );
    }

    const publicTargets: WorktreeDiscardTarget[] = [];
    for (const target of targets) {
      publicTargets.push(
        await publicTargetOf(target, targetReason(target.kind, causes)),
      );
    }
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
    const evidence: GitRefEvidence = descriptor
      ? {
          state: 'read',
          repoIds: descriptor.repositories.map((entry) => entry.repoId),
        }
      : { state: 'absent' };
    return finishInspection(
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
            new Map(),
            signal,
          ),
          evidence,
        ),
        ...(verifyAtDiscard ? { verifyAtDiscard } : {}),
      },
      plan,
    );
  }

  async function qualifyArchiveRecoveryRefDeletion(
    receipt: ArchiveRecoveryReceiptRecord,
    signal?: AbortSignal,
  ): Promise<void> {
    throwIfCancelled(signal);
    const namespace = `${ARCHIVED_GIT_REF_PREFIX}/${receipt.workspaceId}/${receipt.worktreeId}/`;
    for (const repository of receipt.repositories) {
      for (const ref of repository.refs) {
        if (
          !ref.name.startsWith(namespace) ||
          ref.name
            .split('/')
            .some((part) => part === '' || part.startsWith('.'))
        ) {
          throw new Error(
            'Retained snapshot ref is outside its archive namespace.',
          );
        }
      }
      if (repository.refs.length === 0) continue;
      const commonDir = await realpath(repository.commonDir);
      if (
        !matchesRecordedRepositoryIdentity(
          repository.identity,
          await repositoryIdentityOf(commonDir),
          os,
        )
      ) {
        throw new Error('Retained repository changed before deletion.');
      }
      for (const ref of repository.refs) {
        throwIfCancelled(signal);
        let current: string | null;
        if (git.readRef) {
          current = await git.readRef(commonDir, ref.name, signal);
        } else {
          const inspected = await git.inspectSnapshotRef({
            repoPath: commonDir,
            refName: ref.name,
            expectedCommit: ref.objectId,
            signal,
          });
          current =
            inspected.ref === 'absent'
              ? null
              : inspected.ref === 'expected'
                ? ref.objectId
                : '__other__';
        }
        if (
          (current === null && receipt.retention !== 'deleting') ||
          (current !== null && current !== ref.objectId)
        ) {
          throw new Error('Retained snapshot ref was replaced or lost.');
        }
        await isArchiveRecoveryRefHeld({
          dataRoot,
          repoPath: commonDir,
          refName: ref.name,
          os,
          git,
          excludingOperationId: receipt.operationId,
          signal,
        });
      }
    }
  }

  async function describePendingArchiveRecoveries(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<
    Array<{
      readonly pending: ProjectDeletionPendingRecovery;
      readonly receipt: ArchiveRecoveryReceiptRecord;
      readonly effectFree: boolean;
    }>
  > {
    const receipts = await listArchiveRecoveryReceipts(
      dataRoot,
      workspaceId,
      signal,
    );
    const results: Array<{
      readonly pending: ProjectDeletionPendingRecovery;
      readonly receipt: ArchiveRecoveryReceiptRecord;
      readonly effectFree: boolean;
    }> = [];
    for (const receipt of receipts) {
      throwIfCancelled(signal);
      if (receipt.cancelled || receipt.stage === 'completed') continue;
      const evidence = await inspectArchiveRecoveryReceipt(
        dataRoot,
        receipt,
        os,
        signal,
      );
      const canDiscardUnresumable =
        evidence.conflict &&
        (evidence.payload === 'exact' || evidence.payload === 'absent');
      if (!evidence.effectFree && !canDiscardUnresumable) {
        throw new Error(
          `Archive resolution ${receipt.operationId} must be resumed before project deletion.`,
        );
      }
      await qualifyArchiveRecoveryRefDeletion(receipt, signal);
      results.push({
        pending: {
          operationId: receipt.operationId,
          confirmation: createHash('sha256')
            .update(
              JSON.stringify({
                receipt,
                reset: evidence.reset,
                copies: evidence.copies,
                payload: evidence.payload,
              }),
            )
            .digest('hex'),
        },
        receipt,
        effectFree: evidence.effectFree,
      });
    }
    return results;
  }

  async function describeProjectDeletionDiscard(params: {
    readonly workspaceId: string;
    readonly retainedArchives?: boolean;
    readonly inFlightOperationIds?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<ProjectDeletionDiscardDescription> {
    const { workspaceId, signal } = params;
    throwIfCancelled(signal);
    const refused: ProjectDeletionDiscardDescription = {
      version: 1,
      workspaceId,
      status: 'refused',
      items: [],
    };
    if (!isValidId(workspaceId)) return refused;
    const inFlightIds = new Set(params.inFlightOperationIds ?? []);
    const retainedArchives = params.retainedArchives === true;

    try {
      // Canonical W5 workspace index reader (`<data>/workspaces/index.json`).
      const indexRead = await w5Readers.index(() => undefined).read();
      if (
        indexRead.authority !== 'ok' ||
        !indexRead.entries.some((entry) => entry.id === workspaceId)
      ) {
        return refused;
      }

      const configRead = readWorkspaceManifest(
        await readFileState(join(workspaceDir(workspaceId), 'workspace.json')),
      );
      if (configRead.authority !== 'ok') return refused;
      const wsType = configRead.document.type;
      if (wsType !== 'single-repo' && wsType !== 'multi-repo') return refused;

      // Read & qualify canonical pending archive recoveries under
      // `<data>/w5/archive-recovery/<workspaceId>/<operationId>/receipt.json`.
      const qualifiedPending = await describePendingArchiveRecoveries(
        workspaceId,
        signal,
      );
      const pendingRecovery = qualifiedPending.map((entry) => entry.pending);

      // Check retained archives whose version-3 recovery blocks project deletion
      // (matching `assertArchivedRecoveriesCanFinish`).
      const blockedArchives = new Set<string>();
      const archiveRoot = archivedContainersRootDir(workspaceId);
      const archiveEntries = await readdir(archiveRoot, {
        withFileTypes: true,
      }).catch((error) => {
        if (errnoCode(error) === 'ENOENT') return [] as Dirent[];
        throw error;
      });
      for (const entry of archiveEntries) {
        throwIfCancelled(signal);
        if (!entry.isDirectory()) continue;
        const manifest = await readArchivedManifest(
          workspaceId,
          entry.name,
          signal,
        ).catch((error: unknown) => {
          rethrowIfCancelled(error, signal);
          return null;
        });
        if (!manifest) continue;
        if (manifest.version === 3 && manifest.recovery?.gitCleanupPending) {
          if (manifest.id !== entry.name || manifest.projectId !== workspaceId)
            return refused;
          const check = await inspectRetainedArchiveBlockedRepos(
            workspaceId,
            manifest,
            configRead.document,
            signal,
          );
          if (check.unverified || check.blocked.length > 0) {
            if (!retainedArchives) {
              return refused;
            }
            blockedArchives.add(entry.name);
          }
        } else if (retainedArchives && manifest.version === 2) {
          const retainedCheck = await inspectRetainedArchiveDiscard(
            workspaceId,
            entry.name,
            true,
            inFlightIds,
            signal,
          );
          if (retainedCheck.description.status === 'discardable') {
            blockedArchives.add(entry.name);
          }
        }
      }

      // Inspect workspace destructive journals using exact admission predicates.
      const wsJournals = await readWorkspaceJournals(workspaceId, signal);
      const blocking = new Map<string, string | undefined>();
      let interruptedDeletion: ProjectDeletionInterruptedDeletion | undefined;
      for (const record of wsJournals) {
        throwIfCancelled(signal);
        if (record.state === 'completed') continue;
        if (inFlightIds.has(record.operationId)) return refused;
        if (
          await isAdmittedByUserProjectDeletion(record, inFlightIds, signal)
        ) {
          continue;
        }
        if (record.worktreeId !== undefined) {
          blocking.set(record.worktreeId, record.capturedKeys?.checkoutName);
          continue;
        }
        if (
          !(await isInterruptedIndexRemovalDeletion(
            record,
            inFlightIds,
            signal,
          ))
        ) {
          return refused;
        }
        interruptedDeletion = { operationId: record.operationId };
      }

      const listRead = readWorktreeList(
        await readFileState(join(workspaceDir(workspaceId), 'worktrees.json')),
        workspaceId,
      );
      if (listRead.authority !== 'ok' && listRead.authority !== 'absent') {
        return refused;
      }
      const worktrees = listRead.authority === 'ok' ? listRead.worktrees : [];

      interface Candidate {
        worktreeId: string;
        worktreeName?: string;
        blocksAdmission: boolean;
      }
      const candidates: Candidate[] = worktrees.map((worktree) => {
        const label =
          typeof worktree.label === 'string' ? worktree.label.trim() : '';
        return {
          worktreeId: worktree.uuid,
          worktreeName:
            label ||
            worktree.branchName ||
            worktreeNameOf({
              displayName: worktree.displayName,
            }),
          blocksAdmission: blocking.has(worktree.uuid),
        };
      });
      for (const [worktreeId, checkoutName] of blocking) {
        if (!candidates.some((entry) => entry.worktreeId === worktreeId)) {
          candidates.push({
            worktreeId,
            ...(checkoutName && !isWorktreeUuid(checkoutName)
              ? { worktreeName: checkoutName }
              : {}),
            blocksAdmission: true,
          });
        }
      }
      for (const worktreeId of blockedArchives) {
        const existing = candidates.find(
          (entry) => entry.worktreeId === worktreeId,
        );
        if (existing) {
          existing.blocksAdmission = true;
          continue;
        }
        const manifest = await readArchivedManifest(
          workspaceId,
          worktreeId,
          signal,
        ).catch((error: unknown) => {
          rethrowIfCancelled(error, signal);
          return null;
        });
        const worktreeName = manifest?.label?.trim() || manifest?.name;
        candidates.push({
          worktreeId,
          ...(worktreeName ? { worktreeName } : {}),
          blocksAdmission: true,
        });
      }

      const items: ProjectDeletionDiscardItem[] = [];
      for (const candidate of candidates) {
        throwIfCancelled(signal);
        const inspection = await inspectWorktreeDiscard({
          workspaceId,
          worktreeId: candidate.worktreeId,
          ignoreInterruptedDeletion: interruptedDeletion !== undefined,
          ...(retainedArchives ? { retainedArchives: true } : {}),
          ...(params.inFlightOperationIds
            ? { inFlightOperationIds: params.inFlightOperationIds }
            : {}),
          signal,
        });
        const description = inspection.description;
        if (description.status === 'discardable') {
          items.push({
            ...(candidate.worktreeName
              ? { worktreeName: candidate.worktreeName }
              : {}),
            description,
          });
          continue;
        }
        const reason = description.refusal?.reason;
        if (
          candidate.blocksAdmission ||
          reason === undefined ||
          !ORDINARY_REMOVAL.has(reason)
        ) {
          return refused;
        }
      }

      if (
        items.length === 0 &&
        !interruptedDeletion &&
        pendingRecovery.length === 0
      ) {
        return refused;
      }

      const discardedArchiveNames = new Set<string>();
      const resolvedArchiveRoot = resolve(archiveRoot);
      for (const { description } of items) {
        for (const target of description.targets) {
          if (
            (target.kind === 'files-only-recovery' ||
              target.kind === 'retained-archive') &&
            resolve(dirname(target.path)) === resolvedArchiveRoot
          ) {
            discardedArchiveNames.add(basename(target.path));
          }
        }
      }

      // Re-verify each pending archive recovery receipt and enforce the
      // same-worktree refusal + effect-free staging allowance
      // (matching the CAN-5337 / CAN-6479 project deletion discard admission
      // semantics).
      for (const entry of qualifiedPending) {
        throwIfCancelled(signal);
        const receipt = await readArchiveRecoveryReceipt(
          dataRoot,
          workspaceId,
          entry.pending.operationId,
          signal,
        );
        if (!receipt) return refused;
        if (
          items.some(
            (item) => item.description.worktreeId === receipt.worktreeId,
          )
        ) {
          return refused;
        }
        const liveEvidence = await inspectArchiveRecoveryReceipt(
          dataRoot,
          receipt,
          os,
          signal,
        );
        if (liveEvidence.effectFree) {
          discardedArchiveNames.add(receipt.worktreeId);
        }
      }

      // Check remaining non-discarded archived containers remain strictly readable.
      for (const entry of archiveEntries) {
        throwIfCancelled(signal);
        if (!entry.isDirectory() || discardedArchiveNames.has(entry.name)) {
          continue;
        }
        const manifestState = await readFileState(
          join(archiveRoot, entry.name, 'container.json'),
        );
        if (manifestState.state === 'absent') continue;
        if (manifestState.state === 'unreadable') return refused;
        const manifest = parseArchivedManifest(manifestState.raw);
        if (manifest?.version === 3) {
          await readStagedDescriptor(workspaceId, entry.name, signal);
        }
      }

      return {
        version: 1,
        workspaceId,
        status: 'discardable',
        items,
        ...(interruptedDeletion ? { interruptedDeletion } : {}),
        ...(pendingRecovery.length > 0 ? { pendingRecovery } : {}),
      };
    } catch (error) {
      rethrowIfCancelled(error, signal);
      return refused;
    }
  }

  async function discardWorktree(
    params: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly confirmation: string;
      readonly retainedArchives?: boolean;
      readonly inFlightOperationIds?: readonly string[];
      readonly signal?: AbortSignal;
    },
    desktopEffect?: () => Promise<WorktreeDiscardResult>,
  ): Promise<WorktreeDiscardResult> {
    throwIfCancelled(params.signal);
    const executeDiscard = options.executeDiscard;
    if (!executeDiscard && !desktopEffect) {
      throw new CanopyOperationError({
        kind: 'unavailable',
        message:
          'Worktree discard execution is unavailable on core-daemon until authoritative W5 removal envelope, live-resource drain, and finalization ports are supplied.',
        retry: { kind: 'never' },
      });
    }
    return workspaceLocks.run<WorktreeDiscardResult>(
      params.workspaceId,
      async () => {
        throwIfCancelled(params.signal);
        if (executeDiscard) return executeDiscard(params);
        if (!desktopEffect) throw new Error('Missing discard effect.');
        const { description, plan, retained } =
          await inspectWorktreeDiscard(params);
        if (description.status !== 'discardable' || (!plan && !retained))
          return {
            status: 'refused',
            reason: description.refusal?.reason ?? 'no-broken-removal',
            description,
          };
        if (description.confirmation !== params.confirmation)
          return { status: 'refused', reason: 'changed', description };
        throwIfCancelled(params.signal);
        return desktopEffect();
      },
      params.signal,
    );
  }

  return {
    describeWorktreeDiscard: (params) =>
      inspectWorktreeDiscard(params).then(
        (inspection) => inspection.description,
      ),
    describeProjectDeletionDiscard,
    discardWorktree,
  };
}
