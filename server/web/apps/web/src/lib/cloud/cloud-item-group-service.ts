import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  findSidebarItemGroupByName,
  normalizeSidebarItemGroupName,
  type SidebarItemGroup,
  type SidebarItemGroupColor,
} from '@canopy/protocol/sidebar';
import type {
  CloudItemGroupOperation,
  CloudItemGroupState,
} from './cloud-item-group-contract';
import type { Prisma } from '../../../generated/client';
import type { ManagedCasResult } from './managed-setters';
import { CloudNotFoundError } from './cloud-errors';
import { lockCloudWorkspace } from './cloud-lifecycle-service';
import {
  CloudItemGroupConflictError,
  applyCloudItemGroupOperation,
  readCloudItemGroups,
} from './cloud-item-group-model';
import { writeCloudItemGroupsLocked } from './cloud-item-group-store';

type LockedCloudItemGroupContext = {
  tx: Prisma.TransactionClient;
  workspaceId: number;
  liveIds: string[];
  liveRecencyById: ReadonlyMap<string, number>;
  state: CloudItemGroupState;
};

function groupsBySidebarRecency(
  groups: readonly SidebarItemGroup[],
  liveRecencyById: ReadonlyMap<string, number>,
): SidebarItemGroup[] {
  return groups
    .map((group, index) => {
      let recency: number | undefined;
      for (const memberId of group.memberIds) {
        const memberRecency = liveRecencyById.get(memberId);
        if (
          memberRecency !== undefined &&
          (recency === undefined || memberRecency > recency)
        ) {
          recency = memberRecency;
        }
      }
      return { group, index, recency };
    })
    .sort((left, right) => {
      if (left.recency === undefined) {
        return right.recency === undefined ? left.index - right.index : 1;
      }
      if (right.recency === undefined) return -1;
      return right.recency - left.recency || left.index - right.index;
    })
    .map(({ group }) => group);
}

async function withLockedCloudItemGroupStateTx<T>(
  tx: Prisma.TransactionClient,
  userId: number,
  externalId: string,
  work: (context: LockedCloudItemGroupContext) => Promise<T> | T,
  knownWorkspaceId?: number,
): Promise<T | null> {
  if (!isUuid(externalId)) return null;
  const candidateId =
    knownWorkspaceId ??
    (
      await tx.cloudWorkspace.findFirst({
        where: {
          externalId,
          account: { userId },
          archivedAt: null,
          purgedAt: null,
          installedFromTemplateClaimToken: null,
        },
        select: { id: true },
      })
    )?.id;
  if (candidateId === undefined) return null;
  await lockCloudWorkspace(tx, candidateId);
  const workspace = await tx.cloudWorkspace.findUnique({
    where: { id: candidateId },
    include: { account: true },
  });
  if (
    !workspace ||
    workspace.account.userId !== userId ||
    workspace.archivedAt !== null ||
    workspace.purgedAt !== null ||
    workspace.installedFromTemplateClaimToken !== null
  ) {
    return null;
  }
  const live = await tx.cloudChat.findMany({
    where: {
      workspaceId: workspace.id,
      taskChatExternalId: null,
      provisioningState: 'READY',
      delegationClaimedAt: null,
      archivedAt: null,
      purgedAt: null,
    },
    select: {
      externalId: true,
      updatedAt: true,
      cloudWorktree: {
        select: { lastActivityAt: true, createdAt: true },
      },
    },
  });
  const liveIds = live.map((chat) => chat.externalId);
  // shortcut: persisted recency omits transcript activity; upgrade when Core persists it for sidebar parity.
  const liveRecencyById = new Map(
    live.map((chat) => [
      chat.externalId,
      (
        chat.cloudWorktree?.lastActivityAt ??
        chat.cloudWorktree?.createdAt ??
        chat.updatedAt
      ).getTime(),
    ]),
  );
  return work({
    tx,
    workspaceId: workspace.id,
    liveIds,
    liveRecencyById,
    state: {
      revision: workspace.itemGroupsRevision,
      groups: readCloudItemGroups(workspace.itemGroups, liveIds),
    },
  });
}

async function withLockedCloudItemGroupState<T>(
  userId: number,
  externalId: string,
  work: (context: LockedCloudItemGroupContext) => Promise<T> | T,
): Promise<T> {
  if (!isUuid(externalId)) throw new CloudNotFoundError('workspace not found');
  const candidate = await prisma.cloudWorkspace.findFirst({
    where: {
      externalId,
      account: { userId },
      archivedAt: null,
      purgedAt: null,
      installedFromTemplateClaimToken: null,
    },
    select: { id: true },
  });
  if (!candidate) throw new CloudNotFoundError('workspace not found');
  return prisma.$transaction(async (tx) => {
    const result = await withLockedCloudItemGroupStateTx(
      tx,
      userId,
      externalId,
      work,
      candidate.id,
    );
    if (result === null) throw new CloudNotFoundError('workspace not found');
    return result;
  });
}

export interface ManagedItemGroupFields {
  readonly groupId: string | null;
  readonly groupName: string | null;
}

function managedItemGroupFields(
  context: LockedCloudItemGroupContext,
  itemId: string,
): ManagedItemGroupFields | null {
  if (!context.liveIds.includes(itemId)) return null;
  const group = context.state.groups.find((candidate) =>
    candidate.memberIds.includes(itemId),
  );
  return group === undefined
    ? { groupId: null, groupName: null }
    : { groupId: group.id, groupName: group.name };
}

/** Read one live root item's current group using a caller-owned transaction. */
export async function readManagedItemGroup(
  tx: Prisma.TransactionClient,
  input: {
    readonly userId: number;
    readonly workspaceExternalId: string;
    readonly itemId: string;
  },
): Promise<ManagedItemGroupFields | null> {
  const result = await withLockedCloudItemGroupStateTx(
    tx,
    input.userId,
    input.workspaceExternalId,
    (context) => managedItemGroupFields(context, input.itemId),
  );
  return result ?? null;
}

export class CloudItemGroupRevisionError extends Error {
  constructor(readonly state: CloudItemGroupState) {
    super('The sidebar groups changed. Reload and try again.');
  }
}

export async function cloudItemGroups(
  userId: number,
  externalId: string,
  write?: { expectedRevision: number; operation: CloudItemGroupOperation },
): Promise<CloudItemGroupState> {
  return withLockedCloudItemGroupState(
    userId,
    externalId,
    async ({ tx, workspaceId, liveIds, state }) => {
      if (write === undefined) return state;
      // A lost response can be retried without rewriting a concurrently edited group.
      if (write.operation.type === 'create') {
        const settled = state.groups.find(
          (group) => group.id === write.operation.groupId,
        );
        if (settled) {
          if (!settled.memberIds.includes(write.operation.itemId))
            throw new CloudItemGroupRevisionError(state);
          return state;
        }
      }
      if (state.revision !== write.expectedRevision)
        throw new CloudItemGroupRevisionError(state);
      const groups = applyCloudItemGroupOperation(
        state.groups,
        liveIds,
        write.operation,
      );
      if (JSON.stringify(groups) === JSON.stringify(state.groups)) return state;
      await writeCloudItemGroupsLocked(tx, workspaceId, groups);
      return { revision: state.revision + 1, groups };
    },
  );
}

export async function assignCloudItemToNamedGroup(
  userId: number,
  workspaceExternalId: string,
  input: { itemId: string; name: string; color?: SidebarItemGroupColor },
): Promise<{
  state: CloudItemGroupState;
  group: SidebarItemGroup;
  created: boolean;
}> {
  const name = normalizeSidebarItemGroupName(input.name);
  return withLockedCloudItemGroupState(
    userId,
    workspaceExternalId,
    async ({ tx, workspaceId, liveIds, liveRecencyById, state }) => {
      if (!name) throw new CloudItemGroupConflictError('name_required');
      const target = findSidebarItemGroupByName(
        groupsBySidebarRecency(state.groups, liveRecencyById),
        name,
      );
      const created = target === undefined;
      const groupId = target?.id ?? `grp-${randomUUID()}`;
      const operation: CloudItemGroupOperation =
        target === undefined
          ? {
              type: 'create',
              groupId,
              itemId: input.itemId,
              name,
              ...(input.color === undefined ? {} : { color: input.color }),
            }
          : { type: 'moveItem', groupId, itemId: input.itemId };
      const groups = applyCloudItemGroupOperation(
        state.groups,
        liveIds,
        operation,
      );
      const group = groups.find((candidate) => candidate.id === groupId);
      if (!group) throw new CloudItemGroupConflictError('group_missing');
      if (JSON.stringify(groups) === JSON.stringify(state.groups))
        return { state, group, created };
      await writeCloudItemGroupsLocked(tx, workspaceId, groups);
      return {
        state: { revision: state.revision + 1, groups },
        group,
        created,
      };
    },
  );
}

export async function assignManagedItemToNamedGroup(
  tx: Prisma.TransactionClient,
  input: {
    readonly userId: number;
    readonly workspaceExternalId: string;
    readonly itemId: string;
    readonly name: string;
    readonly color?: SidebarItemGroupColor;
    readonly expectedGroupId: string | null;
  },
): Promise<ManagedCasResult<ManagedItemGroupFields>> {
  const name = normalizeSidebarItemGroupName(input.name);
  const result = await withLockedCloudItemGroupStateTx<
    ManagedCasResult<ManagedItemGroupFields>
  >(
    tx,
    input.userId,
    input.workspaceExternalId,
    async ({
      workspaceId,
      liveIds,
      liveRecencyById,
      state,
    }): Promise<ManagedCasResult<ManagedItemGroupFields>> => {
      if (!name) throw new CloudItemGroupConflictError('name_required');
      const current = managedItemGroupFields(
        { tx, workspaceId, liveIds, liveRecencyById, state },
        input.itemId,
      );
      if (current === null) return { status: 'not_found' };
      const target = findSidebarItemGroupByName(
        groupsBySidebarRecency(state.groups, liveRecencyById),
        name,
      );
      if (target !== undefined && current.groupId === target.id) {
        return { status: 'applied', changed: false, value: current };
      }
      if (current.groupId !== input.expectedGroupId) {
        return { status: 'conflict', current };
      }

      const groupId = target?.id ?? `grp-${randomUUID()}`;
      const operation: CloudItemGroupOperation =
        target === undefined
          ? {
              type: 'create',
              groupId,
              itemId: input.itemId,
              name,
              ...(input.color === undefined ? {} : { color: input.color }),
            }
          : { type: 'moveItem', groupId, itemId: input.itemId };
      const groups = applyCloudItemGroupOperation(
        state.groups,
        liveIds,
        operation,
      );
      const group = groups.find((candidate) => candidate.id === groupId);
      if (group === undefined)
        throw new CloudItemGroupConflictError('group_missing');
      if (JSON.stringify(groups) === JSON.stringify(state.groups)) {
        return {
          status: 'applied',
          changed: false,
          value: { groupId: group.id, groupName: group.name },
        };
      }
      await writeCloudItemGroupsLocked(tx, workspaceId, groups);
      return {
        status: 'applied',
        changed: true,
        value: { groupId: group.id, groupName: group.name },
      };
    },
  );
  return result ?? { status: 'not_found' };
}

export async function removeManagedItemFromGroup(
  tx: Prisma.TransactionClient,
  input: {
    readonly userId: number;
    readonly workspaceExternalId: string;
    readonly itemId: string;
    readonly expectedGroupId: string | null;
  },
): Promise<ManagedCasResult<ManagedItemGroupFields>> {
  const result = await withLockedCloudItemGroupStateTx<
    ManagedCasResult<ManagedItemGroupFields>
  >(
    tx,
    input.userId,
    input.workspaceExternalId,
    async ({
      tx: lockedTx,
      workspaceId,
      liveIds,
      liveRecencyById,
      state,
    }): Promise<ManagedCasResult<ManagedItemGroupFields>> => {
      const current = managedItemGroupFields(
        { tx: lockedTx, workspaceId, liveIds, liveRecencyById, state },
        input.itemId,
      );
      if (current === null) return { status: 'not_found' };
      if (current.groupId === null) {
        return { status: 'applied', changed: false, value: current };
      }
      if (current.groupId !== input.expectedGroupId) {
        return { status: 'conflict', current };
      }
      const groups = applyCloudItemGroupOperation(state.groups, liveIds, {
        type: 'moveItem',
        groupId: null,
        itemId: input.itemId,
      });
      if (JSON.stringify(groups) === JSON.stringify(state.groups)) {
        return { status: 'applied', changed: false, value: current };
      }
      await writeCloudItemGroupsLocked(lockedTx, workspaceId, groups);
      return {
        status: 'applied',
        changed: true,
        value: { groupId: null, groupName: null },
      };
    },
  );
  return result ?? { status: 'not_found' };
}
