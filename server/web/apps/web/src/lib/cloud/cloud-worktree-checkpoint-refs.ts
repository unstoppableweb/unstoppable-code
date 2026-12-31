import {
  GitHubApiError,
  type GitHubUserRepository,
} from '@/lib/github/app-client';
import type { GitHubCloudAccess } from '@/lib/github/cloud-connection';
import {
  GitHubCloudConnectionError,
  type GitHubCloudErrorCode,
} from '@/lib/github/cloud-connection-errors';
import { loggerFor } from '@/lib/logger';
import type { Prisma } from '../../../generated/client';
import type {
  WorktreePurgeInventory,
  WorktreePurgeRepository,
} from './cloud-worktree-purge-store';
import {
  checkpointRefName,
  dueCheckpointRefs,
  nextCheckpointRefAttempt,
  parseCloudWorktreeCheckpointRefCleanup,
  recordCheckpointRefAttempt,
  trackCheckpointRefs,
  type CheckpointRefAttempt,
  type CloudWorktreeCheckpointRefCleanupV1,
} from './cloud-worktree-ref-cleanup';
import type {
  CloudWorktreeConnectionPort,
  CloudWorktreeGitHubPort,
} from './cloud-worktrees';

const log = loggerFor('cloud-worktree-purge');

export interface CheckpointRefContext {
  readonly now: Date;
  readonly signal: AbortSignal;
  readonly deps: {
    readonly github: Pick<
      CloudWorktreeGitHubPort,
      | 'getRepositoryById'
      | 'deleteRepositoryRef'
      | 'listRepositoryCheckpointRefs'
    >;
    readonly connection: CloudWorktreeConnectionPort;
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function earliest(...dates: readonly (Date | null)[]): Date | null {
  let first: Date | null = null;
  for (const date of dates) {
    if (date !== null && (first === null || date.getTime() < first.getTime())) {
      first = date;
    }
  }
  return first;
}

export interface RepositoryJournal {
  readonly repository: WorktreePurgeRepository;
  journal: CloudWorktreeCheckpointRefCleanupV1;
}

export function trackedJournals(
  inventory: WorktreePurgeInventory,
): readonly RepositoryJournal[] {
  return inventory.repositories.map((repository) => {
    const stored =
      repository.checkpointRefCleanup === null
        ? null
        : parseCloudWorktreeCheckpointRefCleanup(
            repository.checkpointRefCleanup,
          );
    if (repository.checkpointRefCleanup !== null && stored === null) {
      log.warn('cloud worktree checkpoint ref journal unreadable; re-tracked', {
        worktreeId: inventory.worktreeId,
        repositoryId: repository.id,
      });
    }
    return {
      repository,
      journal: trackCheckpointRefs(stored, repository.refSandboxIds),
    };
  });
}

export function journalJson(
  journal: CloudWorktreeCheckpointRefCleanupV1,
): Prisma.InputJsonObject {
  return {
    version: journal.version,
    ...(journal.scope === undefined ? {} : { scope: journal.scope }),
    refs: Object.fromEntries(
      Object.entries(journal.refs).map(([sandboxId, entry]) => [
        sandboxId,
        {
          status: entry.status,
          attempts: entry.attempts,
          lastAttemptAt: entry.lastAttemptAt,
          nextAttemptAt: entry.nextAttemptAt,
          reason: entry.reason,
        },
      ]),
    ),
  };
}

export function journalsJson(
  journals: readonly RepositoryJournal[],
): ReadonlyMap<number, Prisma.InputJsonObject> {
  return new Map(
    journals.map((entry) => [entry.repository.id, journalJson(entry.journal)]),
  );
}

export function nextRefAttempt(
  journals: readonly RepositoryJournal[],
  now: Date,
): Date | null {
  return earliest(
    ...journals.map((entry) => nextCheckpointRefAttempt(entry.journal, now)),
  );
}

function accessOutcome(code: GitHubCloudErrorCode): CheckpointRefAttempt {
  switch (code) {
    case 'github-cloud-disconnected':
      return { kind: 'skipped', reason: 'no-connection' };
    case 'github-cloud-needs-reauth':
      return { kind: 'skipped', reason: 'needs-reauth' };
    case 'github-cloud-needs-install':
    case 'github-cloud-installation-not-visible':
    case 'github-cloud-state-invalid':
      return { kind: 'skipped', reason: 'no-access' };
    case 'github-rate-limited':
      return { kind: 'failed', reason: 'rate-limited' };
    case 'github-unavailable':
    case 'github-cloud-adoption-pending':
    case 'github-cloud-operation-superseded':
      return { kind: 'failed', reason: 'unavailable' };
  }
}

function lookupFailure(error: GitHubApiError): CheckpointRefAttempt {
  switch (error.kind) {
    case 'forbidden':
    case 'not-found':
      return { kind: 'skipped', reason: 'no-access' };
    case 'unauthorized':
      return { kind: 'failed', reason: 'unauthorized' };
    case 'rate-limited':
      return { kind: 'failed', reason: 'rate-limited' };
    default:
      return { kind: 'failed', reason: error.kind };
  }
}

function deleteFailure(error: GitHubApiError): CheckpointRefAttempt {
  if (error.status === 422) return { kind: 'failed', reason: 'rejected' };
  return { kind: 'failed', reason: error.kind };
}

async function markNeedsReauth(
  context: CheckpointRefContext,
  inventory: WorktreePurgeInventory,
  access: GitHubCloudAccess,
): Promise<void> {
  try {
    await context.deps.connection.markGitHubCloudNeedsReauth(
      inventory.ownerUserId,
      access.generation,
      'github-401',
    );
  } catch (error) {
    log.warn('cloud worktree purge could not mark GitHub reauth', {
      worktreeId: inventory.worktreeId,
      error: errorMessage(error),
    });
  }
}

function recordAll(
  entry: RepositoryJournal,
  refs: readonly string[],
  attempt: CheckpointRefAttempt,
  now: Date,
): void {
  for (const sandboxId of refs) {
    entry.journal = recordCheckpointRefAttempt(
      entry.journal,
      sandboxId,
      attempt,
      now,
    );
  }
}

async function verifiedRepository(
  entry: RepositoryJournal,
  inventory: WorktreePurgeInventory,
  access: GitHubCloudAccess,
  context: CheckpointRefContext,
): Promise<GitHubUserRepository | CheckpointRefAttempt> {
  let repository: GitHubUserRepository | null;
  try {
    repository = await context.deps.github.getRepositoryById(
      access.accessToken,
      entry.repository.providerRepoId,
    );
  } catch (error) {
    if (!(error instanceof GitHubApiError)) throw error;
    if (error.kind === 'unauthorized') {
      await markNeedsReauth(context, inventory, access);
    }
    return lookupFailure(error);
  }
  if (repository === null) return { kind: 'skipped', reason: 'no-access' };
  if (repository.archived) {
    return { kind: 'skipped', reason: 'repository-archived' };
  }
  if (repository.permission !== 'write' && repository.permission !== 'admin') {
    return { kind: 'skipped', reason: 'no-write-access' };
  }
  return repository;
}

async function deleteCheckpointRef(
  sandboxId: string,
  repository: GitHubUserRepository,
  inventory: WorktreePurgeInventory,
  access: GitHubCloudAccess,
  context: CheckpointRefContext,
  budget: { remaining: number },
): Promise<{ readonly attempt: CheckpointRefAttempt; readonly stop: boolean }> {
  const legacyRef = checkpointRefName(sandboxId);
  if (legacyRef === null) {
    return { attempt: { kind: 'failed', reason: 'invalid-ref' }, stop: false };
  }
  const immutablePrefix = `canopy/worktrees/${sandboxId}/checkpoints/`;
  try {
    const refs = await context.deps.github.listRepositoryCheckpointRefs(
      access.accessToken,
      repository.owner.login,
      repository.name,
      sandboxId,
    );
    if (refs.length === 0) return { attempt: { kind: 'absent' }, stop: false };
    if (
      refs.some(
        (ref) =>
          ref !== legacyRef &&
          !(
            ref.startsWith(immutablePrefix) &&
            /^[0-9a-f]{40}$/.test(ref.slice(immutablePrefix.length))
          ),
      )
    ) {
      return {
        attempt: { kind: 'failed', reason: 'invalid-ref' },
        stop: false,
      };
    }
    const selected = refs.slice(0, budget.remaining);
    for (const ref of selected) {
      context.signal.throwIfAborted();
      budget.remaining -= 1;
      await context.deps.github.deleteRepositoryRef(
        access.accessToken,
        repository.owner.login,
        repository.name,
        ref,
      );
    }
    if (selected.length < refs.length) {
      return { attempt: { kind: 'pending' }, stop: false };
    }
    const remaining = await context.deps.github.listRepositoryCheckpointRefs(
      access.accessToken,
      repository.owner.login,
      repository.name,
      sandboxId,
    );
    return {
      attempt: { kind: remaining.length === 0 ? 'deleted' : 'pending' },
      stop: false,
    };
  } catch (error) {
    if (!(error instanceof GitHubApiError)) {
      log.error('cloud worktree checkpoint ref delete failed', {
        worktreeId: inventory.worktreeId,
        error: errorMessage(error),
      });
      return { attempt: { kind: 'failed', reason: 'error' }, stop: false };
    }
    if (error.kind === 'unauthorized') {
      await markNeedsReauth(context, inventory, access);
    }
    return {
      attempt: deleteFailure(error),
      stop: error.kind === 'unauthorized' || error.kind === 'rate-limited',
    };
  }
}

const TOKEN_HOLD_MS = 60_000;
const CHECKPOINT_REF_DELETES_PER_PASS = 25;

async function deleteRepositoryRefs(
  entry: RepositoryJournal,
  repository: GitHubUserRepository,
  inventory: WorktreePurgeInventory,
  access: GitHubCloudAccess,
  context: CheckpointRefContext,
  budget: { remaining: number },
): Promise<{ readonly stop: boolean; readonly heldUntil: Date | null }> {
  for (const sandboxId of dueCheckpointRefs(entry.journal, context.now)) {
    if (budget.remaining === 0) break;
    context.signal.throwIfAborted();
    const { attempt, stop } = await deleteCheckpointRef(
      sandboxId,
      repository,
      inventory,
      access,
      context,
      budget,
    );
    entry.journal = recordCheckpointRefAttempt(
      entry.journal,
      sandboxId,
      attempt,
      context.now,
    );
    if (stop) {
      const retry = entry.journal.refs[sandboxId]?.nextAttemptAt ?? null;
      return {
        stop: true,
        heldUntil:
          retry === null
            ? new Date(context.now.getTime() + TOKEN_HOLD_MS)
            : new Date(retry),
      };
    }
  }
  return { stop: false, heldUntil: null };
}

function logFinalFailures(
  inventory: WorktreePurgeInventory,
  journals: readonly RepositoryJournal[],
  now: Date,
): void {
  for (const entry of journals) {
    for (const [sandboxId, ref] of Object.entries(entry.journal.refs)) {
      if (
        ref.status === 'failed' &&
        ref.nextAttemptAt === null &&
        ref.lastAttemptAt === now.toISOString()
      ) {
        log.warn('cloud worktree checkpoint ref cleanup failed for good', {
          worktreeId: inventory.worktreeId,
          repositoryId: entry.repository.id,
          sandboxId,
          attempts: ref.attempts,
          reason: ref.reason,
        });
      }
    }
  }
}

export async function cleanCheckpointRefs(
  inventory: WorktreePurgeInventory,
  journals: readonly RepositoryJournal[],
  context: CheckpointRefContext,
): Promise<{ readonly heldUntil: Date | null }> {
  const due = journals.filter(
    (entry) => dueCheckpointRefs(entry.journal, context.now).length > 0,
  );
  if (due.length === 0) return { heldUntil: null };
  let access: GitHubCloudAccess;
  try {
    access = await context.deps.connection.requireGitHubCloudAccess(
      inventory.ownerUserId,
    );
  } catch (error) {
    if (!(error instanceof GitHubCloudConnectionError)) throw error;
    const attempt = accessOutcome(error.code);
    for (const entry of due) {
      recordAll(
        entry,
        dueCheckpointRefs(entry.journal, context.now),
        attempt,
        context.now,
      );
    }
    logFinalFailures(inventory, journals, context.now);
    return { heldUntil: null };
  }
  let heldUntil: Date | null = null;
  const budget = { remaining: CHECKPOINT_REF_DELETES_PER_PASS };
  for (const entry of due) {
    if (budget.remaining === 0) break;
    context.signal.throwIfAborted();
    const verified = await verifiedRepository(
      entry,
      inventory,
      access,
      context,
    );
    if ('kind' in verified) {
      recordAll(
        entry,
        dueCheckpointRefs(entry.journal, context.now),
        verified,
        context.now,
      );
      continue;
    }
    const deleted = await deleteRepositoryRefs(
      entry,
      verified,
      inventory,
      access,
      context,
      budget,
    );
    if (deleted.stop) {
      heldUntil = deleted.heldUntil;
      break;
    }
  }
  logFinalFailures(inventory, journals, context.now);
  return { heldUntil };
}
