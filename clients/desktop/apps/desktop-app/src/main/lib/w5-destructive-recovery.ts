import { isBornBeforeLaterDirectories } from '@canopy/core-runtime/node/w5/destructive-journal-move-aside';
import { assertChatScopeFenceHeld } from '../canopy-runtime/chat-scope-fence-hold';
import { lifecycleJournalSlotName } from '@canopy/core-runtime/node/w5/destructive-journal';
import { SOURCE_SET_PHASE_PREFIX } from '@canopy/core-runtime/node/w5/worktree-discard-journal';
import { matchesRecordedDirectoryIdentity } from '@canopy/core-runtime/node/w5/recorded-directory-identity';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { getCanopyDataDir } from '@canopy/desktop-shared/canopy-paths';
import {
  archiveRecoveryStore,
  assertNoArchiveResolution,
} from './archive-recovery-refs';
import {
  destructiveFailureCode,
  destructiveErrorProperty,
  sanitizedDestructiveCode,
  rememberDestructiveFailure,
} from './destructive-failure-context';
import { isDeepStrictEqual } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { RmOptions, Stats } from 'node:fs';
import {
  link,
  lstat,
  open,
  readFile,
  readdir,
  rm,
  rmdir,
} from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  LIFECYCLE_JOURNAL_DIRECTORY_UNREADABLE_REFUSAL,
  LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN,
  LIFECYCLE_JOURNAL_UNREADABLE_REFUSAL,
} from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import { W5CommitRefusedError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import { syncDirectory } from '@canopy/execution-engine/node/lib/atomic-file';
import {
  readHeldRemovals,
  removeDestructiveJournalEntry,
  settleJournalMove,
  writeDestructiveJournalEntry,
} from '../canopy-runtime/daemon-destructive-journal-client';
import {
  getW5DestructiveLifecycleDir,
  getW5QuarantinedLifecycleDir,
  getWorkspaceDir,
  getWorktreeDataDir,
} from './paths';
import { resolveWorkspaceWorktreeDir } from './workspace-persistence';
import { logMainProcessInfo, logMainProcessWarn } from './main-process-logging';
import { archivedContainerIdOfWorktree } from './archived-container-of-worktree';
import { WorktreeArchiveRefusedError } from './worktree-archive-refusal';
import { createSerialQueue } from './w5-file-store';
import {
  isSavedWorktreeReference,
  runWithCapturedWorktreeKeys,
  type CapturedWorktreeKeys,
  worktreeSavedReferences,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';

export const destructiveArchiveOutcomeSchema = z.object({
  success: z.boolean(),
  warnings: z.array(z.string()),
  removedTemporaryWorkspaceId: z.string().optional(),
  removedTemporaryWorkspaceName: z.string().optional(),
});

import {
  journalSchema,
  inspectDestructiveJournals,
  isArchiveCleanupPhase,
  readDestructiveJournal,
  type DestructiveRecoveryRecord,
  type ArchiveTrigger,
} from '@canopy/desktop-shared/node/w5-destructive-journal';
import type {
  W5DestructiveStepPhase,
  W5DestructiveStepRunner,
  W5DestructiveSteps,
} from '@canopy/core-runtime/node/w5/destructive-step-runner';
import type { W5LifecycleJournalPort } from '@canopy/core-runtime/node/w5/lifecycle-ports';
export type { DestructiveRecoveryRecord } from '@canopy/desktop-shared/node/w5-destructive-journal';
export { lifecycleJournalSlotName } from '@canopy/core-runtime/node/w5/destructive-journal';
interface Lifecycle {
  record: DestructiveRecoveryRecord;
  exactJournal?: ExactArchiveJournal;
  checkIdentity: () => Promise<void>;
  queue: ReturnType<typeof createSerialQueue>;
  failed: boolean;
  canonicalRemoved: boolean;
  resumingArchiveCleanup: boolean;
  beforeEffects?: () => void;
  active: boolean;
  previous?: DestructiveRecoveryRecord;
  journalBefore?: { record: DestructiveRecoveryRecord | null };
  childrenStepFree: boolean;
  withdrawalAttempted: boolean;
  parent?: Lifecycle;
  parentStep?: DestructiveRecoveryRecord['steps'][number];
  adoptedMetadata?: { path: string; identity: string };
  supersedes?: string;
  takesOver?: DestructiveRecoveryRecord;
}
const context = new AsyncLocalStorage<Lifecycle>();
const stepFreeFailures = new WeakSet<object>();
function current(): Lifecycle | undefined {
  const lifecycle = context.getStore();
  return lifecycle?.active ? lifecycle : undefined;
}
const running = new Set<Lifecycle>();
const heldByDaemon = new Set<string>();
const lifecycleGenerations = new Map<string, number>();

function advanceLifecycleGeneration(lifecycle: Lifecycle): void {
  const workspaceId = lifecycle.record.workspaceId;
  lifecycleGenerations.set(
    workspaceId,
    (lifecycleGenerations.get(workspaceId) ?? 0) + 1,
  );
}
function isInFlight(record: DestructiveRecoveryRecord): boolean {
  return inFlightDestructiveOperationIds().has(record.operationId);
}
export function inFlightDestructiveOperationIds(): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const lifecycle of running) {
    if (!lifecycle.active || lifecycle.record.state === 'recovery-required')
      continue;
    ids.add(lifecycle.record.operationId);
    if (lifecycle.supersedes) ids.add(lifecycle.supersedes);
  }
  for (const operationId of heldByDaemon) ids.add(operationId);
  return ids;
}
export function discardInspectionOperationIds(
  workspaceId: string,
): ReadonlySet<string> {
  const ids = new Set(inFlightDestructiveOperationIds());
  for (const { record, supersedes } of running) {
    if (record.workspaceId !== workspaceId || !record.worktreeId) continue;
    ids.add(record.operationId);
    if (supersedes) ids.add(supersedes);
  }
  return ids;
}
function isOwnedHere(record: DestructiveRecoveryRecord): boolean {
  return Array.from(running).some((lifecycle) => ownsRecord(lifecycle, record));
}
function isOwnerless(record: DestructiveRecoveryRecord): boolean {
  return !isOwnedHere(record) && !heldByDaemon.has(record.operationId);
}

export async function noteDaemonHeldRemovals(
  records: readonly DestructiveRecoveryRecord[],
): Promise<void> {
  const unowned = records.filter(
    (record) =>
      !isOwnedHere(record) &&
      (record.state === 'active' || heldByDaemon.has(record.operationId)),
  );
  for (const workspaceId of new Set(
    unowned.map((record) => record.workspaceId),
  )) {
    const held = await readHeldRemovals(workspaceId);
    for (const record of unowned)
      if (record.workspaceId === workspaceId)
        if (held.has(record.operationId)) heldByDaemon.add(record.operationId);
        else heldByDaemon.delete(record.operationId);
  }
}

export async function assertWorktreeNotHeldByDaemon(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  const record = await readDestructiveRecovery(workspaceId, worktreeId).catch(
    () => null,
  );
  if (record && isRemovalHeldByDaemon(record)) throw heldRemoval();
}

export function isRemovalHeldByDaemon(
  record: DestructiveRecoveryRecord,
): boolean {
  return heldByDaemon.has(record.operationId);
}

export const HELD_REMOVAL_MESSAGE =
  'This worktree is being archived. Retry after archiving finishes.';

function heldRemoval(): WorktreeArchiveRefusedError {
  return new WorktreeArchiveRefusedError('busy', HELD_REMOVAL_MESSAGE);
}
function ownsRecord(
  lifecycle: Lifecycle,
  record: DestructiveRecoveryRecord,
): boolean {
  return (
    lifecycle.record.operationId === record.operationId ||
    lifecycle.supersedes === record.operationId
  );
}
function isCrashed(record: DestructiveRecoveryRecord): boolean {
  return record.state === 'active' && isOwnerless(record);
}

async function isSupersedableDeletion(
  record: DestructiveRecoveryRecord,
): Promise<boolean> {
  return (
    record.operation === 'workspace-delete' &&
    record.worktreeId === undefined &&
    record.state !== 'completed' &&
    isOwnerless(record) &&
    record.steps.every(
      (step) => isStepFreeStep(step) || isPreUpgradeRetainedGitCleanup(step),
    ) &&
    isRecordedProjectDirectory(
      await projectDirectoryIdentity(record.workspaceId),
      record.directoryIdentity,
    ) &&
    (await areOwnedPathsUnreplaced(record))
  );
}

const REPEATABLE_COWORK_DELETION_PHASES: ReadonlySet<string> = new Set([
  'session-teardown',
  'cowork-deletion',
  'cowork-summaries-removal',
  'workspace-non-w5-children-removal',
]);

async function canCoworkDeletionStartOver(
  record: DestructiveRecoveryRecord,
  isListedCoworkProject: () => Promise<boolean>,
): Promise<boolean> {
  return (
    record.operation === 'workspace-delete' &&
    record.worktreeId === undefined &&
    record.state !== 'completed' &&
    isOwnerless(record) &&
    !record.archiveRecoveryCleanup?.length &&
    record.steps.every(
      ({ phase }) =>
        REPEATABLE_COWORK_DELETION_PHASES.has(phase) ||
        phase.startsWith('sidecar:'),
    ) &&
    isRecordedProjectDirectory(
      await projectDirectoryIdentity(record.workspaceId),
      record.directoryIdentity,
    ) &&
    (await areOwnedPathsUnreplaced(record)) &&
    (await isListedCoworkProject())
  );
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

export async function areOwnedPathsUnreplaced(
  record: DestructiveRecoveryRecord,
  releasedDataDir?: string,
): Promise<boolean> {
  for (const owned of record.ownedPaths) {
    const actual = await directoryIdentity(owned.path);
    if (
      actual !== null &&
      !(
        owned.path === releasedDataDir &&
        owned.identity !== null &&
        isUnverifiableLifecycleIdentity(owned.identity)
      ) &&
      !matchesRecordedDirectoryIdentity(
        owned.identity,
        actual,
        hostOperatingSystem(),
      )
    )
      return false;
  }
  return true;
}

function journalDirectory(): string {
  return getW5DestructiveLifecycleDir();
}

const journalAccess: {
  shared: number;
  exclusive?: Promise<void>;
  drained: Array<() => void>;
} = { shared: 0, drained: [] };
async function withSharedJournalAccess<T>(work: () => Promise<T>): Promise<T> {
  while (journalAccess.exclusive) await journalAccess.exclusive;
  journalAccess.shared += 1;
  try {
    await settleJournalMove();
    return await work();
  } finally {
    journalAccess.shared -= 1;
    if (journalAccess.shared === 0)
      for (const resolve of journalAccess.drained.splice(0)) resolve();
  }
}
export function withSharedLifecycleJournalAccess<T>(
  work: () => Promise<T>,
): Promise<T> {
  return withSharedJournalAccess(work);
}
export async function withExclusiveLifecycleJournalAccess<T>(
  work: () => Promise<T>,
): Promise<T> {
  for (;;) {
    if (journalAccess.exclusive) await journalAccess.exclusive;
    else if (journalAccess.shared > 0)
      await new Promise<void>((resolve) => journalAccess.drained.push(resolve));
    else break;
  }
  let release = (): void => {};
  journalAccess.exclusive = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await settleJournalMove();
    return await work();
  } finally {
    journalAccess.exclusive = undefined;
    release();
  }
}
function journalPath(workspaceId: string, worktreeId?: string): string {
  return join(
    journalDirectory(),
    lifecycleJournalSlotName(workspaceId, worktreeId),
  );
}
function missing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}
async function directoryStats(path: string): Promise<Stats | null> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw recoveryRequired();
    return stat;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}
function statIdentity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}
async function directoryIdentity(path: string): Promise<string | null> {
  const stat = await directoryStats(path);
  return stat && statIdentity(stat);
}

export const INCARNATION_MARKER = '.w5-incarnation';
async function projectDirectoryIdentity(
  workspaceId: string,
  create = false,
): Promise<string | null> {
  const path = getWorkspaceDir(workspaceId);
  const stat = await directoryStats(path);
  if (!stat) return null;
  const token =
    (await readIncarnationToken(path)) ??
    (create ? await createIncarnationToken(path) : null);
  if (create) await syncDirectory(path);
  return token ? `${statIdentity(stat)}:${token}` : statIdentity(stat);
}
function isRecordedProjectDirectory(
  actual: string | null,
  recorded: string | null,
): boolean {
  if (actual === null || recorded === null) return actual === recorded;
  return matchesRecordedDirectoryIdentity(
    recorded,
    actual,
    hostOperatingSystem(),
  );
}
async function readIncarnationToken(directory: string): Promise<string | null> {
  const marker = join(directory, INCARNATION_MARKER);
  try {
    if (!(await lstat(marker)).isFile()) throw recoveryRequired();
    const token = await readFile(marker, 'utf8');
    if (!z.string().uuid().safeParse(token).success) throw recoveryRequired();
    return token;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}
async function createIncarnationToken(
  directory: string,
  token: string = randomUUID(),
): Promise<string> {
  const staged = join(directory, `${INCARNATION_MARKER}.${token}`);
  const handle = await open(staged, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(token);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(staged, join(directory, INCARNATION_MARKER)).catch(
      (error: unknown) => {
        if (!hasErrorCode(error, 'EEXIST')) throw error;
      },
    );
  } finally {
    await rm(staged, { force: true });
  }
  const adopted = await readIncarnationToken(directory);
  if (!adopted) throw recoveryRequired();
  return adopted;
}
function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

const UNVERIFIABLE_IDENTITY = 'unverifiable:';
async function protectedPathIdentity(
  path: string,
  workspaceId: string,
): Promise<string | null> {
  const { stat, verified } = await isBornBeforeLaterDirectories(
    path,
    getWorkspaceDir(workspaceId),
    directoryStats,
  );
  if (!stat) return null;
  return verified
    ? statIdentity(stat)
    : `${UNVERIFIABLE_IDENTITY}${statIdentity(stat)}`;
}
function recordedStatIdentity(identity: string | null): string | null {
  return identity?.startsWith(UNVERIFIABLE_IDENTITY)
    ? identity.slice(UNVERIFIABLE_IDENTITY.length)
    : identity;
}
type JournalReadFailure = {
  failure: 'read' | 'json' | 'schema';
  causeCode: string;
};
function journalReadFailure(
  error: unknown,
  failure?: JournalReadFailure['failure'],
): JournalReadFailure {
  return {
    failure:
      failure ??
      (error instanceof SyntaxError
        ? 'json'
        : error instanceof z.ZodError
          ? 'schema'
          : 'read'),
    causeCode: sanitizedDestructiveCode(
      destructiveErrorProperty(error, 'code'),
    ),
  };
}
function recoveryRequired(
  record?: DestructiveRecoveryRecord,
  check = 'destructive-lifecycle-state',
  diagnostic?: JournalReadFailure,
): W5CommitRefusedError {
  const error = new W5CommitRefusedError(
    'recovery-required',
    'An interrupted destructive operation needs manual recovery. Preserve remaining files and inspect the lifecycle journal.',
    {
      phase: 'destructive-lifecycle',
      check,
      ...diagnostic,
      ...(record
        ? { operationId: record.operationId, operation: record.operation }
        : {}),
    },
  );
  if (record) rememberDestructiveFailure(error, record);
  return error;
}

function ambiguousSavedReferenceRecovery(
  workspaceId: string,
  worktreeId: string,
): W5CommitRefusedError {
  return new W5CommitRefusedError(
    'recovery-required',
    'Multiple destructive recovery journals exist for this worktree. Preserve them for manual recovery.',
    {
      workspaceId,
      worktreeId,
      phase: 'lifecycle-journal',
      check: 'multiple-saved-reference-slots',
    },
  );
}

async function unreadableJournalEntry(
  name: string,
  diagnostic?: JournalReadFailure,
): Promise<W5CommitRefusedError> {
  let stat: Stats;
  try {
    stat = await lstat(join(journalDirectory(), name));
  } catch (error) {
    if (missing(error))
      return recoveryRequired(
        undefined,
        undefined,
        journalReadFailure(error, 'read'),
      );
    return journalDirectoryUnreadable(journalReadFailure(error, 'read'));
  }
  return new W5CommitRefusedError(
    'recovery-required',
    LIFECYCLE_JOURNAL_UNREADABLE_REFUSAL,
    {
      phase: 'lifecycle-journal',
      check: 'unreadable-entry',
      ...diagnostic,
      entryName: name,
      entryIdentity: statIdentity(stat),
    },
  );
}
export function journalDirectoryUnreadable(
  diagnostic?: JournalReadFailure,
): W5CommitRefusedError {
  return new W5CommitRefusedError(
    'recovery-required',
    LIFECYCLE_JOURNAL_DIRECTORY_UNREADABLE_REFUSAL,
    {
      phase: 'lifecycle-journal',
      check: 'journal-directory-unreadable',
      ...diagnostic,
    },
  );
}

async function parseJournalEntry(
  name: string,
): Promise<DestructiveRecoveryRecord> {
  try {
    return await readDestructiveJournal(join(journalDirectory(), name));
  } catch (error) {
    throw await unreadableJournalEntry(name, journalReadFailure(error));
  }
}

export function isUnverifiableLifecycleIdentity(identity: string): boolean {
  return identity.startsWith(UNVERIFIABLE_IDENTITY);
}
export interface ExactArchiveJournal {
  record: DestructiveRecoveryRecord;
  persist: (record: DestructiveRecoveryRecord) => Promise<void>;
}

export function exactArchiveJournal(
  record: DestructiveRecoveryRecord,
  names: readonly string[],
): ExactArchiveJournal {
  const slot = lifecycleJournalSlotName(record.workspaceId, record.worktreeId);
  if (
    record.operation !== 'worktree-archive' ||
    names.length === 0 ||
    names.length > 2 ||
    new Set(names).size !== names.length ||
    names.some((name) => name !== slot && name !== `${record.operationId}.json`)
  )
    throw recoveryRequired(record, 'exact-journal-targets');
  let expected = journalSchema.parse(JSON.parse(JSON.stringify(record)));
  return {
    record,
    persist: (next) =>
      withSharedJournalAccess(async () => {
        for (const name of names) {
          const path = join(journalDirectory(), name);
          const stat = await lstat(path);
          if (
            !stat.isFile() ||
            stat.isSymbolicLink() ||
            stat.nlink !== 1 ||
            !isDeepStrictEqual(
              journalSchema.parse(JSON.parse(await readFile(path, 'utf8'))),
              expected,
            )
          )
            throw recoveryRequired(next, 'exact-journal-changed');
        }
        const serialized = JSON.stringify(next);
        const written = journalSchema.parse(JSON.parse(serialized));
        for (const name of names)
          await writeDestructiveJournalEntry(
            join(journalDirectory(), name),
            serialized,
          );
        expected = written;
      }),
  };
}

async function save(record: DestructiveRecoveryRecord): Promise<void> {
  const exact = current()?.exactJournal;
  if (exact && exact.record.operationId === record.operationId)
    await exact.persist(record);
  else
    await withSharedJournalAccess(() =>
      writeDestructiveJournalEntry(
        journalPath(record.workspaceId, record.worktreeId),
        JSON.stringify(record),
      ),
    );
  if (record.state === 'completed')
    await withExclusiveLifecycleJournalAccess(() =>
      archiveRecoveryStore().normalizeWorkspace(record.workspaceId),
    );
}

export function readDestructiveRecovery(
  workspaceId: string,
  worktreeId?: string,
): Promise<DestructiveRecoveryRecord | null> {
  return withSharedJournalAccess(async () => {
    if (worktreeId === undefined)
      return readSlotRecovery(workspaceId, undefined);
    let found: DestructiveRecoveryRecord | null = null;
    for (const savedReference of worktreeSavedReferences(
      workspaceId,
      worktreeId,
    )) {
      const record = await readSlotRecovery(workspaceId, savedReference);
      if (!record) continue;
      if (found) throw ambiguousSavedReferenceRecovery(workspaceId, worktreeId);
      found = record;
    }
    return found;
  });
}
async function readSlotRecovery(
  workspaceId: string,
  worktreeId?: string,
): Promise<DestructiveRecoveryRecord | null> {
  const name = lifecycleJournalSlotName(workspaceId, worktreeId);
  let text: string;
  try {
    text = await readFile(join(journalDirectory(), name), 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw await unreadableJournalEntry(name, journalReadFailure(error, 'read'));
  }
  let record: DestructiveRecoveryRecord;
  try {
    record = journalSchema.parse(JSON.parse(text));
  } catch (error) {
    throw await unreadableJournalEntry(name, journalReadFailure(error));
  }
  if (record.workspaceId !== workspaceId || record.worktreeId !== worktreeId)
    throw recoveryRequired(record, 'journal-slot-identity');
  await noteDaemonHeldRemovals([record]);
  return record;
}

export async function findCompletedDestructiveArchive(
  workspaceId: string,
  worktreeId: string,
  createdAt?: string,
): Promise<DestructiveRecoveryRecord | null> {
  const latest = await readDestructiveRecovery(workspaceId, worktreeId);
  const matches = (record: DestructiveRecoveryRecord): boolean =>
    record.state === 'completed' &&
    record.workspaceId === workspaceId &&
    record.worktreeId !== undefined &&
    isSavedWorktreeReference(workspaceId, worktreeId, record.worktreeId) &&
    (createdAt === undefined || record.createdAt === createdAt);
  if (latest && matches(latest)) return latest;
  return withSharedJournalAccess(async () => {
    let names: string[];
    try {
      names = await readdir(journalDirectory());
    } catch (error) {
      if (missing(error)) return null;
      throw journalDirectoryUnreadable(journalReadFailure(error, 'read'));
    }
    for (const name of names) {
      if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name)) continue;
      const record = await parseJournalEntry(name);
      if (matches(record)) return record;
    }
    return null;
  });
}

async function assertNoLifecycleArchiveResolution(
  workspaceId: string,
  worktreeId?: string,
): Promise<void> {
  let scope = current();
  while (scope) {
    if (
      scope.active &&
      scope.childrenStepFree &&
      scope.record.operation === 'workspace-delete' &&
      scope.record.workspaceId === workspaceId
    )
      return assertNoArchiveResolution(
        workspaceId,
        worktreeId,
        'workspace-delete',
      );
    scope = scope.parent;
  }
  return assertNoArchiveResolution(workspaceId, worktreeId);
}

export async function assertNoDestructiveRecovery(
  workspaceId: string,
  worktreeId?: string,
  includeCleanup = false,
): Promise<void> {
  await assertNoLifecycleArchiveResolution(workspaceId, worktreeId);
  const record = (
    await readBlockingDestructiveRecoveries(
      workspaceId,
      worktreeId,
      includeCleanup,
    )
  ).find(
    (record) =>
      !(
        worktreeId !== undefined &&
        record.worktreeId !== undefined &&
        isSavedWorktreeReference(workspaceId, worktreeId, record.worktreeId) &&
        (canResumeFailedChildArchive(record) ||
          (!includeCleanup && canResumeInterruptedArchive(record)))
      ),
  );
  if (record && isRemovalHeldByDaemon(record)) throw heldRemoval();
  if (record) throw recoveryRequired(record, 'stranded-journal-scan');
}

export async function readInFlightWorktreeDestructiveOperations(
  workspaceId: string,
  resumingChildArchivesOf?: DestructiveRecoveryRecord['operation'],
  isListedCoworkProject?: () => Promise<boolean>,
): Promise<DestructiveRecoveryRecord[]> {
  const read = async (): Promise<DestructiveRecoveryRecord[]> => {
    const found = (await readBlockingDestructiveRecoveries(workspaceId)).filter(
      (record) =>
        resumingChildArchivesOf === undefined ||
        (!isResumableChildArchiveFailure(record, resumingChildArchivesOf) &&
          !isSupersededChildArchiveFailure(
            record,
            resumingChildArchivesOf,
            false,
          )),
    );
    if (!isListedCoworkProject) return found;
    const left: DestructiveRecoveryRecord[] = [];
    for (const record of found)
      if (!(await canCoworkDeletionStartOver(record, isListedCoworkProject)))
        left.push(record);
    return left;
  };
  let blocking = await read();
  for (;;) {
    const deletion = blocking.find(
      (record) => record.operation === 'workspace-delete',
    );
    if (deletion) throw recoveryRequired(deletion, 'stranded-journal-rescan');
    const ownerless = new Set(
      blocking
        .filter((record) => !isInFlight(record))
        .map((record) => record.operationId),
    );
    if (!ownerless.size) return blocking;
    const rescan = await read();
    const stranded = rescan.find(
      (record) => ownerless.has(record.operationId) && !isInFlight(record),
    );
    if (stranded) throw recoveryRequired(stranded, 'stranded-journal-rescan');
    blocking = rescan;
  }
}

export async function readBlockingDestructiveRecoveries(
  workspaceId: string,
  worktreeId?: string,
  includeCleanup = false,
): Promise<DestructiveRecoveryRecord[]> {
  if (worktreeId !== undefined)
    await readDestructiveRecovery(workspaceId, worktreeId);
  return filterBlockingDestructiveRecoveries(
    await readWorkspaceDestructiveRecoveries(workspaceId),
    worktreeId,
    includeCleanup,
  );
}

export async function filterBlockingDestructiveRecoveries(
  records: readonly DestructiveRecoveryRecord[],
  worktreeId?: string,
  includeCleanup = false,
): Promise<DestructiveRecoveryRecord[]> {
  const blocking: DestructiveRecoveryRecord[] = [];
  const active = current();
  for (const record of records)
    if (
      (worktreeId === undefined ||
        record.worktreeId === undefined ||
        isSavedWorktreeReference(
          record.workspaceId,
          worktreeId,
          record.worktreeId,
        )) &&
      (record.state !== 'completed' ||
        (includeCleanup && record.cleanupRequired)) &&
      (!active ||
        (record.operationId !== active.record.operationId &&
          record.operationId !== active.supersedes)) &&
      !(await isSupersedableDeletion(record))
    )
      blocking.push(record);
  return blocking;
}

export function readWorkspaceDestructiveRecoveries(
  workspaceId: string,
): Promise<DestructiveRecoveryRecord[]> {
  return withSharedJournalAccess(async () => {
    let names: string[];
    try {
      names = await readdir(journalDirectory());
    } catch (error) {
      if (missing(error)) return [];
      throw journalDirectoryUnreadable(journalReadFailure(error, 'read'));
    }
    const records: DestructiveRecoveryRecord[] = [];
    for (const name of names) {
      if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name)) continue;
      const record = await parseJournalEntry(name);
      if (record.workspaceId === workspaceId) records.push(record);
    }
    await noteDaemonHeldRemovals(records);
    return records;
  });
}

export async function hasUnresolvedDestructiveRecovery(
  workspaceId: string,
  worktreeId?: string,
): Promise<boolean> {
  if (worktreeId !== undefined)
    try {
      await readDestructiveRecovery(workspaceId, worktreeId);
    } catch {
      return true;
    }
  return (await readDestructiveRecoveryProtection(workspaceId)).protects(
    worktreeId,
  );
}

export interface DestructiveRecoveryProtection {
  protects(worktreeId?: string): boolean;
}

export async function readDestructiveRecoveryProtection(
  workspaceId: string,
): Promise<DestructiveRecoveryProtection> {
  const generation = lifecycleGenerations.get(workspaceId);
  const lifecycleWasRunning = Array.from(running).some(
    (lifecycle) => lifecycle.record.workspaceId === workspaceId,
  );
  try {
    return await withSharedJournalAccess(async () => {
      const worktreeKeys = new Set<string>();
      let workspaceProtected = false;
      for (const record of await readWorkspaceDestructiveRecoveries(
        workspaceId,
      ))
        if (
          needsDestructiveRecovery(record) &&
          !(await isSupersedableDeletion(record))
        ) {
          if (record.worktreeId === undefined) workspaceProtected = true;
          else
            worktreeKeys.add(retentionScopeKey(workspaceId, record.worktreeId));
        }
      for (const key of await readSetAsideRetentionHoldKeys(workspaceId))
        worktreeKeys.add(key);
      return {
        protects: (worktreeId?: string): boolean =>
          lifecycleWasRunning ||
          lifecycleGenerations.get(workspaceId) !== generation ||
          workspaceProtected ||
          (worktreeId === undefined
            ? worktreeKeys.size > 0
            : worktreeSavedReferences(workspaceId, worktreeId).some((saved) =>
                worktreeKeys.has(retentionScopeKey(workspaceId, saved)),
              )),
      };
    });
  } catch {
    return { protects: (): boolean => true };
  }
}

export function needsDestructiveRecovery(
  record: DestructiveRecoveryRecord,
): boolean {
  return record.state !== 'completed' || record.cleanupRequired === true;
}

const SET_ASIDE_LIFECYCLE_JOURNAL_PREFIX = 'set-aside-';
const SET_ASIDE_LIFECYCLE_JOURNAL_SCOPE =
  /^set-aside-([a-f0-9]{64})-([a-f0-9]{64})-/;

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

async function readSetAsideRetentionHoldKeys(
  workspaceId: string,
): Promise<Set<string>> {
  const worktreeKeys = new Set<string>();
  const directory = getW5QuarantinedLifecycleDir();
  const stat = await lstat(directory).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!stat) return worktreeKeys;
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('The lifecycle quarantine directory cannot be verified.');
  const workspaceKey = retentionScopeKey(workspaceId);
  for (const name of await readdir(directory)) {
    if (!name.startsWith(SET_ASIDE_LIFECYCLE_JOURNAL_PREFIX)) continue;
    const scope = SET_ASIDE_LIFECYCLE_JOURNAL_SCOPE.exec(name);
    if (scope) {
      if (scope[1] === workspaceKey && scope[2]) worktreeKeys.add(scope[2]);
      continue;
    }
    const path = join(directory, name);
    const entry = await lstat(path);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1)
      throw new Error('The set-aside retention hold cannot be verified.');
    const record = await readDestructiveJournal(path);
    if (record.operation !== 'worktree-archive' || !record.worktreeId)
      throw new Error('The set-aside retention hold is not an archive record.');
    if (record.workspaceId === workspaceId)
      worktreeKeys.add(retentionScopeKey(workspaceId, record.worktreeId));
  }
  return worktreeKeys;
}

export const SET_ASIDE_RECORD_FILE = 'set-aside.json';
const SHA256 = /^[a-f0-9]{64}$/;
export const setAsideRecordSchema = z.strictObject({
  version: z.literal(1),
  operationId: z.string().uuid(),
  workspaceId: z.string().min(1),
  worktreeId: z.string().min(1),
  revision: z.string().regex(SHA256),
  copies: z
    .array(
      z.strictObject({
        name: z.string().regex(LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN),
        sha256: z.string().regex(SHA256),
        size: z.number().int().nonnegative(),
      }),
    )
    .min(1),
});
export type SetAsideRecord = z.infer<typeof setAsideRecordSchema>;

export interface SetAsideRecordFolder {
  folderName: string;
  record: SetAsideRecord;
  unfinished: boolean;
}

export function setAsideRecordFolderName(
  record: Pick<SetAsideRecord, 'workspaceId' | 'worktreeId' | 'operationId'>,
): string {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  return `${setAsideLifecycleJournalPrefix(record.workspaceId, record.worktreeId)}${stamp}-${randomUUID().slice(0, 8)}-${record.operationId}`;
}

export async function inspectSetAsideRecordFolders(
  workspaceId: string,
  worktreeId?: string,
): Promise<{ folders: SetAsideRecordFolder[]; unreadable: string[] }> {
  const folders: SetAsideRecordFolder[] = [];
  const unreadable: string[] = [];
  const directory = getW5QuarantinedLifecycleDir();
  const stat = await lstat(directory).catch((error: unknown) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!stat) return { folders, unreadable };
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('The lifecycle quarantine directory cannot be verified.');
  const workspaceKey = retentionScopeKey(workspaceId);
  const worktreeKeys =
    worktreeId === undefined
      ? undefined
      : new Set(
          worktreeSavedReferences(workspaceId, worktreeId).map((saved) =>
            retentionScopeKey(workspaceId, saved),
          ),
        );
  for (const name of await readdir(directory)) {
    const scope = SET_ASIDE_LIFECYCLE_JOURNAL_SCOPE.exec(name);
    const worktreeKey = scope?.[2];
    if (
      !scope ||
      scope[1] !== workspaceKey ||
      (worktreeKeys !== undefined &&
        (worktreeKey === undefined || !worktreeKeys.has(worktreeKey)))
    )
      continue;
    try {
      const entry = await lstat(join(directory, name));
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const record = setAsideRecordSchema.parse(
        JSON.parse(
          await readFile(join(directory, name, SET_ASIDE_RECORD_FILE), 'utf8'),
        ),
      );
      if (
        record.workspaceId !== workspaceId ||
        retentionScopeKey(workspaceId, record.worktreeId) !== scope[2] ||
        !name.endsWith(`-${record.operationId}`)
      )
        throw new Error('The set-aside record does not match its folder.');
      folders.push({
        folderName: name,
        record,
        unfinished: await hasLiveRecordedCopy(record),
      });
    } catch {
      unreadable.push(name);
    }
  }
  return { folders, unreadable };
}

async function hasLiveRecordedCopy(record: SetAsideRecord): Promise<boolean> {
  for (const copy of record.copies) {
    const path = join(journalDirectory(), copy.name);
    const stat = await lstat(path).catch((error: unknown) => {
      if (missing(error)) return null;
      throw error;
    });
    if (
      stat?.isFile() &&
      stat.size === copy.size &&
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex') === copy.sha256
    )
      return true;
  }
  return false;
}

export async function readUnfinishedSetAsideRecords(
  workspaceId: string,
  worktreeId?: string,
): Promise<SetAsideRecordFolder[]> {
  try {
    return await withSharedJournalAccess(async () => {
      const { folders, unreadable } = await inspectSetAsideRecordFolders(
        workspaceId,
        worktreeId,
      );
      if (unreadable.length)
        logMainProcessWarn('Unreadable set-aside records are not fenced', {
          workspaceId,
          unreadable,
        });
      return folders.filter((folder) => folder.unfinished);
    });
  } catch (error) {
    logMainProcessWarn('Set-aside records could not be read; not fencing', {
      workspaceId,
      error,
    });
    return [];
  }
}

export async function assertNoLegacyArchiveRecovery(
  workspaceId: string,
  worktreeId: string,
  options?: { admitMissingCheckoutCapture?: boolean; readOnly?: boolean },
): Promise<void> {
  if (await readDestructiveRecovery(workspaceId, worktreeId)) return;
  const { readArchivedGitStagedDescriptor } =
    await import('./archived-container-git');
  const { readArchivedContainerRecoveryEvidence } =
    await import('./archived-container-recovery');
  let containerId = worktreeId;
  let legacyJournal = false;
  try {
    containerId = await archivedContainerIdOfWorktree(workspaceId, worktreeId);
    legacyJournal = await readArchivedContainerRecoveryEvidence(
      workspaceId,
      containerId,
    );
  } catch {
    await refuseInterruptedArchiveJournal(
      workspaceId,
      worktreeId,
      'legacy-journal-unreadable',
    );
  }
  const staged = await readArchivedGitStagedDescriptor(
    workspaceId,
    containerId,
    options?.readOnly ? { readOnly: true } : undefined,
  );
  if (!staged && !legacyJournal) return;
  if (
    !legacyJournal &&
    staged &&
    options?.admitMissingCheckoutCapture === true &&
    staged.status === 'capturing' &&
    !staged.teardown &&
    (await directoryIdentity(
      await resolveWorkspaceWorktreeDir(workspaceId, worktreeId),
    )) === null
  )
    return;
  await refuseInterruptedArchiveJournal(
    workspaceId,
    worktreeId,
    legacyJournal ? 'legacy-journal' : 'staged-git-capture',
  );
}

export async function refuseInterruptedArchiveJournal(
  workspaceId: string,
  worktreeId: string,
  check: string,
): Promise<void> {
  const record = await readDestructiveRecovery(workspaceId, worktreeId).catch(
    () => null,
  );
  const error = new W5CommitRefusedError(
    'recovery-required',
    'An interrupted archive needs manual recovery. Preserve its remaining checkout, retained payload and journals.',
    {
      workspaceId,
      worktreeId,
      phase: 'archive-journal',
      check,
      ...(record
        ? { operation: record.operation, operationId: record.operationId }
        : {}),
    },
  );
  if (record) rememberDestructiveFailure(error, record);
  throw error;
}

type ChildArchiveStepRule = {
  resume: 'redo' | 'redo-or-tolerate' | 'redo-while-pending' | 'never';
  subsumedAfterRowRemoval?: true;
};

const CHILD_ARCHIVE_STEP_RULES = {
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
} satisfies Record<W5DestructiveStepPhase, ChildArchiveStepRule>;

export type DestructivePhase =
  | keyof typeof CHILD_ARCHIVE_STEP_RULES
  | `sidecar:${string}`
  | `discard:${string}`;

const childArchiveStepRules: ReadonlyMap<string, ChildArchiveStepRule> =
  new Map(Object.entries(CHILD_ARCHIVE_STEP_RULES));

function isResumableChildArchiveStep(
  step: DestructiveRecoveryRecord['steps'][number],
): boolean {
  if (step.phase.startsWith('sidecar:')) return true;
  const resume = childArchiveStepRules.get(step.phase)?.resume;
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
): boolean {
  return (
    record.operation === 'worktree-archive' &&
    record.parentOperation === parentOperation &&
    (record.state === 'recovery-required' || isCrashed(record)) &&
    record.worktreeId !== undefined &&
    record.createdAt !== undefined &&
    record.steps.length > 0
  );
}

export function isResumableChildArchiveFailure(
  record: DestructiveRecoveryRecord,
  parentOperation: DestructiveRecoveryRecord['operation'],
): boolean {
  return (
    isFailedChildArchive(record, parentOperation) &&
    record.steps.every(isResumableChildArchiveStep)
  );
}

function isSupersededChildArchiveFailure(
  record: DestructiveRecoveryRecord,
  parentOperation: DestructiveRecoveryRecord['operation'],
  rowLeft: boolean,
): boolean {
  if (!isFailedChildArchive(record, parentOperation)) return false;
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
    (removed.state === 'done' || (rowLeft && removed.state === 'pending')) &&
    record.steps.every((step, index) =>
      index < removal
        ? step.state !== 'pending'
        : index === removal ||
          childArchiveStepRules.get(step.phase)?.subsumedAfterRowRemoval ===
            true,
    )
  );
}

export function canResumeFailedChildArchive(
  record: DestructiveRecoveryRecord,
): boolean {
  const scope = current();
  return (
    scope?.childrenStepFree === true &&
    record.workspaceId === scope.record.workspaceId &&
    isResumableChildArchiveFailure(record, scope.record.operation)
  );
}

const PRE_GIT_CAPTURE_ARCHIVE_PHASES: ReadonlySet<string> = new Set([
  'teardown-script',
  'live-state-teardown',
  'retained-payload-capture',
]);

export function isUnverifiableReleaseCandidate(
  record: DestructiveRecoveryRecord,
): boolean {
  return (
    record.operation === 'worktree-archive' &&
    (record.state === 'recovery-required' || isCrashed(record)) &&
    record.cleanupRepair === undefined &&
    hasUnverifiableProjectIdentity(record) &&
    record.steps.every((step) => PRE_GIT_CAPTURE_ARCHIVE_PHASES.has(step.phase))
  );
}

export function hasUnverifiableProjectIdentity(
  record: DestructiveRecoveryRecord,
): boolean {
  return (
    record.directoryIdentity !== null &&
    isUnverifiableLifecycleIdentity(record.directoryIdentity)
  );
}

function isInterruptedPreGitCaptureArchive(
  record: DestructiveRecoveryRecord,
): boolean {
  return (
    record.operation === 'worktree-archive' &&
    record.parentOperation === undefined &&
    isOwnerless(record) &&
    (record.state === 'recovery-required' || isCrashed(record)) &&
    record.steps.length > 0 &&
    record.steps.every(
      (step) =>
        PRE_GIT_CAPTURE_ARCHIVE_PHASES.has(step.phase) &&
        step.state !== 'failed',
    )
  );
}

export function isInterruptedArchiveGitCapture(
  record: DestructiveRecoveryRecord,
): boolean {
  const capture = record.steps[record.steps.length - 1];
  return (
    record.operation === 'worktree-archive' &&
    record.parentOperation === undefined &&
    isOwnerless(record) &&
    (record.state === 'recovery-required' || isCrashed(record)) &&
    capture?.phase === 'git-capture' &&
    capture.state === 'pending' &&
    record.steps
      .slice(0, -1)
      .every(
        (step) =>
          PRE_GIT_CAPTURE_ARCHIVE_PHASES.has(step.phase) &&
          step.state === 'done',
      )
  );
}

const GIT_REMOVAL_ARCHIVE_RETRY_PHASES = [
  'live-state-teardown',
  'retained-payload-capture',
  'git-capture',
  'provider-capture',
  'checkout-quarantine',
  'git-worktree-removal',
] as const;

function isInterruptedArchiveGitRemoval(
  record: DestructiveRecoveryRecord,
): boolean {
  if (
    !isOwnerless(record) ||
    (record.state !== 'recovery-required' && !isCrashed(record))
  )
    return false;
  const steps =
    record.steps[0]?.phase === 'teardown-script'
      ? record.steps.slice(1)
      : record.steps;
  return (
    (steps === record.steps || record.steps[0].state === 'done') &&
    steps.length === GIT_REMOVAL_ARCHIVE_RETRY_PHASES.length &&
    steps.every(
      (step, index) =>
        step.phase === GIT_REMOVAL_ARCHIVE_RETRY_PHASES[index] &&
        step.state === (index === steps.length - 1 ? 'pending' : 'done'),
    )
  );
}

const DELETE_CHECKOUT_REMOVAL_PHASES: ReadonlySet<string> = new Set([
  'checkout-removal',
  'git-worktree-unregister',
]);

export function canResumeInterruptedArchive(
  record: DestructiveRecoveryRecord,
): boolean {
  if (
    current() !== undefined ||
    record.parentOperation !== undefined ||
    record.worktreeId === undefined ||
    record.createdAt === undefined ||
    record.steps.length === 0
  )
    return false;
  if (record.operation === 'worktree-delete')
    return (
      (record.state === 'recovery-required' || isCrashed(record)) &&
      record.steps.every((step) =>
        DELETE_CHECKOUT_REMOVAL_PHASES.has(step.phase)
          ? step.state !== 'done'
          : step.state === 'done' &&
            (step.phase === 'teardown-script' ||
              step.phase === 'live-state-teardown'),
      )
    );
  return (
    record.operation === 'worktree-archive' &&
    (isInterruptedArchiveGitRemoval(record) ||
      isInterruptedPreGitCaptureArchive(record) ||
      isInterruptedArchiveGitCapture(record))
  );
}

export async function assertFailedChildArchivesResumed(
  workspaceId: string,
  parentOperation: DestructiveRecoveryRecord['operation'],
): Promise<void> {
  const left = (await readWorkspaceDestructiveRecoveries(workspaceId)).find(
    (record) =>
      isResumableChildArchiveFailure(record, parentOperation) &&
      !isSupersededChildArchiveFailure(record, parentOperation, true),
  );
  if (left) throw recoveryRequired(left);
}

export async function completeSupersededChildArchives(
  workspaceId: string,
  parentOperation: DestructiveRecoveryRecord['operation'],
): Promise<void> {
  for (const record of await readWorkspaceDestructiveRecoveries(workspaceId)) {
    if (!isSupersededChildArchiveFailure(record, parentOperation, true))
      continue;
    await save({
      ...record,
      state: 'completed',
      outcome: { success: true, warnings: [] },
    });
    logMainProcessWarn(
      'W5 destructive lifecycle completes a superseded archive',
      {
        operationId: record.operationId,
        workspaceId: record.workspaceId,
        worktreeId: record.worktreeId,
        steps: record.steps,
      },
    );
  }
}

async function assertChildArchiveResumable(
  previous: DestructiveRecoveryRecord,
  input: { operation: string; worktreeId?: string; createdAt?: string },
  identity: string | null,
): Promise<void> {
  if (
    (input.operation !== 'worktree-archive' &&
      !(
        input.operation === 'worktree-delete' &&
        (previous.operation === 'worktree-delete' ||
          isInterruptedPreGitCaptureArchive(previous))
      )) ||
    input.worktreeId === undefined ||
    previous.worktreeId === undefined ||
    !isSavedWorktreeReference(
      previous.workspaceId,
      input.worktreeId,
      previous.worktreeId,
    ) ||
    input.createdAt !== previous.createdAt ||
    !isRecordedProjectDirectory(identity, previous.directoryIdentity)
  )
    throw recoveryRequired(previous, 'child-archive-resumable');
  if (!(await areOwnedPathsUnreplaced(previous)))
    throw recoveryRequired(previous, 'child-archive-resumable');
}

export async function isRecoveryProjectUnreplaced(
  record: DestructiveRecoveryRecord,
): Promise<boolean> {
  return isRecordedProjectDirectory(
    await projectDirectoryIdentity(record.workspaceId),
    record.directoryIdentity,
  );
}

export async function canAdmitInterruptedArchive(
  record: DestructiveRecoveryRecord,
  input: {
    operation: 'worktree-archive' | 'worktree-delete';
    worktreeId: string;
    createdAt: string;
  },
): Promise<boolean> {
  if (!canResumeInterruptedArchive(record)) return false;
  try {
    await assertChildArchiveResumable(
      record,
      input,
      await projectDirectoryIdentity(record.workspaceId),
    );
    return true;
  } catch {
    return false;
  }
}

async function assertArchiveCleanupRecovery(
  record: DestructiveRecoveryRecord,
  createdAt: string | undefined,
  archiveManifestVersion: 2 | 3,
): Promise<void> {
  const captured = capturedKeysForJournal(record);
  if (!captured)
    throw recoveryRequired(record, 'assert-archive-cleanup-recovery');
  return runWithCapturedWorktreeKeys(captured, async () => {
    const completed = (phase: string): boolean =>
      record.steps.some(
        (step) => step.phase === phase && step.state === 'done',
      );
    const requiredPhases =
      archiveManifestVersion === 3
        ? [
            'retained-git-cleanup',
            'pipeline-cleanup',
            'retained-manifest-commit',
          ]
        : [
            'git-worktree-removal',
            'quarantine-directory-removal',
            'pipeline-cleanup',
            'retained-manifest-commit',
            'git-capture-completion',
          ];
    if (
      record.operation !== 'worktree-archive' ||
      !record.worktreeId ||
      !createdAt ||
      record.createdAt !== createdAt ||
      !record.directoryIdentity ||
      !requiredPhases.every(completed) ||
      record.steps.some(
        (step) =>
          step.state !== 'done' &&
          !isArchiveCleanupPhase(step.phase) &&
          !(
            archiveManifestVersion === 3 &&
            step.phase === 'git-capture' &&
            step.state === 'failed'
          ),
      ) ||
      !isRecordedProjectDirectory(
        await projectDirectoryIdentity(record.workspaceId),
        record.directoryIdentity,
      ) ||
      (await directoryIdentity(
        await resolveWorkspaceWorktreeDir(
          record.workspaceId,
          record.worktreeId,
        ),
      )) !== null
    )
      throw recoveryRequired(record, 'assert-archive-cleanup-recovery');
    const metadata = getWorktreeDataDir(record.workspaceId, record.worktreeId);
    const actual = await directoryIdentity(metadata);
    const owned = record.ownedPaths.find((entry) => entry.path === metadata);
    if (
      actual !== null &&
      !matchesRecordedDirectoryIdentity(
        owned?.identity,
        actual,
        hostOperatingSystem(),
      ) &&
      !(await isRecreatedEmptyMetadata(record, metadata))
    )
      throw recoveryRequired(record, 'assert-archive-cleanup-recovery');
  });
}

function capturedKeysForJournal(
  record: DestructiveRecoveryRecord,
): CapturedWorktreeKeys | undefined {
  const worktreeId = record.worktreeId;
  if (!worktreeId) return undefined;
  return {
    workspaceId: record.workspaceId,
    worktreeId,
    ...(record.capturedKeys ?? {
      storageKey: worktreeId,
      checkoutName: worktreeId,
    }),
  };
}

async function isRecreatedEmptyMetadata(
  record: DestructiveRecoveryRecord,
  metadata: string,
): Promise<boolean> {
  return (
    record.steps.some((step) => step.phase === 'sidecar:worktree metadata') &&
    (await holdsNoFiles(metadata))
  );
}

export function lifecycleTreeRemoval<
  Remove extends (path: string, options: RmOptions) => Promise<void>,
>(
  path: string,
  removeTree: Remove,
): Remove | ((path: string) => Promise<void>) {
  return current()?.adoptedMetadata?.path === path
    ? removeEmptyDirectories
    : removeTree;
}

export async function removeDestructiveWorkspaceDirectory(
  workspaceId: string,
): Promise<void> {
  const directory = getWorkspaceDir(workspaceId);
  const lifecycle = current();
  if (!lifecycle) return rmdir(directory);
  if (
    lifecycle.record.operation !== 'workspace-delete' ||
    lifecycle.record.workspaceId !== workspaceId ||
    lifecycle.record.worktreeId !== undefined
  )
    throw recoveryRequired(lifecycle.record);
  await lifecycle.queue(async () => {
    await lifecycle.checkIdentity();
    const identity = await directoryIdentity(directory);
    if (identity === null) {
      try {
        return await rmdir(directory);
      } catch (error) {
        await lifecycle.checkIdentity();
        throw error;
      }
    }
    const token = await readIncarnationToken(directory);
    let markerRemoved = false;
    try {
      if (
        token !== null &&
        (await readdir(directory)).every(
          (child) => child.toLowerCase() === INCARNATION_MARKER,
        )
      ) {
        await lifecycle.checkIdentity();
        await rm(join(directory, INCARNATION_MARKER));
        markerRemoved = true;
        if ((await directoryIdentity(directory)) !== identity)
          throw recoveryRequired(lifecycle.record);
      }
      await rmdir(directory);
    } catch (error) {
      try {
        const actual = await directoryIdentity(directory);
        if (actual === identity) {
          if (markerRemoved) {
            if (
              token === null ||
              (await createIncarnationToken(directory, token)) !== token
            )
              throw recoveryRequired(lifecycle.record);
            await syncDirectory(directory);
          }
          await lifecycle.checkIdentity();
        } else if (actual !== null || !missing(error)) {
          throw recoveryRequired(lifecycle.record);
        }
      } catch {
        throw recoveryRequired(lifecycle.record);
      }
      throw error;
    }
  });
}

async function removeEmptyDirectories(directory: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for (const entry of entries)
    if (entry.isDirectory())
      await removeEmptyDirectories(join(directory, entry.name));
  await rmdir(directory);
}

async function holdsNoFiles(directory: string): Promise<boolean> {
  for (const entry of await readdir(directory, { withFileTypes: true }))
    if (
      !entry.isDirectory() ||
      !(await holdsNoFiles(join(directory, entry.name)))
    )
      return false;
  return true;
}

export async function withDestructiveLifecycle<T>(
  input: {
    operation: DestructiveRecoveryRecord['operation'];
    trigger?: ArchiveTrigger;
    workspaceId: string;
    worktreeId?: string;
    capturedKeys?: Pick<CapturedWorktreeKeys, 'storageKey' | 'checkoutName'>;
    createdAt?: string;
    allowMissingRow?: boolean;
    resumeArchiveCleanup?: boolean;
    exactJournal?: ExactArchiveJournal;
    archiveManifestVersion?: 2 | 3;
    readCreatedAt?: () => Promise<string | null>;
    beforeEffects?: () => void;
    projectOutcome?: (result: T) => unknown;
    replay?: (outcome: unknown) => T;
    isListedCoworkProject?: () => Promise<boolean>;
  },
  work: () => Promise<T>,
): Promise<T> {
  await assertNoLifecycleArchiveResolution(input.workspaceId, input.worktreeId);
  const admissionCapture =
    input.worktreeId !== undefined && input.capturedKeys
      ? {
          workspaceId: input.workspaceId,
          worktreeId: input.worktreeId,
          ...input.capturedKeys,
        }
      : undefined;
  const previous =
    input.exactJournal?.record ??
    (await runWithCapturedWorktreeKeys(admissionCapture, () =>
      readDestructiveRecovery(input.workspaceId, input.worktreeId),
    ));
  const previousCaptured = previous
    ? capturedKeysForJournal(previous)
    : undefined;
  const captured = input.worktreeId
    ? previous &&
      (previous.state !== 'completed' || input.exactJournal !== undefined) &&
      previousCaptured
      ? { ...previousCaptured, worktreeId: input.worktreeId }
      : {
          workspaceId: input.workspaceId,
          worktreeId: input.worktreeId,
          ...(input.capturedKeys ?? {
            storageKey: input.worktreeId,
            checkoutName: input.worktreeId,
          }),
        }
    : undefined;
  const resumingArchiveCleanup =
    previous !== null &&
    (previous.state !== 'completed' || input.exactJournal !== undefined) &&
    input.resumeArchiveCleanup === true;
  const resumedFailure =
    previous !== null &&
    !resumingArchiveCleanup &&
    (canResumeFailedChildArchive(previous) ||
      canResumeInterruptedArchive(previous))
      ? previous
      : undefined;
  const supersededDeletion =
    previous !== null &&
    input.operation === 'workspace-delete' &&
    (await isSupersedableDeletion(previous))
      ? previous
      : undefined;
  const restartedDeletion =
    previous !== null &&
    !supersededDeletion &&
    input.operation === 'workspace-delete' &&
    input.isListedCoworkProject !== undefined &&
    (await canCoworkDeletionStartOver(previous, input.isListedCoworkProject))
      ? previous
      : undefined;
  if (
    previous &&
    (previous.state !== 'completed' || resumingArchiveCleanup) &&
    !resumedFailure &&
    !supersededDeletion &&
    !restartedDeletion
  ) {
    if (!resumingArchiveCleanup)
      throw recoveryRequired(previous, 'destructive-lifecycle-admission');
    if (!captured && !capturedKeysForJournal(previous))
      throw recoveryRequired(previous, 'destructive-lifecycle-admission');
    await assertArchiveCleanupRecovery(
      previous,
      input.createdAt,
      input.archiveManifestVersion ?? 2,
    );
  }
  if (
    previous?.state === 'completed' &&
    input.replay &&
    (input.createdAt === undefined || previous.createdAt === input.createdAt)
  )
    return input.replay(previous.outcome);
  if (
    input.worktreeId &&
    !input.allowMissingRow &&
    (input.createdAt === undefined ||
      (input.readCreatedAt && (await input.readCreatedAt()) === null))
  )
    throw new W5CommitRefusedError(
      'recovery-required',
      'This checkout has no recorded identity. Preserve it for manual repair.',
      {
        workspaceId: input.workspaceId,
        worktreeId: input.worktreeId,
        phase: 'unrecorded-checkout',
        check: 'destructive-lifecycle-admission',
      },
    );
  const identity =
    resumingArchiveCleanup && previous
      ? previous.directoryIdentity
      : await projectDirectoryIdentity(input.workspaceId, true);
  if (resumedFailure) {
    await runWithCapturedWorktreeKeys(captured, () =>
      assertChildArchiveResumable(resumedFailure, input, identity),
    );
    logMainProcessWarn('W5 destructive lifecycle resumes a failed archive', {
      operationId: resumedFailure.operationId,
      workspaceId: resumedFailure.workspaceId,
      worktreeId: resumedFailure.worktreeId,
      steps: resumedFailure.steps,
    });
  }
  if (supersededDeletion)
    logMainProcessWarn(
      'W5 destructive lifecycle supersedes an interrupted deletion',
      {
        operationId: supersededDeletion.operationId,
        workspaceId: supersededDeletion.workspaceId,
        steps: supersededDeletion.steps,
      },
    );
  if (restartedDeletion)
    logMainProcessWarn(
      'W5 destructive lifecycle starts a stopped Cowork deletion over',
      {
        operationId: restartedDeletion.operationId,
        workspaceId: restartedDeletion.workspaceId,
        steps: restartedDeletion.steps,
      },
    );
  const parent = current();
  const lifecycle: Lifecycle = {
    exactJournal: input.exactJournal,
    record:
      resumingArchiveCleanup && previous
        ? previous
        : {
            version: 1,
            operationId: randomUUID(),
            operation: input.operation,
            ...(resumedFailure
              ? {
                  supersedesArchives: [
                    ...(resumedFailure.supersedesArchives ?? []),
                    ...(resumedFailure.operation === 'worktree-archive'
                      ? [resumedFailure.operationId]
                      : []),
                  ],
                }
              : {}),
            trigger: input.trigger,
            ...(parent?.childrenStepFree
              ? { parentOperation: parent.record.operation }
              : {}),
            workspaceId: input.workspaceId,
            worktreeId: previous?.worktreeId ?? input.worktreeId,
            ...(captured
              ? {
                  capturedKeys: {
                    storageKey: captured.storageKey,
                    checkoutName: captured.checkoutName,
                  },
                }
              : {}),
            createdAt: input.createdAt,
            directoryIdentity: identity,
            state: 'active',
            steps: [],
            ownedPaths: [],
          },
    queue: createSerialQueue(),
    failed: false,
    canonicalRemoved: false,
    resumingArchiveCleanup,
    beforeEffects: input.beforeEffects,
    active: true,
    previous:
      resumingArchiveCleanup ||
      resumedFailure ||
      supersededDeletion ||
      restartedDeletion
        ? undefined
        : (previous ?? undefined),
    ...(resumingArchiveCleanup
      ? {}
      : { journalBefore: { record: supersededDeletion ? null : previous } }),
    ...(resumingArchiveCleanup && previous && !input.exactJournal
      ? { takesOver: previous }
      : resumedFailure
        ? { takesOver: resumedFailure }
        : {}),
    ...(restartedDeletion ? { supersedes: restartedDeletion.operationId } : {}),
    childrenStepFree: false,
    withdrawalAttempted: false,
    parent,
    checkIdentity: async () => {
      const actual = await projectDirectoryIdentity(input.workspaceId);
      if (
        !(resumingArchiveCleanup
          ? isRecordedProjectDirectory(actual, identity)
          : actual === identity) &&
        !(actual === null && lifecycle.canonicalRemoved)
      )
        throw recoveryRequired(lifecycle.record, 'check-identity');
      if (input.readCreatedAt) {
        const actualCreatedAt = await input.readCreatedAt();
        if (
          actualCreatedAt !== (input.createdAt ?? null) &&
          !(input.allowMissingRow && actualCreatedAt === null) &&
          !(actualCreatedAt === null && lifecycle.canonicalRemoved)
        )
          throw recoveryRequired(lifecycle.record, 'check-identity');
      }
      if (resumingArchiveCleanup && input.worktreeId) {
        const worktreeId = input.worktreeId;
        const resolveWorktreePath = (): Promise<string> =>
          resolveWorkspaceWorktreeDir(input.workspaceId, worktreeId);
        const worktreePath = await (captured
          ? runWithCapturedWorktreeKeys(captured, resolveWorktreePath)
          : resolveWorktreePath());
        if ((await directoryIdentity(worktreePath)) !== null)
          throw recoveryRequired(lifecycle.record, 'check-identity');
      }
      for (const owned of lifecycle.record.ownedPaths) {
        const actual = await directoryIdentity(owned.path);
        const expected = resumingArchiveCleanup
          ? owned.identity
          : recordedStatIdentity(owned.identity);
        if (
          actual === null ||
          (resumingArchiveCleanup
            ? matchesRecordedDirectoryIdentity(
                expected,
                actual,
                hostOperatingSystem(),
              )
            : actual === expected)
        )
          continue;
        const adopted = lifecycle.adoptedMetadata;
        if (
          adopted?.path === owned.path &&
          adopted.identity === actual &&
          (await holdsNoFiles(owned.path).catch(missing))
        )
          continue;
        throw recoveryRequired(lifecycle.record, 'check-identity');
      }
    },
  };
  if (resumingArchiveCleanup && previous) {
    lifecycle.record.state = 'active';
    if (!input.exactJournal) lifecycle.record.cleanupRequired = false;
    const worktreeId = input.worktreeId;
    if (worktreeId) {
      const metadata = captured
        ? runWithCapturedWorktreeKeys(captured, () =>
            getWorktreeDataDir(input.workspaceId, worktreeId),
          )
        : getWorktreeDataDir(input.workspaceId, worktreeId);
      if (!lifecycle.record.ownedPaths.some((entry) => entry.path === metadata))
        lifecycle.record.ownedPaths.push({ path: metadata, identity: null });
      const actual = await directoryIdentity(metadata);
      if (
        actual !== null &&
        (await isRecreatedEmptyMetadata(lifecycle.record, metadata))
      )
        lifecycle.adoptedMetadata = { path: metadata, identity: actual };
    }
    const row = await input.readCreatedAt?.();
    lifecycle.canonicalRemoved =
      row === null &&
      previous.steps.some((step) => step.phase === 'canonical-row-removal');
    await lifecycle.checkIdentity();
  }
  const runLifecycle = (): Promise<T> =>
    context.run(lifecycle, async () => {
      running.add(lifecycle);
      advanceLifecycleGeneration(lifecycle);
      try {
        if (resumingArchiveCleanup)
          await assertNoDestructiveRecovery(
            input.workspaceId,
            input.worktreeId,
          );
        const result = await work();
        if (
          lifecycle.failed ||
          (resumingArchiveCleanup &&
            lifecycle.record.steps.some((step) => step.state === 'pending'))
        )
          throw recoveryRequired(lifecycle.record);
        if (lifecycle.record.steps.length) {
          recordDeferredEffects(lifecycle);
          lifecycle.record.state = 'completed';
          lifecycle.record.outcome = input.projectOutcome
            ? input.projectOutcome(result)
            : result;
          await save(lifecycle.record);
        }
        const parent = lifecycle.parent;
        if (parent && lifecycle.parentStep) {
          lifecycle.parentStep.state = 'done';
          await parent.queue(() => save(parent.record));
        }
        return result;
      } catch (error) {
        rememberDestructiveFailure(error, lifecycle.record);
        if (
          lifecycle.record.steps.length &&
          lifecycle.record.state !== 'completed' &&
          !isStepFreeDestructiveFailure(error)
        )
          await lifecycle
            .queue(() => withdrawStepFreeJournal(lifecycle, error))
            .catch(() => undefined);
        recordDeferredEffects(lifecycle);
        if (
          lifecycle.record.steps.length &&
          lifecycle.record.state !== 'completed'
        ) {
          lifecycle.record.state = 'recovery-required';
          await save(lifecycle.record).catch(() => undefined);
          report(lifecycle.record);
        }
        throw error;
      } finally {
        lifecycle.active = false;
        running.delete(lifecycle);
        advanceLifecycleGeneration(lifecycle);
      }
    });
  return runWithCapturedWorktreeKeys(captured, runLifecycle);
}

export function journalTerminalRecordRetirement(
  retirement: NonNullable<
    DestructiveRecoveryRecord['terminalRecordRetirement']
  >,
): void {
  const lifecycle = current();
  if (!lifecycle)
    throw new Error('Terminal retirement requires the deletion journal.');
  lifecycle.record.terminalRecordRetirement = retirement;
}

type CleanupDebtQualifier = (record: DestructiveRecoveryRecord) => boolean;

export type CleanupDebtRepair = {
  phase: string;
  loadQualifies: () => Promise<CleanupDebtQualifier>;
};

export async function replayJournaledTerminalRetirements(
  cleanupDebtRepair?: CleanupDebtRepair,
): Promise<void> {
  await withExclusiveLifecycleJournalAccess(async () => {
    let names: string[];
    try {
      names = await readdir(journalDirectory());
    } catch (error) {
      if (missing(error)) names = [];
      else {
        logMainProcessWarn(
          'Could not read journaled terminal retirements; keeping intents',
          { code: destructiveFailureCode(error) },
        );
        return;
      }
    }
    const { terminalPersistenceStore } =
      await import('../terminal/persistence');
    const unresolved: NonNullable<
      DestructiveRecoveryRecord['terminalRecordRetirement']
    >[] = [];
    let complete = true;
    let qualifies: Promise<CleanupDebtQualifier> | undefined;
    for (const name of names) {
      if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name)) continue;
      const path = join(journalDirectory(), name);
      try {
        const stored: unknown = JSON.parse(await readFile(path, 'utf8'));
        const record = journalSchema.parse(stored);
        if (cleanupDebtRepair)
          await repairCleanupDebt(
            { name, path, stored },
            record,
            cleanupDebtRepair,
            () => (qualifies ??= cleanupDebtRepair.loadQualifies()),
          );
        const retirement = record.terminalRecordRetirement;
        if (!retirement) continue;
        if (
          retirement.projectId !== record.workspaceId ||
          record.operation !== 'workspace-delete'
        ) {
          complete = false;
          continue;
        }
        if (isInFlight(record)) {
          unresolved.push(retirement);
          continue;
        }
        if (
          !record.steps.some(
            (step) =>
              step.phase === 'canonical-index-removal' && step.state === 'done',
          )
        )
          continue;
        if (
          !(await terminalPersistenceStore.replayTerminalRecordRetirement(
            retirement,
          ))
        ) {
          unresolved.push(retirement);
          continue;
        }
        delete record.terminalRecordRetirement;
        await writeDestructiveJournalEntry(path, JSON.stringify(record));
      } catch (error) {
        complete = false;
        logMainProcessWarn(
          'Could not transfer journaled terminal retirement; keeping intent',
          { name, code: destructiveFailureCode(error) },
        );
      }
    }
    if (complete && running.size === 0)
      await terminalPersistenceStore.reconcilePreparedTerminalRecordRetirements(
        unresolved,
      );
  });
}

async function repairCleanupDebt(
  journal: { name: string; path: string; stored: unknown },
  record: DestructiveRecoveryRecord,
  repair: CleanupDebtRepair,
  loadQualifies: () => Promise<CleanupDebtQualifier>,
): Promise<void> {
  if (
    record.state !== 'completed' ||
    record.cleanupRequired !== true ||
    record.steps.some((step) => step.state !== 'done') ||
    isInFlight(record)
  )
    return;
  try {
    if (!(await loadQualifies())(record)) return;
    const repaired = z
      .object({ steps: z.array(z.unknown()) })
      .passthrough()
      .parse(journal.stored);
    repaired.steps.push({ phase: repair.phase, state: 'done' });
    repaired.cleanupRequired = false;
    await writeDestructiveJournalEntry(journal.path, JSON.stringify(repaired));
    record.steps.push({ phase: repair.phase, state: 'done' });
    record.cleanupRequired = false;
    logMainProcessInfo('W5 completed journal cleanup debt repaired', {
      operationId: record.operationId,
      workspaceId: record.workspaceId,
      phase: repair.phase,
    });
  } catch (error) {
    logMainProcessWarn('Could not repair journal cleanup debt; keeping it', {
      name: journal.name,
      code: destructiveFailureCode(error),
    });
  }
}

export async function destructiveStep<T>(
  phase: DestructivePhase,
  work: () => Promise<T>,
  canonicalRemovalOrOptions:
    | boolean
    | {
        bestEffort?: boolean;
        error?: string;
        stepFreeAsFirstChildStep?: boolean;
        executionId?: string;
      } = false,
): Promise<T> {
  return runDestructiveStep(phase, work, canonicalRemovalOrOptions, false);
}

export function destructiveTurnDiffCleanupRepair(
  work: () => Promise<void>,
): Promise<void> {
  return runDestructiveStep('turn-diff-cleanup', work, false, false, 'phase');
}

async function runDestructiveStep<T>(
  phase: DestructivePhase,
  work: () => Promise<T>,
  canonicalRemovalOrOptions: Parameters<typeof destructiveStep>[2],
  resumable: boolean,
  completion: 'step' | 'phase' = 'step',
): Promise<T> {
  const canonicalRemoval =
    typeof canonicalRemovalOrOptions === 'boolean'
      ? canonicalRemovalOrOptions
      : false;
  const options =
    typeof canonicalRemovalOrOptions === 'object'
      ? canonicalRemovalOrOptions
      : {};
  const bestEffort = options.bestEffort === true;
  const fenceHeld = assertChatScopeFenceHeld();
  if (fenceHeld) await fenceHeld;
  const lifecycle = current();
  if (!lifecycle) return work();
  if (lifecycle.resumingArchiveCleanup && !isArchiveCleanupPhase(phase))
    throw recoveryRequired(lifecycle.record);
  const existing = lifecycle.resumingArchiveCleanup
    ? lifecycle.record.steps.find((step) => step.phase === phase)
    : undefined;
  const step: DestructiveRecoveryRecord['steps'][number] = existing ?? {
    phase,
    state: 'pending',
    ...(options.error ? { error: options.error } : {}),
    ...(options.executionId ? { executionId: options.executionId } : {}),
  };
  await lifecycle
    .queue(async () => {
      if (lifecycle.failed) throw recoveryRequired(lifecycle.record);
      await lifecycle.checkIdentity();
      if (!resumable) lifecycle.beforeEffects?.();
      const parent = lifecycle.parent;
      if (parent && !lifecycle.parentStep) {
        await parent.queue(async () => {
          await parent.checkIdentity();
          if (!parent.childrenStepFree) parent.beforeEffects?.();
          const step: DestructiveRecoveryRecord['steps'][number] = {
            phase: `child:${lifecycle.record.operationId}`,
            state: 'pending',
          };
          lifecycle.parentStep = step;
          parent.record.steps.push(step);
          await save(parent.record);
        });
      }
      if (lifecycle.previous) {
        const previous = lifecycle.previous;
        await withSharedJournalAccess(() =>
          writeDestructiveJournalEntry(
            join(journalDirectory(), `${previous.operationId}.json`),
            JSON.stringify(previous),
          ),
        );
        lifecycle.previous = undefined;
      }
      if (lifecycle.takesOver) {
        await retireStaleDiscardCopy(lifecycle.takesOver);
        lifecycle.takesOver = undefined;
      }
      step.state = 'pending';
      delete step.code;
      if (!existing) lifecycle.record.steps.push(step);
      if (resumable) step.resumable = true;
      await save(lifecycle.record);
    })
    .catch((error: unknown) => {
      lifecycle.failed = true;
      const code = destructiveFailureCode(error);
      if (code !== 'unknown') step.code = code;
      rememberDestructiveFailure(error, lifecycle.record);
      throw error;
    });
  let result: T;
  try {
    const stillHeld = assertChatScopeFenceHeld();
    if (stillHeld) await stillHeld;
    result = await work();
  } catch (error) {
    const code = destructiveFailureCode(error);
    if (code !== 'unknown') step.code = code;
    rememberDestructiveFailure(error, lifecycle.record);
    if (bestEffort) {
      step.state = 'failed';
      await lifecycle
        .queue(() => save(lifecycle.record))
        .catch(() => {
          lifecycle.failed = true;
        });
    } else {
      lifecycle.failed = true;
      if (
        options.stepFreeAsFirstChildStep === true &&
        (lifecycle.parent?.childrenStepFree === true ||
          (lifecycle.parent === undefined &&
            phase === 'teardown-script' &&
            (lifecycle.record.operation === 'worktree-archive' ||
              lifecycle.record.operation === 'worktree-delete'))) &&
        lifecycle.record.steps.length === 1 &&
        lifecycle.record.steps[0] === step
      )
        await lifecycle
          .queue(() => withdrawJournal(lifecycle))
          .catch(() => undefined);
    }
    throw error;
  }
  await lifecycle
    .queue(async () => {
      if (canonicalRemoval) lifecycle.canonicalRemoved = true;
      step.state = 'done';
      if (completion === 'phase') {
        for (const obligation of lifecycle.record.steps) {
          if (obligation.phase !== phase) continue;
          obligation.state = 'done';
          delete obligation.code;
          delete obligation.error;
        }
      }
      await save(lifecycle.record);
    })
    .catch((error: unknown) => {
      lifecycle.failed = true;
      const code = destructiveFailureCode(error);
      if (code !== 'unknown') step.code = code;
      rememberDestructiveFailure(error, lifecycle.record);
      throw error;
    });
  return result;
}

export function destructiveCall<Args extends unknown[], Result>(
  phase: DestructivePhase,
  work: (...args: Args) => Promise<Result>,
  ...args: Args
): Promise<Result> {
  return destructiveStep(phase, () => work(...args));
}

export function hasDestructiveLifecycle(): boolean {
  return current() !== undefined;
}

export function isRestoreRollback(): boolean {
  return current()?.record.trigger === 'restore';
}

export function isProjectDeletionArchive(): boolean {
  const record = current()?.record;
  return (
    record?.operation === 'worktree-archive' &&
    record.parentOperation === 'workspace-delete'
  );
}

export function assertDestructiveRowIdentity(createdAt: string): void {
  const lifecycle = current();
  if (lifecycle?.record.worktreeId && lifecycle.record.createdAt !== createdAt)
    throw recoveryRequired(lifecycle.record);
}

export function acknowledgeArchiveCaptureRefusal(): void {
  const lifecycle = current();
  if (!lifecycle) return;
  const step = [...lifecycle.record.steps]
    .reverse()
    .find((step) => step.phase === 'git-capture' && step.state === 'pending');
  if (!step) throw recoveryRequired(lifecycle.record);
  step.state = 'failed';
  lifecycle.failed = false;
}

export async function runStepFreeChildLifecycles<T>(
  work: () => Promise<T>,
): Promise<T> {
  const lifecycle = current();
  if (!lifecycle) return work();
  const enclosing = lifecycle.childrenStepFree;
  lifecycle.childrenStepFree = true;
  try {
    return await work();
  } catch (error) {
    lifecycle.childrenStepFree = enclosing;
    await lifecycle
      .queue(async () => {
        if (!lifecycle.failed) await withdrawStepFreeJournal(lifecycle, error);
      })
      .catch(() => undefined);
    throw error;
  } finally {
    lifecycle.childrenStepFree = enclosing;
  }
}

export async function resumableDestructiveStep<T>(
  phase: DestructivePhase,
  work: () => Promise<T>,
): Promise<T> {
  const lifecycle = current();
  if (
    !lifecycle ||
    lifecycle.failed ||
    lifecycle.resumingArchiveCleanup ||
    !hasOnlyStepFreeSteps(lifecycle)
  )
    return destructiveStep(phase, work);
  try {
    return await runDestructiveStep(phase, work, false, true);
  } catch (error) {
    await lifecycle
      .queue(() => withdrawStepFreeJournal(lifecycle, error))
      .catch(() => undefined);
    throw error;
  }
}

function recordDeferredEffects(lifecycle: Lifecycle): void {
  if (lifecycle.record.steps.some(isStepFreeStep)) lifecycle.beforeEffects?.();
}

function hasOnlyStepFreeSteps(lifecycle: Lifecycle): boolean {
  return lifecycle.record.steps.every(isStepFreeStep);
}

function isStepFreeStep(
  step: DestructiveRecoveryRecord['steps'][number],
): boolean {
  return step.phase.startsWith('child:') || step.resumable === true;
}

async function withdrawStepFreeJournal(
  lifecycle: Lifecycle,
  error: unknown,
): Promise<void> {
  if (!hasOnlyStepFreeSteps(lifecycle) || lifecycle.withdrawalAttempted) return;
  lifecycle.withdrawalAttempted = true;
  await lifecycle.checkIdentity();
  if (lifecycle.record.steps.length && !(await withdrawJournal(lifecycle)))
    return;
  lifecycle.failed = true;
  if (typeof error === 'object' && error !== null) stepFreeFailures.add(error);
}

export function isStepFreeDestructiveFailure(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && stepFreeFailures.has(error)
  );
}

async function withdrawJournal(lifecycle: Lifecycle): Promise<boolean> {
  const before = lifecycle.journalBefore;
  if (!before) return false;
  if (before.record) {
    await save(before.record);
  } else {
    await withSharedJournalAccess(() =>
      removeDestructiveJournalEntry(
        journalPath(lifecycle.record.workspaceId, lifecycle.record.worktreeId),
      ),
    );
  }
  lifecycle.record.steps = [];
  return true;
}

export async function protectDestructivePath(
  path: string,
  allowCreation = false,
): Promise<void> {
  const lifecycle = current();
  const identity = lifecycle
    ? await protectedPathIdentity(path, lifecycle.record.workspaceId)
    : null;
  if (lifecycle && !(identity === null && allowCreation))
    lifecycle.record.ownedPaths.push({
      path,
      identity,
    });
}

export async function prepareArchiveRecoveryCleanup(
  holds: readonly {
    operationId: string;
    revision: string;
    discardPending?: true;
    receiptDigest?: string;
  }[],
): Promise<DestructiveRecoveryRecord | null> {
  const lifecycle = current();
  if (!lifecycle) {
    if (holds.length)
      throw recoveryRequired(undefined, 'archive-recovery-handoff');
    return null;
  }
  if (lifecycle.record.operation !== 'workspace-delete')
    throw recoveryRequired(lifecycle.record);
  lifecycle.record.archiveRecoveryCleanup = holds.map(
    ({ operationId, revision, discardPending, receiptDigest }) => ({
      operationId,
      revision,
      ...(discardPending ? { discardPending, receiptDigest } : {}),
    }),
  );
  await lifecycle.queue(() => save(lifecycle.record));
  return lifecycle.record;
}

function archiveRecoveryCleanupParentBinding(
  record: DestructiveRecoveryRecord,
): DestructiveRecoveryRecord {
  const binding = {
    ...record,
    archiveRecoveryCleanup: record.archiveRecoveryCleanup?.map(
      ({ operationId, revision, discardPending, receiptDigest }) => ({
        operationId,
        revision,
        ...(discardPending ? { discardPending, receiptDigest } : {}),
      }),
    ),
    steps: record.steps.map((step) => {
      if (step.phase !== 'archive-recovery-holds') return step;
      const pending = { ...step, state: 'pending' as const };
      delete pending.error;
      delete pending.code;
      return pending;
    }),
  };
  delete binding.cleanupRequired;
  return binding;
}

export async function qualifyArchiveRecoveryCleanupParent(
  expected: DestructiveRecoveryRecord,
): Promise<DestructiveRecoveryRecord> {
  return withSharedJournalAccess(async () => {
    const inspection = await (
      await import('@canopy/desktop-shared/node/w5-destructive-journal')
    ).inspectDestructiveJournals(getCanopyDataDir());
    if (inspection.issues.length)
      throw recoveryRequired(expected, 'archive-recovery-parent-unreadable');
    const copies = inspection.records.filter(
      ({ record }) => record.operationId === expected.operationId,
    );
    const actual =
      copies.find(({ record }) =>
        record.archiveRecoveryCleanup?.some((member) => !member.done),
      )?.record ?? copies[0]?.record;
    if (
      !actual ||
      actual.operation !== 'workspace-delete' ||
      actual.workspaceId !== expected.workspaceId ||
      !isDeepStrictEqual(
        archiveRecoveryCleanupParentBinding(actual).archiveRecoveryCleanup,
        archiveRecoveryCleanupParentBinding(expected).archiveRecoveryCleanup,
      ) ||
      copies.some(
        ({ record }) =>
          !isDeepStrictEqual(
            archiveRecoveryCleanupParentBinding(record),
            archiveRecoveryCleanupParentBinding(actual),
          ),
      )
    )
      throw recoveryRequired(expected, 'archive-recovery-parent-changed');
    return {
      ...actual,
      archiveRecoveryCleanup: actual.archiveRecoveryCleanup?.map((member) => ({
        ...member,
        done: copies.every(({ record }) =>
          record.archiveRecoveryCleanup?.some(
            (copy) => copy.operationId === member.operationId && copy.done,
          ),
        ),
      })),
    };
  });
}

function settleArchiveRecoveryCleanupStep(
  record: DestructiveRecoveryRecord,
): void {
  if (!record.archiveRecoveryCleanup?.every((member) => member.done)) return;
  for (const step of record.steps) {
    if (step.phase !== 'archive-recovery-holds') continue;
    step.state = 'done';
    delete step.error;
    delete step.code;
  }
  record.cleanupRequired = record.steps.some((step) => step.state !== 'done');
}

export async function acknowledgeArchiveRecoveryCleanup(
  record: DestructiveRecoveryRecord,
  operationId: string,
): Promise<void> {
  const member = record.archiveRecoveryCleanup?.find(
    (entry) => entry.operationId === operationId,
  );
  if (!member) throw recoveryRequired(record, 'archive-recovery-handoff');
  const lifecycle = current();
  if (lifecycle?.record.operationId === record.operationId) {
    const ownedMember = lifecycle.record.archiveRecoveryCleanup?.find(
      (entry) =>
        entry.operationId === operationId && entry.revision === member.revision,
    );
    if (!ownedMember)
      throw recoveryRequired(record, 'archive-recovery-handoff-changed');
    ownedMember.done = true;
    member.done = true;
    settleArchiveRecoveryCleanupStep(lifecycle.record);
    await lifecycle.queue(() => save(lifecycle.record));
    return;
  }
  await withExclusiveLifecycleJournalAccess(async () => {
    const copies: { path: string; record: DestructiveRecoveryRecord }[] = [];
    for (const name of await readdir(journalDirectory())) {
      if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name)) continue;
      const path = join(journalDirectory(), name);
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
        throw recoveryRequired(record);
      const actual = journalSchema.parse(
        JSON.parse(await readFile(path, 'utf8')),
      );
      if (actual.operationId !== record.operationId) continue;
      if (
        actual.workspaceId !== record.workspaceId ||
        !isDeepStrictEqual(
          archiveRecoveryCleanupParentBinding(actual),
          archiveRecoveryCleanupParentBinding(record),
        )
      )
        throw recoveryRequired(record, 'archive-recovery-handoff-changed');
      copies.push({ path, record: actual });
    }
    if (!copies.length)
      throw recoveryRequired(record, 'archive-recovery-parent-disappeared');
    for (const copy of copies) {
      const selected = copy.record.archiveRecoveryCleanup?.find(
        (entry) => entry.operationId === operationId,
      );
      if (!selected) throw recoveryRequired(record);
      selected.done = true;
      settleArchiveRecoveryCleanupStep(copy.record);
      await writeDestructiveJournalEntry(
        copy.path,
        JSON.stringify(copy.record),
      );
    }
    member.done = true;
    settleArchiveRecoveryCleanupStep(record);
  });
}

export async function destructiveCleanup<T>(
  phase: DestructivePhase,
  work: () => Promise<T>,
): Promise<T> {
  const lifecycle = current();
  let workRejected = false;
  try {
    return await destructiveStep(
      phase,
      async () => {
        try {
          return await work();
        } catch (error) {
          workRejected = true;
          throw error;
        }
      },
      { bestEffort: true },
    );
  } catch (error) {
    if (lifecycle && workRejected) {
      lifecycle.record.cleanupRequired = true;
      const step = [...lifecycle.record.steps]
        .reverse()
        .find((step) => step.phase === phase && step.state === 'pending');
      if (step) step.state = 'failed';
    }
    throw error;
  }
}

export async function settleDestructiveCleanupDebt(): Promise<void> {
  const lifecycle = current();
  if (!lifecycle?.exactJournal) throw recoveryRequired();
  if (
    lifecycle.record.steps.some(
      (step) =>
        (!childArchiveStepRules.has(step.phase) &&
          !step.phase.startsWith('sidecar:')) ||
        (step.state !== 'done' &&
          !(step.phase === 'git-capture' && step.state === 'failed')),
    )
  )
    return;
  lifecycle.record.cleanupRequired = false;
  await lifecycle.queue(() => save(lifecycle.record));
}

export function markDestructiveCleanupRequired(): void {
  const lifecycle = current();
  if (lifecycle) lifecycle.record.cleanupRequired = true;
}

function report(record: DestructiveRecoveryRecord): void {
  logMainProcessWarn('W5 destructive lifecycle requires manual recovery', {
    operationId: record.operationId,
    operation: record.operation,
    workspaceId: record.workspaceId,
    worktreeId: record.worktreeId,
    createdAt: record.createdAt,
    state: record.state,
    steps: record.steps,
    journalPath: journalPath(record.workspaceId, record.worktreeId),
    reason:
      record.state === 'completed'
        ? 'subordinate-cleanup'
        : 'interrupted-destructive-effect',
  });
}

export function reportDestructiveRecovery(): Promise<
  DestructiveRecoveryRecord[]
> {
  return withSharedJournalAccess(readLaunchRecovery);
}
async function readLaunchRecovery(): Promise<DestructiveRecoveryRecord[]> {
  let names: string[];
  try {
    names = await readdir(journalDirectory());
  } catch (error) {
    if (missing(error)) return [];
    throw recoveryRequired(
      undefined,
      'launch-stranded-journal-scan',
      journalReadFailure(error),
    );
  }
  const records: DestructiveRecoveryRecord[] = [];
  for (const name of names) {
    if (!/^([a-f0-9]{64}|[a-f0-9-]{36})\.json$/.test(name)) continue;
    let record: DestructiveRecoveryRecord;
    try {
      record = journalSchema.parse(
        JSON.parse(await readFile(join(journalDirectory(), name), 'utf8')),
      );
    } catch (error) {
      throw recoveryRequired(
        undefined,
        'launch-stranded-journal-scan',
        journalReadFailure(error),
      );
    }
    if (record.state !== 'completed' || record.cleanupRequired) {
      if (
        records.some((found) => found.operationId === record.operationId) ||
        (await isSupersedableDeletion(record).catch(() => false))
      )
        continue;
      await noteDaemonHeldRemovals([record]);
      if (isRemovalHeldByDaemon(record)) {
        records.push(record);
        continue;
      }
      if (record.state === 'active') record.state = 'recovery-required';
      records.push(record);
      report(record);
    }
  }
  return records;
}

const DISCARD_PHASE_PREFIX = 'discard:';
const SUPERSEDE_PHASE_PREFIX = `${DISCARD_PHASE_PREFIX}supersede:`;

export function isWorktreeDiscardRecord(
  record: DestructiveRecoveryRecord,
): boolean {
  return (
    record.operation === 'worktree-delete' &&
    record.worktreeId !== undefined &&
    record.steps[0]?.phase.startsWith(DISCARD_PHASE_PREFIX) === true
  );
}

export function supersededDiscardOperationId(
  record: DestructiveRecoveryRecord,
): string | undefined {
  const phase = record.steps[0]?.phase;
  return phase?.startsWith(SUPERSEDE_PHASE_PREFIX)
    ? phase.slice(SUPERSEDE_PHASE_PREFIX.length)
    : undefined;
}

const REMOVAL_TEARDOWN_PHASES: ReadonlySet<string> = new Set([
  'teardown-script',
  'live-state-teardown',
  'session-teardown',
  `${DISCARD_PHASE_PREFIX}begin`,
]);

function isFinishedRemovalTeardown({
  phase,
  state,
}: DestructiveRecoveryRecord['steps'][number]): boolean {
  return (
    state === 'done' &&
    (REMOVAL_TEARDOWN_PHASES.has(phase) ||
      phase.startsWith(SUPERSEDE_PHASE_PREFIX) ||
      phase.startsWith(SOURCE_SET_PHASE_PREFIX))
  );
}

async function withdrawRefusedRemoval(): Promise<void> {
  const lifecycle = current();
  if (
    !lifecycle?.journalBefore ||
    (lifecycle.parent && !lifecycle.parent.childrenStepFree)
  )
    return;
  const { record, journalBefore } = lifecycle;
  const earlier = journalBefore.record;
  const added = record.steps.slice(
    earlier?.operationId === record.operationId ? earlier.steps.length : 0,
  );
  const saved = added.length > 0 || record.archiveRecoveryCleanup !== undefined;
  if (!saved || !added.every(isFinishedRemovalTeardown)) return;
  await lifecycle.queue(() => withdrawJournal(lifecycle));
}

export async function assertRemovalAuthorized(
  assertCanRemove: (() => void | Promise<void>) | undefined,
): Promise<void> {
  try {
    await assertCanRemove?.();
  } catch (error) {
    await withdrawRefusedRemoval().catch(() => undefined);
    throw error;
  }
}

export function isDestructiveRecoveryOwnerless(
  record: DestructiveRecoveryRecord,
): boolean {
  return isOwnerless(record);
}

export async function hasUnfinishedWorkspaceDeletion(
  workspaceId: string,
): Promise<boolean> {
  const record = await readDestructiveRecovery(workspaceId);
  return (
    record !== null &&
    record.state !== 'completed' &&
    !(await isSupersedableDeletion(record))
  );
}

export async function isAdmittedByUserProjectDeletion(
  record: DestructiveRecoveryRecord,
): Promise<boolean> {
  return (
    isResumableChildArchiveFailure(record, 'workspace-delete') ||
    isSupersededChildArchiveFailure(record, 'workspace-delete', false) ||
    (await isSupersedableDeletion(record))
  );
}

export async function isInterruptedIndexRemovalDeletion(
  record: DestructiveRecoveryRecord,
): Promise<boolean> {
  const last = record.steps[record.steps.length - 1];
  if (
    record.operation !== 'workspace-delete' ||
    record.worktreeId !== undefined ||
    record.state === 'completed' ||
    !isOwnerless(record) ||
    last?.phase !== 'canonical-index-removal' ||
    last.state === 'done' ||
    !record.steps
      .slice(0, -1)
      .every(
        (step) =>
          (isStepFreeStep(step) || isPreUpgradeRetainedGitCleanup(step)) &&
          (step.phase !== 'retained-git-cleanup' || step.state === 'done'),
      )
  )
    return false;
  try {
    return (
      isRecordedProjectDirectory(
        await projectDirectoryIdentity(record.workspaceId),
        record.directoryIdentity,
      ) && (await areOwnedPathsUnreplaced(record))
    );
  } catch {
    return false;
  }
}

export async function withdrawInterruptedWorkspaceDeletion(
  workspaceId: string,
  operationId: string,
  isIndexed: () => Promise<boolean>,
): Promise<boolean> {
  const record = await readDestructiveRecovery(workspaceId);
  if (
    record?.operationId !== operationId ||
    !(await isInterruptedIndexRemovalDeletion(record)) ||
    !(await isIndexed())
  )
    return false;
  logMainProcessWarn(
    'W5 destructive lifecycle supersedes an interrupted deletion',
    {
      operationId: record.operationId,
      workspaceId: record.workspaceId,
      steps: record.steps,
    },
  );
  await withSharedJournalAccess(() =>
    removeDestructiveJournalEntry(journalPath(workspaceId)),
  );
  return true;
}

export async function canFinishArchiveCleanup(
  record: DestructiveRecoveryRecord,
  createdAt: string,
  archiveManifestVersion: 2 | 3 = 2,
): Promise<boolean> {
  try {
    await assertArchiveCleanupRecovery(
      record,
      createdAt,
      archiveManifestVersion,
    );
    return true;
  } catch {
    return false;
  }
}

export function matchesDiscardDirectoryIdentity(
  recorded: string,
  live: string,
): boolean {
  return isUnverifiableLifecycleIdentity(recorded)
    ? statIdentityOf(recorded) === live
    : matchesRecordedDirectoryIdentity(recorded, live, hostOperatingSystem());
}

export function statIdentityOf(identity: string): string {
  return recordedStatIdentity(identity) ?? identity;
}

export function readDirectoryStatIdentity(
  path: string,
): Promise<string | null> {
  return directoryIdentity(path);
}

export function probeProtectedPathIdentity(
  path: string,
  workspaceId: string,
): Promise<string | null> {
  return protectedPathIdentity(path, workspaceId);
}

export function isVerifiedProtectedPathIdentity(identity: string): boolean {
  return !identity.startsWith(UNVERIFIABLE_IDENTITY);
}

export async function retireSupersededDestructiveRecord(
  workspaceId: string,
  worktreeId: string,
  operationId: string,
): Promise<void> {
  if (!z.string().uuid().safeParse(operationId).success)
    throw recoveryRequired();
  const path = join(journalDirectory(), `${operationId}.json`);
  let record: DestructiveRecoveryRecord;
  try {
    record = journalSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if (missing(error)) return;
    throw recoveryRequired();
  }
  if (
    record.operationId !== operationId ||
    record.workspaceId !== workspaceId ||
    record.worktreeId === undefined ||
    !isSavedWorktreeReference(workspaceId, worktreeId, record.worktreeId)
  )
    throw recoveryRequired(record);
  await removeDestructiveJournalEntry(path);
}

async function retireStaleDiscardCopy(
  record: DestructiveRecoveryRecord,
  owner?: Lifecycle,
): Promise<void> {
  if (
    Array.from(running).some(
      (lifecycle) =>
        lifecycle !== owner && lifecycle.supersedes === record.operationId,
    )
  )
    return;
  const path = join(journalDirectory(), `${record.operationId}.json`);
  let copy: DestructiveRecoveryRecord;
  try {
    copy = journalSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if (missing(error)) return;
    throw recoveryRequired(record);
  }
  if (
    copy.operationId !== record.operationId ||
    copy.workspaceId !== record.workspaceId ||
    copy.worktreeId !== record.worktreeId ||
    copy.state === 'completed'
  )
    return;
  await removeDestructiveJournalEntry(path);
}

export async function withWorktreeDiscardLifecycle<T>(
  input: {
    workspaceId: string;
    worktreeId: string;
    createdAt: string;
    supersede?: DestructiveRecoveryRecord;
    resume?: DestructiveRecoveryRecord;
    ownedPaths: DestructiveRecoveryRecord['ownedPaths'];
    capturedKeys?: Pick<CapturedWorktreeKeys, 'storageKey' | 'checkoutName'>;
    readCreatedAt: () => Promise<string | null>;
    projectOutcome: (result: T) => unknown;
  },
  work: () => Promise<T>,
): Promise<T> {
  if (current()) throw recoveryRequired(current()?.record);
  await assertNoArchiveResolution(input.workspaceId, input.worktreeId);
  const admissionCapture = input.capturedKeys
    ? {
        workspaceId: input.workspaceId,
        worktreeId: input.worktreeId,
        ...input.capturedKeys,
      }
    : undefined;
  const previous = await runWithCapturedWorktreeKeys(admissionCapture, () =>
    readDestructiveRecovery(input.workspaceId, input.worktreeId),
  );
  const unfinished =
    previous !== null && previous.state !== 'completed' ? previous : null;
  if (input.resume) {
    if (
      unfinished?.operationId !== input.resume.operationId ||
      !isWorktreeDiscardRecord(unfinished) ||
      unfinished.createdAt !== input.createdAt ||
      !isOwnerless(unfinished)
    )
      throw recoveryRequired(unfinished ?? undefined);
  } else if (input.supersede) {
    if (
      unfinished?.operationId !== input.supersede.operationId ||
      unfinished.createdAt !== input.createdAt ||
      !isOwnerless(unfinished)
    )
      throw recoveryRequired(unfinished ?? undefined);
  } else if (unfinished) throw recoveryRequired(unfinished);
  const resumed = input.resume ? unfinished : null;
  const identity = resumed
    ? resumed.directoryIdentity
    : await projectDirectoryIdentity(input.workspaceId, true);
  if (
    resumed &&
    !isRecordedProjectDirectory(
      await projectDirectoryIdentity(input.workspaceId),
      resumed.directoryIdentity,
    )
  )
    throw recoveryRequired(resumed);
  const record: DestructiveRecoveryRecord = resumed
    ? { ...resumed, state: 'active', cleanupRequired: false }
    : {
        version: 1,
        operationId: randomUUID(),
        operation: 'worktree-delete',
        trigger: 'manual',
        ...(input.supersede?.supersedesArchives
          ? { supersedesArchives: input.supersede.supersedesArchives }
          : {}),
        workspaceId: input.workspaceId,
        worktreeId: previous?.worktreeId ?? input.worktreeId,
        ...(input.capturedKeys ? { capturedKeys: input.capturedKeys } : {}),
        createdAt: input.createdAt,
        directoryIdentity: identity,
        state: 'active',
        steps: [],
        ownedPaths: input.ownedPaths,
      };
  const journalCapture = capturedKeysForJournal(record);
  const captured = journalCapture
    ? { ...journalCapture, worktreeId: input.worktreeId }
    : undefined;
  const supersedes = resumed
    ? supersededDiscardOperationId(resumed)
    : input.supersede?.operationId;
  const lifecycle: Lifecycle = {
    record,
    queue: createSerialQueue(),
    failed: false,
    canonicalRemoved:
      resumed !== null &&
      resumed.steps.some((step) => step.phase === 'canonical-row-removal') &&
      (await input.readCreatedAt()) === null,
    resumingArchiveCleanup: false,
    active: true,
    childrenStepFree: false,
    withdrawalAttempted: false,
    journalBefore: { record: structuredClone(previous) },
    ...(supersedes ? { supersedes } : {}),
    checkIdentity: async () => {
      if (
        !(resumed
          ? isRecordedProjectDirectory(
              await projectDirectoryIdentity(input.workspaceId),
              identity,
            )
          : (await projectDirectoryIdentity(input.workspaceId)) === identity)
      )
        throw recoveryRequired(lifecycle.record, 'check-identity');
      const createdAt = await input.readCreatedAt();
      if (
        createdAt !== input.createdAt &&
        !(createdAt === null && lifecycle.canonicalRemoved)
      )
        throw recoveryRequired(lifecycle.record, 'check-identity');
      for (const owned of lifecycle.record.ownedPaths) {
        const actual = await directoryIdentity(owned.path);
        if (actual === null) continue;
        if (
          owned.identity === null ||
          !(resumed
            ? matchesDiscardDirectoryIdentity(owned.identity, actual)
            : actual === statIdentityOf(owned.identity))
        )
          throw recoveryRequired(lifecycle.record, 'check-identity');
      }
    },
  };
  const run = (): Promise<T> =>
    context.run(lifecycle, async () => {
      running.add(lifecycle);
      advanceLifecycleGeneration(lifecycle);
      try {
        if (!resumed) {
          const completed = previous?.state === 'completed' ? previous : null;
          for (const kept of [input.supersede, completed])
            if (kept)
              await writeDestructiveJournalEntry(
                join(journalDirectory(), `${kept.operationId}.json`),
                JSON.stringify(kept),
              );
          await lifecycle.checkIdentity();
          record.steps.push({
            phase: input.supersede
              ? `${SUPERSEDE_PHASE_PREFIX}${input.supersede.operationId}`
              : `${DISCARD_PHASE_PREFIX}begin`,
            state: 'done',
          });
        } else await lifecycle.checkIdentity();
        await save(record);
        const result = await work();
        if (lifecycle.failed) throw recoveryRequired(record);
        record.state = 'completed';
        record.outcome = input.projectOutcome(result);
        await save(record);
        return result;
      } catch (error) {
        if (record.steps.length && record.state !== 'completed') {
          record.state = 'recovery-required';
          await save(record).catch(() => undefined);
          report(record);
        } else if (!record.steps.length && input.supersede)
          await retireStaleDiscardCopy(input.supersede, lifecycle).catch(
            () => undefined,
          );
        throw error;
      } finally {
        lifecycle.active = false;
        running.delete(lifecycle);
        advanceLifecycleGeneration(lifecycle);
      }
    });
  return runWithCapturedWorktreeKeys(captured, run);
}

function boundDestructiveSteps(bound: Lifecycle): W5DestructiveSteps {
  const assertBound = (): void => {
    if (current() !== bound)
      throw recoveryRequired(bound.record, 'destructive-step-binding');
  };
  return {
    async step(phase, work, options) {
      assertBound();
      return destructiveStep(phase, work, options ?? false);
    },
    async canonicalRemoval(phase, work) {
      assertBound();
      return destructiveStep(phase, work, true);
    },
    async cleanup(phase, work) {
      assertBound();
      return destructiveCleanup(phase, work);
    },
    async resumable(phase, work) {
      assertBound();
      return resumableDestructiveStep(phase, work);
    },
    async stepFreeChildren(work) {
      assertBound();
      return runStepFreeChildLifecycles(work);
    },
    markCleanupRequired() {
      assertBound();
      markDestructiveCleanupRequired();
    },
    operationId: () => bound.record.operationId,
    acknowledgeCaptureRefusal() {
      assertBound();
      acknowledgeArchiveCaptureRefusal();
    },
  };
}

export const ambientDestructiveSteps: W5DestructiveSteps = {
  step: (phase, work, options) =>
    destructiveStep(phase, work, options ?? false),
  canonicalRemoval: (phase, work) => destructiveStep(phase, work, true),
  cleanup: (phase, work) => destructiveCleanup(phase, work),
  resumable: (phase, work) => resumableDestructiveStep(phase, work),
  stepFreeChildren: (work) => runStepFreeChildLifecycles(work),
  markCleanupRequired: markDestructiveCleanupRequired,
  operationId: () => current()?.record.operationId,
  acknowledgeCaptureRefusal: acknowledgeArchiveCaptureRefusal,
};

function stepsOfOpenedLifecycle(): W5DestructiveSteps {
  const bound = current();
  if (!bound) throw recoveryRequired(undefined, 'destructive-step-binding');
  return boundDestructiveSteps(bound);
}

export const electronDestructiveStepRunner: W5DestructiveStepRunner = {
  run: (admission, work) =>
    withDestructiveLifecycle(admission, () => work(stepsOfOpenedLifecycle())),
  runDiscard: (admission, work) =>
    withWorktreeDiscardLifecycle(admission, () =>
      work(stepsOfOpenedLifecycle()),
    ),
  isStepFreeFailure: isStepFreeDestructiveFailure,
};

export const electronLifecycleJournalPort: W5LifecycleJournalPort = {
  readSlot: readDestructiveRecovery,
  save,
  inspect: () =>
    withSharedJournalAccess(() =>
      inspectDestructiveJournals(getCanopyDataDir()),
    ),
  retireSuperseded: ({ workspaceId, worktreeId }, operationId) =>
    retireSupersededDestructiveRecord(workspaceId, worktreeId, operationId),
};
