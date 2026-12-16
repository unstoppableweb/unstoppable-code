import { createHash } from 'node:crypto';
import { lstat, readFile, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type {
  WorktreeRecoverySetAsideParams,
  WorktreeRecoverySetAsideResult,
} from '@canopy/protocol/canopy-core';
import { LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import { worktreeRecoveryOfferedActions } from '@canopy/protocol/remote-control/shell/worktree-recovery';
import { getCanopyDataDir } from '@canopy/desktop-shared/canopy-paths';
import {
  inspectDestructiveJournals,
  type DestructiveRecoveryRecord,
} from '@canopy/desktop-shared/node/w5-destructive-journal';
import { syncDirectory } from '@canopy/execution-engine/node/lib/atomic-file';
import { hasWorkspaceDeletionLease } from '../services/split-lock-service';
import { archiveRecoveryStore } from './archive-recovery-refs';
import { withArchivedContainerOperationLock } from './archived-containers';
import { serializeWorkspaceMutation } from './chat-project-operation-queue';
import { logMainProcessWarn } from './main-process-logging';
import {
  getW5DestructiveLifecycleDir,
  getW5QuarantinedLifecycleDir,
} from './paths';
import { assertWritableScope } from './read-only-scope';
import {
  readArchiveJournalOperations,
  type ArchiveJournalOperation,
} from './stranded-archive-journals';
import { validateId } from './validation';
import { withW5Commit } from './w5-commit-log-file-store';
import {
  inFlightDestructiveOperationIds,
  inspectSetAsideRecordFolders,
  isDestructiveRecoveryOwnerless,
  lifecycleJournalSlotName,
  needsDestructiveRecovery,
  withExclusiveLifecycleJournalAccess,
  type SetAsideRecord,
  type SetAsideRecordFolder,
} from './w5-destructive-recovery';
import {
  setAsideHost,
  createSetAsideRecordFolder,
  LifecycleJournalQuarantineRefusedError,
  type LifecycleJournalMoveProgress,
  moveReadableLifecycleJournalFileIntoRecord,
  portableLifecycleJournalLocationLabel,
  setAsideReadableLifecycleJournalFile,
} from './w5-lifecycle-journal-review';
import { listWorktreeRecovery } from './worktree-recovery-description';
import { describeWorktreeDiscard } from './worktree-discard';

type Refusal = Extract<
  WorktreeRecoverySetAsideResult,
  { status: 'refused' }
>['check'];

class SetAsideRefused extends Error {
  constructor(readonly check: Refusal) {
    super(`Set aside was refused: ${check}.`);
    this.name = 'SetAsideRefused';
  }
}

/**
 * CAN-7014, user-only: moves one reviewed, readable, ownerless archive
 * operation into its scoped lifecycle-journal quarantine hold. One copy is a
 * single atomic rename; several copies (CAN-7284) go through a per-operation
 * record that a later attempt finishes. Admission is the list's Set aside
 * offer. Nothing else moves or is deleted: saved files, Git snapshots and
 * retained archives stay where they are. Undo is a manual put-back while the
 * app is quit. The existing CAN-5335 entry point keeps refusing readable records.
 */
export async function setAsideWorktreeRecovery(
  request: WorktreeRecoverySetAsideParams,
): Promise<WorktreeRecoverySetAsideResult> {
  validateId(request.workspaceId, 'workspaceId');
  assertWritableScope(request.workspaceId);
  const { workspaceId, operationId } = request;
  const progress: LifecycleJournalMoveProgress = { renamed: false };
  try {
    return await serializeWorkspaceMutation(async () => {
      const scan = await readArchiveJournalOperations(workspaceId);
      if (!scan.readable) throw new SetAsideRefused('evidence-unreadable');
      const reviewed = scan.operations.find(
        (entry) => entry.record.operationId === operationId,
      );
      if (!reviewed || reviewed.revision !== request.revision)
        throw new SetAsideRefused('revision-changed');
      const worktreeId = reviewed.record.worktreeId;
      if (!worktreeId) throw new SetAsideRefused('not-eligible');
      validateId(worktreeId, 'worktreeId');
      return await withArchivedContainerOperationLock(
        workspaceId,
        worktreeId,
        () =>
          withW5Commit(
            { operation: 'core.worktree.recovery.setAside' },
            async () => {
              if (await hasUnfinishedResolution(workspaceId, operationId))
                throw new SetAsideRefused('resolution-pending');
              // Outside journal access: the scan's shared access waits on exclusive access.
              const listed = await listWorktreeRecovery(
                { workspaceId, operationId },
                describeWorktreeDiscard,
                'contents',
              );
              const entry = listed.entries[0];
              if (listed.check === 'journal-evidence-unreadable')
                throw new SetAsideRefused('evidence-unreadable');
              if (entry?.diagnosis?.revision !== request.revision)
                throw new SetAsideRefused('revision-changed');
              // Match Check again's exact check, not passive list metadata.
              // Unrelated receipt damage cannot withdraw this journal-only move.
              if (
                !worktreeRecoveryOfferedActions(entry, {
                  canResolve: true,
                  canSetAside: true,
                }).includes('set-aside')
              )
                throw new SetAsideRefused('not-eligible');
              return setAsideReviewedJournalCopies(
                workspaceId,
                reviewed,
                progress,
              );
            },
          ),
      );
    });
  } catch (error) {
    const reservationName =
      error instanceof LifecycleJournalQuarantineRefusedError
        ? error.reservationName
        : undefined;
    if (progress.renamed || reservationName) {
      logMainProcessWarn('Archive record set aside was interrupted', {
        workspaceId,
        operationId,
        renamed: progress.renamed,
        error,
      });
      return {
        status: 'interrupted',
        operationId,
        check: 'unconfirmed',
        ...(progress.renamed && progress.moved
          ? {
              moved: {
                ...progress.moved,
                journalLocationLabel: portableLifecycleJournalLocationLabel(
                  getW5DestructiveLifecycleDir(),
                ),
                quarantineLocationLabel: portableLifecycleJournalLocationLabel(
                  getW5QuarantinedLifecycleDir(),
                ),
              },
            }
          : {}),
        ...(reservationName
          ? {
              reservation: {
                quarantinedName: reservationName,
                quarantineLocationLabel: portableLifecycleJournalLocationLabel(
                  getW5QuarantinedLifecycleDir(),
                ),
              },
            }
          : {}),
      };
    }
    if (error instanceof SetAsideRefused)
      return { status: 'refused', operationId, check: error.check };
    logMainProcessWarn('Archive record set aside was refused', {
      workspaceId,
      operationId,
      error,
    });
    // Nothing was moved. A changed or vanished copy means the review is stale.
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
}

async function hasUnfinishedResolution(
  workspaceId: string,
  operationId: string,
): Promise<boolean> {
  const receipt = await archiveRecoveryStore()
    .read(workspaceId, operationId)
    .catch(() => {
      throw new SetAsideRefused('not-eligible');
    });
  return (
    receipt !== null && !receipt.cancelled && receipt.stage !== 'completed'
  );
}

/**
 * Re-checks the reviewed copies under exclusive journal access, then moves
 * them. One copy with no unfinished record keeps CAN-7014's single rename;
 * several copies, or a record left by an interrupted attempt, take the
 * CAN-7284 record path. Callers first pass the list's Set aside offer; crash
 * tests call this directly.
 */
export function setAsideReviewedJournalCopies(
  workspaceId: string,
  reviewed: ArchiveJournalOperation,
  progress: LifecycleJournalMoveProgress,
): Promise<WorktreeRecoverySetAsideResult> {
  const operationId = reviewed.record.operationId;
  const worktreeId = reviewed.record.worktreeId;
  return withExclusiveLifecycleJournalAccess(async () => {
    if (!worktreeId) throw new SetAsideRefused('not-eligible');
    const inspection = await inspectDestructiveJournals(getCanopyDataDir());
    if (
      inspection.issues.some(
        (issue) =>
          issue.path === 'w5/destructive-lifecycles' ||
          LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(basename(issue.path)),
      )
    )
      throw new SetAsideRefused('evidence-unreadable');
    const copies = inspection.records.filter(
      (record) => record.record.operationId === operationId,
    );
    const unfinished = (
      await readSetAsideRecordFoldersFailingOpen(workspaceId, worktreeId)
    ).filter(
      (folder) =>
        folder.unfinished && folder.record.operationId === operationId,
    );
    if (copies.length !== 1 || unfinished.length > 0)
      return setAsideIntoRecord({
        workspaceId,
        worktreeId,
        reviewed,
        inspection,
        copies,
        unfinished,
        progress,
      });
    const [copy] = reviewed.rawSources;
    const [current] = copies;
    if (!copy || !current || current.name !== copy.name)
      throw new SetAsideRefused('revision-changed');
    const running = inFlightDestructiveOperationIds();
    if (
      !needsDestructiveRecovery(current.record) ||
      running.has(operationId) ||
      hasWorkspaceDeletionLease(workspaceId) ||
      hasUnfinishedProjectDeletion(inspection, workspaceId) ||
      !isDestructiveRecoveryOwnerless(current.record)
    )
      throw new SetAsideRefused('not-eligible');
    if (await hasUnfinishedResolution(workspaceId, operationId))
      throw new SetAsideRefused('resolution-pending');
    const contents = await readLiveJournal(copy.name);
    if (!contents?.equals(copy.bytes))
      throw new SetAsideRefused('revision-changed');
    // One rename carries the retention hold; no partial multi-copy move.
    const quarantinedName = await setAsideReadableLifecycleJournalFile(
      setAsideHost(),
      copy.name,
      copy.bytes,
      progress,
    );
    return setAsideResult(operationId, [
      { originalName: copy.name, quarantinedName },
    ]);
  });
}

/**
 * Q1/Q3: an unreadable record adds no fence, so it doesn't redirect this move
 * either. One copy then keeps CAN-7014's single rename, which lands it in a
 * hold of its own beside whatever the unreadable folder holds.
 */
async function readSetAsideRecordFoldersFailingOpen(
  workspaceId: string,
  worktreeId: string,
): Promise<SetAsideRecordFolder[]> {
  try {
    const { folders, unreadable } = await inspectSetAsideRecordFolders(
      workspaceId,
      worktreeId,
    );
    if (unreadable.length)
      logMainProcessWarn('Unreadable set-aside records are not resumed', {
        workspaceId,
        unreadable,
      });
    return folders;
  } catch (error) {
    logMainProcessWarn('Set-aside records could not be read; not resuming', {
      workspaceId,
      error,
    });
    return [];
  }
}

type JournalInspection = Awaited<ReturnType<typeof inspectDestructiveJournals>>;

function hasUnfinishedProjectDeletion(
  inspection: JournalInspection,
  workspaceId: string,
): boolean {
  return inspection.records.some(
    ({ record }) =>
      record.workspaceId === workspaceId &&
      record.operation === 'workspace-delete' &&
      (record.state !== 'completed' || record.cleanupRequired),
  );
}

async function readLiveJournal(name: string): Promise<Buffer | null> {
  return readFile(join(getW5DestructiveLifecycleDir(), name)).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function setAsideResult(
  operationId: string,
  putBackCopies: { originalName: string; quarantinedName: string }[],
): WorktreeRecoverySetAsideResult {
  return {
    status: 'set-aside',
    operationId,
    quarantinedNames: putBackCopies.map((copy) => copy.quarantinedName),
    putBackCopies,
    journalLocationLabel: portableLifecycleJournalLocationLabel(
      getW5DestructiveLifecycleDir(),
    ),
    quarantineLocationLabel: portableLifecycleJournalLocationLabel(
      getW5QuarantinedLifecycleDir(),
    ),
  };
}

/** The list shows an operation while one of these copies stays live. */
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

/**
 * CAN-7284: a record names its copies before any of them moves, so an
 * interrupted attempt leaves a state the next one finishes. The fence keeps
 * every other removal off the worktree meanwhile, and the copy that keeps the
 * entry listed moves last, so Set aside stays offered until the move is
 * complete. A copy no unfinished record owns gets a new record first.
 */
async function setAsideIntoRecord(input: {
  workspaceId: string;
  worktreeId: string;
  reviewed: ArchiveJournalOperation;
  inspection: JournalInspection;
  copies: JournalInspection['records'][number][];
  unfinished: SetAsideRecordFolder[];
  progress: LifecycleJournalMoveProgress;
}): Promise<WorktreeRecoverySetAsideResult> {
  const { workspaceId, worktreeId, reviewed, copies, progress } = input;
  const operationId = reviewed.record.operationId;
  const slotName = lifecycleJournalSlotName(workspaceId, worktreeId);
  const live: LiveCopy[] = [];
  if (copies.length === 0 || copies.length !== reviewed.rawSources.length)
    throw new SetAsideRefused('revision-changed');
  for (const copy of copies) {
    const source = reviewed.rawSources.find(
      (candidate) => candidate.name === copy.name,
    );
    const bytes = await readLiveJournal(copy.name);
    if (!source || !bytes?.equals(source.bytes))
      throw new SetAsideRefused('revision-changed');
    live.push({
      name: copy.name,
      record: copy.record,
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  const running = inFlightDestructiveOperationIds();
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
        isDestructiveRecoveryOwnerless(record),
    ) ||
    running.has(operationId) ||
    hasWorkspaceDeletionLease(workspaceId) ||
    hasUnfinishedProjectDeletion(input.inspection, workspaceId)
  )
    throw new SetAsideRefused('not-eligible');
  if (await hasUnfinishedResolution(workspaceId, operationId))
    throw new SetAsideRefused('resolution-pending');
  const plan = await planRecordedMoves(input.unfinished, live);
  for (const folder of plan.placeholderFolders) await syncDirectory(folder);
  const moves = plan.moves;
  if (plan.unowned.length) {
    const record: SetAsideRecord = {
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
    for (const copy of plan.unowned) moves.push({ folderName, copy });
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
  return setAsideResult(operationId, [
    ...plan.held,
    ...moves.map(({ folderName, copy }) => ({
      originalName: copy.name,
      quarantinedName: `${folderName}/${copy.name}`,
    })),
  ]);
}

interface LiveCopy {
  name: string;
  record: DestructiveRecoveryRecord;
  bytes: Buffer;
  sha256: string;
}

/**
 * Which unfinished record takes each live copy. The newest record listing a
 * copy with its digest, whose folder has that name free, takes it; a copy no
 * record can take (changed, unlisted, or its name taken in the folder) goes
 * to a new record, so no folder state refuses the move. Entries already in a
 * folder are never touched, except an empty placeholder a crash left beside
 * the live copy it was claimed for.
 */
async function planRecordedMoves(
  unfinished: readonly SetAsideRecordFolder[],
  live: readonly LiveCopy[],
): Promise<{
  moves: { folderName: string; copy: LiveCopy }[];
  held: { originalName: string; quarantinedName: string }[];
  unowned: LiveCopy[];
  placeholderFolders: string[];
}> {
  const moves: { folderName: string; copy: LiveCopy }[] = [];
  const held: { originalName: string; quarantinedName: string }[] = [];
  const placeholderFolders: string[] = [];
  const newestFirst = [...unfinished].sort((a, b) =>
    b.folderName.localeCompare(a.folderName),
  );
  for (const { folderName, record } of newestFirst) {
    const folder = join(getW5QuarantinedLifecycleDir(), folderName);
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
      // Only beside its live copy is an empty file a crash placeholder; alone
      // it may be a truncated held copy, which stays (a taken name).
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
        )
          held.push({
            originalName: listed.name,
            quarantinedName: `${folderName}/${listed.name}`,
          });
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
