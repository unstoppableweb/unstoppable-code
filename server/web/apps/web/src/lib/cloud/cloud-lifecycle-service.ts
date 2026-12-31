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
export interface RetainedWorktreeItem extends RetainedItem {
  readonly lifecycleRevision: number;
  readonly worktreeState: CloudWorktreeState;
  readonly checkpointUnavailable: boolean;
  readonly stateError: CloudWorktreeDto['stateError'];
}
export interface RevisionedRetainedItem extends RetainedItem {
  readonly revision: number;
}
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

export async function transitionWorkspaceLifecycleLocked(
  tx: Prisma.TransactionClient,
  workspace: Workspace,
  state: CloudLifecycleState,
  now: Date,
): Promise<boolean> {
  if (!assertTransition(workspace, state)) return false;
  await assertWorkspaceNotCombining(tx, workspace.id);
  if (state === 'archived' || state === 'deleted') {
    await assertWorktreesRetainedLocked(tx, workspace.id);
  }
  if (state === 'purged') {
    await removeCloudItemGroupMemberLocked(tx, workspace);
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

export async function setChatLifecycle(
  userId: number,
  chatExternalId: string,
  state: CloudLifecycleState,
  options: { readonly expectedRevision?: number } = {},
): Promise<boolean> {
  const wrote = await prisma.$transaction((tx) =>
    setChatLifecycleIn(tx, userId, chatExternalId, state, options),
  );
  if (state !== 'active')
    await (
      await import('./cloud-managed-delegation')
    ).stopDelegatesOfRetiredChat(userId, chatExternalId, 'task');
  return wrote;
}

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
export function setWorkspaceLifecycle(
  userId: number,
  externalId: string,
  state: CloudLifecycleState,
  options: { readonly expectedRevision?: number; readonly system?: true } = {},
): Promise<boolean> {
  return prisma.$transaction((tx) =>
    setWorkspaceLifecycleIn(tx, userId, externalId, state, options),
  );
}

export async function setWorkspaceLifecycleIn(
  tx: Prisma.TransactionClient,
  userId: number,
  externalId: string,
  state: CloudLifecycleState,
  {
    expectedRevision,
    system,
  }: { readonly expectedRevision?: number; readonly system?: true } = {},
): Promise<boolean> {
  if (!isUuid(externalId)) throw new CloudNotFoundError('workspace not found');
  const candidate = await tx.cloudWorkspace.findUnique({
    where: { externalId },
    select: { id: true },
  });
  if (!candidate) throw new CloudNotFoundError('workspace not found');
  await lockCloudWorkspace(tx, candidate.id);
  const owner = listedWorkspaceOwnerWhere(userId);
  const ownerOrganization = { deletedAt: { not: null } };
  const orphan = { expiresAt: null, ownerOrganization };
  const allowed = state === 'archived' ? { OR: [owner, orphan] } : owner;
  const row = await tx.cloudWorkspace.findUnique({
    where: {
      id: candidate.id,
      ...(system ? {} : { AND: allowed }),
    },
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

export interface CloudWorktreeLifecycleOptions {
  readonly cancelProvisioning?: boolean;
}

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

export interface CloudWorktreeLifecycleChange extends CloudWorktreeLifecycleOptions {
  readonly state: CloudLifecycleState;
  readonly expectedRevision: number;
  readonly expectedAggregateRevision?: number;
}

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
  if (stateOf(row) !== change.state) {
    await assertWorktreeNotCombiningLocked(tx, row.activeCombineId);
  }
  if (change.state === 'active' && row.state === 'ARCHIVING') {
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

export interface CloudWorktreeExpiryCandidate {
  readonly id: number;
  readonly cloudWorkspaceId: number;
  readonly lifecycleRevision: number;
}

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

function worktreeTitle(row: {
  readonly label: string | null;
  readonly repositories: readonly { readonly branchName: string }[];
}): string {
  return row.label ?? row.repositories[0]?.branchName ?? 'Untitled worktree';
}

export async function listRetainedItems(
  userId: number,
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
    workspaces: workspaces.map((row): RevisionedRetainedItem => ({
      externalId: row.externalId,
      title: row.name,
      workspaceExternalId: row.externalId,
      workspaceName: row.name,
      state: retainedItemStateOf(row.expiresAt?.getTime() ?? null),
      archivedAtMs: row.archivedAt?.getTime() ?? 0,
      expiresAtMs: row.expiresAt?.getTime() ?? null,
      revision: row.revision,
    })),
    chats: chats.map((row): RevisionedRetainedItem => ({
      externalId: row.externalId,
      title: row.title ?? '',
      workspaceExternalId: row.workspace.externalId,
      workspaceName: row.workspace.name,
      state: retainedItemStateOf(row.expiresAt?.getTime() ?? null),
      archivedAtMs: row.archivedAt?.getTime() ?? 0,
      expiresAtMs: row.expiresAt?.getTime() ?? null,
      revision: row.lifecycleRevision,
    })),
    worktrees: worktrees.map((row): RetainedWorktreeItem => ({
      externalId: row.externalId,
      title: worktreeTitle(row),
      workspaceExternalId: row.cloudWorkspace.externalId,
      workspaceName: row.cloudWorkspace.name,
      state: retainedItemStateOf(row.expiresAt?.getTime() ?? null),
      archivedAtMs: row.archivedAt?.getTime() ?? 0,
      expiresAtMs: row.expiresAt?.getTime() ?? null,
      lifecycleRevision: row.lifecycleRevision,
      worktreeState: row.state,
      checkpointUnavailable: row.state !== 'ARCHIVED',
      stateError: cloudWorktreeStateError(row),
    })),
  };
}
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
    where: { id: workspace.id, AND: listedWorkspaceOwnerWhere(userId) },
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
