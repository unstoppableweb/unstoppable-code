// ---------------------------------------------------------------------------
// Deleting a live worktree's retired Core resources (REG-3022 C5, R69).
// Server-only.
//
// A worktree's retired sandboxes and git sessions (a rebuild's original or a
// cancelled candidate, a superseded control session) wait in its retired
// lists, stopped, until its purge. The sweep deletes them earlier, safely:
//
// 1. Mark, under the project lock and then the worktree lock: the id must
//    still be retired, be neither the current sandbox or session nor the
//    running rebuild's candidate or maintenance session nor the archive's
//    session, and nothing may still answer it back: no sandbox create may be
//    pending (its replay could answer a retired sandbox), and a session is
//    deleted only while the worktree holds a control session and no session
//    start is pending (a replay of the control session's key answers the same
//    id, which publication would otherwise adopt back). No other worktree,
//    project or chat may hold the id. The mark (`deleting`, an attempt
//    number) is the intent recorded before the Core delete; the sandbox
//    recording, the git session publication and a rebuild's cutover refuse a
//    marked id from then on.
// 2. Delete, with no lock held. Sessions go before the sandboxes they ran on.
// 3. Record, under the same locks, for that attempt only: a delete Core
//    confirmed (or a resource Core no longer knows) leaves the retired list,
//    and a deleted sandbox's checkpoint ref joins each repository's cleanup
//    journal in the same write (the purge reads its refs from the retired
//    lists, so the ref would otherwise be forgotten; C4 then deletes it after
//    the Core purge). A failure stays retired with a bounded retry, then is
//    left to the purge. A worktree tombstoned meanwhile is the purge's: only
//    the mark is recorded.
//
// Every id deleted here was proven the worktree's when it was retired (its
// deterministic name or its key, R26); nothing else is ever deleted.
// ---------------------------------------------------------------------------

import {
  CORE_CONTRACT_VIOLATION,
  CoreApiError,
  type CoreFacade,
} from '@/lib/agentic-core/core-facade';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { isWorktreeGitSessionClaim } from './cloud-provisioning-claim';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  parseCloudWorktreeArchiveProgress,
  parseCloudWorktreeRecoveryProgress,
} from './cloud-worktree-jobs';
import { journalJson } from './cloud-worktree-checkpoint-refs';
import {
  parseCloudWorktreeCheckpointRefCleanup,
  trackCheckpointRefs,
  type CloudWorktreeCheckpointRefCleanupV1,
} from './cloud-worktree-ref-cleanup';
import {
  EMPTY_RETIRED_CLEANUP,
  markRetiredResource,
  readRetiredCleanup,
  recordRetiredResourceAttempt,
  retiredResourceDue,
  withRetiredCleanup,
  type RetiredCleanupAttempt,
  type RetiredCleanupV1,
  type RetiredResource,
} from './cloud-worktree-retired-marks';
import {
  lockCloudWorktree,
  pendingWorktreeSandboxClaims,
  readWorktreeWorkspaceId,
} from './cloud-worktree-store';

const log = loggerFor('cloud-worktree-retired-cleanup');

/** The most deletes one worktree gets in one pass. */
const MAX_DELETES_PER_PASS = 8;
/**
 * About what one Core delete takes: a pass marks only the deletes that fit
 * in the time it was given, starts none with less than this left (a delete
 * aborted by the sweep's own clock would spend a bounded attempt), and still
 * aborts each at the deadline.
 */
const DELETE_ESTIMATE_MS = 2_000;

export interface CloudWorktreeRetiredCleanupDependencies {
  readonly core: Pick<CoreFacade, 'deleteSandbox' | 'deleteAgentSession'>;
  readonly now: () => Date;
}

export interface RetiredWorktreeCleanupOutcome {
  /** Resources Core confirmed deleted (or no longer knew). */
  readonly deleted: number;
  /** Resources whose delete failed or did not complete (retried later). */
  readonly failed: number;
}

/** One resource marked for one attempt. */
export interface MarkedRetiredResource {
  readonly resource: RetiredResource;
  /** The attempt its recorded outcome counts as. */
  readonly attempt: number;
  /** When it was marked: the fence a later re-mark moves. */
  readonly markedAt: string;
}

export interface RetiredWorktreeMarking {
  readonly coreContextAccountId: string;
  /** Sessions first, then sandboxes. */
  readonly marked: readonly MarkedRetiredResource[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type CleanupRow = Prisma.CloudWorktreeGetPayload<{
  include: {
    cloudWorkspace: {
      select: {
        purgedAt: true;
        account: { select: { coreContextAccountId: true } };
      };
    };
  };
}>;

/**
 * Ids the row may still adopt back or is still using: the rebuild's
 * candidate and maintenance session, the archive's session. Null when a
 * progress that could name one does not parse (nothing is deleted then).
 */
function inUseIds(row: CleanupRow): ReadonlySet<string> | null {
  const recovery =
    row.recoveryProgress === null
      ? null
      : parseCloudWorktreeRecoveryProgress(row.recoveryProgress);
  const archive =
    row.archiveProgress === null
      ? null
      : parseCloudWorktreeArchiveProgress(row.archiveProgress);
  if (
    (row.recoveryProgress !== null && recovery === null) ||
    (row.archiveProgress !== null && archive === null)
  ) {
    return null;
  }
  const ids = new Set<string>();
  for (const id of [
    row.coreSandboxId,
    row.gitCoreSessionId,
    recovery?.candidate.sandboxId,
    recovery?.candidate.maintenanceSessionId,
    archive?.gitSessionId,
  ]) {
    if (id !== null && id !== undefined) ids.add(id);
  }
  return ids;
}

/** The retired resources nothing can answer back any more; sessions first. */
function deletableResources(
  row: CleanupRow,
  inUse: ReadonlySet<string>,
): readonly RetiredResource[] {
  // A pending session start replays a key Core answers with the same id, and
  // publication adopts a retired id back while no control session is held.
  const sessionsSettled =
    row.gitCoreSessionId !== null &&
    !row.coreProvisioningClaims.some(isWorktreeGitSessionClaim);
  // A pending create's replay may answer a retired sandbox by its name.
  const sandboxesSettled = pendingWorktreeSandboxClaims(row).length === 0;
  return [
    ...(sessionsSettled ? row.retiredCoreSessionIds : [])
      .filter((id) => !inUse.has(id))
      .map((id): RetiredResource => ({ kind: 'session', id })),
    ...(sandboxesSettled ? row.retiredCoreSandboxIds : [])
      .filter((id) => !inUse.has(id))
      .map((id): RetiredResource => ({ kind: 'sandbox', id })),
  ];
}

/** No other worktree, project or chat holds the id (defense in depth, R26). */
async function heldOnlyHere(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  resource: RetiredResource,
): Promise<boolean> {
  if (resource.kind === 'sandbox') {
    const [worktree, project] = await Promise.all([
      tx.cloudWorktree.findFirst({
        where: { coreSandboxId: resource.id, NOT: { id: worktreeId } },
        select: { id: true },
      }),
      tx.cloudWorkspace.findFirst({
        where: { coreSandboxId: resource.id },
        select: { id: true },
      }),
    ]);
    return worktree === null && project === null;
  }
  const [worktree, chat, history] = await Promise.all([
    tx.cloudWorktree.findFirst({
      where: { gitCoreSessionId: resource.id, NOT: { id: worktreeId } },
      select: { id: true },
    }),
    tx.cloudChat.findFirst({
      where: { coreAgentSessionId: resource.id },
      select: { id: true },
    }),
    tx.cloudChatCoreSession.findFirst({
      where: { coreAgentSessionId: resource.id },
      select: { id: true },
    }),
  ]);
  return worktree === null && chat === null && history === null;
}

/** The live row a mark may be taken on, read under the locks; else null. */
async function readLiveCleanupRow(
  tx: Prisma.TransactionClient,
  worktreeId: number,
): Promise<CleanupRow | null> {
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
    include: {
      cloudWorkspace: {
        select: {
          purgedAt: true,
          account: { select: { coreContextAccountId: true } },
        },
      },
    },
  });
  const live =
    row !== null &&
    row.purgedAt === null &&
    row.corePurgedAt === null &&
    row.cloudWorkspace.purgedAt === null &&
    row.cloudWorkspace.account.coreContextAccountId !== '';
  return live ? row : null;
}

/** Marks every due resource nothing holds elsewhere, up to `limit`. */
async function markDue(
  tx: Prisma.TransactionClient,
  row: CleanupRow,
  start: RetiredCleanupV1,
  inUse: ReadonlySet<string>,
  now: Date,
  limit: number,
): Promise<{
  readonly cleanup: RetiredCleanupV1;
  readonly marked: readonly MarkedRetiredResource[];
}> {
  let cleanup = start;
  const marked: MarkedRetiredResource[] = [];
  for (const resource of deletableResources(row, inUse)) {
    if (marked.length >= limit) break;
    if (!retiredResourceDue(cleanup, resource, now)) continue;
    if (!(await heldOnlyHere(tx, row.id, resource))) {
      log.error('retired worktree resource is held elsewhere', {
        worktreeId: row.id,
        kind: resource.kind,
        id: resource.id,
      });
      continue;
    }
    const next = markRetiredResource(cleanup, resource, now);
    if (next === null) break;
    cleanup = next.cleanup;
    marked.push({ resource, attempt: next.attempt, markedAt: next.markedAt });
  }
  return { cleanup, marked };
}

/**
 * Marks up to `limit` of the live worktree's deletable retired resources
 * (step 1 of the module comment), under the project lock and then the
 * worktree lock. Null for a worktree that is gone, tombstoned or unreadable.
 */
export async function markRetiredWorktreeResources(
  worktreeId: number,
  now: Date,
  limit: number = MAX_DELETES_PER_PASS,
): Promise<RetiredWorktreeMarking | null> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return null;
  return prisma.$transaction(
    async (tx): Promise<RetiredWorktreeMarking | null> => {
      await lockCloudWorkspace(tx, workspaceId);
      await lockCloudWorktree(tx, worktreeId, workspaceId);
      const row = await readLiveCleanupRow(tx, worktreeId);
      if (row === null) return null;
      const read = readRetiredCleanup(row.provisioningProgress);
      const inUse = inUseIds(row);
      if (read.kind === 'unreadable' || inUse === null) {
        log.warn('retired worktree resources left to the purge', {
          worktreeId,
          reason: inUse === null ? 'progress-unreadable' : 'marks-unreadable',
        });
        return null;
      }
      const { cleanup, marked } = await markDue(
        tx,
        row,
        read.kind === 'marks' ? read.cleanup : EMPTY_RETIRED_CLEANUP,
        inUse,
        now,
        Math.min(limit, MAX_DELETES_PER_PASS),
      );
      const coreContextAccountId =
        row.cloudWorkspace.account.coreContextAccountId;
      if (marked.length === 0) return { coreContextAccountId, marked };
      const updated = await tx.cloudWorktree.updateMany({
        where: { id: worktreeId, purgedAt: null },
        data: {
          provisioningProgress: withRetiredCleanup(
            row.provisioningProgress,
            cleanup,
          ),
        },
      });
      return updated.count === 1 ? { coreContextAccountId, marked } : null;
    },
  );
}

/** One repository's ref journal as stored, and parsed (null: none or unreadable). */
interface StoredJournal {
  readonly id: number;
  readonly stored: Prisma.JsonValue | null;
  readonly journal: CloudWorktreeCheckpointRefCleanupV1 | null;
}

function storedJournals(
  repositories: readonly {
    readonly id: number;
    readonly checkpointRefCleanup: Prisma.JsonValue | null;
  }[],
): readonly StoredJournal[] {
  return repositories.map((repository) => ({
    id: repository.id,
    stored: repository.checkpointRefCleanup,
    journal:
      repository.checkpointRefCleanup === null
        ? null
        : parseCloudWorktreeCheckpointRefCleanup(
            repository.checkpointRefCleanup,
          ),
  }));
}

/**
 * Whether a deleted resource leaves the retired list: only while the row is
 * live, and a sandbox only with at least one readable repository journal and
 * none unreadable. The journals retain its billing identity after pruning;
 * otherwise the retired list keeps it for the purge and late usage billing.
 */
function prunable(
  row: { readonly purgedAt: Date | null; readonly corePurgedAt: Date | null },
  resource: RetiredResource,
  outcome: RetiredCleanupAttempt,
  journals: readonly StoredJournal[],
): boolean {
  if (outcome.kind !== 'deleted') return false;
  if (row.purgedAt !== null || row.corePurgedAt !== null) return false;
  return (
    resource.kind === 'session' ||
    (journals.length > 0 &&
      journals.every(
        (entry) => entry.stored === null || entry.journal !== null,
      ))
  );
}

/** The retired list without the pruned resource. */
function prunedList(
  row: {
    readonly retiredCoreSandboxIds: readonly string[];
    readonly retiredCoreSessionIds: readonly string[];
  },
  resource: RetiredResource,
): Prisma.CloudWorktreeUpdateManyMutationInput {
  return resource.kind === 'sandbox'
    ? {
        retiredCoreSandboxIds: row.retiredCoreSandboxIds.filter(
          (id) => id !== resource.id,
        ),
      }
    : {
        retiredCoreSessionIds: row.retiredCoreSessionIds.filter(
          (id) => id !== resource.id,
        ),
      };
}

/**
 * Records one marked attempt's outcome (step 3 of the module comment), under
 * the project lock and then the worktree lock. False when the attempt is not
 * the mark's any more or the worktree is gone.
 */
export async function recordRetiredWorktreeResourceOutcome(
  worktreeId: number,
  marked: MarkedRetiredResource,
  outcome: RetiredCleanupAttempt,
  now: Date,
): Promise<boolean> {
  const workspaceId = await readWorktreeWorkspaceId(worktreeId);
  if (workspaceId === null) return false;
  const { resource } = marked;
  return prisma.$transaction(async (tx): Promise<boolean> => {
    await lockCloudWorkspace(tx, workspaceId);
    await lockCloudWorktree(tx, worktreeId, workspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      include: {
        repositories: { select: { id: true, checkpointRefCleanup: true } },
      },
    });
    const read = readRetiredCleanup(row?.provisioningProgress ?? null);
    if (row === null || read.kind !== 'marks') return false;
    const journals = storedJournals(row.repositories);
    const prune = prunable(row, resource, outcome, journals);
    // A delete Core confirmed that stays retired for the purge is recorded
    // as such, so no later pass deletes it again.
    const cleanup = recordRetiredResourceAttempt(
      read.cleanup,
      resource,
      marked,
      outcome,
      now,
      { retained: outcome.kind === 'deleted' && !prune },
    );
    if (cleanup === null) return false;
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: worktreeId },
      data: {
        provisioningProgress: withRetiredCleanup(
          row.provisioningProgress,
          cleanup,
        ),
        ...(prune ? prunedList(row, resource) : {}),
      },
    });
    if (updated.count !== 1) return false;
    if (prune && resource.kind === 'sandbox') {
      // The deleted sandbox's checkpoint ref stays the purge's to delete.
      for (const entry of journals) {
        await tx.cloudWorktreeRepository.update({
          where: { id: entry.id },
          data: {
            checkpointRefCleanup: journalJson(
              trackCheckpointRefs(entry.journal, [resource.id]),
            ),
          },
        });
      }
    }
    return true;
  });
}

/** Core's answer to one delete, as the mark records it. */
async function deleteRetiredResource(
  deps: CloudWorktreeRetiredCleanupDependencies,
  coreContextAccountId: string,
  resource: RetiredResource,
  signal: AbortSignal,
): Promise<RetiredCleanupAttempt> {
  try {
    const result =
      resource.kind === 'sandbox'
        ? await deps.core.deleteSandbox(coreContextAccountId, resource.id, {
            signal,
          })
        : await deps.core.deleteAgentSession(
            coreContextAccountId,
            resource.id,
            { signal },
          );
    return result.complete
      ? { kind: 'deleted' }
      : { kind: 'failed', reason: 'delete-incomplete' };
  } catch (error) {
    // A confirmed 404: Core no longer knows it, which is what a delete wants.
    if (
      error instanceof CoreApiError &&
      error.status === 404 &&
      error.code !== CORE_CONTRACT_VIOLATION
    ) {
      return { kind: 'deleted' };
    }
    if (signal.aborted) return { kind: 'failed', reason: 'delete-timed-out' };
    return {
      kind: 'failed',
      reason:
        error instanceof CoreApiError && error.status >= 500
          ? 'core-unavailable'
          : 'delete-failed',
    };
  }
}

/** Records one attempt's outcome; a failure to record is only logged. */
async function recordOutcome(
  deps: CloudWorktreeRetiredCleanupDependencies,
  worktreeId: number,
  marked: MarkedRetiredResource,
  outcome: RetiredCleanupAttempt,
): Promise<boolean> {
  try {
    return await recordRetiredWorktreeResourceOutcome(
      worktreeId,
      marked,
      outcome,
      deps.now(),
    );
  } catch (error) {
    // The mark stays `deleting`: the delete is retried once it is stale.
    log.warn('retired worktree resource outcome not recorded', {
      worktreeId,
      kind: marked.resource.kind,
      id: marked.resource.id,
      error: errorMessage(error),
    });
    return false;
  }
}

/**
 * Deletes the live worktree's retired resources that nothing can adopt back
 * any more, within `deadlineMs`: only the deletes that fit are marked (under
 * the locks), each Core delete is aborted at the deadline, and none starts
 * with less than `DELETE_ESTIMATE_MS` left (a mark left `deleting` costs no
 * attempt, goes stale and is retried by a later pass). Best effort per
 * resource; every failure stays retired for a later pass or the purge.
 */
export async function cleanupRetiredWorktreeResources(
  deps: CloudWorktreeRetiredCleanupDependencies,
  worktreeId: number,
  options: { readonly deadlineMs: number },
): Promise<RetiredWorktreeCleanupOutcome> {
  const fits = Math.floor(
    (options.deadlineMs - deps.now().getTime()) / DELETE_ESTIMATE_MS,
  );
  if (fits <= 0) return { deleted: 0, failed: 0 };
  const marking = await markRetiredWorktreeResources(
    worktreeId,
    deps.now(),
    fits,
  );
  if (marking === null) return { deleted: 0, failed: 0 };
  let deleted = 0;
  let failed = 0;
  for (const marked of marking.marked) {
    const left = options.deadlineMs - deps.now().getTime();
    // Too little time left: the marks not started count nothing and are
    // retried once stale.
    if (left < DELETE_ESTIMATE_MS) break;
    const outcome = await deleteRetiredResource(
      deps,
      marking.coreContextAccountId,
      marked.resource,
      // Node's timers refuse a fractional delay.
      AbortSignal.timeout(Math.floor(left)),
    );
    const recorded = await recordOutcome(deps, worktreeId, marked, outcome);
    if (outcome.kind === 'deleted') {
      deleted += 1;
      continue;
    }
    failed += 1;
    log.warn('retired worktree resource not deleted', {
      worktreeId,
      kind: marked.resource.kind,
      id: marked.resource.id,
      attempt: marked.attempt,
      reason: outcome.reason,
      recorded,
    });
  }
  return { deleted, failed };
}
