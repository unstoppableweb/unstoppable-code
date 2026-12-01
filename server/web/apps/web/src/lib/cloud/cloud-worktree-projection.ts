import { cloudWorktreeCombineStatusOf } from './cloud-worktree-combine-contracts';
import {
  projectWorktreeSetup,
  projectRepositorySetup,
} from './cloud-worktree-setup-status';
// ---------------------------------------------------------------------------
// Cloud worktree projection (REG-3022). Server-only.
//
// Projects a stored worktree row (`WorktreeRow`: the worktree with its
// repositories and their project-repository identity) to the browser DTO.
// Kept apart from the worktree service so the chat service's listings (A9)
// can project rows without importing the provisioning saga.
//
// - Lifecycle is derived from `archivedAt` / `expiresAt` / `purgedAt`, as for
//   chats and projects; `state` only tracks provisioning and the VM.
// - `stateError` carries the fixed copy of its code, never a stored or
//   provider message. Checkout failures carry a sanitized `checkoutError`;
//   confirmed script exits have their own `setup` diagnostic on a READY row.
// - Persisted JSON (archive progress, checkpoint receipts, archive outcomes)
//   is read through its fail-closed parser: anything unreadable projects as
//   absent.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import {
  CLOUD_PULL_REQUEST_CHECK_STATUSES,
  CLOUD_PULL_REQUEST_STATES,
  isCloudWorktreeErrorCode,
  type CloudWorktreeDto,
  type CloudWorktreeLifecycle,
  type CloudWorktreeRepositoryDto,
  type CloudWorktreeSummaryDto,
} from './cloud-worktree-contracts';
import {
  CLOUD_WORKTREE_ERROR_COPY,
  CLOUD_WORKTREE_ERROR_RETRYABLE,
} from './cloud-worktree-errors';
import {
  parseCloudWorktreeArchiveProgress,
  parseCloudWorktreeRecoveryProgress,
} from './cloud-worktree-jobs';
import {
  parseCloudWorktreeArchiveOutcome,
  parseCloudWorktreeCheckpointReceipt,
} from './cloud-worktree-spec';
import { cloudWorktreeFirstMessageDto } from './cloud-worktree-first-message';
import type { WorktreeRow } from './cloud-worktree-store';

export function cloudWorktreeLifecycle(row: {
  readonly archivedAt: Date | null;
  readonly expiresAt: Date | null;
  readonly purgedAt: Date | null;
}): CloudWorktreeLifecycle {
  if (row.purgedAt !== null) return 'purged';
  if (row.archivedAt === null) return 'active';
  return row.expiresAt === null ? 'archived' : 'deleted';
}

function epochMs(value: Date | null): number | null {
  return value === null ? null : value.getTime();
}

// `LastPullRequestV1` as stored, without its version; extra fields dropped.
const lastPullRequestSchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.enum(CLOUD_PULL_REQUEST_STATES),
  baseBranch: z.string(),
  headSha: z.string(),
  observedAt: z.string(),
  title: z.string().optional(),
  checkStatus: z.enum(CLOUD_PULL_REQUEST_CHECK_STATUSES).optional(),
  repoId: z.string().optional(),
  repoName: z.string().optional(),
});

/** The stored last pull request, or null when absent or unreadable. */
function lastPullRequestDto(
  value: unknown,
): CloudWorktreeRepositoryDto['lastPullRequest'] {
  if (typeof value !== 'object' || value === null) return null;
  if (Reflect.get(value, 'v') !== 1) return null;
  const parsed = lastPullRequestSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function repositoryDto(
  repository: WorktreeRow['repositories'][number],
): CloudWorktreeRepositoryDto {
  const receipt = parseCloudWorktreeCheckpointReceipt(
    repository.lastCheckpointReceipt,
  );
  const outcome = parseCloudWorktreeArchiveOutcome(
    repository.lastArchiveOutcome,
  );
  const identity = repository.cloudWorkspaceRepository;
  return {
    externalId: repository.externalId,
    workspaceRepositoryId: identity.externalId,
    // The current sandbox's own mount (Core's git `repoId`), not the
    // template project id the checkout override named.
    repoId: repository.coreRepoId,
    fullName: `${identity.ownerLogin}/${identity.repoName}`,
    branchName: repository.branchName,
    baseBranch: repository.baseBranch,
    baseSha: repository.baseSha,
    headSha: repository.headSha,
    upstreamRef: repository.upstreamRef,
    checkoutState: repository.checkoutState,
    checkoutError:
      repository.checkoutErrorCode === null
        ? null
        : {
            code: repository.checkoutErrorCode,
            message: repository.checkoutErrorMessage ?? '',
          },
    // The latest archive decision (C2). A skip never replaces the receipt
    // below, which stays the (older) recovery point.
    lastArchiveOutcome:
      outcome === null
        ? null
        : {
            attempt: outcome.attempt,
            outcome: outcome.outcome,
            code: outcome.code,
            recordedAtMs: Date.parse(outcome.recordedAt),
            ...(outcome.teardown === undefined
              ? {}
              : {
                  teardown: {
                    outcome: outcome.teardown.outcome,
                    reason: outcome.teardown.reason,
                    exitCode: outcome.teardown.exitCode,
                  },
                }),
          },
    checkpoint:
      receipt === null
        ? null
        : {
            outcome: receipt.outcome,
            checkpointSha: receipt.checkpointSha,
            ref: receipt.ref,
            recordedAtMs: Date.parse(receipt.recordedAt),
          },
    lastPullRequest: lastPullRequestDto(repository.lastPullRequest),
  };
}

/**
 * Why a FAILED worktree's setup failed: the fixed copy of its code, never a
 * stored or provider message. Null in any other state. The retained listing
 * (C1) explains a cancelled setup with it too.
 */
export function cloudWorktreeStateError(row: {
  readonly state: CloudWorktreeDto['state'];
  readonly stateErrorCode: string | null;
}): CloudWorktreeDto['stateError'] {
  const code = row.stateErrorCode;
  if (row.state !== 'FAILED' || !isCloudWorktreeErrorCode(code)) return null;
  return {
    code,
    message: CLOUD_WORKTREE_ERROR_COPY[code],
    retryable: CLOUD_WORKTREE_ERROR_RETRYABLE[code],
  };
}

function archive(row: WorktreeRow): CloudWorktreeDto['archive'] {
  if (row.state !== 'ARCHIVING' || row.archiveStep === null) return null;
  const progress = parseCloudWorktreeArchiveProgress(row.archiveProgress);
  return {
    attempt: row.archiveAttempt,
    step: row.archiveStep,
    block:
      progress !== null && progress.attempt === row.archiveAttempt
        ? (progress.block ?? null)
        : null,
  };
}

/**
 * The worktree's loss, rebuild and pending verification (C3). `needed` is the
 * sticky marker only a verification sets, on a confirmed loss: its
 * `verification` is `verified`. A worktree restored from its archive (still
 * ARCHIVED, no longer in the trash) runs again only once a verification read
 * its checkout, which waits for an explicit wake while its sandbox sleeps:
 * `needed` false and `verification` `deferred`. Anything else is `unknown`.
 * `scope` names the repositories a rebuild restores; the block is the running
 * recovery's, waiting for the user's retry or cancel. A `checkpointAvailable`
 * false means only an explicit pushed-branch or base recovery is possible;
 * the repositories' `checkpoint` and `lastArchiveOutcome` disclose how old
 * the saved checkpoint is.
 */
function recovery(
  row: WorktreeRow,
  repositories: readonly CloudWorktreeRepositoryDto[],
): CloudWorktreeDto['recovery'] {
  const needed = row.sandboxRecoveryNeededAt !== null;
  const inProgress = row.recoveryProgress !== null;
  const unverified =
    !needed &&
    !inProgress &&
    row.state === 'ARCHIVED' &&
    row.archivedAt === null;
  if (!needed && !inProgress && !unverified) return null;
  const progress = inProgress
    ? parseCloudWorktreeRecoveryProgress(row.recoveryProgress)
    : null;
  return {
    needed,
    errorCode: row.sandboxRecoveryErrorCode,
    scope: repositories.map((repository) => repository.externalId),
    checkpointAvailable:
      repositories.length > 0 &&
      repositories.every((repository) => repository.checkpoint !== null),
    inProgress,
    block: progress?.block ?? null,
    verification: needed ? 'verified' : unverified ? 'deferred' : 'unknown',
  };
}

/**
 * The summary of one worktree of the project `workspaceExternalId`: the DTO
 * without its chat ids, which listings and a chat's own read do not carry.
 */
export function toCloudWorktreeSummaryDto(
  row: WorktreeRow,
  workspaceExternalId: string,
): CloudWorktreeSummaryDto {
  const repositories = row.repositories.map((repository) => ({
    ...repositoryDto(repository),
    setup: projectRepositorySetup(row, repository.externalId),
  }));
  return {
    externalId: row.externalId,
    workspaceId: workspaceExternalId,
    label: row.label,
    hidden: row.hidden,
    state: row.state,
    stateError: cloudWorktreeStateError(row),
    setup: projectWorktreeSetup(row),
    firstMessage: cloudWorktreeFirstMessageDto(
      row.firstMessage,
      row.rootChatExternalId,
    ),
    lifecycle: cloudWorktreeLifecycle(row),
    lifecycleRevision: row.lifecycleRevision,
    revision: row.revision,
    createdAtMs: row.createdAt.getTime(),
    lastActivityAtMs: epochMs(row.lastActivityAt),
    archivedAtMs: epochMs(row.archivedAt),
    expiresAtMs: epochMs(row.expiresAt),
    coreSandboxId: row.coreSandboxId,
    sandboxRevision: row.sandboxRevision,
    repositories,
    archive: archive(row),
    recovery: recovery(row, repositories),
    ...activeCombine(row),
  };
}

/** Add repository: the unfinished combine, named only while there is one. */
function activeCombine(
  row: WorktreeRow,
): Pick<CloudWorktreeSummaryDto, 'activeCombine'> {
  const active = row.activeCombine;
  return active == null
    ? {}
    : {
        activeCombine: {
          id: active.externalId,
          status: cloudWorktreeCombineStatusOf(active),
        },
      };
}

/**
 * The DTO of one worktree of the project `workspaceExternalId`. `chatIds` are
 * the worktree's live chats, which the caller reads.
 */
export function toCloudWorktreeDto(
  row: WorktreeRow,
  workspaceExternalId: string,
  chatIds: readonly string[],
): CloudWorktreeDto {
  return {
    ...toCloudWorktreeSummaryDto(row, workspaceExternalId),
    chatIds: [...chatIds],
  };
}
