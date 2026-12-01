// ---------------------------------------------------------------------------
// Repository chat routing (REG-3022 A6). Server-only.
//
// A chat of a repository project runs in exactly one worktree, named by its
// row (`cloud_chats.cloud_worktree_id`), on the sandbox its Core session was
// started on (`bound_core_sandbox_id`). This module holds the pieces the chat
// service composes:
//
// - The worktree columns routing reads, and the `OwnedChat` projection of
//   them: readable whatever the worktree's state, so transcript and history
//   reads keep working on archived and recovering worktrees.
// - The sandbox binding: resolved only while the worktree can execute and the
//   chat's session is bound to its current sandbox. A session bound to a
//   retired sandbox (a rebuild since) has no binding until it is rehomed.
// - The durable execution claim around every turn, chat create, fork and
//   continue dispatch: admitted under the project and worktree locks before
//   Core is called, marked dispatched, settled in `finally`. The archive
//   cannot pass its checkpoint fence while a claim is unsettled (it reaps
//   abandoned ones first); a recovery admits no new claim (its loss marker
//   refuses them) and does not wait for older ones, which ran on the lost
//   sandbox. A handler holding a stale snapshot is re-checked under the
//   locks.
//
// Lock order is the cross-task contract: project → worktree → chat. No lock
// is held across Core I/O. Abandoned claims (a handler that died between
// admission and settle) are reaped by the archive job (C2), not here.
// ---------------------------------------------------------------------------

import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from './cloud-errors';
import {
  cloudExecutionTargetRefusal,
  staleChatBindingError,
  type CloudExecutionWorktreeTarget,
} from './cloud-execution-guard';
import { lockCloudWorkspace } from './cloud-lifecycle-service';
import type { CloudWorkspaceExecutionKind } from './cloud-repository-contracts';
import { CloudWorktreeError } from './cloud-worktree-errors';
import {
  cloudWorktreeRecoveryAdvancing,
  parseWorktreeExecutionClaims,
  type StoredWorktreeExecutionClaim,
  type WorktreeExecutionClaimKind,
} from './cloud-worktree-jobs';
import {
  admitWorktreeExecutionClaimLocked,
  lockCloudWorktree,
  markWorktreeExecutionClaimDispatched,
  settleWorktreeExecutionClaim,
  type WorktreeExecutionClaimAdmission,
  type WorktreeExecutionClaimRefusal,
} from './cloud-worktree-store';

const logger = loggerFor('cloud-worktree-routing');

// ---------------------------------------------------------------------------
// The chat's worktree
// ---------------------------------------------------------------------------

/** The worktree columns chat routing reads. */
export const CHAT_WORKTREE_SELECT = {
  id: true,
  externalId: true,
  cloudWorkspaceId: true,
  state: true,
  coreSandboxId: true,
  archivedAt: true,
  purgedAt: true,
  sandboxRecoveryNeededAt: true,
  recoveryProgress: true,
  lifecycleRevision: true,
  activeCombineId: true,
} as const satisfies Prisma.CloudWorktreeSelect;

export type ChatWorktreeRow = Prisma.CloudWorktreeGetPayload<{
  select: typeof CHAT_WORKTREE_SELECT;
}>;

/**
 * `OwnedChat.worktree`: the execution decision's facts plus the lifecycle
 * revision a claim is admitted against.
 */
export interface OwnedChatWorktree extends CloudExecutionWorktreeTarget {
  readonly lifecycleRevision: number;
}

/**
 * Which Core sandbox key a chat's session files and terminal use (D11):
 * `cloud` on the worktree's sandbox for a repository chat, `harness` for a
 * Cowork chat (its project sandbox, which may still be unbound).
 */
export type OwnedChatSandboxBinding =
  | {
      readonly key: 'cloud';
      readonly coreSandboxId: string;
      readonly worktreeExternalId: string;
    }
  | { readonly key: 'harness'; readonly coreSandboxId: string | null };

export function toOwnedChatWorktree(row: ChatWorktreeRow): OwnedChatWorktree {
  return {
    externalId: row.externalId,
    state: row.state,
    coreSandboxId: row.coreSandboxId,
    archivedAt: row.archivedAt,
    purgedAt: row.purgedAt,
    sandboxRecoveryNeededAt: row.sandboxRecoveryNeededAt,
    recoveryInProgress: row.recoveryProgress !== null,
    recoveryBlocked:
      row.recoveryProgress !== null &&
      !cloudWorktreeRecoveryAdvancing(row.recoveryProgress),
    // Loose: a row read without the column (an older projection) is not combining.
    combining: row.activeCombineId != null,
    lifecycleRevision: row.lifecycleRevision,
  };
}

/**
 * The chat's executable sandbox binding, or null when it has none now: the
 * worktree cannot execute (archived, archiving, provisioning, recovery, no
 * sandbox), the binding is wrong for the project, or the chat's session is
 * bound to a sandbox the worktree no longer uses.
 */
export function chatSandboxBinding(chat: {
  readonly executionKind: CloudWorkspaceExecutionKind;
  readonly workspaceCoreSandboxId: string | null;
  readonly worktree: OwnedChatWorktree | null;
  readonly boundCoreSandboxId: string | null;
}): OwnedChatSandboxBinding | null {
  const { worktree } = chat;
  if (
    cloudExecutionTargetRefusal({
      workspace: { executionKind: chat.executionKind },
      worktree,
    }) !== null
  ) {
    return null;
  }
  if (worktree === null) {
    return { key: 'harness', coreSandboxId: chat.workspaceCoreSandboxId };
  }
  return worktree.coreSandboxId !== null &&
    worktree.coreSandboxId === chat.boundCoreSandboxId
    ? {
        key: 'cloud',
        coreSandboxId: worktree.coreSandboxId,
        worktreeExternalId: worktree.externalId,
      }
    : null;
}

// The refusal for a session bound to a retired sandbox lives with the guard's
// decision table (browser-safe), so the session files and terminal layer can
// raise it without loading this module's persistence graph.
export { staleChatBindingError };

// ---------------------------------------------------------------------------
// Durable execution claims
// ---------------------------------------------------------------------------

export interface WorktreeExecutionRequest {
  readonly userId: number;
  readonly worktreeId: number;
  readonly kind: WorktreeExecutionClaimKind;
  /** The sandbox the operation dispatches to (the chat's bound sandbox). */
  readonly sandboxId: string;
  /** The worktree lifecycle revision the handler read. */
  readonly lifecycleRevision: number;
  /** The Core idempotency key of the operation. */
  readonly idempotencyKey: string;
}

/** One admitted (or replayed) operation, from admission to settle. */
export interface WorktreeExecutionScope {
  /**
   * Records the Core dispatch, immediately before it. When the claim settled
   * meanwhile (its owner finished, or the archive job reaped it), the
   * operation is admitted again first, so a fence raised since refuses it.
   */
  dispatched(): Promise<void>;
  /**
   * Settles the claim this request admitted. A replay that only rode another
   * request's claim leaves it to that request. Best effort: a claim that
   * cannot be settled stays for the archive job's reaper.
   */
  settle(): Promise<void>;
}

/** The typed refusal for a claim the store would not admit. */
function refusalError(
  reason: WorktreeExecutionClaimRefusal,
  operationId?: string,
): Error {
  switch (reason) {
    case 'not-found':
      return new CloudNotFoundError('worktree not found');
    case 'creating':
      return new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    case 'failed':
      return new CloudWorktreeError('cloud-worktree-provisioning-failed');
    case 'archiving':
      return new CloudWorktreeError('cloud-worktree-archiving');
    case 'archived':
      return new CloudWorktreeError('cloud-worktree-archived');
    case 'recovery-needed':
      return new CloudWorktreeError('cloud-worktree-recovery-needed');
    // Retryable: the client keeps the operation and resends it once the
    // rebuild has moved its chat to the new session (REG-3119).
    case 'recovery-in-progress':
      return new CloudWorktreeError('cloud-worktree-recovery-in-progress');
    case 'combining':
      return new CloudWorktreeError(
        'cloud-worktree-combining',
        operationId === undefined ? {} : { details: { operationId } },
      );
    case 'stale-sandbox':
      return staleChatBindingError();
    case 'stale-lifecycle':
      return new CloudLifecycleConflictError(
        'This worktree changed. Reload and try again.',
      );
    case 'claims-full':
      return new CloudWorktreeError('cloud-worktree-capacity', {
        retryAfterSeconds: 2,
        details: { reason: 'operations-in-flight' },
      });
    case 'claims-unreadable':
      return new Error('Cloud worktree execution claims are unreadable.');
  }
}

/** The rows an own-transaction admission locks, in order. */
interface WorktreeLockTarget {
  readonly id: number;
  readonly cloudWorkspaceId: number;
}

async function admitInOwnTransaction(
  target: WorktreeLockTarget,
  request: WorktreeExecutionRequest,
  lifecycleRevision: number,
): Promise<WorktreeExecutionClaimAdmission> {
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, target.cloudWorkspaceId);
    await lockCloudWorktree(tx, target.id, target.cloudWorkspaceId);
    return admitWorktreeExecutionClaimLocked(tx, {
      ...request,
      lifecycleRevision,
      now: new Date(),
    });
  });
}

/**
 * Admits in its own transaction. A lifecycle revision that moved since the
 * handler read it (an archive that was cancelled, a restore) is re-read once:
 * the routing the handler decided on (worktree and sandbox) is re-verified
 * under the locks either way, and every fence is re-checked there.
 */
async function admitFresh(
  target: WorktreeLockTarget,
  request: WorktreeExecutionRequest,
): Promise<Exclude<WorktreeExecutionClaimAdmission, { kind: 'refused' }>> {
  let admission = await admitInOwnTransaction(
    target,
    request,
    request.lifecycleRevision,
  );
  if (admission.kind === 'refused' && admission.reason === 'stale-lifecycle') {
    const current = await prisma.cloudWorktree.findUnique({
      where: { id: target.id },
      select: { lifecycleRevision: true },
    });
    if (current === null) throw refusalError('not-found');
    admission = await admitInOwnTransaction(
      target,
      request,
      current.lifecycleRevision,
    );
  }
  if (admission.kind === 'refused') {
    throw refusalError(admission.reason, admission.operationId);
  }
  return admission;
}

function scopeOf(
  target: WorktreeLockTarget,
  request: WorktreeExecutionRequest,
  first: Exclude<WorktreeExecutionClaimAdmission, { kind: 'refused' }>,
): WorktreeExecutionScope {
  let claim: StoredWorktreeExecutionClaim = first.claim;
  let owned = first.kind === 'admitted';
  const mark = (): Promise<boolean> =>
    markWorktreeExecutionClaimDispatched(target.id, claim.id, new Date());
  return {
    async dispatched(): Promise<void> {
      if (await mark()) return;
      const again = await admitFresh(target, request);
      claim = again.claim;
      owned = again.kind === 'admitted';
      if (await mark()) return;
      throw new CloudLifecycleConflictError(
        'This worktree changed. Reload and try again.',
      );
    },
    async settle(): Promise<void> {
      if (!owned) return;
      try {
        await settleWorktreeExecutionClaim(target.id, claim.id);
      } catch (error) {
        logger.warn('cloud worktree execution claim was not settled', {
          worktreeId: target.id,
          claimId: claim.id,
          kind: claim.kind,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/**
 * Admits an operation on a chat's worktree, named by its externalId, in its
 * own transaction (project lock, then worktree lock). Throws the typed
 * refusal when the worktree cannot execute now, and not found when it is
 * gone.
 */
export async function admitChatWorktreeExecution(
  request: Omit<WorktreeExecutionRequest, 'worktreeId'> & {
    readonly worktreeExternalId: string;
  },
): Promise<WorktreeExecutionScope> {
  const { worktreeExternalId, ...rest } = request;
  // This unlocked read only picks the locks; the worktree lock re-checks
  // the parent (a move throws CloudWorktreeParentMovedError).
  const target = await prisma.cloudWorktree.findUnique({
    where: { externalId: worktreeExternalId },
    select: { id: true, cloudWorkspaceId: true },
  });
  if (target === null) throw refusalError('not-found');
  const claimRequest = { ...rest, worktreeId: target.id };
  return scopeOf(target, claimRequest, await admitFresh(target, claimRequest));
}

/**
 * Admits an operation inside the caller's transaction, which already holds
 * the project lock and then the worktree lock (`readWorktreeLocked`). Used
 * where the claim must commit with the chat row it covers.
 */
export async function admitWorktreeExecutionLocked(
  tx: Prisma.TransactionClient,
  worktree: { readonly cloudWorkspaceId: number },
  request: WorktreeExecutionRequest,
): Promise<WorktreeExecutionScope> {
  const admission = await admitWorktreeExecutionClaimLocked(tx, {
    ...request,
    now: new Date(),
  });
  if (admission.kind === 'refused') {
    throw refusalError(admission.reason, admission.operationId);
  }
  return scopeOf(
    { id: request.worktreeId, cloudWorkspaceId: worktree.cloudWorkspaceId },
    request,
    admission,
  );
}

/**
 * The worktree re-read under its row lock (the caller holds the project
 * lock), for a decision that must not trust the handler's snapshot. Not
 * found unless it is a live member of `workspaceId`.
 */
export async function readWorktreeLocked(
  tx: Prisma.TransactionClient,
  worktreeId: number,
  workspaceId: number,
): Promise<ChatWorktreeRow> {
  await lockCloudWorktree(tx, worktreeId, workspaceId);
  const row = await tx.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: CHAT_WORKTREE_SELECT,
  });
  if (
    row === null ||
    row.purgedAt !== null ||
    row.cloudWorkspaceId !== workspaceId
  ) {
    throw new CloudNotFoundError('worktree not found');
  }
  return row;
}

/** An unsettled claim of this kind and key, without a lock: a replay probe. */
export async function hasUnsettledWorktreeExecution(
  worktreeId: number,
  kind: WorktreeExecutionClaimKind,
  idempotencyKey: string,
): Promise<boolean> {
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: worktreeId },
    select: { executionClaims: true },
  });
  if (row === null) return false;
  return (parseWorktreeExecutionClaims(row.executionClaims) ?? []).some(
    (claim) => claim.kind === kind && claim.idempotencyKey === idempotencyKey,
  );
}
