import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import {
  requestRecoveryEffect,
  recoveryOwnerUnavailable,
} from './worktree-recovery-owner';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  inspectDestructiveJournals,
  lifecycleJournalSlotName,
} from '@canopy/core-runtime/node/w5/destructive-journal';
import {
  createSetAsideRecordFolder,
  LifecycleJournalQuarantineRefusedError,
  moveReadableLifecycleJournalFileIntoRecord,
  portableLifecycleJournalLocationLabel,
  setAsideReadableLifecycleJournalFile,
  type LifecycleJournalMoveProgress,
  type SetAsideHost,
} from '@canopy/core-runtime/node/w5/destructive-journal-move-aside';
import {
  directoryStatIdentity,
  matchesRecordedDirectoryIdentity,
} from '@canopy/core-runtime/node/w5/recorded-directory-identity';
import {
  isSavedWorktreeReference,
  worktreeIdForSavedReference,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  readWorkspaceManifest,
  readWorktreeList,
  type WorkspaceWorktreeReadRow,
} from '@canopy/core-runtime/node/workspace/read-formats';
import { resolveContainedRealPath } from '@canopy/core-runtime/node/path-safety';
import {
  createCoreWorktreeRecoveryModule,
  type CoreWorktreeRecoveryHost,
} from '@canopy/core-runtime/node/worktree/daemon-worktree-recovery';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type {
  WorktreeRecoveryFinishParams,
  WorktreeRecoveryFinishResult,
  WorktreeRecoveryListParams,
  WorktreeRecoveryListResult,
  WorktreeRecoveryResolveParams,
  WorktreeRecoveryResolveResult,
  WorktreeRecoverySetAsideResult,
} from '@canopy/protocol/canopy-core';
import {
  journalSchema,
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  type DestructiveRecoveryRecord,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type { WorktreeDiscardDescription } from '@canopy/protocol/remote-control/shell/worktree-discard';
import {
  unavailableWorktreeRecovery,
  worktreeRecoveryOfferedActions,
  worktreeRecoveryStoppingPoint,
  type WorktreeRecoveryAction,
  type WorktreeRecoveryAsset,
  type WorktreeRecoveryDescription,
  type WorktreeRecoveryRequest,
} from '@canopy/protocol/remote-control/shell/worktree-recovery';

/*
 * CAN-9912: core-daemon host for `core.worktree.recovery.{list,resolve,finish,setAside}`.
 *
 * Production `STORAGE_OWNERSHIP` keeps `archive_recovery_receipts`,
 * `w5_quarantined_lifecycles`, and `w5_destructive_lifecycles` at
 * `transitionOwner: legacy`. Production binds the existing desktop writer over the owner channel.
 * Every write handler also re-checks
 * `evaluateStorageWrite(..., 'daemon', ownership)` before touching disk,
 * failing closed under legacy ownership. Host ports for in-flight tracking,
 * workspace deletion leases, and scope writability fail closed when omitted.
 */

const SHA256_RE = /^[a-f0-9]{64}$/;
const SET_ASIDE_RECORD_FILE = 'set-aside.json';
const SET_ASIDE_LIFECYCLE_JOURNAL_PREFIX = 'set-aside-';
const SET_ASIDE_LIFECYCLE_JOURNAL_SCOPE =
  /^set-aside-([a-f0-9]{64})-([a-f0-9]{64})-/;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface DaemonSetAsideRecord {
  version: 1;
  operationId: string;
  workspaceId: string;
  worktreeId: string;
  revision: string;
  copies: {
    name: string;
    sha256: string;
    size: number;
  }[];
}

const ALLOWED_SET_ASIDE_RECORD_KEYS = new Set([
  'version',
  'operationId',
  'workspaceId',
  'worktreeId',
  'revision',
  'copies',
]);

const ALLOWED_SET_ASIDE_COPY_KEYS = new Set(['name', 'sha256', 'size']);

function parseSetAsideRecord(value: unknown): DaemonSetAsideRecord {
  if (!isRecord(value)) throw new Error('Invalid set-aside record.');
  for (const key of Object.keys(value)) {
    if (!ALLOWED_SET_ASIDE_RECORD_KEYS.has(key)) {
      throw new Error('Unexpected key in set-aside record.');
    }
  }
  if (
    value.version !== 1 ||
    typeof value.operationId !== 'string' ||
    !UUID_RE.test(value.operationId) ||
    typeof value.workspaceId !== 'string' ||
    value.workspaceId.length === 0 ||
    typeof value.worktreeId !== 'string' ||
    value.worktreeId.length === 0 ||
    typeof value.revision !== 'string' ||
    !SHA256_RE.test(value.revision) ||
    !Array.isArray(value.copies) ||
    value.copies.length === 0
  ) {
    throw new Error('Invalid set-aside record fields.');
  }
  const copies: Array<{
    readonly name: string;
    readonly sha256: string;
    readonly size: number;
  }> = [];
  for (const item of value.copies) {
    if (!isRecord(item)) throw new Error('Invalid set-aside copy entry.');
    for (const key of Object.keys(item)) {
      if (!ALLOWED_SET_ASIDE_COPY_KEYS.has(key)) {
        throw new Error('Unexpected key in set-aside copy entry.');
      }
    }
    if (
      typeof item.name !== 'string' ||
      !LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(item.name) ||
      typeof item.sha256 !== 'string' ||
      !SHA256_RE.test(item.sha256) ||
      typeof item.size !== 'number' ||
      !Number.isInteger(item.size) ||
      item.size < 0
    ) {
      throw new Error('Invalid set-aside copy fields.');
    }
    copies.push({ name: item.name, sha256: item.sha256, size: item.size });
  }
  return {
    version: 1,
    operationId: value.operationId,
    workspaceId: value.workspaceId,
    worktreeId: value.worktreeId,
    revision: value.revision,
    copies,
  };
}

export interface DaemonSetAsideRecordFolder {
  readonly folderName: string;
  readonly record: DaemonSetAsideRecord;
  readonly unfinished: boolean;
}

type DaemonReceiptStage =
  | 'prepared'
  | 'retention-intent'
  | 'retained'
  | 'reset-intent'
  | 'staging-reset'
  | 'withdrawal-intent'
  | 'withdrawn'
  | 'completed';

const RECEIPT_STAGES = new Set<string>([
  'prepared',
  'retention-intent',
  'retained',
  'reset-intent',
  'staging-reset',
  'withdrawal-intent',
  'withdrawn',
  'completed',
]);

function isReceiptStage(value: unknown): value is DaemonReceiptStage {
  return typeof value === 'string' && RECEIPT_STAGES.has(value);
}

export interface DaemonArchiveRecoveryReceipt {
  readonly version: 1;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly operationId: string;
  readonly action: 'keep-worktree' | 'release';
  readonly revision: string;
  readonly createdAt: string;
  readonly stage: DaemonReceiptStage;
  readonly retention?: 'deleting' | 'deleted';
  readonly cancelled?: true;
  readonly staging: unknown;
  readonly repositories: readonly {
    readonly repoId: string;
    readonly referenceRepoPath: string;
    readonly commonDir: string;
    readonly identity: string;
    readonly refs: readonly {
      readonly name: string;
      readonly objectId: string;
    }[];
  }[];
}

function parseDaemonRecoveryReceipt(
  value: unknown,
): DaemonArchiveRecoveryReceipt {
  if (!isRecord(value)) throw new Error('Invalid recovery receipt.');
  if (
    value.version !== 1 ||
    typeof value.workspaceId !== 'string' ||
    value.workspaceId.length === 0 ||
    typeof value.worktreeId !== 'string' ||
    value.worktreeId.length === 0 ||
    typeof value.operationId !== 'string' ||
    !UUID_RE.test(value.operationId) ||
    (value.action !== 'keep-worktree' && value.action !== 'release') ||
    typeof value.revision !== 'string' ||
    !SHA256_RE.test(value.revision) ||
    typeof value.createdAt !== 'string' ||
    !isReceiptStage(value.stage) ||
    !('staging' in value) ||
    !Array.isArray(value.repositories)
  ) {
    throw new Error('Invalid recovery receipt fields.');
  }
  const retention = value.retention;
  if (
    retention !== undefined &&
    retention !== 'deleting' &&
    retention !== 'deleted'
  ) {
    throw new Error('Invalid recovery receipt retention.');
  }
  const cancelled = value.cancelled;
  if (cancelled !== undefined && cancelled !== true) {
    throw new Error('Invalid recovery receipt cancelled flag.');
  }
  const repositories: Array<{
    readonly repoId: string;
    readonly referenceRepoPath: string;
    readonly commonDir: string;
    readonly identity: string;
    readonly refs: readonly {
      readonly name: string;
      readonly objectId: string;
    }[];
  }> = [];
  for (const repo of value.repositories) {
    if (
      !isRecord(repo) ||
      typeof repo.repoId !== 'string' ||
      typeof repo.referenceRepoPath !== 'string' ||
      typeof repo.commonDir !== 'string' ||
      typeof repo.identity !== 'string' ||
      !Array.isArray(repo.refs)
    ) {
      throw new Error('Invalid recovery receipt repository.');
    }
    const refs: Array<{ readonly name: string; readonly objectId: string }> =
      [];
    for (const ref of repo.refs) {
      if (
        !isRecord(ref) ||
        typeof ref.name !== 'string' ||
        typeof ref.objectId !== 'string'
      ) {
        throw new Error('Invalid recovery receipt ref.');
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
  return {
    version: 1,
    workspaceId: value.workspaceId,
    worktreeId: value.worktreeId,
    operationId: value.operationId,
    action: value.action,
    revision: value.revision,
    createdAt: value.createdAt,
    stage: value.stage,
    ...(retention !== undefined ? { retention } : {}),
    ...(cancelled === true ? { cancelled: true as const } : {}),
    staging: value.staging,
    repositories,
  };
}

export interface DaemonArchiveJournalOperation {
  readonly record: DestructiveRecoveryRecord;
  readonly names: readonly string[];
  readonly records: readonly DestructiveRecoveryRecord[];
  readonly consistent: boolean;
  readonly revision: string;
  readonly copies: number;
  readonly sources: readonly {
    readonly name: string;
    readonly contents: string;
    readonly digest: string;
  }[];
  readonly rawSources: readonly {
    readonly name: string;
    readonly bytes: Buffer;
  }[];
  readonly slot: 'same-operation' | 'other-operation' | 'absent';
}

export interface DaemonWorktreeRecoveryResolvePort {
  resolve(input: {
    readonly request: WorktreeRecoveryResolveParams;
    readonly operation: DaemonArchiveJournalOperation | undefined;
    readonly existingReceipt: DaemonArchiveRecoveryReceipt | null;
  }): Promise<WorktreeRecoveryResolveResult>;
}

export interface DaemonWorktreeRecoveryFinishPort {
  finishCompletedTurnDiffCleanup?(input: {
    readonly request: WorktreeRecoveryFinishParams;
    readonly operation: DaemonArchiveJournalOperation;
  }): Promise<WorktreeRecoveryFinishResult>;
  finishInterruptedArchive?(input: {
    readonly request: WorktreeRecoveryFinishParams;
    readonly operation: DaemonArchiveJournalOperation;
    readonly worktreeId: string;
  }): Promise<WorktreeRecoveryFinishResult>;
}

export interface DaemonWorktreeRecoveryOptions {
  readonly dataRoot: string;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly os?: PlatformOperatingSystem;
  readonly inFlightOperationIds?: () => ReadonlySet<string>;
  readonly hasWorkspaceDeletionLease?: (workspaceId: string) => boolean;
  readonly isWritableScope?: (workspaceId: string) => boolean;
  readonly isWorktreeRemovalAdmitted?: (
    workspaceId: string,
    worktreeId: string,
  ) => boolean;
  readonly describeDiscard?: (
    workspaceId: string,
    worktreeId: string,
    options: {
      readonly recovery: WorktreeRecoveryRequest;
      readonly includeRecoveryDiagnosis: false;
    },
  ) => Promise<WorktreeDiscardDescription>;
  readonly inspectCompletedTurnDiffCleanup?: (
    operation: DaemonArchiveJournalOperation,
  ) => Promise<{ readonly eligible: boolean; readonly check: string }>;
  readonly admitResolutionOffer?: (input: {
    readonly operation: DaemonArchiveJournalOperation;
    readonly action: 'keep-worktree' | 'release';
    readonly mode: 'metadata' | 'contents';
  }) => Promise<boolean>;
  readonly canFinishArchiveCleanup?: (
    record: DestructiveRecoveryRecord,
    expectedCreatedAt: string,
    manifestVersion: 2 | 3,
  ) => Promise<boolean>;
  readonly canAdmitInterruptedArchive?: (
    record: DestructiveRecoveryRecord,
    worktreeId: string,
    expectedCreatedAt: string,
  ) => Promise<boolean>;
  readonly resolvePort?: DaemonWorktreeRecoveryResolvePort;
  readonly finishPort?: DaemonWorktreeRecoveryFinishPort;
  readonly warn?: (message: string, context: unknown) => void;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function retentionScopeKey(workspaceId: string, worktreeId?: string): string {
  return lifecycleJournalSlotName(workspaceId, worktreeId).slice(
    0,
    -'.json'.length,
  );
}

export function setAsideLifecycleJournalPrefix(
  workspaceId: string,
  worktreeId: string,
): string {
  return `${SET_ASIDE_LIFECYCLE_JOURNAL_PREFIX}${retentionScopeKey(workspaceId)}-${retentionScopeKey(workspaceId, worktreeId)}-`;
}

export function setAsideRecordFolderName(
  record: Pick<
    DaemonSetAsideRecord,
    'workspaceId' | 'worktreeId' | 'operationId'
  >,
): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  return `${setAsideLifecycleJournalPrefix(record.workspaceId, record.worktreeId)}${stamp}-${randomUUID().slice(0, 8)}-${record.operationId}`;
}

export function isDaemonWorktreeRecoveryAdmitted(
  ownership: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return (
    evaluateStorageWrite('archive_recovery_receipts', 'daemon', ownership)
      .allowed &&
    evaluateStorageWrite('w5_quarantined_lifecycles', 'daemon', ownership)
      .allowed &&
    evaluateStorageWrite('w5_destructive_lifecycles', 'daemon', ownership)
      .allowed
  );
}

function assertWriteNamespaceAdmitted(
  namespace:
    | 'archive_recovery_receipts'
    | 'w5_quarantined_lifecycles'
    | 'w5_destructive_lifecycles',
  ownership: readonly StorageOwnershipRow[],
): void {
  const evaluation =
    namespace === 'archive_recovery_receipts'
      ? evaluateStorageWrite('archive_recovery_receipts', 'daemon', ownership)
      : namespace === 'w5_quarantined_lifecycles'
        ? evaluateStorageWrite('w5_quarantined_lifecycles', 'daemon', ownership)
        : evaluateStorageWrite(
            'w5_destructive_lifecycles',
            'daemon',
            ownership,
          );
  if (!evaluation.allowed) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: `Worktree recovery writes to ${namespace} are not admitted under current storage ownership.`,
      retry: { kind: 'never' },
    });
  }
}

function needsDestructiveRecovery(record: DestructiveRecoveryRecord): boolean {
  return record.state !== 'completed' || record.cleanupRequired === true;
}

function isCompletedTurnDiffCleanupRecord(
  record: DestructiveRecoveryRecord,
): boolean {
  return (
    record.operation === 'worktree-archive' &&
    record.state === 'completed' &&
    record.cleanupRequired === true &&
    record.steps.some(
      (step) => step.phase === 'turn-diff-cleanup' && step.state !== 'done',
    ) &&
    record.steps.every(
      (step) => step.state === 'done' || step.phase === 'turn-diff-cleanup',
    )
  );
}

function isVerifiedProtectedPathIdentity(identity: string): boolean {
  return /^\d+:\d+:-?\d+(?:\.\d+)?(?::[a-f0-9-]{36})?$/i.test(identity);
}

function matchesSavedWorktreeRow(
  row: WorkspaceWorktreeReadRow,
  savedRef: string,
): boolean {
  return row.uuid === savedRef || row.storageKey === savedRef;
}

function isBlockingArchiveReceipt(receipt: DaemonArchiveRecoveryReceipt): {
  readonly projectFence: boolean;
  readonly worktreeFence: boolean;
} {
  if (receipt.cancelled) return { projectFence: false, worktreeFence: false };
  if (receipt.stage !== 'completed') {
    return { projectFence: true, worktreeFence: true };
  }
  return { projectFence: false, worktreeFence: false };
}

class SetAsideRefused extends Error {
  public constructor(
    public readonly check: Extract<
      WorktreeRecoverySetAsideResult,
      { readonly status: 'refused' }
    >['check'],
  ) {
    super(`Set aside was refused: ${check}.`);
    this.name = 'SetAsideRefused';
  }
}

async function readDirectoryFact(path: string): Promise<WorktreeRecoveryAsset> {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink()
      ? { presence: 'present', verification: 'unverified' }
      : { presence: 'unknown', verification: 'unknown' };
  } catch (error) {
    return isMissing(error)
      ? { presence: 'absent', verification: 'unknown' }
      : { presence: 'unknown', verification: 'unknown' };
  }
}

async function readDirectoryStatIdentityOrNull(
  path: string,
): Promise<string | null> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return directoryStatIdentity(stat);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readDaemonArchiveJournalOperations(
  dataRoot: string,
  workspaceId: string,
): Promise<{
  readonly operations: readonly DaemonArchiveJournalOperation[];
  readonly readable: boolean;
  readonly directoryUnreadable: boolean;
}> {
  const journalDir = join(dataRoot, 'w5', 'destructive-lifecycles');
  try {
    const inspection = await inspectDestructiveJournals(dataRoot);
    const directoryUnreadable = inspection.issues.some(
      (issue) => issue.path === 'w5/destructive-lifecycles',
    );
    if (
      directoryUnreadable ||
      inspection.issues.some((issue) =>
        LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(basename(issue.path)),
      )
    ) {
      return { operations: [], readable: false, directoryUnreadable };
    }
    const groups = new Map<
      string,
      Array<(typeof inspection.records)[number]>
    >();
    for (const entry of inspection.records) {
      const group = groups.get(entry.record.operationId) ?? [];
      group.push(entry);
      groups.set(entry.record.operationId, group);
    }
    const operations: DaemonArchiveJournalOperation[] = [];
    for (const group of groups.values()) {
      const first = group.find(
        (entry) => entry.record.workspaceId === workspaceId,
      );
      if (!first) continue;
      const record = first.record;
      const slotName = lifecycleJournalSlotName(workspaceId, record.worktreeId);
      const slot = inspection.records.find((entry) => entry.name === slotName);
      const hash = createHash('sha256');
      const sources: Array<{
        readonly name: string;
        readonly contents: string;
        readonly digest: string;
      }> = [];
      const rawSources: Array<{
        readonly name: string;
        readonly bytes: Buffer;
      }> = [];
      let consistent = true;
      let firstValue: unknown;
      for (const [index, entry] of group.entries()) {
        const bytes = await readFile(join(journalDir, entry.name));
        const contents = bytes.toString('utf8');
        rawSources.push({ name: entry.name, bytes });
        sources.push({
          name: entry.name,
          contents,
          digest: createHash('sha256').update(contents).digest('hex'),
        });
        const value: unknown = JSON.parse(contents);
        if (!isDeepStrictEqual(journalSchema.parse(value), entry.record)) {
          consistent = false;
        }
        if (index === 0) firstValue = value;
        else if (!isDeepStrictEqual(firstValue, value)) consistent = false;
        if (
          entry.name !== slotName &&
          entry.name !== `${record.operationId}.json`
        ) {
          consistent = false;
        }
        if (!isDeepStrictEqual(entry.record, record)) consistent = false;
        hash.update(entry.name).update('\0').update(bytes).update('\0');
      }
      operations.push({
        record,
        names: group.map((entry) => entry.name),
        records: group.map((entry) => entry.record),
        consistent,
        revision: hash.digest('hex'),
        copies: group.length,
        sources,
        rawSources,
        slot: !slot
          ? 'absent'
          : slot.record.operationId === record.operationId
            ? 'same-operation'
            : 'other-operation',
      });
    }
    return { operations, readable: true, directoryUnreadable: false };
  } catch {
    const inspection = await inspectDestructiveJournals(dataRoot).catch(
      () => undefined,
    );
    return {
      operations: [],
      readable: false,
      directoryUnreadable:
        inspection?.issues.some(
          (issue) => issue.path === 'w5/destructive-lifecycles',
        ) ?? false,
    };
  }
}

async function hasLiveRecordedCopy(
  dataRoot: string,
  record: DaemonSetAsideRecord,
): Promise<boolean> {
  const journalDir = join(dataRoot, 'w5', 'destructive-lifecycles');
  for (const copy of record.copies) {
    const path = join(journalDir, copy.name);
    const stat = await lstat(path).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      continue;
    }
    if (stat.size !== copy.size) continue;
    const bytes = await readFile(path).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (
      bytes !== null &&
      createHash('sha256').update(bytes).digest('hex') === copy.sha256
    ) {
      return true;
    }
  }
  return false;
}

async function inspectDaemonSetAsideRecordFolders(
  dataRoot: string,
  workspaceId: string,
  worktreeId?: string,
): Promise<{
  readonly folders: readonly DaemonSetAsideRecordFolder[];
  readonly unreadable: readonly string[];
}> {
  const folders: DaemonSetAsideRecordFolder[] = [];
  const unreadable: string[] = [];
  const directory = join(dataRoot, 'w5', 'quarantined-lifecycles');
  const stat = await lstat(directory).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!stat) return { folders, unreadable };
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('The lifecycle quarantine directory cannot be verified.');
  }
  await resolveContainedRealPath(dataRoot, directory);
  const projectKey = retentionScopeKey(workspaceId);
  const targetWorktreeKey =
    worktreeId !== undefined
      ? retentionScopeKey(workspaceId, worktreeId)
      : undefined;
  for (const name of (await readdir(directory)).sort()) {
    const scope = SET_ASIDE_LIFECYCLE_JOURNAL_SCOPE.exec(name);
    if (!scope || scope[1] !== projectKey) continue;
    if (targetWorktreeKey !== undefined && scope[2] !== targetWorktreeKey) {
      continue;
    }
    const entryPath = join(directory, name);
    const entryStat = await lstat(entryPath).catch(() => null);
    if (!entryStat || !entryStat.isDirectory() || entryStat.isSymbolicLink()) {
      continue;
    }
    try {
      const recordPath = join(entryPath, SET_ASIDE_RECORD_FILE);
      await resolveContainedRealPath(dataRoot, recordPath);
      const recordStat = await lstat(recordPath);
      if (
        !recordStat.isFile() ||
        recordStat.isSymbolicLink() ||
        recordStat.nlink !== 1
      ) {
        throw new Error('Set-aside record file is not a regular file.');
      }
      const record = parseSetAsideRecord(
        JSON.parse(await readFile(recordPath, 'utf8')),
      );
      if (
        record.workspaceId !== workspaceId ||
        retentionScopeKey(workspaceId, record.worktreeId) !== scope[2] ||
        !name.endsWith(`-${record.operationId}`)
      ) {
        throw new Error('The set-aside record does not match its folder.');
      }
      folders.push({
        folderName: name,
        record,
        unfinished: await hasLiveRecordedCopy(dataRoot, record),
      });
    } catch {
      unreadable.push(name);
    }
  }
  return { folders, unreadable };
}

async function readDaemonArchiveRecoveryReceipts(
  dataRoot: string,
  workspaceId: string,
): Promise<readonly DaemonArchiveRecoveryReceipt[]> {
  const workspaceRoot = join(dataRoot, 'w5', 'archive-recovery', workspaceId);
  const rootStat = await lstat(workspaceRoot).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!rootStat) return [];
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Archive recovery receipt directory cannot be verified.');
  }
  await resolveContainedRealPath(dataRoot, workspaceRoot);
  const receipts: DaemonArchiveRecoveryReceipt[] = [];
  for (const name of (await readdir(workspaceRoot)).sort()) {
    const entryDir = join(workspaceRoot, name);
    const dirStat = await lstat(entryDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error('Archive recovery receipt entry is not a directory.');
    }
    const receiptPath = join(entryDir, 'receipt.json');
    await resolveContainedRealPath(dataRoot, receiptPath);
    const fileStat = await lstat(receiptPath);
    if (
      !fileStat.isFile() ||
      fileStat.isSymbolicLink() ||
      fileStat.nlink !== 1
    ) {
      throw new Error('Archive recovery receipt is not a regular file.');
    }
    const parsed = parseDaemonRecoveryReceipt(
      JSON.parse(await readFile(receiptPath, 'utf8')),
    );
    if (parsed.workspaceId !== workspaceId || parsed.operationId !== name) {
      throw new Error('Archive recovery receipt scope mismatch.');
    }
    receipts.push(parsed);
  }
  return receipts;
}

async function readWorkspaceWorktreesFromDataRoot(
  dataRoot: string,
  workspaceId: string,
): Promise<
  | {
      readonly authority: 'ok';
      readonly worktrees: readonly WorkspaceWorktreeReadRow[];
    }
  | { readonly authority: 'unreadable' }
> {
  const path = join(dataRoot, 'workspaces', workspaceId, 'worktrees.json');
  try {
    const stat = await lstat(path).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!stat) return { authority: 'ok', worktrees: [] };
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      return { authority: 'unreadable' };
    }
    await resolveContainedRealPath(dataRoot, path);
    const raw = await readFile(path, 'utf8');
    const parsed = readWorktreeList({ state: 'present', raw }, workspaceId);
    if (parsed.authority !== 'ok') return { authority: 'unreadable' };
    return { authority: 'ok', worktrees: parsed.worktrees };
  } catch {
    return { authority: 'unreadable' };
  }
}

async function readWorkspaceTypeFromDataRoot(
  dataRoot: string,
  workspaceId: string,
): Promise<'single-repo' | 'multi-repo' | 'cowork' | 'unreadable'> {
  const path = join(dataRoot, 'workspaces', workspaceId, 'workspace.json');
  try {
    const stat = await lstat(path).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      return 'unreadable';
    }
    await resolveContainedRealPath(dataRoot, path);
    const raw = await readFile(path, 'utf8');
    const parsed = readWorkspaceManifest({ state: 'present', raw });
    if (parsed.authority !== 'ok') return 'unreadable';
    const value = parsed.document.type;
    if (
      value === 'single-repo' ||
      value === 'multi-repo' ||
      value === 'cowork'
    ) {
      return value;
    }
    return 'unreadable';
  } catch {
    return 'unreadable';
  }
}

async function readArchivedContainerManifestFromDataRoot(
  dataRoot: string,
  workspaceId: string,
  containerId: string,
): Promise<{
  readonly version: 2 | 3;
  readonly kind: string;
  readonly createdAt: string;
  readonly originalWorktreeCreatedAt: string;
  readonly recoveryPayload?: {
    readonly payloadId: string;
    readonly source: 'retained' | 'partial' | 'absent';
  };
  readonly gitCleanupPending?: boolean;
} | null> {
  const path = join(
    dataRoot,
    'workspaces',
    workspaceId,
    'archived-containers',
    containerId,
    'container.json',
  );
  const stat = await lstat(path).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error('Archived container manifest cannot be verified.');
  }
  await resolveContainedRealPath(dataRoot, path);
  const value: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!isRecord(value)) return null;
  const version = value.version;
  if (version !== 2 && version !== 3) return null;
  const originalWorktree = isRecord(value.originalWorktree)
    ? value.originalWorktree
    : null;
  if (
    typeof value.kind !== 'string' ||
    typeof value.createdAt !== 'string' ||
    !originalWorktree ||
    typeof originalWorktree.createdAt !== 'string'
  ) {
    return null;
  }
  const recovery = isRecord(value.recovery) ? value.recovery : null;
  const payloadSource = recovery?.source;
  const recoveryPayload:
    | {
        readonly payloadId: string;
        readonly source: 'retained' | 'partial' | 'absent';
      }
    | undefined =
    version === 3 &&
    recovery &&
    typeof recovery.payloadId === 'string' &&
    (payloadSource === 'retained' ||
      payloadSource === 'partial' ||
      payloadSource === 'absent')
      ? { payloadId: recovery.payloadId, source: payloadSource }
      : undefined;
  return {
    version,
    kind: value.kind,
    createdAt: value.createdAt,
    originalWorktreeCreatedAt: originalWorktree.createdAt,
    ...(recoveryPayload ? { recoveryPayload } : {}),
    ...(recovery && typeof recovery.gitCleanupPending === 'boolean'
      ? { gitCleanupPending: recovery.gitCleanupPending }
      : {}),
  };
}

function keepsEntryListed(
  record: DestructiveRecoveryRecord,
  workspaceId: string,
): boolean {
  return (
    record.workspaceId === workspaceId &&
    record.operation === 'worktree-archive' &&
    record.worktreeId !== undefined &&
    needsDestructiveRecovery(record)
  );
}

interface LiveSetAsideCopy {
  readonly name: string;
  readonly record: DestructiveRecoveryRecord;
  readonly bytes: Buffer;
  readonly sha256: string;
}

async function planRecordedMoves(
  quarantineDir: string,
  unfinished: readonly DaemonSetAsideRecordFolder[],
  live: readonly LiveSetAsideCopy[],
): Promise<{
  readonly moves: Array<{
    readonly folderName: string;
    readonly copy: LiveSetAsideCopy;
  }>;
  readonly held: Array<{
    readonly originalName: string;
    readonly quarantinedName: string;
  }>;
  readonly unowned: readonly LiveSetAsideCopy[];
  readonly placeholderFolders: readonly string[];
}> {
  const moves: Array<{
    readonly folderName: string;
    readonly copy: LiveSetAsideCopy;
  }> = [];
  const held: Array<{
    readonly originalName: string;
    readonly quarantinedName: string;
  }> = [];
  const placeholderFolders: string[] = [];
  const newestFirst = [...unfinished].sort((a, b) =>
    b.folderName.localeCompare(a.folderName),
  );
  for (const { folderName, record } of newestFirst) {
    const folder = join(quarantineDir, folderName);
    let removed = false;
    for (const listed of record.copies) {
      const path = join(folder, listed.name);
      const entry = await lstat(path).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      const copy = live.find(
        (candidate) =>
          candidate.name === listed.name &&
          candidate.sha256 === listed.sha256 &&
          candidate.bytes.length === listed.size &&
          !moves.some((move) => move.copy === candidate),
      );
      if (copy && entry?.isFile() && entry.nlink === 1 && entry.size === 0) {
        await unlink(path);
        removed = true;
      } else if (entry) {
        if (
          entry.isFile() &&
          entry.nlink === 1 &&
          entry.size === listed.size &&
          createHash('sha256')
            .update(await readFile(path))
            .digest('hex') === listed.sha256
        ) {
          held.push({
            originalName: listed.name,
            quarantinedName: `${folderName}/${listed.name}`,
          });
        }
        continue;
      }
      if (copy) moves.push({ folderName, copy });
    }
    if (removed) placeholderFolders.push(folder);
  }
  return {
    moves,
    held,
    unowned: live.filter((copy) => !moves.some((move) => move.copy === copy)),
    placeholderFolders,
  };
}

/**
 * Creates the core-daemon host implementing
 * `core.worktree.recovery.{list,resolve,finish,setAside}`.
 */
export function createDaemonWorktreeRecoveryHost(
  options: DaemonWorktreeRecoveryOptions,
): CoreWorktreeRecoveryHost {
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  const operatingSystem = options.os ?? hostOperatingSystem();
  const journalDir = join(options.dataRoot, 'w5', 'destructive-lifecycles');
  const quarantineDir = join(options.dataRoot, 'w5', 'quarantined-lifecycles');
  const isInFlight = (operationId: string): boolean =>
    options.inFlightOperationIds
      ? options.inFlightOperationIds().has(operationId)
      : true;
  const hasDeletionLease = (workspaceId: string): boolean =>
    options.hasWorkspaceDeletionLease
      ? options.hasWorkspaceDeletionLease(workspaceId)
      : true;
  const isWritable = (workspaceId: string): boolean =>
    options.isWritableScope ? options.isWritableScope(workspaceId) : false;
  const isOwnerless = (record: DestructiveRecoveryRecord): boolean =>
    !isInFlight(record.operationId);

  const setAsideHost = (): SetAsideHost => ({
    dataRoot: options.dataRoot,
    windows: operatingSystem === 'win32',
    rename: renameWithRetry,
    flushDirectory: (path) => flushDirectory(path, { os: operatingSystem }),
    ...(options.warn ? { warn: options.warn } : {}),
    prefix: setAsideLifecycleJournalPrefix,
    folder: setAsideRecordFolderName,
    recordFile: SET_ASIDE_RECORD_FILE,
  });

  const evaluateSetAsideAction = (
    workspaceId: string,
    worktreeId: string,
    operation: DaemonArchiveJournalOperation,
    operations: readonly DaemonArchiveJournalOperation[],
    receipts: readonly DaemonArchiveRecoveryReceipt[] | null,
  ): WorktreeRecoveryAction => {
    const refused: WorktreeRecoveryAction = {
      eligible: false,
      reason: 'not-admitted',
    };
    const savedId = operation.record.worktreeId;
    if (
      savedId === undefined ||
      !isSavedWorktreeReference(workspaceId, worktreeId, savedId)
    ) {
      return refused;
    }
    const ownNames = new Set([
      lifecycleJournalSlotName(workspaceId, savedId),
      `${operation.record.operationId}.json`,
    ]);
    if (
      operation.names.length !== operation.records.length ||
      !operation.names.every((name) => ownNames.has(name)) ||
      !operation.records.some(
        (record) =>
          record.operation === 'worktree-archive' &&
          needsDestructiveRecovery(record),
      ) ||
      !operation.records.every(
        (record) =>
          (record.operation === 'worktree-archive' ||
            record.operation === 'worktree-delete') &&
          record.workspaceId === workspaceId &&
          record.worktreeId === savedId &&
          record.parentOperation === undefined &&
          isOwnerless(record),
      ) ||
      isInFlight(operation.record.operationId) ||
      !isWritable(workspaceId) ||
      hasDeletionLease(workspaceId) ||
      operations.some((entry) =>
        entry.records.some(
          (record) =>
            record.workspaceId === workspaceId &&
            record.operation === 'workspace-delete' &&
            (record.state !== 'completed' || record.cleanupRequired),
        ),
      )
    ) {
      return refused;
    }
    if (receipts === null) {
      return { eligible: false, reason: 'unavailable' };
    }
    const receipt = receipts.find(
      (entry) => entry.operationId === operation.record.operationId,
    );
    return receipt && !receipt.cancelled && receipt.stage !== 'completed'
      ? refused
      : { eligible: true };
  };

  const checkFinishAdmission = (
    operation: DaemonArchiveJournalOperation,
    receipts: readonly DaemonArchiveRecoveryReceipt[] | null,
  ):
    | 'recovery-receipts-unreadable'
    | 'resolution-pending'
    | 'unknown-cleanup-debt'
    | null => {
    if (receipts === null) return 'recovery-receipts-unreadable';
    const blocking = receipts.find(
      (receipt) =>
        isBlockingArchiveReceipt(receipt).worktreeFence &&
        receipt.worktreeId === operation.record.worktreeId,
    );
    if (blocking) return 'resolution-pending';
    if (
      operation.record.state === 'completed' &&
      !operation.record.steps.some(
        (step) =>
          step.phase === 'deferred-browser-retirement' ||
          (step.phase === 'turn-diff-cleanup' && step.state !== 'done'),
      )
    ) {
      return 'unknown-cleanup-debt';
    }
    return null;
  };

  const listInternal = async (
    params: WorktreeRecoveryListParams,
    resolutionInspection: 'metadata' | 'contents',
  ): Promise<WorktreeRecoveryListResult> => {
    const running = new Set(options.inFlightOperationIds?.() ?? []);
    const scan = await readDaemonArchiveJournalOperations(
      options.dataRoot,
      params.workspaceId,
    );
    for (const id of options.inFlightOperationIds?.() ?? []) running.add(id);

    let receipts: readonly DaemonArchiveRecoveryReceipt[] | null = null;
    try {
      receipts = await readDaemonArchiveRecoveryReceipts(
        options.dataRoot,
        params.workspaceId,
      );
    } catch {
      receipts = null;
    }

    let unfinishedSetAside: readonly DaemonSetAsideRecordFolder[] = [];
    try {
      const inspected = await inspectDaemonSetAsideRecordFolders(
        options.dataRoot,
        params.workspaceId,
      );
      unfinishedSetAside = inspected.folders.filter(
        (folder) => folder.unfinished,
      );
    } catch {
      unfinishedSetAside = [];
    }

    const worktreeList = await readWorkspaceWorktreesFromDataRoot(
      options.dataRoot,
      params.workspaceId,
    );
    const workspaceType = await readWorkspaceTypeFromDataRoot(
      options.dataRoot,
      params.workspaceId,
    );

    const entries: WorktreeRecoveryDescription[] = [];
    for (const operation of scan.operations) {
      if (!params.operationId && running.has(operation.record.operationId)) {
        continue;
      }
      const record = operation.records.find(
        (entry) =>
          entry.workspaceId === params.workspaceId &&
          entry.operation === 'worktree-archive' &&
          entry.worktreeId !== undefined &&
          needsDestructiveRecovery(entry) &&
          (!params.operationId || entry.operationId === params.operationId),
      );
      if (!record?.worktreeId) continue;
      const worktreeId = record.worktreeId;
      const expectedCreatedAt = record.createdAt ?? null;
      const request: WorktreeRecoveryRequest = {
        intent: 'archive',
        expectedCreatedAt,
        operationId: record.operationId,
      };
      const description = unavailableWorktreeRecovery(
        {
          workspaceId: params.workspaceId,
          worktreeId,
          createdAt: expectedCreatedAt,
        },
        request,
        'recovery-required',
      );
      description.evidence = {
        kind: 'journal',
        operation: record.operation,
        operationId: record.operationId,
        attribution:
          record.createdAt && expectedCreatedAt
            ? record.createdAt === expectedCreatedAt
              ? 'subject'
              : 'other'
            : 'unknown',
      };
      description.stoppingPoint = worktreeRecoveryStoppingPoint(record.steps);

      const diagnosis: NonNullable<WorktreeRecoveryDescription['diagnosis']> = {
        operationId: record.operationId,
        revision: operation.revision,
        copies: operation.copies,
        slot: operation.slot,
        rawState: record.state,
        verdict: 'refused',
        check: 'not-admitted',
      };
      description.diagnosis = diagnosis;
      description.actions.setAside = evaluateSetAsideAction(
        params.workspaceId,
        worktreeId,
        operation,
        scan.operations,
        receipts,
      );

      if (
        unfinishedSetAside.some(
          (folder) => folder.record.operationId === record.operationId,
        )
      ) {
        diagnosis.check = 'set-aside-unfinished';
        entries.push(description);
        continue;
      }
      if (!operation.consistent) {
        diagnosis.check = 'conflicting-journal-copies';
        entries.push(description);
        continue;
      }
      if (!isOwnerless(record)) {
        diagnosis.check = 'operation-owned';
        entries.push(description);
        continue;
      }
      if (isCompletedTurnDiffCleanupRecord(record)) {
        const cleanup = options.inspectCompletedTurnDiffCleanup
          ? await options.inspectCompletedTurnDiffCleanup(operation)
          : { eligible: false, check: 'cleanup-evidence-unavailable' };
        if (cleanup.eligible) {
          const refused = checkFinishAdmission(operation, receipts);
          if (refused) {
            diagnosis.check = refused;
          } else {
            description.check = 'completed-turn-diff-cleanup';
            diagnosis.verdict = 'cleanup-debt';
            diagnosis.check = 'completed-turn-diff-cleanup';
            description.retained.checkout = {
              presence: 'absent',
              verification: 'unknown',
            };
          }
          entries.push(description);
          continue;
        }
        diagnosis.check = cleanup.check;
      }
      if (hasDeletionLease(params.workspaceId)) {
        diagnosis.check = 'project-deletion-pending';
        entries.push(description);
        continue;
      }
      if (!expectedCreatedAt) {
        diagnosis.check = 'created-at-missing';
        entries.push(description);
        continue;
      }
      if (worktreeList.authority !== 'ok') {
        diagnosis.check = 'list-unreadable';
        entries.push(description);
        continue;
      }
      const row = worktreeList.worktrees.find((entry) =>
        matchesSavedWorktreeRow(entry, worktreeId),
      );
      if (row && row.createdAt !== expectedCreatedAt) {
        diagnosis.check = 'other-incarnation';
        entries.push(description);
        continue;
      }

      const checkoutPath = join(
        options.dataRoot,
        'workspaces',
        params.workspaceId,
        'worktrees',
        worktreeId,
      );
      const checkoutIdentity = await readDirectoryStatIdentityOrNull(
        checkoutPath,
      ).catch(() => undefined);
      const ownedCheckout = record.ownedPaths.find(
        (entry) => entry.path === checkoutPath,
      );
      if (checkoutIdentity === null) {
        description.retained.checkout = {
          presence: 'absent',
          verification: 'unknown',
        };
      } else if (
        checkoutIdentity !== undefined &&
        ownedCheckout?.identity &&
        isVerifiedProtectedPathIdentity(ownedCheckout.identity) &&
        matchesRecordedDirectoryIdentity(
          ownedCheckout.identity,
          checkoutIdentity,
          operatingSystem,
        )
      ) {
        description.retained.checkout = {
          presence: 'present',
          verification: 'verified',
        };
      }

      const manifest = await readArchivedContainerManifestFromDataRoot(
        options.dataRoot,
        params.workspaceId,
        worktreeId,
      ).catch(() => null);
      const matchingManifest =
        manifest &&
        manifest.kind === 'worktree' &&
        manifest.createdAt === expectedCreatedAt &&
        manifest.originalWorktreeCreatedAt === expectedCreatedAt
          ? manifest
          : null;

      if (matchingManifest) {
        description.retained.committedArchive = {
          presence: 'present',
          verification: 'unverified',
        };
        description.code = 'external.worktree_recovery_cleanup';
        if (matchingManifest.recoveryPayload) {
          const payloadDir = join(
            options.dataRoot,
            'workspaces',
            params.workspaceId,
            'archived-containers',
            worktreeId,
            'recovery-files',
            matchingManifest.recoveryPayload.payloadId,
          );
          const fact = await readDirectoryFact(payloadDir);
          description.retained.stagedCopy =
            fact.presence === 'present' &&
            matchingManifest.recoveryPayload.source === 'partial'
              ? { presence: 'partial', verification: 'unverified' }
              : fact;
        }
      }

      if (
        workspaceType === 'unreadable' ||
        workspaceType === 'cowork' ||
        !isWritable(params.workspaceId)
      ) {
        diagnosis.check =
          workspaceType === 'unreadable'
            ? 'configuration-unreadable'
            : workspaceType === 'cowork'
              ? 'unsupported-workspace'
              : 'read-only-scope';
        entries.push(description);
        continue;
      }

      if (
        options.isWorktreeRemovalAdmitted &&
        !options.isWorktreeRemovalAdmitted(params.workspaceId, worktreeId)
      ) {
        diagnosis.check = 'removal-not-admitted';
        entries.push(description);
        continue;
      }

      if (
        matchingManifest &&
        options.canFinishArchiveCleanup &&
        (await options.canFinishArchiveCleanup(
          record,
          expectedCreatedAt,
          matchingManifest.version,
        ))
      ) {
        const refused = checkFinishAdmission(operation, receipts);
        if (refused) {
          diagnosis.check = refused;
        } else {
          diagnosis.verdict =
            record.state === 'completed'
              ? record.cleanupRequired && !row
                ? 'cleanup-debt'
                : 'refused'
              : row
                ? 'finish-tail'
                : 'finish-journal';
          diagnosis.check =
            record.state === 'completed'
              ? record.cleanupRequired
                ? 'completed-cleanup-required'
                : 'already-completed'
              : 'committed-cleanup-only';
          description.actions.finishArchive = { eligible: true };
        }
      } else if (!manifest && record.state !== 'completed') {
        const action = row ? 'keep-worktree' : 'release';
        const checkoutMatches =
          (row && description.retained.checkout.verification === 'verified') ||
          (!row && checkoutIdentity === null);
        if (checkoutMatches) {
          if (receipts === null) {
            diagnosis.check = 'recovery-receipts-unreadable';
          } else if (
            options.admitResolutionOffer &&
            (await options.admitResolutionOffer({
              operation,
              action,
              mode: resolutionInspection,
            }))
          ) {
            diagnosis.verdict = action;
            diagnosis.check =
              action === 'keep-worktree'
                ? 'pre-quarantine-listed-live'
                : 'pre-quarantine-row-and-checkout-absent';
          } else {
            diagnosis.check = 'resolution-not-admitted';
          }
        } else {
          diagnosis.check = 'mixed-or-unverified-occupancy';
        }
      }

      if (
        row &&
        operation.slot === 'same-operation' &&
        record.state !== 'completed' &&
        record.cleanupRepair === undefined &&
        options.canAdmitInterruptedArchive &&
        (await options.canAdmitInterruptedArchive(
          record,
          worktreeId,
          expectedCreatedAt,
        ))
      ) {
        description.actions.retry = { eligible: true };
        description.code = 'external.worktree_recovery_retryable';
        if (diagnosis.verdict === 'refused') {
          diagnosis.verdict = 'retry';
          diagnosis.check = 'existing-retry-admission';
        }
      }

      if (diagnosis.verdict === 'keep-worktree') {
        description.actions.keepWorktree = { eligible: true };
      }

      if (
        options.describeDiscard &&
        scan.readable &&
        operation.consistent &&
        operation.slot === 'same-operation' &&
        row
      ) {
        try {
          const discard = await options.describeDiscard(
            params.workspaceId,
            row.uuid,
            {
              includeRecoveryDiagnosis: false,
              recovery: request,
            },
          );
          const resolvedId = worktreeIdForSavedReference(
            params.workspaceId,
            worktreeId,
          );
          if (
            discard.workspaceId === params.workspaceId &&
            (discard.worktreeId === worktreeId ||
              discard.worktreeId === resolvedId) &&
            discard.createdAt === expectedCreatedAt &&
            discard.status === 'discardable' &&
            receipts !== null &&
            !receipts.some(
              (r) =>
                isBlockingArchiveReceipt(r).worktreeFence &&
                r.worktreeId === worktreeId,
            )
          ) {
            description.actions.discard = { eligible: true };
          }
        } catch {
          description.actions.discard = {
            eligible: false,
            reason: 'unavailable',
          };
        }
      }

      entries.push(description);
    }

    if (receipts === null) {
      return {
        entries,
        check: scan.readable ? 'ok' : 'journal-evidence-unreadable',
        unreadableEvidence: 'receipts',
      };
    }

    const resolutions = receipts
      .filter(
        (receipt) =>
          !receipt.cancelled &&
          (!params.operationId || receipt.operationId === params.operationId),
      )
      .map((receipt) => ({
        operationId: receipt.operationId,
        worktreeId: receipt.worktreeId,
        createdAt: receipt.createdAt,
        action: receipt.action,
        revision: receipt.revision,
        stage: receipt.stage,
        ...(receipt.retention !== undefined
          ? { retention: receipt.retention }
          : {}),
        retainedSnapshots:
          receipt.retention === 'deleted'
            ? 0
            : receipt.repositories.reduce(
                (total, repository) => total + repository.refs.length,
                0,
              ),
        retainedPayload:
          receipt.retention !== 'deleted' && receipt.staging !== null,
      }));

    return {
      entries,
      resolutions,
      check: scan.readable ? 'ok' : 'journal-evidence-unreadable',
    };
  };

  return {
    list: (params) => listInternal(params, 'metadata'),

    resolve: async (params) => {
      assertWriteNamespaceAdmitted('archive_recovery_receipts', ownership);
      let existingReceipt: DaemonArchiveRecoveryReceipt | null = null;
      try {
        const receipts = await readDaemonArchiveRecoveryReceipts(
          options.dataRoot,
          params.workspaceId,
        );
        existingReceipt =
          receipts.find((entry) => entry.operationId === params.operationId) ??
          null;
      } catch {
        return {
          status: 'refused',
          operationId: params.operationId,
          check: 'resolution-not-admitted',
        };
      }

      if (params.action === 'delete-hold') {
        if (
          !existingReceipt ||
          existingReceipt.revision !== params.revision ||
          existingReceipt.stage !== 'completed'
        ) {
          return {
            status: 'refused',
            operationId: params.operationId,
            check: 'resolution-not-admitted',
          };
        }
      }

      const scan = existingReceipt
        ? {
            readable: true,
            operations: [] as readonly DaemonArchiveJournalOperation[],
          }
        : await readDaemonArchiveJournalOperations(
            options.dataRoot,
            params.workspaceId,
          );
      if (!scan.readable) {
        return {
          status: 'refused',
          operationId: params.operationId,
          check: 'resolution-not-admitted',
        };
      }
      const operation = scan.operations.find(
        (entry) => entry.record.operationId === params.operationId,
      );
      if (!existingReceipt) {
        if (
          !operation?.consistent ||
          operation.revision !== params.revision ||
          !operation.record.createdAt ||
          !operation.record.worktreeId
        ) {
          return {
            status: 'refused',
            operationId: params.operationId,
            check: 'resolution-not-admitted',
          };
        }
      }

      if (!options.resolvePort) {
        return {
          status: 'refused',
          operationId: params.operationId,
          check: 'resolution-not-admitted',
        };
      }

      try {
        return await options.resolvePort.resolve({
          request: params,
          operation,
          existingReceipt,
        });
      } catch {
        const saved = await readDaemonArchiveRecoveryReceipts(
          options.dataRoot,
          params.workspaceId,
        )
          .then(
            (all) =>
              all.find((entry) => entry.operationId === params.operationId) ??
              null,
          )
          .catch(() => null);
        const resumable =
          saved !== null &&
          !saved.cancelled &&
          saved.revision === params.revision &&
          (params.action === 'delete-hold'
            ? saved.retention === 'deleting'
            : saved.action === params.action &&
              saved.retention === undefined &&
              saved.stage !== 'completed');
        return {
          status: resumable ? 'interrupted' : 'refused',
          operationId: params.operationId,
          check: resumable
            ? 'resume-exact-resolution'
            : 'resolution-not-admitted',
        };
      }
    },

    finish: async (params) => {
      assertWriteNamespaceAdmitted('archive_recovery_receipts', ownership);
      const initial = await readDaemonArchiveJournalOperations(
        options.dataRoot,
        params.workspaceId,
      );
      const target = initial.operations.find(
        (entry) => entry.record.operationId === params.operationId,
      );
      const worktreeId = target?.record.worktreeId;
      if (!initial.readable || !target || !worktreeId) {
        return { status: 'refused', check: 'journal-evidence-unavailable' };
      }
      if (!target.consistent || target.revision !== params.revision) {
        return { status: 'refused', check: 'review-changed' };
      }

      const diagnosis = await listInternal(
        { workspaceId: params.workspaceId, operationId: params.operationId },
        'metadata',
      );
      const verdict = diagnosis.entries[0]?.diagnosis;
      if (
        diagnosis.check !== 'ok' ||
        !verdict ||
        verdict.revision !== params.revision ||
        !['finish-tail', 'finish-journal', 'cleanup-debt'].includes(
          verdict.verdict,
        )
      ) {
        return {
          status: 'refused',
          check:
            verdict?.revision !== params.revision
              ? 'review-changed'
              : (verdict?.check ?? 'not-admitted'),
        };
      }

      let receipts: readonly DaemonArchiveRecoveryReceipt[] | null = null;
      try {
        receipts = await readDaemonArchiveRecoveryReceipts(
          options.dataRoot,
          params.workspaceId,
        );
      } catch {
        receipts = null;
      }
      const admissionRefusal = checkFinishAdmission(target, receipts);
      if (admissionRefusal) {
        return { status: 'refused', check: admissionRefusal };
      }

      if (verdict.check === 'completed-turn-diff-cleanup') {
        if (!options.finishPort?.finishCompletedTurnDiffCleanup) {
          return { status: 'refused', check: 'finish-host-unavailable' };
        }
        try {
          return await options.finishPort.finishCompletedTurnDiffCleanup({
            request: params,
            operation: target,
          });
        } catch {
          return { status: 'interrupted', check: 'finish-interrupted' };
        }
      }

      if (!options.finishPort?.finishInterruptedArchive) {
        return { status: 'refused', check: 'finish-host-unavailable' };
      }
      try {
        return await options.finishPort.finishInterruptedArchive({
          request: params,
          operation: target,
          worktreeId,
        });
      } catch {
        return { status: 'interrupted', check: 'finish-interrupted' };
      }
    },

    setAside: async (params) => {
      assertWriteNamespaceAdmitted('w5_quarantined_lifecycles', ownership);
      assertWriteNamespaceAdmitted('w5_destructive_lifecycles', ownership);
      const { workspaceId, operationId } = params;
      const progress: LifecycleJournalMoveProgress = { renamed: false };
      try {
        if (
          !options.inFlightOperationIds ||
          !options.hasWorkspaceDeletionLease ||
          !options.isWritableScope ||
          !isWritable(workspaceId)
        ) {
          throw new SetAsideRefused('not-eligible');
        }
        const scan = await readDaemonArchiveJournalOperations(
          options.dataRoot,
          workspaceId,
        );
        if (!scan.readable) throw new SetAsideRefused('evidence-unreadable');
        const reviewed = scan.operations.find(
          (entry) => entry.record.operationId === operationId,
        );
        if (!reviewed || reviewed.revision !== params.revision) {
          throw new SetAsideRefused('revision-changed');
        }
        const worktreeId = reviewed.record.worktreeId;
        if (!worktreeId) throw new SetAsideRefused('not-eligible');

        let receipts: readonly DaemonArchiveRecoveryReceipt[];
        try {
          receipts = await readDaemonArchiveRecoveryReceipts(
            options.dataRoot,
            workspaceId,
          );
        } catch {
          throw new SetAsideRefused('not-eligible');
        }
        const existingReceipt = receipts.find(
          (entry) => entry.operationId === operationId,
        );
        if (
          existingReceipt &&
          !existingReceipt.cancelled &&
          existingReceipt.stage !== 'completed'
        ) {
          throw new SetAsideRefused('resolution-pending');
        }

        const listed = await listInternal(
          { workspaceId, operationId },
          'contents',
        );
        const entry = listed.entries[0];
        if (listed.check === 'journal-evidence-unreadable') {
          throw new SetAsideRefused('evidence-unreadable');
        }
        if (entry?.diagnosis?.revision !== params.revision) {
          throw new SetAsideRefused('revision-changed');
        }
        if (
          !worktreeRecoveryOfferedActions(entry, {
            canResolve: true,
            canSetAside: true,
          }).includes('set-aside')
        ) {
          throw new SetAsideRefused('not-eligible');
        }

        const inspection = await inspectDestructiveJournals(options.dataRoot);
        if (
          inspection.issues.some(
            (issue) =>
              issue.path === 'w5/destructive-lifecycles' ||
              LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(basename(issue.path)),
          )
        ) {
          throw new SetAsideRefused('evidence-unreadable');
        }
        const copies = inspection.records.filter(
          (record) => record.record.operationId === operationId,
        );
        const unfinished = await inspectDaemonSetAsideRecordFolders(
          options.dataRoot,
          workspaceId,
          worktreeId,
        )
          .then(({ folders }) =>
            folders.filter(
              (folder) =>
                folder.unfinished && folder.record.operationId === operationId,
            ),
          )
          .catch(() => [] as readonly DaemonSetAsideRecordFolder[]);

        const hasPendingProjectDeletion = inspection.records.some(
          ({ record }) =>
            record.workspaceId === workspaceId &&
            record.operation === 'workspace-delete' &&
            (record.state !== 'completed' || record.cleanupRequired),
        );

        const formatResult = (
          putBackCopies: Array<{
            readonly originalName: string;
            readonly quarantinedName: string;
          }>,
        ): WorktreeRecoverySetAsideResult => ({
          status: 'set-aside',
          operationId,
          quarantinedNames: putBackCopies.map((copy) => copy.quarantinedName),
          putBackCopies,
          journalLocationLabel: portableLifecycleJournalLocationLabel(
            journalDir,
            options.dataRoot,
          ),
          quarantineLocationLabel: portableLifecycleJournalLocationLabel(
            quarantineDir,
            options.dataRoot,
          ),
        });

        if (copies.length === 1 && unfinished.length === 0) {
          const [copy] = reviewed.rawSources;
          const [current] = copies;
          if (!copy || !current || current.name !== copy.name) {
            throw new SetAsideRefused('revision-changed');
          }
          if (
            !needsDestructiveRecovery(current.record) ||
            isInFlight(operationId) ||
            hasDeletionLease(workspaceId) ||
            hasPendingProjectDeletion ||
            !isOwnerless(current.record)
          ) {
            throw new SetAsideRefused('not-eligible');
          }
          const liveBytes = await readFile(join(journalDir, copy.name)).catch(
            (error: unknown) => {
              if (isMissing(error)) return null;
              throw error;
            },
          );
          if (!liveBytes?.equals(copy.bytes)) {
            throw new SetAsideRefused('revision-changed');
          }
          const quarantinedName = await setAsideReadableLifecycleJournalFile(
            setAsideHost(),
            copy.name,
            copy.bytes,
            progress,
          );
          return formatResult([{ originalName: copy.name, quarantinedName }]);
        }

        const slotName = lifecycleJournalSlotName(workspaceId, worktreeId);
        if (
          copies.length === 0 ||
          copies.length !== reviewed.rawSources.length
        ) {
          throw new SetAsideRefused('revision-changed');
        }
        const live: LiveSetAsideCopy[] = [];
        for (const copy of copies) {
          const source = reviewed.rawSources.find(
            (candidate) => candidate.name === copy.name,
          );
          const bytes = await readFile(join(journalDir, copy.name)).catch(
            (error: unknown) => {
              if (isMissing(error)) return null;
              throw error;
            },
          );
          if (!source || !bytes?.equals(source.bytes)) {
            throw new SetAsideRefused('revision-changed');
          }
          live.push({
            name: copy.name,
            record: copy.record,
            bytes,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          });
        }
        if (
          !live.some(({ record }) => needsDestructiveRecovery(record)) ||
          !live.every(
            ({ name, record }) =>
              (name === slotName || name === `${operationId}.json`) &&
              (record.operation === 'worktree-archive' ||
                record.operation === 'worktree-delete') &&
              record.workspaceId === workspaceId &&
              record.worktreeId === worktreeId &&
              record.parentOperation === undefined &&
              isOwnerless(record),
          ) ||
          isInFlight(operationId) ||
          hasDeletionLease(workspaceId) ||
          hasPendingProjectDeletion
        ) {
          throw new SetAsideRefused('not-eligible');
        }

        const plan = await planRecordedMoves(quarantineDir, unfinished, live);
        for (const folder of plan.placeholderFolders) {
          await flushDirectory(folder, { os: operatingSystem });
        }
        const moves = [...plan.moves];
        if (plan.unowned.length > 0) {
          const record: DaemonSetAsideRecord = {
            version: 1,
            operationId,
            workspaceId,
            worktreeId,
            revision: reviewed.revision,
            copies: plan.unowned.map(({ name, bytes, sha256 }) => ({
              name,
              sha256,
              size: bytes.length,
            })),
          };
          const folderName = await createSetAsideRecordFolder(
            setAsideHost(),
            record,
            progress,
          );
          for (const copy of plan.unowned) {
            moves.push({ folderName, copy });
          }
        }
        moves.sort(
          (a, b) =>
            Number(keepsEntryListed(a.copy.record, workspaceId)) -
              Number(keepsEntryListed(b.copy.record, workspaceId)) ||
            a.copy.name.localeCompare(b.copy.name),
        );
        for (const { folderName, copy } of moves) {
          const step: LifecycleJournalMoveProgress = { renamed: false };
          try {
            await moveReadableLifecycleJournalFileIntoRecord(
              setAsideHost(),
              folderName,
              copy.name,
              copy.bytes,
              step,
            );
          } catch (error) {
            if (step.renamed) {
              progress.renamed = true;
              progress.moved = step.moved;
            }
            throw error;
          }
          progress.renamed = true;
        }
        return formatResult([
          ...plan.held,
          ...moves.map(({ folderName, copy }) => ({
            originalName: copy.name,
            quarantinedName: `${folderName}/${copy.name}`,
          })),
        ]);
      } catch (error) {
        if (error instanceof CanopyOperationError) throw error;
        const reservationName =
          error instanceof LifecycleJournalQuarantineRefusedError
            ? error.reservationName
            : undefined;
        if (progress.renamed || reservationName) {
          return {
            status: 'interrupted',
            operationId,
            check: 'unconfirmed',
            ...(progress.renamed && progress.moved
              ? {
                  moved: {
                    ...progress.moved,
                    journalLocationLabel: portableLifecycleJournalLocationLabel(
                      journalDir,
                      options.dataRoot,
                    ),
                    quarantineLocationLabel:
                      portableLifecycleJournalLocationLabel(
                        quarantineDir,
                        options.dataRoot,
                      ),
                  },
                }
              : {}),
            ...(reservationName
              ? {
                  reservation: {
                    quarantinedName: reservationName,
                    quarantineLocationLabel:
                      portableLifecycleJournalLocationLabel(
                        quarantineDir,
                        options.dataRoot,
                      ),
                  },
                }
              : {}),
          };
        }
        if (error instanceof SetAsideRefused) {
          return { status: 'refused', operationId, check: error.check };
        }
        return {
          status: 'refused',
          operationId,
          check:
            error instanceof LifecycleJournalQuarantineRefusedError &&
            (error.reason === 'changed' || error.reason === 'missing')
              ? 'revision-changed'
              : 'not-eligible',
        };
      }
    },
  };
}

// The daemon decides whether the reviewed evidence is still current. Only
// the desktop can recheck live leases, Git and browser state under the
// existing archive and journal locks. Keep those checks at the effect.
function reviewedRecoveryHost(
  dataRoot: string,
  owner: PipelineOwnerChannel,
  host: CoreWorktreeRecoveryHost,
): CoreWorktreeRecoveryHost {
  return {
    list: (params, context) => host.list(params, context),
    async finish(params, context) {
      const scan = await readDaemonArchiveJournalOperations(
        dataRoot,
        params.workspaceId,
      );
      const target = scan.operations.find(
        (entry) => entry.record.operationId === params.operationId,
      );
      if (!scan.readable || !target?.record.worktreeId)
        return { status: 'refused', check: 'journal-evidence-unavailable' };
      if (!target.consistent || target.revision !== params.revision)
        return { status: 'refused', check: 'review-changed' };
      if (
        target.record.operation !== 'worktree-archive' ||
        !needsDestructiveRecovery(target.record)
      )
        return { status: 'refused', check: 'not-admitted' };
      const answer = await requestRecoveryEffect(owner, context, {
        action: 'owner.worktree.recovery.finish',
        params,
      });
      if (answer.kind !== 'worktree.recovery.finish')
        throw recoveryOwnerUnavailable();
      return answer.result;
    },
    async setAside(params, context) {
      const { operationId, workspaceId } = params;
      const scan = await readDaemonArchiveJournalOperations(
        dataRoot,
        workspaceId,
      );
      if (!scan.readable)
        return { status: 'refused', operationId, check: 'evidence-unreadable' };
      const target = scan.operations.find(
        (entry) => entry.record.operationId === operationId,
      );
      if (!target || target.revision !== params.revision)
        return { status: 'refused', operationId, check: 'revision-changed' };
      // Conflicting but readable copies are precisely what Set aside can preserve.
      if (
        !target.record.worktreeId ||
        !target.records.some(needsDestructiveRecovery) ||
        target.records.some(
          (record) =>
            record.workspaceId !== workspaceId ||
            record.worktreeId !== target.record.worktreeId ||
            record.parentOperation !== undefined ||
            (record.operation !== 'worktree-archive' &&
              record.operation !== 'worktree-delete'),
        )
      )
        return { status: 'refused', operationId, check: 'not-eligible' };
      const answer = await requestRecoveryEffect(owner, context, {
        action: 'owner.worktree.recovery.setAside',
        params,
      });
      if (answer.kind !== 'worktree.recovery.setAside')
        throw recoveryOwnerUnavailable();
      return answer.result;
    },
    async resolve(params, context) {
      const { workspaceId, operationId, revision, action } = params;
      const refused = {
        status: 'refused',
        operationId,
        check: 'resolution-not-admitted',
      } as const;
      // A receipt can outlive every journal copy. A cancelled intent must
      // start again from current journal evidence.
      const receipts = await readDaemonArchiveRecoveryReceipts(
        dataRoot,
        workspaceId,
      ).catch(() => null);
      // A crashed publication can leave temporary links or an empty receipt
      // directory. Only the locked writer may normalize it, and it re-checks
      // the reviewed revision afterwards, so hand the request to it as the
      // desktop did before. Refusing here would leave the hold stuck.
      if (receipts === null) {
        const answer = await requestRecoveryEffect(owner, context, {
          action: 'owner.worktree.recovery.resolve',
          params,
        });
        if (answer.kind !== 'worktree.recovery.resolve')
          throw recoveryOwnerUnavailable();
        return answer.result;
      }
      const receipt = receipts.find(
        (entry) => entry.operationId === operationId && !entry.cancelled,
      );
      if (receipt) {
        if (
          receipt.revision !== revision ||
          (action === 'delete-hold'
            ? receipt.stage !== 'completed'
            : receipt.action !== action || receipt.retention !== undefined)
        )
          return refused;
      } else {
        if (action === 'delete-hold') return refused;
        const scan = await readDaemonArchiveJournalOperations(
          dataRoot,
          workspaceId,
        );
        const target = scan.operations.find(
          (entry) => entry.record.operationId === operationId,
        );
        if (
          !scan.readable ||
          !target?.consistent ||
          target.revision !== revision ||
          target.record.operation !== 'worktree-archive' ||
          !target.record.worktreeId ||
          !target.record.createdAt
        )
          return refused;
      }
      const answer = await requestRecoveryEffect(owner, context, {
        action: 'owner.worktree.recovery.resolve',
        params,
      });
      if (answer.kind !== 'worktree.recovery.resolve')
        throw recoveryOwnerUnavailable();
      return answer.result;
    },
  };
}

export function createDaemonWorktreeRecoveryModule(
  options: DaemonWorktreeRecoveryOptions,
  owner?: PipelineOwnerChannel,
): RuntimeModule {
  const host = createDaemonWorktreeRecoveryHost(options);
  if (isDaemonWorktreeRecoveryAdmitted(options.ownership))
    return createCoreWorktreeRecoveryModule({ host });
  const ownership = options.ownership ?? STORAGE_OWNERSHIP;
  if (
    owner &&
    !ownership.some(
      (row) =>
        (row.id === 'archive_recovery_receipts' ||
          row.id === 'w5_quarantined_lifecycles' ||
          row.id === 'w5_destructive_lifecycles') &&
        row.transitionOwner === 'daemon',
    )
  )
    return createCoreWorktreeRecoveryModule({
      host: reviewedRecoveryHost(options.dataRoot, owner, host),
    });

  // No owner transport, or an incomplete transfer of the three writers.
  const recovery = createCoreWorktreeRecoveryModule({ host });
  return {
    ...recovery,
    definitions: { ...recovery.definitions, instructions: {} },
    handlers: { ...recovery.handlers, instructions: {} },
  };
}
