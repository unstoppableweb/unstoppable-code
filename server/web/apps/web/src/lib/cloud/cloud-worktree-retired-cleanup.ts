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

const MAX_DELETES_PER_PASS = 8;
const DELETE_ESTIMATE_MS = 2_000;

export interface CloudWorktreeRetiredCleanupDependencies {
  readonly core: Pick<CoreFacade, 'deleteSandbox' | 'deleteAgentSession'>;
  readonly now: () => Date;
}

export interface RetiredWorktreeCleanupOutcome {
  readonly deleted: number;
  readonly failed: number;
}

export interface MarkedRetiredResource {
  readonly resource: RetiredResource;
  readonly attempt: number;
  readonly markedAt: string;
}

export interface RetiredWorktreeMarking {
  readonly coreContextAccountId: string;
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

function deletableResources(
  row: CleanupRow,
  inUse: ReadonlySet<string>,
): readonly RetiredResource[] {
  const sessionsSettled =
    row.gitCoreSessionId !== null &&
    !row.coreProvisioningClaims.some(isWorktreeGitSessionClaim);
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
    log.warn('retired worktree resource outcome not recorded', {
      worktreeId,
      kind: marked.resource.kind,
      id: marked.resource.id,
      error: errorMessage(error),
    });
    return false;
  }
}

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
    if (left < DELETE_ESTIMATE_MS) break;
    const outcome = await deleteRetiredResource(
      deps,
      marking.coreContextAccountId,
      marked.resource,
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
