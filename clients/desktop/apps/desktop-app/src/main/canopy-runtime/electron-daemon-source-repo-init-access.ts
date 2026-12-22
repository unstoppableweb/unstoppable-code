import { readW5Revisions } from '../lib/w5-commit-log-file-store';
import type {
  CanopyCallerDescriptor,
  CoreWorkspaceSourceChangesApplyResult,
} from '@canopy/protocol/canopy-core';
import type {
  WorkspaceInitGitResponse,
  MultiRepoSidebarItem,
  ProjectApplySourceChangesRequest,
  WorkspaceApplySourceChangesRequest,
} from '@canopy/desktop-shared/types';
import { serializeWorkspaceMutation } from '../lib/chat-project-operation-queue';
import { validateCanopyJson } from '../lib/canopy-json';
import {
  createDaemonSourceRepoInitRoute,
  mayHaveBeenInitialized,
  registerDaemonSourceRepoInitRoute,
  routeWorkspaceSourceRepoInit,
  routableSourceWrites,
} from '../lib/daemon-source-repo-init-route';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { readWorkspaceConfig } from '../lib/workspace-persistence';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache';

/**
 * Registers the production source repository initialization route (CAN-9912):
 * macOS, Linux, and Windows send `workspace:init-git`
 * (`core.workspace.sourceRepo.initialize`) to `core-daemon`. Registering
 * makes no contact.
 */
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

/**
 * Routes `workspace:init-git` (`core.workspace.sourceRepo.initialize`) to
 * `core-daemon` where selected and advertised, projecting `sourceRepoPath`
 * locally from the committed W5 manifest so host paths never cross the wire.
 * Returns `null` when unselected, unadvertised, or non-window.
 */
export function initializeSourceRepoOnDaemon(
  request: { readonly workspaceId: string; readonly repoName?: string },
  caller: CanopyCallerDescriptor | undefined,
): Promise<WorkspaceInitGitResponse | null> {
  return serializeWorkspaceMutation(async () => {
    let result: Awaited<ReturnType<typeof routeWorkspaceSourceRepoInit>>;
    try {
      result = await routeWorkspaceSourceRepoInit(request, caller);
    } catch (error) {
      if (mayHaveBeenInitialized(error))
        await afterRoutedSourceRepoInit(request.workspaceId).catch(
          () => undefined,
        );
      throw error;
    }
    if (result === null) return null;
    await afterRoutedSourceRepoInit(request.workspaceId);
    const config = await readWorkspaceConfig(request.workspaceId);
    const sourceRepoPath = config.sourceRepoPath;
    if (!sourceRepoPath) {
      throw new Error(
        `Project ${request.workspaceId} did not record a source repository path after initialization.`,
      );
    }
    return {
      sourceRepoPath,
      manifest: validateCanopyJson(
        result.manifest,
        'Daemon source repository initialization manifest',
      ),
      warnings: result.warnings,
    };
  });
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

/** Checkout preparation and background setup stay with the host's window.
 * A lost answer must never trigger a second write or a checkout rollback. */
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
