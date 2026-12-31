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

export interface OwnedChatWorktree extends CloudExecutionWorktreeTarget {
  readonly lifecycleRevision: number;
}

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
    combining: row.activeCombineId != null,
    lifecycleRevision: row.lifecycleRevision,
  };
}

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

export { staleChatBindingError };

export interface WorktreeExecutionRequest {
  readonly userId: number;
  readonly worktreeId: number;
  readonly kind: WorktreeExecutionClaimKind;
  readonly sandboxId: string;
  readonly lifecycleRevision: number;
  readonly idempotencyKey: string;
}

export interface WorktreeExecutionScope {
  dispatched(): Promise<void>;
  settle(): Promise<void>;
}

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

export async function admitChatWorktreeExecution(
  request: Omit<WorktreeExecutionRequest, 'worktreeId'> & {
    readonly worktreeExternalId: string;
  },
): Promise<WorktreeExecutionScope> {
  const { worktreeExternalId, ...rest } = request;
  const target = await prisma.cloudWorktree.findUnique({
    where: { externalId: worktreeExternalId },
    select: { id: true, cloudWorkspaceId: true },
  });
  if (target === null) throw refusalError('not-found');
  const claimRequest = { ...rest, worktreeId: target.id };
  return scopeOf(target, claimRequest, await admitFresh(target, claimRequest));
}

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
