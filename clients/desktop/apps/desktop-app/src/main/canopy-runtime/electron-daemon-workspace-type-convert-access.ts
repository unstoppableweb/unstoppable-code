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

/**
 * Registers the production conversion route (CAN-9912): macOS, Linux and
 * Windows (CAN-9905) send the local window's own conversion to single-repo to
 * the daemon. `track`
 * receives each routed conversion, so shutdown waits for it before the daemon
 * sessions close. Registering makes no contact.
 */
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

/**
 * Main's side of a conversion the daemon decided, or may have: the project's
 * files stop being served from main's read cache, the desktop structure is
 * scheduled, and the path registries are refreshed from a fresh read, as the
 * in-process conversion does after its decision.
 */
async function afterRoutedConversion(workspaceId: string): Promise<void> {
  markDesktopW5ReadCacheDirty([
    { kind: 'index' },
    { kind: 'manifest', workspaceId },
    { kind: 'worktrees', workspaceId },
  ]);
  scheduleDesktopStructureChanged('structural.workspace-metadata');
  await readAllSidebarItems({ persistRemovalCleanup: false });
}

/**
 * A window's conversion to single-repo on the daemon where selected: true
 * when the daemon took it, false to convert in process. It runs in main's
 * workspace mutation queue, as the in-process conversion does. Main's
 * worktree creation does not take that queue, so the queue alone does not
 * keep a new worktree out. The daemon re-checks the list inside its commit
 * and fences the list's image there. A row main records after that check
 * changes the image, and the decision is refused instead of converting a
 * project that has a worktree.
 */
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
