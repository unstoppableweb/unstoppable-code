import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  closeDaemonCoworkCreates,
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
  type DaemonWorktreeSettingsClient,
  type DaemonWorktreeSettingsSave,
} from '../lib/daemon-worktree-settings-route';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { readWorktreeRevisionEvidence } from './core-workspace-adapter';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  isElectronDaemonPreForwardRefusal,
  isElectronDaemonRefusal,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { onDaemonOwnerQuit } from './electron-daemon-owner';
import { markDesktopW5ReadCacheDirty } from './w5-read-cache-server';
import { markDaemonPluginDefaultsUnsettled } from '../lib/workspace-plugin-defaults';
import { publishSidebarItemGroupsChangedElsewhere } from '../lib/sidebar-item-groups';

const owner = new AbortController();

/** Dedicated, lazy main session for the workspace default-plugins save. */
async function pluginsSession(): Promise<DaemonWorktreeSettingsClient> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_settings', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:workspace-plugins',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.workspace.write', 'core.workspace.plugins.write'],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/** Main's own session: this app's proven peer, never a window. */
async function session(): Promise<DaemonWorktreeSettingsClient> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_settings', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    // Without a trusted host no daemon can start.
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:worktree-settings',
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      'core.worktree.write',
      'core.workEntry.write',
      'core.sidebar.write',
      'core.workspace.write',
      'core.workspace.retention.write',
      'core.workspace.cowork.write',
      'core.workspace.repository.write',
    ],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/**
 * After a save the daemon took or may have applied: the files it may have
 * written stop being served from main's read cache, a Cowork or default
 * plugins save's plugin layer is marked unsettled (advancing the defaults
 * revision when the save may change it), the windows refresh the
 * sidebar groups the daemon may have written, and the desktop structure is
 * scheduled, before the IPC answers. The W5 commit-event bridge refreshes
 * registries and reconciles plugin defaults when the event arrives; main
 * runs no reconcile of its own (CAN-10387).
 */
export function afterSave({
  operation,
  workspaceId,
  mayChangePluginDefaults,
}: DaemonWorktreeSettingsSave): Promise<void> {
  if (operation === 'core.workspace.create' && workspaceId) {
    markDesktopW5ReadCacheDirty([
      { kind: 'index' },
      { kind: 'manifest', workspaceId },
      { kind: 'worktrees', workspaceId },
    ]);
    scheduleDesktopStructureChanged('structural.workspace-metadata');
    return Promise.resolve();
  }
  // A Cowork create (CAN-9912 L6 S2): the index re-capture finds its manifest.
  if (operation === 'core.workspace.create') {
    markDesktopW5ReadCacheDirty([{ kind: 'index' }]);
    scheduleDesktopStructureChanged('structural.cowork-workspace');
    return Promise.resolve();
  }
  markDesktopW5ReadCacheDirty(
    operation === 'core.workspace.retention.update'
      ? [
          { kind: 'manifest', workspaceId },
          { kind: 'worktrees', workspaceId },
        ]
      : operation === 'core.workspace.cowork.update' ||
          operation === 'core.workspace.plugins.update'
        ? [{ kind: 'manifest', workspaceId }]
        : [{ kind: 'worktrees', workspaceId }],
  );
  if (
    operation === 'core.workspace.cowork.update' ||
    operation === 'core.workspace.plugins.update'
  )
    markDaemonPluginDefaultsUnsettled(
      workspaceId,
      operation === 'core.workspace.plugins.update' ||
        mayChangePluginDefaults === true,
    );
  // The daemon may have reconciled or written the sidebar groups (CAN-9912
  // Q5, B-1). A Cowork save's Work Entry stamp is published by the route's
  // `workEntriesMayHaveChanged`, refused saves included (CAN-10387).
  if (
    operation === 'core.worktree.update' ||
    operation === 'core.worktree.reorder' ||
    operation.startsWith('core.sidebar.group.')
  )
    publishSidebarItemGroupsChangedElsewhere(workspaceId);
  scheduleDesktopStructureChanged(
    operation === 'core.workspace.cowork.update'
      ? 'structural.cowork-workspace'
      : 'structural.workspace-metadata',
  );
  // Settled: callers await this hook, as they did its earlier reconcile.
  return Promise.resolve();
}

/**
 * Registers the production worktree settings route (CAN-9912): macOS, Linux
 * and Windows send the local window's own worktree update and move to the
 * daemon, and every retention save, which only the daemon decides (CAN-4414).
 * `track` receives each routed save, so the runtime's shutdown waits for it
 * before the daemon sessions close. Registering makes no contact.
 */
export function registerDesktopDaemonWorktreeSettingsRoute(
  track: (pending: Promise<unknown>) => void,
): () => void {
  const unregister = registerDaemonWorktreeSettingsRoute(
    createDaemonWorktreeSettingsRoute({
      reachable: () => !getElectronDaemonHealth().isLatched(),
      session,
      pluginsSession,
      unreachableReason: daemonUnreachableReason,
      refused: isElectronDaemonRefusal,
      preForwardRefused: isElectronDaemonPreForwardRefusal,
      onFallback: (reason) =>
        getElectronDaemonHealth().noteFallback('worktree_settings', reason),
      readWorktreeRevision: async (workspaceId, worktreeId) =>
        (await readWorktreeRevisionEvidence(workspaceId, worktreeId))
          ?.eligibility ?? null,
      afterSave,
      workEntriesMayHaveChanged: publishSidebarItemGroupsChangedElsewhere,
      track,
    }),
  );
  // CAN-9912 L6 S2: refuse new chat project creates synchronously as soon as
  // app quit begins (`beginDaemonOwnerQuit` in cleanupRuntimeResources).
  let activeRegistration = true;
  onDaemonOwnerQuit(() => {
    if (activeRegistration) closeDaemonCoworkCreates();
  });
  return (): void => {
    activeRegistration = false;
    unregister();
  };
}
