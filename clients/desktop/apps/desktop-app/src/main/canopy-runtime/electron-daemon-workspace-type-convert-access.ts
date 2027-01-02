import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createDaemonWorkspaceTypeConvertRoute,
  mayHaveBeenConverted,
  registerDaemonWorkspaceTypeConvertRoute,
  routeWorkspaceSingleRepoConversion,
} from '../lib/daemon-workspace-type-convert-route';
import { serializeWorkspaceMutation } from '../lib/chat-project-operation-queue';
import { readAllSidebarItems } from '../lib/sidebar-items';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import {
  workspaceMainRouteOptions,
  workspaceMainSession,
} from './electron-daemon-workspace-metadata-access';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache';

export function registerDesktopDaemonWorkspaceTypeConvertRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  return registerDaemonWorkspaceTypeConvertRoute(
    createDaemonWorkspaceTypeConvertRoute(
      workspaceMainRouteOptions(
        workspaceMainSession('electron-main:workspace-type-convert', [
          'core.workspace.write',
          'core.workspace.type.write',
        ]),
        track,
      ),
    ),
  );
}

async function afterRoutedConversion(workspaceId: string): Promise<void> {
  markDesktopW5ReadCacheDirty([
    { kind: 'index' },
    { kind: 'manifest', workspaceId },
    { kind: 'worktrees', workspaceId },
  ]);
  scheduleDesktopStructureChanged('structural.workspace-metadata');
  await readAllSidebarItems({ persistRemovalCleanup: false });
}

export function convertToSingleRepoOnDaemon(
  workspaceId: string,
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  return serializeWorkspaceMutation(() =>
    convertSerialized(workspaceId, caller),
  );
}

async function convertSerialized(
  workspaceId: string,
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  let routed: boolean;
  try {
    routed = await routeWorkspaceSingleRepoConversion(workspaceId, caller);
  } catch (error) {
    if (mayHaveBeenConverted(error))
      await afterRoutedConversion(workspaceId).catch(() => undefined);
    throw error;
  }
  if (routed) await afterRoutedConversion(workspaceId);
  return routed;
}
