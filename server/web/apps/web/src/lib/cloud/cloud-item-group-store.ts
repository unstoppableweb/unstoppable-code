import {
  isSidebarItemGroupRetained,
  resolveSidebarItemGroupCollapsed,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import type { Prisma } from '../../../generated/client';
import { readCloudItemGroups } from './cloud-item-group-model';

/** Caller holds lockCloudWorkspace; metadata and revision commit together. */
export async function writeCloudItemGroupsLocked(
  tx: Prisma.TransactionClient,
  workspaceId: number,
  groups: readonly SidebarItemGroup[],
): Promise<void> {
  await tx.cloudWorkspace.update({
    where: { id: workspaceId },
    data: {
      itemGroups: {
        version: 1,
        groups: groups.map((group) => ({
          id: group.id,
          name: group.name,
          color: group.color,
          collapsed: group.collapsed,
          ...(group.labelHidden ? { labelHidden: true } : {}),
          ...(group.keepWhenEmpty ? { keepWhenEmpty: true } : {}),
          memberIds: [...group.memberIds],
        })),
      },
      itemGroupsRevision: { increment: 1 },
    },
  });
}

/** Durable lifecycle cleanup, including the last-member/empty-group case. */
export async function removeCloudItemGroupMemberLocked(
  tx: Prisma.TransactionClient,
  workspace: { id: number; itemGroups?: unknown },
  itemId?: string,
): Promise<void> {
  if (workspace.itemGroups == null) return;
  const groups = readCloudItemGroups(workspace.itemGroups);
  const next =
    itemId === undefined
      ? []
      : groups
          .map((group) => {
            const memberIds = group.memberIds.filter((id) => id !== itemId);
            return {
              ...group,
              memberIds,
              collapsed: resolveSidebarItemGroupCollapsed(
                { ...group, memberIds },
                group.memberIds.length,
              ),
            };
          })
          .filter(isSidebarItemGroupRetained);
  if (JSON.stringify(next) !== JSON.stringify(groups))
    await writeCloudItemGroupsLocked(tx, workspace.id, next);
}

/** Pending intent is persisted with the provisioning claim, never supplied by its retry. */
export async function attachCloudItemGroupMemberLocked(
  tx: Prisma.TransactionClient,
  workspace: { id: number; itemGroups?: unknown },
  itemId: string,
  groupId: string,
): Promise<void> {
  const groups = readCloudItemGroups(workspace.itemGroups);
  if (!groups.some((group) => group.id === groupId)) return;
  const next = groups
    .map((group) => {
      const memberIds =
        group.id === groupId
          ? [...group.memberIds.filter((id) => id !== itemId), itemId]
          : group.memberIds.filter((id) => id !== itemId);
      return {
        ...group,
        memberIds,
        collapsed: resolveSidebarItemGroupCollapsed(
          { ...group, memberIds },
          group.memberIds.length,
        ),
      };
    })
    .filter(isSidebarItemGroupRetained);
  if (JSON.stringify(next) !== JSON.stringify(groups))
    await writeCloudItemGroupsLocked(tx, workspace.id, next);
}

/** Root-tab promotion keeps the task in its group; a last-tab close removes it. */
export async function replaceCloudItemGroupMemberLocked(
  tx: Prisma.TransactionClient,
  workspace: { id: number; itemGroups?: unknown },
  itemId: string,
  successorId?: string,
): Promise<void> {
  if (workspace.itemGroups == null) return;
  const groups = readCloudItemGroups(workspace.itemGroups);
  const next = groups
    .map((group) => {
      const memberIds = group.memberIds.flatMap((id) =>
        id !== itemId ? [id] : successorId === undefined ? [] : [successorId],
      );
      return {
        ...group,
        memberIds,
        collapsed: resolveSidebarItemGroupCollapsed(
          { ...group, memberIds },
          group.memberIds.length,
        ),
      };
    })
    .filter(isSidebarItemGroupRetained);
  if (JSON.stringify(next) !== JSON.stringify(groups))
    await writeCloudItemGroupsLocked(tx, workspace.id, next);
}
