import { readW5Revisions } from '../lib/w5-commit-log-file-store';
import type {
  CanopyCallerDescriptor,
  CoreWorkspaceSourceChangesApplyResult,
} from '@canopy/protocol/canopy-core';
import type {
  MultiRepoSidebarItem,
  ProjectApplySourceChangesRequest,
  WorkspaceApplySourceChangesRequest,
} from '@canopy/desktop-shared/types';
import { serializeWorkspaceMutation } from '../lib/chat-project-operation-queue';
import {
  createDaemonSourceRepoInitRoute,
  mayHaveBeenInitialized,
  registerDaemonSourceRepoInitRoute,
  routableSourceWrites,
} from '../lib/daemon-source-repo-init-route';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache';

export function registerDesktopDaemonSourceRepoInitRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  return registerDaemonSourceRepoInitRoute(
    createDaemonSourceRepoInitRoute(
      workspaceMainRouteOptions(
        workspaceMainSession('electron-main:workspace-source-repo-init', [
          'core.workspace.write',
          'core.workspace.sourceRepo.write',
        ]),
        track,
      ),
    ),
  );
}

async function afterRoutedSourceRepoInit(
  workspaceId: string,
): ReturnType<typeof readAllSidebarItems> {
  markDesktopW5ReadCacheDirty([
    { kind: 'index' },
    { kind: 'manifest', workspaceId },
    { kind: 'worktrees', workspaceId },
  ]);
  scheduleDesktopStructureChanged('structural.workspace-metadata');
  return readAllSidebarItems({ persistRemovalCleanup: false });
}

export function promoteOnDaemon(
  request: { workspaceId: string; name: string },
  caller: CanopyCallerDescriptor,
): Promise<MultiRepoSidebarItem | null> {
  const { workspaceId, name } = request;
  const route = routableSourceWrites(workspaceId, caller);
  if (!route) return Promise.resolve(null);
  return serializeWorkspaceMutation(async () => {
    const [current] = await readW5Revisions([
      { kind: 'workspace', workspaceId },
    ]);
    if (!current) throw new Error('Project revision unavailable.');
    try {
      const result = await route.promote({
        workspaceId,
        name,
        expectedRevision: current.revision,
      });
      if (!result) return null;
    } catch (error) {
      if (mayHaveBeenInitialized(error))
        await afterRoutedSourceRepoInit(workspaceId).catch(() => undefined);
      throw error;
    }
    const { items } = await afterRoutedSourceRepoInit(workspaceId);
    const promoted = items.find((item) => item.id === workspaceId);
    if (
      promoted?.type !== 'multi-repo' ||
      promoted.temporary ||
      !promoted.sourceRepoPath
    )
      throw new Error('The promoted project could not be reloaded.');
    return promoted;
  });
}

export async function applyOnDaemon(
  request:
    | WorkspaceApplySourceChangesRequest
    | ProjectApplySourceChangesRequest,
  worktreeId: string,
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorkspaceSourceChangesApplyResult | null> {
  const workspaceId =
    'projectId' in request ? request.projectId : request.workspaceId;
  const route = routableSourceWrites(workspaceId, caller);
  if (!route) return null;
  try {
    return await route.apply({ workspaceId, worktreeId, request });
  } finally {
    markDesktopW5ReadCacheDirty([
      { kind: 'manifest', workspaceId },
      { kind: 'worktrees', workspaceId },
    ]);
    scheduleDesktopStructureChanged('structural.workspace-metadata');
  }
}
