import { isDeepStrictEqual } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  SidebarItem,
  SidebarItemsFile,
  SidebarItemsSaveOptions,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { markForeignPipelineResultsSeen } from '../services/foreign-activity-sources';
import { serializeWorkspaceMutation } from './chat-project-operation-queue';
import {
  admitSidebarItems,
  readAllSidebarItemsSnapshot,
  validatePreservedWorkspaceId,
  WorkspaceIndexUnreadableError,
} from './sidebar-items';
import { IdentifierValidationError, validateId } from './validation';
import { WorkspaceMetadataRefusedError } from '@canopy/core-runtime/node/w5/workspace-metadata/metadata';
import type {
  WorkspaceMetadataPatch,
  WorkspaceMetadataUpdateRequest,
} from './workspace-metadata';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktreesDetailed,
  WorktreeRegistryUnreadableError,
} from './workspace-persistence';
import {
  diffWorktreePipelineResultsSeen,
  type WorktreePipelineResultsSeenChange,
} from './worktree-pipeline-results-seen';
import {
  WorktreeUpdateRefusedError,
  type WorktreeMetadataPatch,
  type WorktreeUpdateRequest,
} from './worktree-update';

export interface SidebarSaveRequest {
  source: 'projects_save';
  items: SidebarItem[];
  options?: SidebarItemsSaveOptions;
  previousItems?: readonly SidebarItem[];
  updateWorkspaceMetadata: (
    request: WorkspaceMetadataUpdateRequest,
  ) => Promise<unknown>;
  saveWorkspaceOrder: (workspaceOrder: readonly string[]) => Promise<unknown>;
  updateWorktree: (request: WorktreeUpdateRequest) => Promise<unknown>;
  markPipelineResultsSeen: (request: {
    workspaceId: string;
    worktreeId: string;
    expectedCreatedAt: string;
    seen: readonly string[];
    unseen: readonly string[];
  }) => Promise<{ newlySeen: readonly string[] }>;
}

export type SidebarSaveRefusal = 'invalid-request' | 'index-unavailable';

function isResultUnavailable(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { details } = error.payload;
  return (
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    details.reason === 'result-unavailable'
  );
}

export class SidebarSaveRefusedError extends Error {
  constructor(
    readonly reason: SidebarSaveRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'SidebarSaveRefusedError';
  }
}

function metadataPatch(
  incoming: SidebarItem,
  before: SidebarItem,
  current: SidebarItem,
): WorkspaceMetadataPatch {
  const patch: WorkspaceMetadataPatch = {};
  if (incoming.name !== before.name && incoming.name !== current.name)
    patch.name = incoming.name;
  if (incoming.color !== before.color && incoming.color !== current.color)
    patch.color = incoming.color;
  if (
    incoming.collapsed !== before.collapsed &&
    incoming.collapsed !== current.collapsed
  )
    patch.collapsed = incoming.collapsed;
  if (
    Boolean(incoming.pinned) !== Boolean(before.pinned) &&
    Boolean(incoming.pinned) !== Boolean(current.pinned)
  )
    patch.pinned = incoming.pinned === true;
  if (
    (incoming.itemSortMode ?? 'manual') !== (before.itemSortMode ?? 'manual') &&
    (incoming.itemSortMode ?? 'manual') !== (current.itemSortMode ?? 'manual')
  )
    patch.itemSortMode = incoming.itemSortMode ?? 'manual';
  if (
    (incoming.alwaysShow !== false) !== (before.alwaysShow !== false) &&
    (incoming.alwaysShow !== false) !== (current.alwaysShow !== false)
  )
    patch.alwaysShow = incoming.alwaysShow !== false;
  if (
    incoming.type !== 'cowork' &&
    before.type !== 'cowork' &&
    current.type !== 'cowork'
  ) {
    if (
      !isDeepStrictEqual(
        incoming.activitySectionOrder ?? [],
        before.activitySectionOrder ?? [],
      ) &&
      !isDeepStrictEqual(
        incoming.activitySectionOrder ?? [],
        current.activitySectionOrder ?? [],
      )
    )
      patch.activitySectionOrder = incoming.activitySectionOrder ?? [];
    if (
      !isDeepStrictEqual(incoming.startPage, before.startPage) &&
      !isDeepStrictEqual(incoming.startPage, current.startPage)
    ) {
      patch.startPage =
        incoming.startPage === undefined
          ? { kind: 'inherit' }
          : { kind: 'set', startPage: incoming.startPage };
    }
  }
  return patch;
}

function worktreePatch(
  incoming: WorktreeData,
  before: WorktreeData,
  current: WorktreeData,
): WorktreeMetadataPatch {
  const patch: WorktreeMetadataPatch = {};
  const edited = <T>(read: (row: WorktreeData) => T): boolean =>
    !isDeepStrictEqual(read(incoming), read(before)) &&
    !isDeepStrictEqual(read(incoming), read(current));
  if (edited((row) => row.label)) patch.label = incoming.label ?? null;
  if (edited((row) => row.hidden === true))
    patch.hidden = incoming.hidden === true;
  if (edited((row) => row.pinned === true))
    patch.pinned = incoming.pinned === true;
  if (edited((row) => row.branchGroupingOverride))
    patch.branchGroupingOverride = incoming.branchGroupingOverride ?? null;
  if (edited((row) => row.trackedBaseBranch))
    patch.trackedBaseBranch = incoming.trackedBaseBranch ?? null;
  const bases: Record<string, string | null> = {};
  for (const repoId of Array.from(
    new Set([
      ...Object.keys(incoming.trackedRepoBaseBranches ?? {}),
      ...Object.keys(before.trackedRepoBaseBranches ?? {}),
    ]),
  )) {
    if (edited((row) => row.trackedRepoBaseBranches?.[repoId]))
      bases[repoId] = incoming.trackedRepoBaseBranches?.[repoId] ?? null;
  }
  if (Object.keys(bases).length) patch.trackedRepoBaseBranches = bases;
  return patch;
}

export interface SidebarPipelineResultsSeenRequest {
  source: 'projects_save';
  workspaceId: string;
  worktreeId: string;
  createdAt: string;
  change: WorktreePipelineResultsSeenChange;
  markPipelineResultsSeen: SidebarSaveRequest['markPipelineResultsSeen'];
}

export async function recordSidebarPipelineResultsSeen(
  request: SidebarPipelineResultsSeenRequest,
): Promise<void> {
  if (request.source !== 'projects_save' || !request.createdAt)
    throw new SidebarSaveRefusedError(
      'invalid-request',
      'Invalid sidebar pipeline results change',
    );
  validateId(request.workspaceId, 'workspaceId');
  validateId(request.worktreeId, 'worktreeId');
  const { newlySeen } = await request.markPipelineResultsSeen({
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
    expectedCreatedAt: request.createdAt,
    seen: request.change.seen,
    unseen: request.change.unseen,
  });
  if (newlySeen.length)
    markForeignPipelineResultsSeen(request.workspaceId, request.worktreeId, [
      ...newlySeen,
    ]);
}

export async function saveSidebarItems(
  request: SidebarSaveRequest,
): Promise<SidebarItemsFile> {
  let admitted: ReadonlySet<string>;
  try {
    if (request.source !== 'projects_save')
      throw new SidebarSaveRefusedError(
        'invalid-request',
        'Unknown sidebar save source',
      );
    admitted = admitSidebarItems(
      request.items,
      request.previousItems,
    ).preserveIds;
    request.options?.preserveWorkspaceIds?.forEach(
      validatePreservedWorkspaceId,
    );
  } catch (error) {
    if (error instanceof IdentifierValidationError)
      throw new SidebarSaveRefusedError('invalid-request', error.message);
    throw error;
  }
  const preserve = new Set([
    ...(request.options?.preserveWorkspaceIds ?? []),
    ...admitted,
  ]);
  const replaceOrder = request.options?.replaceWorkspaceOrder === true;
  return serializeWorkspaceMutation(async () => {
    const snapshot = await readAllSidebarItemsSnapshot();
    if (snapshot.indexAuthority === 'unreadable')
      throw new SidebarSaveRefusedError(
        'index-unavailable',
        new WorkspaceIndexUnreadableError(snapshot.indexUnserved).message,
      );
    const currentById = new Map(
      snapshot.file.items.map((item) => [item.id, item]),
    );
    const beforeById = new Map(
      request.previousItems?.map((item) => [item.id, item]),
    );
    const incomingIds = new Set(request.items.map((item) => item.id));
    const indexedIds = new Set(snapshot.indexedWorkspaceIds);
    for (const id of Array.from(indexedIds))
      if (!incomingIds.has(id)) preserve.add(id);
    for (const incoming of request.items) {
      const current = currentById.get(incoming.id);
      if (!current || preserve.has(incoming.id)) {
        if (indexedIds.has(incoming.id)) preserve.add(incoming.id);
        continue;
      }
      const config = await readWorkspaceConfigDetailed(incoming.id);
      const list =
        incoming.type === 'cowork'
          ? undefined
          : await readWorkspaceWorktreesDetailed(incoming.id);
      if (
        config.authority !== 'ok' ||
        (list && list.authority !== 'ok') ||
        incoming.type !== current.type
      ) {
        preserve.add(incoming.id);
        continue;
      }
      try {
        const before = beforeById.get(incoming.id) ?? current;
        const patch = metadataPatch(incoming, before, current);
        if (Object.keys(patch).length)
          await request.updateWorkspaceMetadata({
            workspaceId: incoming.id,
            patch,
            source: 'projects_save',
          });
        if (incoming.type === 'cowork' || current.type === 'cowork') continue;
        const delivered = beforeById.get(incoming.id);
        for (const worktree of incoming.worktrees) {
          const stored = list?.worktrees.find(
            (row) =>
              row.uuid === worktree.uuid &&
              row.createdAt === worktree.createdAt,
          );
          if (!stored) continue;
          const previous =
            delivered && delivered.type !== 'cowork'
              ? delivered.worktrees.find(
                  (row) =>
                    row.uuid === worktree.uuid &&
                    row.createdAt === worktree.createdAt,
                )
              : undefined;
          if (previous) {
            const patch = worktreePatch(worktree, previous, stored);
            if (Object.keys(patch).length)
              await request.updateWorktree({
                workspaceId: incoming.id,
                worktreeId: worktree.uuid,
                expectedCreatedAt: worktree.createdAt,
                patch,
              });
          }
          const change = diffWorktreePipelineResultsSeen(
            previous ?? stored,
            worktree,
          );
          if (!previous) change.unseen = [];
          if (change.seen.length || change.unseen.length)
            await recordSidebarPipelineResultsSeen({
              source: 'projects_save',
              workspaceId: incoming.id,
              worktreeId: worktree.uuid,
              createdAt: worktree.createdAt,
              change,
              markPipelineResultsSeen: request.markPipelineResultsSeen,
            });
        }
      } catch (error) {
        if (
          error instanceof WorktreeRegistryUnreadableError ||
          (error instanceof WorktreeUpdateRefusedError &&
            (error.reason === 'not-found' ||
              error.reason === 'worktrees-unavailable')) ||
          (error instanceof WorkspaceMetadataRefusedError &&
            ['not-found', 'configuration-unavailable'].includes(
              error.reason,
            )) ||
          isResultUnavailable(error)
        ) {
          preserve.add(incoming.id);
          continue;
        }
        throw error;
      }
    }
    if (replaceOrder)
      await request.saveWorkspaceOrder(
        request.items
          .filter((item) => indexedIds.has(item.id) && !preserve.has(item.id))
          .map((item) => item.id),
      );
    const committed = await readAllSidebarItemsSnapshot();
    for (const id of committed.indexedWorkspaceIds)
      if (!committed.file.items.some((item) => item.id === id))
        preserve.add(id);
    const preservedWorkspaceIds = committed.indexedWorkspaceIds.filter((id) =>
      preserve.has(id),
    );
    return {
      ...committed.file,
      items: committed.file.items.filter((item) => !preserve.has(item.id)),
      ...(preservedWorkspaceIds.length ? { preservedWorkspaceIds } : {}),
    };
  });
}
