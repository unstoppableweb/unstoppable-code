import { randomUUID } from 'node:crypto';
import {
  computeRetentionExpiryMs,
  retainedItemStateOf,
  type RetainedItemState,
} from '@canopy/protocol/archive-retention';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { loggerFor } from '@/lib/logger';
import type { Prisma } from '../../../generated/client';
import {
  attachCloudItemGroupMemberLocked,
  removeCloudItemGroupMemberLocked,
} from './cloud-item-group-store';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from './cloud-errors';

import {
  createCloudProvisioningClaim,
  sameCloudProvisioningIdentity,
} from './cloud-provisioning-claim';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import {
  CLOUD_WORKTREE_ERROR_DETAIL_MAX_IDS,
  type CloudWorktreeDto,
  type CloudWorktreeState,
} from './cloud-worktree-contracts';
import {
  CloudWorktreeError,
  cloudWorktreeChanged,
} from './cloud-worktree-errors';
import { parseWorktreeExecutionClaims } from './cloud-worktree-jobs';
import { cloudWorktreeStateError } from './cloud-worktree-projection';
import {
  assertWorkspaceNotCombining,
  assertWorktreeNotCombiningLocked,
  assertWorktreeRootSlotLocked,
  lockCloudWorktree,
  tombstoneProjectWorktreesLocked,
  tombstoneWorktreeLocked,
  writeWorktreeLifecycleLocked,
  type WorktreeLifecycleWrite,
} from './cloud-worktree-store';
import { CLOUD_WORKSPACE_REVISION_BUMP } from '@/lib/cloud/cloud-workspace-revision';
import { deleteDelegationTrees } from '@/lib/llm-proxy/delegation-tree-budget';

export { CloudLifecycleConflictError } from './cloud-errors';
export { lockCloudWorkspace };
export type CloudLifecycleState = 'active' | 'archived' | 'deleted' | 'purged';
export interface RetainedItem {
  readonly externalId: string;
  readonly title: string;
  readonly workspaceExternalId: string;
  readonly workspaceName: string;
  readonly state: RetainedItemState;
  readonly archivedAtMs: number;
  readonly expiresAtMs: number | null;
}
export interface RetainedItems {
  readonly workspaces: readonly RetainedItem[];
  readonly chats: readonly RetainedItem[];
}
/**
 * A retained repository worktree (REG-3022). It is the task owner of a
 * repository project: its chats are never listed beside it.
 */
export interface RetainedWorktreeItem extends RetainedItem {
  /** The revision a restore, delete or purge of it is fenced by. */
  readonly lifecycleRevision: number;
  /**
   * Its provisioning/VM state. ARCHIVED once the archive job finished;
   * CREATING, FAILED or READY when its unfinished setup was cancelled.
   */
  readonly worktreeState: CloudWorktreeState;
  /**
   * True when it was retained by cancelling an unfinished setup: nothing was
   * checkpointed, so it holds no saved changes to recover.
   */
  readonly checkpointUnavailable: boolean;
  /** Why its setup failed (fixed copy), when it did. */
  readonly stateError: CloudWorktreeDto['stateError'];
}
/**
 * A retained project or task with the revision its lifecycle writes compare
 * against (CAN-6109): a project's aggregate `revision`, a task's
 * `lifecycleRevision`.
 */
export interface RevisionedRetainedItem extends RetainedItem {
  readonly revision: number;
}
/** What the retained listing answers: chats, projects and worktrees. */
export interface CloudRetainedItems extends RetainedItems {
  readonly workspaces: readonly RevisionedRetainedItem[];
  readonly chats: readonly RevisionedRetainedItem[];
  readonly worktrees: readonly RetainedWorktreeItem[];
}
export interface CloudTrashTarget {
  readonly kind: 'chat' | 'workspace' | 'worktree';
  readonly externalId: string;
}
type Workspace = Prisma.CloudWorkspaceGetPayload<{
  include: { account: true };
}>;
type Chat = Prisma.CloudChatGetPayload<Record<string, never>>;

/** A worktree as its lifecycle change re-reads it, with its project. */
const LIFECYCLE_WORKTREE_INCLUDE = {
  cloudWorkspace: { include: { account: true } },
} as const satisfies Prisma.CloudWorktreeInclude;

export type LifecycleWorktree = Prisma.CloudWorktreeGetPayload<{
  include: typeof LIFECYCLE_WORKTREE_INCLUDE;
}>;
function stateOf(row: {
  archivedAt: Date | null;
  expiresAt: Date | null;
  purgedAt: Date | null;
}): CloudLifecycleState {
  if (row.purgedAt !== null) return 'purged';
  if (row.archivedAt === null) return 'active';
  return row.expiresAt === null ? 'archived' : 'deleted';
}
function assertTransition(
  row: {
    archivedAt: Date | null;
    expiresAt: Date | null;
    purgedAt: Date | null;
  },
  state: CloudLifecycleState,
): boolean {
  const current = stateOf(row);
  if (current === state) return false;
  if (current === 'purged') throw new CloudNotFoundError('item not found');
  if (current === 'active' && state === 'purged')
    throw new CloudLifecycleConflictError('Archive or delete the item first.');
  return true;
}

/**
 * Called in the transaction that purges these chats, before `purgedAt` is
 * written: the delegation trees their sessions, current and superseded, are
 * roots of go with them (CAN-6297 left this to CAN-6298).
 */
async function deleteDelegationTreesOfPurgedChats(
  tx: Prisma.TransactionClient,
  chats: Prisma.CloudChatWhereInput,
): Promise<void> {
  const rows = await tx.cloudChat.findMany({
    where: { ...chats, purgedAt: null },
    select: {
      coreAgentSessionId: true,
      coreSessionHistory: { select: { coreAgentSessionId: true } },
    },
  });
  await deleteDelegationTrees(
    tx,
    rows.flatMap((row) => [
      row.coreAgentSessionId,
      ...row.coreSessionHistory.map((session) => session.coreAgentSessionId),
    ]),
  );
}

/** Caller holds the workspace lock; optional due check protects stale cron/confirmation selections. */
export async function transitionChatLifecycleLocked(
  tx: Prisma.TransactionClient,
  row: Chat,
  workspace: Workspace,
  state: CloudLifecycleState,
  now: Date,
): Promise<boolean> {
  if (!assertTransition(row, state)) return false;
  if (row.taskChatExternalId !== null)
    throw new CloudLifecycleConflictError(
      'Change the task lifecycle from its main chat.',
    );
  await removeCloudItemGroupMemberLocked(tx, workspace, row.externalId);
  const membership: Prisma.CloudChatWhereInput = {
    workspaceId: row.workspaceId,
    OR: [{ id: row.id }, { taskChatExternalId: row.externalId }],
  };
  if (state === 'purged') {
    await deleteDelegationTreesOfPurgedChats(tx, membership);
    await tx.cloudChat.updateMany({
      where: { ...membership, archivedAt: null },
      data: { archivedAt: now },
    });
    await tx.cloudChat.updateMany({
      where: { ...membership, purgedAt: null },
      data: { purgedAt: now },
    });
    return true;
  }
  const first = row.archivedAt === null;
  const retentionGroupId = first ? randomUUID() : row.retentionGroupId;
  const where: Prisma.CloudChatWhereInput = {
    ...membership,
    purgedAt: null,
    ...(first
      ? { archivedAt: null }
      : retentionGroupId !== null
        ? { retentionGroupId }
        : { archivedAt: row.archivedAt }),
  };
  const data: Prisma.CloudChatUpdateManyMutationInput =
    state === 'active'
      ? {
          archivedAt: null,
          expiresAt: null,
          retentionGroupId: null,
          usageSettledAt: null,
          lifecycleRevision: { increment: 1 },
        }
      : {
          archivedAt: row.archivedAt ?? now,
          expiresAt:
            state === 'deleted'
              ? new Date(
                  computeRetentionExpiryMs(
                    now.getTime(),
                    workspace.deletionRetentionDays,
                  ),
                )
              : null,
          ...(first ? { retentionGroupId } : {}),
        };
  await tx.cloudChat.updateMany({ where, data });
  return true;
}
/**
 * Caller holds the project lock. A project is archived or deleted only once
 * each of its worktrees is archived or its setup cancelled (REG-3022): its
 * sandbox and unsaved changes are the worktree's own archive's to settle, so
 * the project never fans out a hidden archive or checkpoint. Refused with
 * `cloud-worktree-archive-pending`, naming the worktrees to act on.
 */
async function assertWorktreesRetainedLocked(
  tx: Prisma.TransactionClient,
  workspaceId: number,
): Promise<void> {
  const unretained = await tx.cloudWorktree.findMany({
    where: { cloudWorkspaceId: workspaceId, archivedAt: null, purgedAt: null },
    select: { externalId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: CLOUD_WORKTREE_ERROR_DETAIL_MAX_IDS,
  });
  if (unretained.length === 0) return;
  throw new CloudWorktreeError('cloud-worktree-archive-pending', {
    details: {
      reason: 'worktrees-unarchived',
      worktreeIds: unretained.map((row) => row.externalId),
    },
  });
}

/**
 * Caller holds the project lock. A project's own archive, expiry and restore
 * never rewrite a worktree or chat beneath it: those inherit reachability
 * through the project, so a child deleted on its own keeps its deadline and
 * stays deleted after the project's restore. Only the purge reaches down: it
 * tombstones every worktree and every chat, closed tabs included.
 */
export async function transitionWorkspaceLifecycleLocked(
  tx: Prisma.TransactionClient,
  workspace: Workspace,
  state: CloudLifecycleState,
  now: Date,
): Promise<boolean> {
  if (!assertTransition(workspace, state)) return false;
  // Neither the source nor the destination of an unfinished combine moves.
  await assertWorkspaceNotCombining(tx, workspace.id);
  if (state === 'archived' || state === 'deleted') {
    await assertWorktreesRetainedLocked(tx, workspace.id);
  }
  if (state === 'purged') {
    await removeCloudItemGroupMemberLocked(tx, workspace);
    // Project → worktrees → chats: the contract's lock order.
    await tombstoneProjectWorktreesLocked(tx, workspace.id, now);
    await deleteDelegationTreesOfPurgedChats(tx, {
      workspaceId: workspace.id,
    });
    await tx.cloudChat.updateMany({
      where: { workspaceId: workspace.id, archivedAt: null },
      data: { archivedAt: now },
    });
    await tx.cloudChat.updateMany({
      where: { workspaceId: workspace.id, purgedAt: null },
      data: { purgedAt: now },
    });
  } else if (state === 'active') {
    await tx.cloudChat.updateMany({
      where: { workspaceId: workspace.id, archivedAt: null, purgedAt: null },
      data: { usageSettledAt: null },
    });
  }
  await tx.cloudWorkspace.updateMany({
    where: { id: workspace.id, purgedAt: null },
    data:
      state === 'active'
        ? {
            archivedAt: null,
            expiresAt: null,
            lifecycleRevision: { increment: 1 },
            ...CLOUD_WORKSPACE_REVISION_BUMP,
          }
        : {
            archivedAt: workspace.archivedAt ?? now,
            ...CLOUD_WORKSPACE_REVISION_BUMP,
            ...(state === 'purged'
              ? { purgedAt: now }
              : {
                  expiresAt:
                    state === 'deleted'
                      ? new Date(
                          computeRetentionExpiryMs(
                            now.getTime(),
                            workspace.deletionRetentionDays,
                          ),
                        )
                      : null,
                }),
          },
  });
  return true;
}

/**
 * `expectedRevision` (CAN-6109), when given, must equal the task's
 * `lifecycleRevision` under its project lock; a repeat of the state it is
 * already in is a no-op whatever revision the caller saw. Answers whether it
 * wrote.
 */
export async function setChatLifecycle(
  userId: number,
  chatExternalId: string,
  state: CloudLifecycleState,
  options: { readonly expectedRevision?: number } = {},
): Promise<boolean> {
  const wrote = await prisma.$transaction((tx) =>
    setChatLifecycleIn(tx, userId, chatExternalId, state, options),
  );
  // The retired chat's delegates stop once the change committed (CAN-6301),
  // outside the transaction; a repeat retries a stop that failed. Loaded
  // lazily: the delegation module reaches the chat service, which imports
  // this one.
  if (state !== 'active')
    await (
      await import('./cloud-managed-delegation')
    ).stopDelegatesOfRetiredChat(userId, chatExternalId, 'task');
  return wrote;
}

/**
 * `setChatLifecycle` in the caller's transaction (a keyed web core change).
 * `workspaceExternalId`, when given, must still name the chat's project under
 * its lock: a chat a combine moved since the caller read it is not found.
 */
export async function setChatLifecycleIn(
  tx: Prisma.TransactionClient,
  userId: number,
  chatExternalId: string,
  state: CloudLifecycleState,
  {
    expectedRevision,
    workspaceExternalId,
  }: {
    readonly expectedRevision?: number;
    readonly workspaceExternalId?: string;
  } = {},
): Promise<boolean> {
  if (!isUuid(chatExternalId)) throw new CloudNotFoundError('chat not found');
  const candidate = await tx.cloudChat.findUnique({
    where: { externalId: chatExternalId },
    select: { workspaceId: true },
  });
  if (!candidate) throw new CloudNotFoundError('chat not found');
  await lockCloudWorkspace(tx, candidate.workspaceId);
  const workspace = await tx.cloudWorkspace.findUnique({
    where: { id: candidate.workspaceId },
    include: { account: true },
  });
  const row = await tx.cloudChat.findUnique({
    where: { externalId: chatExternalId },
  });
  if (
    !workspace ||
    !row ||
    workspace.account.userId !== userId ||
    (workspaceExternalId !== undefined &&
      workspace.externalId !== workspaceExternalId) ||
    row.workspaceId !== workspace.id ||
    row.provisioningState !== 'READY' ||
    workspace.installedFromTemplateClaimToken !== null
  )
    throw new CloudNotFoundError('chat not found');
  if (row.purgedAt !== null && state === 'purged') return false;
  if (workspace.purgedAt !== null)
    throw new CloudNotFoundError('chat not found');
  if (workspace.archivedAt !== null && state === 'active')
    throw new CloudLifecycleConflictError('Restore the project first.');
  if (
    expectedRevision !== undefined &&
    stateOf(row) !== state &&
    row.lifecycleRevision !== expectedRevision
  )
    throw new CloudLifecycleConflictError('chat changed');
  await assertWorktreeChatLifecycleLocked(tx, row, state);
  return transitionChatLifecycleLocked(tx, row, workspace, state, new Date());
}

/**
 * The worktree half of a chat lifecycle change (REG-3022), a compatibility
 * guard for the chat endpoints: the caller holds the project lock; this takes
 * the worktree lock (project → worktree → chat) and re-reads it. A chat's
 * lifecycle stays the chat's (a closed tab or task may be deleted, purged or
 * reopened), but it never stands in for the worktree's:
 *
 * - Archiving or deleting a worktree's live task is what an old client sends
 *   to archive the worktree. It would leave the sandbox running behind a
 *   worktree that looks archived, so it is refused with the worktree to
 *   archive instead (its archive saves the changes first).
 * - A chat is reopened only into a live worktree that is not being archived,
 *   and a task only into a free root slot (at most one live task, R23b).
 */
async function assertWorktreeChatLifecycleLocked(
  tx: Prisma.TransactionClient,
  chat: Chat,
  state: CloudLifecycleState,
): Promise<void> {
  if (chat.cloudWorktreeId === null) return;
  await lockCloudWorktree(tx, chat.cloudWorktreeId, chat.workspaceId);
  const worktree = await tx.cloudWorktree.findUnique({
    where: { id: chat.cloudWorktreeId },
    select: {
      id: true,
      externalId: true,
      cloudWorkspaceId: true,
      state: true,
      archivedAt: true,
      purgedAt: true,
    },
  });
  if (
    worktree === null ||
    worktree.purgedAt !== null ||
    worktree.cloudWorkspaceId !== chat.workspaceId
  ) {
    throw new CloudNotFoundError('chat not found');
  }
  const task = chat.taskChatExternalId === null;
  if (state === 'active') {
    if (worktree.archivedAt !== null) {
      throw new CloudWorktreeError('cloud-worktree-archived');
    }
    if (worktree.state === 'ARCHIVING') {
      throw new CloudWorktreeError('cloud-worktree-archiving');
    }
    if (task && chat.archivedAt !== null) {
      await assertWorktreeRootSlotLocked(tx, worktree.id, chat.externalId);
    }
    return;
  }
  if (
    state !== 'purged' &&
    task &&
    chat.archivedAt === null &&
    worktree.archivedAt === null
  ) {
    if (worktree.state === 'ARCHIVING') {
      throw new CloudWorktreeError('cloud-worktree-archiving');
    }
    throw new CloudWorktreeError('cloud-worktree-archive-first', {
      details: {
        reason: 'worktree-archive-required',
        worktreeIds: [worktree.externalId],
      },
    });
  }
}
/**
 * `expectedRevision` (CAN-4158), when given, must equal the project's
 * aggregate `revision` under its lock; a repeat of the state it is already
 * in is a no-op whatever revision the caller saw. Answers whether it wrote.
 */
export function setWorkspaceLifecycle(
  userId: number,
  externalId: string,
  state: CloudLifecycleState,
  options: { readonly expectedRevision?: number } = {},
): Promise<boolean> {
  return prisma.$transaction((tx) =>
    setWorkspaceLifecycleIn(tx, userId, externalId, state, options),
  );
}

/** `setWorkspaceLifecycle` in the caller's transaction (a keyed web core restore). */
export async function setWorkspaceLifecycleIn(
  tx: Prisma.TransactionClient,
  userId: number,
  externalId: string,
  state: CloudLifecycleState,
  { expectedRevision }: { readonly expectedRevision?: number } = {},
): Promise<boolean> {
  if (!isUuid(externalId)) throw new CloudNotFoundError('workspace not found');
  const candidate = await tx.cloudWorkspace.findUnique({
    where: { externalId },
    select: { id: true },
  });
  if (!candidate) throw new CloudNotFoundError('workspace not found');
  await lockCloudWorkspace(tx, candidate.id);
  const row = await tx.cloudWorkspace.findUnique({
    where: { id: candidate.id },
    include: { account: true },
  });
  if (
    !row ||
    row.account.userId !== userId ||
    row.installedFromTemplateClaimToken !== null
  )
    throw new CloudNotFoundError('workspace not found');
  if (
    expectedRevision !== undefined &&
    stateOf(row) !== state &&
    row.revision !== expectedRevision
  )
    throw new CloudLifecycleConflictError('workspace changed');
  return transitionWorkspaceLifecycleLocked(tx, row, state, new Date());
}
// ---------------------------------------------------------------------------
// Repository worktrees (REG-3022 C1)
// ---------------------------------------------------------------------------
//
// A worktree's lifecycle is derived from its own `archivedAt` / `expiresAt` /
// `purgedAt` (D5); its `state` tracks provisioning and the VM. The archive job
// (C2) is the normal way into retention and stamps `archivedAt` at ARCHIVED;
// what is left for the lifecycle change is:
//
// - archived ↔ deleted, restore and purge of a retained worktree, and the
//   re-archive of a restored one whose VM was never woken (still ARCHIVED:
//   nothing could have changed since its archive);
// - the explicit cancel of an unfinished setup (CREATING, FAILED, or READY
//   with no chat ever made in it) into retention with no checkpoint: there is
//   nothing of the user's to save, and a never-finished job cannot archive.
//
// Every change runs under the project lock and then the worktree lock, on a
// re-read of the row and its project, and bumps the lifecycle revision.

/** The explicit cancel of an unfinished setup, as the caller asked it. */
export interface CloudWorktreeLifecycleOptions {
  readonly cancelProvisioning?: boolean;
}

/**
 * Caller holds the worktree lock. A READY worktree's setup may be cancelled
 * only while nothing of the user's can be in it: no chat bound to it ever
 * became READY (a closed one may still have changed files: only an archive
 * saves them) and no operation is admitted on it.
 */
async function assertReadySetupCancellableLocked(
  tx: Prisma.TransactionClient,
  worktree: LifecycleWorktree,
): Promise<void> {
  const claims = parseWorktreeExecutionClaims(worktree.executionClaims);
  if (claims === null || claims.length > 0) {
    throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
  }
  const chat = await tx.cloudChat.findFirst({
    where: { cloudWorktreeId: worktree.id, provisioningState: 'READY' },
    select: { id: true },
  });
  if (chat !== null) {
    throw new CloudWorktreeError('cloud-worktree-archive-first', {
      details: { reason: 'setup-finished' },
    });
  }
}

/**
 * Caller holds the worktree lock. How an active worktree may enter retention:
 * as archived (its VM is already ARCHIVED) or by cancelling its unfinished
 * setup. Throws the typed refusal otherwise: a READY worktree is archived by
 * its archive job first, a CREATING or FAILED one needs the explicit cancel,
 * and nothing is retained while an archive or recovery job runs.
 */
async function retentionEntryLocked(
  tx: Prisma.TransactionClient,
  worktree: LifecycleWorktree,
  cancelProvisioning: boolean,
): Promise<'archive' | 'cancel'> {
  if (worktree.recoveryProgress !== null) {
    throw new CloudWorktreeError('cloud-worktree-recovery-in-progress');
  }
  switch (worktree.state) {
    case 'ARCHIVING':
      throw new CloudWorktreeError('cloud-worktree-archiving');
    case 'ARCHIVED':
      if (!cancelProvisioning) return 'archive';
      throw new CloudWorktreeError('cloud-worktree-archive-first', {
        details: { reason: 'setup-finished' },
      });
    case 'READY':
      if (!cancelProvisioning) {
        throw new CloudWorktreeError('cloud-worktree-archive-first');
      }
      await assertReadySetupCancellableLocked(tx, worktree);
      return 'cancel';
    case 'CREATING':
    case 'FAILED':
      if (cancelProvisioning) return 'cancel';
      throw new CloudWorktreeError('cloud-worktree-archive-first', {
        details: { reason: 'setup-not-finished' },
      });
  }
}

/**
 * Caller holds the worktree lock. The purge of a retained worktree: its
 * tombstone and, atomically, every chat bound to it (closed and archived tabs
 * included), so each chat's own history purge follows; their ids leave the
 * project's sidebar groups.
 */
async function tombstoneWorktreeWithChatsLocked(
  tx: Prisma.TransactionClient,
  worktree: LifecycleWorktree,
  now: Date,
): Promise<boolean> {
  if (
    !(await tombstoneWorktreeLocked(tx, worktree.id, {
      expectedLifecycleRevision: worktree.lifecycleRevision,
      now,
    }))
  ) {
    throw cloudWorktreeChanged();
  }
  const chats: Prisma.CloudChatWhereInput = {
    workspaceId: worktree.cloudWorkspaceId,
    cloudWorktreeId: worktree.id,
  };
  const members = await tx.cloudChat.findMany({
    where: { ...chats, purgedAt: null },
    select: { externalId: true },
  });
  for (const member of members) {
    // Re-read each time: every removal rewrites the groups it reads.
    const project = await tx.cloudWorkspace.findUnique({
      where: { id: worktree.cloudWorkspaceId },
      select: { id: true, itemGroups: true },
    });
    if (project !== null) {
      await removeCloudItemGroupMemberLocked(tx, project, member.externalId);
    }
  }
  await deleteDelegationTreesOfPurgedChats(tx, chats);
  await tx.cloudChat.updateMany({
    where: { ...chats, archivedAt: null },
    data: { archivedAt: now },
  });
  await tx.cloudChat.updateMany({
    where: { ...chats, purgedAt: null },
    data: { purgedAt: now },
  });
  return true;
}

/**
 * Caller holds the project lock and then the worktree lock, and re-read the
 * worktree with its project (`LifecycleWorktree`) under them. Moves the
 * worktree's own lifecycle to `state`; false when it is already there. A
 * restore needs a live project; retention keeps (archived ↔ deleted) or sets
 * (entering it) the archive time, and a delete schedules the project's
 * retention from `now`; a purge is final and takes every chat of the
 * worktree with it. Never touches the project or a sibling.
 */
export async function transitionWorktreeLifecycleLocked(
  tx: Prisma.TransactionClient,
  worktree: LifecycleWorktree,
  state: CloudLifecycleState,
  now: Date,
  options: CloudWorktreeLifecycleOptions = {},
): Promise<boolean> {
  const current = stateOf(worktree);
  if (current === state) return false;
  if (current === 'purged' || worktree.cloudWorkspace.purgedAt !== null) {
    throw new CloudNotFoundError('worktree not found');
  }
  await assertWorktreeNotCombiningLocked(tx, worktree.activeCombineId);
  if (state === 'purged') {
    if (current === 'active') {
      throw new CloudLifecycleConflictError(
        'Archive or delete the item first.',
      );
    }
    return tombstoneWorktreeWithChatsLocked(tx, worktree, now);
  }
  let write: Omit<WorktreeLifecycleWrite, 'expectedLifecycleRevision'>;
  if (state === 'active') {
    if (worktree.cloudWorkspace.archivedAt !== null) {
      throw new CloudLifecycleConflictError('Restore the project first.');
    }
    write = { archivedAt: null, expiresAt: null };
  } else {
    const expiresAt =
      state === 'deleted'
        ? new Date(
            computeRetentionExpiryMs(
              now.getTime(),
              worktree.cloudWorkspace.deletionRetentionDays,
            ),
          )
        : null;
    write =
      current === 'active'
        ? {
            archivedAt: now,
            expiresAt,
            cancelSetup:
              (await retentionEntryLocked(
                tx,
                worktree,
                options.cancelProvisioning === true,
              )) === 'cancel',
          }
        : { archivedAt: worktree.archivedAt, expiresAt };
  }
  if (
    !(await writeWorktreeLifecycleLocked(tx, worktree.id, {
      ...write,
      expectedLifecycleRevision: worktree.lifecycleRevision,
    }))
  ) {
    throw cloudWorktreeChanged();
  }
  return true;
}

/** A worktree lifecycle change as the worktree service passes it. */
export interface CloudWorktreeLifecycleChange extends CloudWorktreeLifecycleOptions {
  readonly state: CloudLifecycleState;
  /** The `lifecycleRevision` the caller acted on. */
  readonly expectedRevision: number;
  /** The aggregate `revision` the caller saw, when it names one (CAN-4158). */
  readonly expectedAggregateRevision?: number;
}

/**
 * Changes the caller's worktree lifecycle under the project lock and then
 * the worktree lock, re-reading ownership, the project and the row there.
 * A repeat of the state the worktree is already in is a no-op whatever
 * revision the caller saw (false), except a restore of a worktree whose
 * archive job runs, which answers `cloud-worktree-archiving`
 * (`archive-cancel-required`: the archive's cancel choice keeps it). Any
 * other change needs the current lifecycle revision (else
 * `cloud-worktree-changed`). Not found for another owner's, a purged
 * project's or a purged worktree (except a repeated purge).
 */
export function setWorktreeLifecycle(
  userId: number,
  worktreeExternalId: string,
  change: CloudWorktreeLifecycleChange,
  now: Date = new Date(),
): Promise<boolean> {
  return prisma.$transaction((tx) =>
    setWorktreeLifecycleIn(tx, userId, worktreeExternalId, change, now),
  );
}

/** `setWorktreeLifecycle` in the caller's transaction (a keyed web core restore). */
export async function setWorktreeLifecycleIn(
  tx: Prisma.TransactionClient,
  userId: number,
  worktreeExternalId: string,
  change: CloudWorktreeLifecycleChange,
  now: Date = new Date(),
): Promise<boolean> {
  if (!isUuid(worktreeExternalId)) {
    throw new CloudNotFoundError('worktree not found');
  }
  // This read before the locks only picks them; the worktree lock re-checks
  // the parent (a move throws CloudWorktreeParentMovedError).
  const candidate = await tx.cloudWorktree.findUnique({
    where: { externalId: worktreeExternalId.toLowerCase() },
    select: { id: true, cloudWorkspaceId: true },
  });
  if (!candidate) throw new CloudNotFoundError('worktree not found');
  await lockCloudWorkspace(tx, candidate.cloudWorkspaceId);
  await lockCloudWorktree(tx, candidate.id, candidate.cloudWorkspaceId);
  const row = await tx.cloudWorktree.findUnique({
    where: { id: candidate.id },
    include: LIFECYCLE_WORKTREE_INCLUDE,
  });
  if (
    !row ||
    row.cloudWorkspace.account.userId !== userId ||
    row.cloudWorkspace.purgedAt !== null ||
    row.cloudWorkspace.installedFromTemplateClaimToken !== null
  ) {
    throw new CloudNotFoundError('worktree not found');
  }
  if (row.purgedAt !== null) {
    if (change.state === 'purged') return false;
    throw new CloudNotFoundError('worktree not found');
  }
  // Before the revision check: a combine's claim moved it.
  if (stateOf(row) !== change.state) {
    await assertWorktreeNotCombiningLocked(tx, row.activeCombineId);
  }
  if (change.state === 'active' && row.state === 'ARCHIVING') {
    // Still active while its archive job runs: keeping it is the archive's
    // cancel choice (`{ choice: 'cancel', expectedArchiveAttempt }`), never
    // a silent no-op (R76).
    throw new CloudWorktreeError('cloud-worktree-archiving', {
      details: { reason: 'archive-cancel-required' },
    });
  }
  if (stateOf(row) === change.state) return false;
  if (
    row.lifecycleRevision !== change.expectedRevision ||
    (change.expectedAggregateRevision !== undefined &&
      row.revision !== change.expectedAggregateRevision)
  ) {
    throw cloudWorktreeChanged();
  }
  return transitionWorktreeLifecycleLocked(tx, row, change.state, now, {
    cancelProvisioning: change.cancelProvisioning,
  });
}

/** What an expiry pass selected: the row and the revision it read. */
export interface CloudWorktreeExpiryCandidate {
  readonly id: number;
  readonly cloudWorkspaceId: number;
  readonly lifecycleRevision: number;
}

/**
 * The guarded expiry tombstone of one selected worktree, for the trash
 * expiry pass (C4). Under the project lock and then the worktree lock it
 * re-checks that the row is still retained, due at `now` and at the
 * lifecycle revision the selection read: a restore (or a delete again, or
 * any change) committed since the selection wins, and the stale selection
 * tombstones nothing. Once this commits, a restore answers not found.
 */
export async function expireCloudWorktree(
  candidate: CloudWorktreeExpiryCandidate,
  now: Date,
): Promise<boolean> {
  return prisma.$transaction(async (tx): Promise<boolean> => {
    await lockCloudWorkspace(tx, candidate.cloudWorkspaceId);
    await lockCloudWorktree(tx, candidate.id, candidate.cloudWorkspaceId);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: candidate.id },
      include: LIFECYCLE_WORKTREE_INCLUDE,
    });
    if (
      !row ||
      row.cloudWorkspaceId !== candidate.cloudWorkspaceId ||
      row.cloudWorkspace.purgedAt !== null ||
      row.purgedAt !== null ||
      row.archivedAt === null ||
      row.expiresAt === null ||
      row.expiresAt > now ||
      row.lifecycleRevision !== candidate.lifecycleRevision
    ) {
      return false;
    }
    return transitionWorktreeLifecycleLocked(tx, row, 'purged', now);
  });
}

/**
 * The projects a user's listings show (REG-3091): Personal ones and those of
 * an organization they are still a member of, as desktop lists an
 * organization's projects only in its context. A former member's (or a
 * deleted organization's) stay unlisted while their access refusals stand.
 */
export function listedWorkspaceOwnerWhere(
  userId: number,
): Prisma.CloudWorkspaceWhereInput {
  return {
    OR: [
      { ownerOrganizationId: null },
      {
        ownerOrganization: { deletedAt: null, users: { some: { userId } } },
      },
    ],
  };
}

/** A retained worktree's title: its label, else its branch. */
function worktreeTitle(row: {
  readonly label: string | null;
  readonly repositories: readonly { readonly branchName: string }[];
}): string {
  // Every repository of a worktree shares its branch name; row 0 names it.
  return row.label ?? row.repositories[0]?.branchName ?? 'Untitled worktree';
}

/**
 * Every retained (archived or deleted, not purged) project, task chat and
 * repository worktree of the user, most recently archived first; items
 * beneath a retained project stay listed until purge. A repository worktree
 * is its project's task owner: it is listed once, as a worktree, and its
 * chats are not listed while it is retained.
 */
export async function listRetainedItems(
  userId: number,
  // A keyed web core write reads it inside its receipt transaction (CAN-6109).
  client: Prisma.TransactionClient = prisma,
): Promise<CloudRetainedItems> {
  const [workspaces, chats, worktrees] = await Promise.all([
    client.cloudWorkspace.findMany({
      where: {
        account: { userId },
        archivedAt: { not: null },
        purgedAt: null,
        installedFromTemplateClaimToken: null,
        ...listedWorkspaceOwnerWhere(userId),
      },
      orderBy: { archivedAt: 'desc' },
    }),
    client.cloudChat.findMany({
      where: {
        workspace: {
          account: { userId },
          purgedAt: null,
          installedFromTemplateClaimToken: null,
          ...listedWorkspaceOwnerWhere(userId),
        },
        archivedAt: { not: null },
        purgedAt: null,
        taskChatExternalId: null,
        provisioningState: 'READY',
        delegationClaimedAt: null,
        // A retained worktree stands for its chats (REG-3022).
        OR: [
          { cloudWorktreeId: null },
          { cloudWorktree: { is: { archivedAt: null, purgedAt: null } } },
        ],
      },
      include: { workspace: { select: { externalId: true, name: true } } },
      orderBy: { archivedAt: 'desc' },
    }),
    client.cloudWorktree.findMany({
      where: {
        cloudWorkspace: {
          account: { userId },
          purgedAt: null,
          installedFromTemplateClaimToken: null,
          ...listedWorkspaceOwnerWhere(userId),
        },
        archivedAt: { not: null },
        purgedAt: null,
      },
      include: {
        repositories: {
          orderBy: { id: 'asc' },
          select: { branchName: true },
          take: 1,
        },
        cloudWorkspace: { select: { externalId: true, name: true } },
      },
      orderBy: [{ archivedAt: 'desc' }, { id: 'asc' }],
    }),
  ]);
  return {
    workspaces: workspaces.map(
      (row): RevisionedRetainedItem => ({
        externalId: row.externalId,
        title: row.name,
        workspaceExternalId: row.externalId,
        workspaceName: row.name,
        state: retainedItemStateOf(row.expiresAt?.getTime() ?? null),
        archivedAtMs: row.archivedAt?.getTime() ?? 0,
        expiresAtMs: row.expiresAt?.getTime() ?? null,
        revision: row.revision,
      }),
    ),
    chats: chats.map(
      (row): RevisionedRetainedItem => ({
        externalId: row.externalId,
        // No placeholder: each surface labels an untitled task as its
        // sidebar does (CAN-6792).
        title: row.title ?? '',
        workspaceExternalId: row.workspace.externalId,
        workspaceName: row.workspace.name,
        state: retainedItemStateOf(row.expiresAt?.getTime() ?? null),
        archivedAtMs: row.archivedAt?.getTime() ?? 0,
        expiresAtMs: row.expiresAt?.getTime() ?? null,
        revision: row.lifecycleRevision,
      }),
    ),
    worktrees: worktrees.map(
      (row): RetainedWorktreeItem => ({
        externalId: row.externalId,
        title: worktreeTitle(row),
        workspaceExternalId: row.cloudWorkspace.externalId,
        workspaceName: row.cloudWorkspace.name,
        state: retainedItemStateOf(row.expiresAt?.getTime() ?? null),
        archivedAtMs: row.archivedAt?.getTime() ?? 0,
        expiresAtMs: row.expiresAt?.getTime() ?? null,
        lifecycleRevision: row.lifecycleRevision,
        worktreeState: row.state,
        // Only the archive job reaches ARCHIVED; anything else retained was
        // a setup cancelled without a checkpoint.
        checkpointUnavailable: row.state !== 'ARCHIVED',
        stateError: cloudWorktreeStateError(row),
      }),
    ),
  };
}
/** The project a trash target belongs to, read only to pick its lock. */
async function trashTargetWorkspace(
  tx: Prisma.TransactionClient,
  target: CloudTrashTarget,
): Promise<{ readonly id: number; readonly externalId: string } | null> {
  switch (target.kind) {
    case 'workspace':
      return tx.cloudWorkspace.findUnique({
        where: { externalId: target.externalId },
        select: { id: true, externalId: true },
      });
    case 'chat':
      return tx.cloudChat
        .findUnique({
          where: { externalId: target.externalId },
          include: { workspace: { select: { id: true, externalId: true } } },
        })
        .then((row) => row?.workspace ?? null);
    case 'worktree':
      return tx.cloudWorktree
        .findUnique({
          where: { externalId: target.externalId.toLowerCase() },
          include: {
            cloudWorkspace: { select: { id: true, externalId: true } },
          },
        })
        .then((row) => row?.cloudWorkspace ?? null);
  }
}

/**
 * Caller holds the project lock of `workspaceId`. The worktree a trash target
 * names, locked (project → worktree) and re-read with its project; null
 * unless it is a member of that project.
 */
async function readTrashWorktreeLocked(
  tx: Prisma.TransactionClient,
  target: CloudTrashTarget,
  workspaceId: number,
): Promise<LifecycleWorktree | null> {
  const candidate = await tx.cloudWorktree.findUnique({
    where: { externalId: target.externalId.toLowerCase() },
    select: { id: true },
  });
  if (candidate === null) return null;
  await lockCloudWorktree(tx, candidate.id, workspaceId);
  const row = await tx.cloudWorktree.findUnique({
    where: { id: candidate.id },
    include: LIFECYCLE_WORKTREE_INCLUDE,
  });
  return row !== null && row.cloudWorkspaceId === workspaceId ? row : null;
}

export async function emptyCloudTrash(
  userId: number,
  scope: {
    workspaceExternalId?: string;
    items?: readonly CloudTrashTarget[];
  } = {},
): Promise<{ purged: number }> {
  let purged = 0;
  // The confirmed set is mandatory at the API boundary and never expanded here.
  for (const target of scope.items ?? []) {
    const changed = await prisma.$transaction((tx) =>
      purgeTrashItemIn(tx, userId, target, {
        workspaceExternalId: scope.workspaceExternalId,
      }),
    );
    if (changed) purged += 1;
  }
  return { purged };
}

/**
 * Permanently deletes one Trash item the caller was shown, in the caller's
 * transaction: Empty Trash's per-item step, and a keyed web core delete
 * (CAN-6109). False, purging nothing, unless it is still in the Trash, in
 * `workspaceExternalId` when given, and at `expectedRevision` when given (a
 * project's aggregate `revision`, a task's or worktree's `lifecycleRevision`),
 * all checked under its locks.
 */
export async function purgeTrashItemIn(
  tx: Prisma.TransactionClient,
  userId: number,
  target: CloudTrashTarget,
  {
    workspaceExternalId,
    expectedRevision,
  }: {
    readonly workspaceExternalId?: string;
    readonly expectedRevision?: number;
  } = {},
): Promise<boolean> {
  if (!isUuid(target.externalId)) return false;
  const workspace = await trashTargetWorkspace(tx, target);
  if (
    !workspace ||
    (workspaceExternalId !== undefined &&
      workspace.externalId !== workspaceExternalId)
  )
    return false;
  await lockCloudWorkspace(tx, workspace.id);
  const current = await tx.cloudWorkspace.findUnique({
    where: { id: workspace.id },
    include: { account: true },
  });
  if (
    !current ||
    current.account.userId !== userId ||
    current.purgedAt !== null ||
    current.installedFromTemplateClaimToken !== null
  )
    return false;
  const at = (revision: number): boolean =>
    expectedRevision === undefined || revision === expectedRevision;
  if (target.kind === 'workspace')
    return (
      stateOf(current) === 'deleted' &&
      at(current.revision) &&
      transitionWorkspaceLifecycleLocked(tx, current, 'purged', new Date())
    );
  if (target.kind === 'worktree') {
    const worktree = await readTrashWorktreeLocked(tx, target, current.id);
    return (
      worktree !== null &&
      stateOf(worktree) === 'deleted' &&
      at(worktree.lifecycleRevision) &&
      transitionWorktreeLifecycleLocked(tx, worktree, 'purged', new Date())
    );
  }
  const row = await tx.cloudChat.findUnique({
    where: { externalId: target.externalId },
  });
  if (
    !row ||
    row.workspaceId !== current.id ||
    row.taskChatExternalId !== null ||
    row.provisioningState !== 'READY' ||
    stateOf(row) !== 'deleted' ||
    !at(row.lifecycleRevision)
  )
    return false;
  return transitionChatLifecycleLocked(tx, row, current, 'purged', new Date());
}

/** A durable token fences every outbound mint until its identity is recorded. */
export async function beginCloudProvisioning(
  workspaceId: number,
  userId: number,
  chatId?: number,
  clientIdempotencyKey?: string,
): Promise<string> {
  let token: string = randomUUID();
  await prisma.$transaction(async (tx): Promise<void> => {
    await lockCloudWorkspace(tx, workspaceId);
    const workspace = await tx.cloudWorkspace.findUnique({
      where: { id: workspaceId },
      include: { account: true },
    });
    if (!workspace || workspace.account.userId !== userId)
      throw new CloudNotFoundError('workspace not found');
    if (workspace.archivedAt !== null || workspace.purgedAt !== null)
      throw new CloudLifecycleConflictError('Restore the project first.');
    if (chatId !== undefined) {
      const chat = await tx.cloudChat.findUnique({ where: { id: chatId } });
      if (
        !chat ||
        chat.workspaceId !== workspaceId ||
        chat.archivedAt !== null ||
        chat.purgedAt !== null
      )
        throw new CloudLifecycleConflictError('Restore the chat first.');
      token = createCloudProvisioningClaim({
        kind: 'session',
        chatId,
        key: clientIdempotencyKey ?? chat.externalId,
      });
    }
    await tx.cloudWorkspace.update({
      where: { id: workspaceId },
      data: { coreProvisioningClaims: { push: token } },
    });
  });
  loggerFor('cloud-provisioning').info('cloud provisioning claim created', {
    workspaceId,
    chatId,
    token,
  });
  return token;
}
/** Caller holds the workspace lock. Identity proof settles every attempt with
 * the same Core idempotency key; rejection releases only the exact attempt.
 */
export async function completeCloudProvisioningLocked(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  token: string,
  identityRecorded = false,
): Promise<void> {
  const workspace = await tx.cloudWorkspace.findUniqueOrThrow({
    where: { id: workspaceId },
    select: { coreProvisioningClaims: true },
  });
  await tx.cloudWorkspace.update({
    where: { id: workspaceId },
    data: {
      coreProvisioningClaims: workspace.coreProvisioningClaims.filter(
        (claim) =>
          claim !== token &&
          !(identityRecorded && sameCloudProvisioningIdentity(claim, token)),
      ),
    },
  });
}
/** Both normal provisioning and branch forks settle through this lifecycle fence. */
export async function finalizeProvisionedChat(
  chatId: number,
): Promise<{ count: number }> {
  const initial = await prisma.cloudChat.findUnique({
    where: { id: chatId },
    select: { workspaceId: true },
  });
  if (!initial) throw new CloudNotFoundError('chat not found');
  return prisma.$transaction(async (tx): Promise<{ count: number }> => {
    await lockCloudWorkspace(tx, initial.workspaceId);
    const row = await tx.cloudChat.findUnique({ where: { id: chatId } });
    const workspace = await tx.cloudWorkspace.findUnique({
      where: { id: initial.workspaceId },
    });
    if (!row || !workspace) throw new CloudNotFoundError('chat not found');
    if (
      row.archivedAt !== null ||
      row.purgedAt !== null ||
      workspace.archivedAt !== null ||
      workspace.purgedAt !== null
    ) {
      await tx.cloudChat.updateMany({
        where: { id: chatId, provisioningState: { not: 'READY' } },
        data: { provisioningState: 'FAILED' },
      });
      return { count: 0 };
    }
    if (
      row.provisioningState !== 'READY' &&
      row.taskChatExternalId === null &&
      row.pendingSidebarItemGroupId
    ) {
      await attachCloudItemGroupMemberLocked(
        tx,
        workspace,
        row.externalId,
        row.pendingSidebarItemGroupId,
      );
    }
    return tx.cloudChat.updateMany({
      where: {
        id: chatId,
        provisioningState: { not: 'READY' },
        archivedAt: null,
        purgedAt: null,
      },
      data: {
        provisioningState: 'READY',
        ...(row.pendingSidebarItemGroupId
          ? { pendingSidebarItemGroupId: null }
          : {}),
      },
    });
  });
}
