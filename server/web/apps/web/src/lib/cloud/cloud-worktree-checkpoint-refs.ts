// ---------------------------------------------------------------------------
// Checkpoint-ref cleanup of a purged worktree (REG-3022 C4, D8). Server-only.
//
// Runs after the worktree's sandboxes are gone (no sandbox can push a ref any
// more), on journals the purge recorded before any GitHub call
// (`cloud-worktree-ref-cleanup.ts`). For each repository it reads the
// repository behind its immutable id with the owner's current GitHub
// connection, requires write access to an unarchived repository, and deletes
// the legacy checkpoint alias and every immutable SHA ref of each owned
// sandbox on the current owner and name. Nothing caller-supplied names the
// repository or the ref. A bounded partial pass stays pending until a complete
// namespace read proves it drained. Missing
// access is a final skip; an outage or a refusal is a bounded failure.
// ---------------------------------------------------------------------------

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

/** What the ref cleanup of one purge pass needs. */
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

/** The earliest of `dates`, ignoring nulls; null when all are. */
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

/** Every repository's journal with every ref source tracked. */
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

/** A ref journal as `checkpoint_ref_cleanup` stores it (also C5's writer). */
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

/** What missing or unusable GitHub access means for a ref. */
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

/** A repository lookup that failed: no access is final, an outage is not. */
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

/**
 * A ref delete that failed. Never success: a refusal (403 after write access
 * was verified, a ruleset's 422, a ref still there) is a bounded failure.
 */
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

/** The repository behind its immutable id, or what failing to read it means. */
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

/**
 * Drains one sandbox's checkpoint namespace of a repository verified by its
 * immutable id. The owner/name come from that answer, never from a stored or
 * caller-supplied value; the ref is derived from the sandbox id here. `stop`
 * when the rest of the repository's refs should wait (the token is revoked
 * or rate-limited).
 */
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
    // A complete second read proves every ref is gone, including a publication
    // that was not in the receipt or the first listing. Partial progress is
    // never recorded as terminal success and never spends a failure attempt.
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

/**
 * How long a token that answered a rate limit (or was revoked) on a ref's
 * final attempt still holds the refs it did not reach: that ref has no retry
 * of its own to wait for, so the first retry delay stands in.
 */
const TOKEN_HOLD_MS = 60_000;
/** Shared by every repository and sandbox namespace in one purge pass. */
const CHECKPOINT_REF_DELETES_PER_PASS = 25;

/**
 * Deletes each due ref of one verified repository, recording each outcome.
 * When the token answers a rate limit (or is revoked), the rest wait: the
 * answer says so (`stop`) and when the token may be used again (that ref's
 * retry, or `TOKEN_HOLD_MS` when that was its final attempt), so the row is
 * not claimed again before it.
 */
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

/** Logs every ref whose cleanup failed for good in this pass. */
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

/**
 * One pass over the due refs of every repository. A connection that cannot
 * be read at all (not a typed GitHub refusal) throws: the refs stay pending
 * and the sweep retries the worktree on its backoff. `heldUntil` is when a
 * rate-limited (or revoked) token may be used again, if one stopped the pass.
 */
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
