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

async function session(): Promise<DaemonWorktreeSettingsClient> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_settings', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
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
  return Promise.resolve();
}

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
  let activeRegistration = true;
  onDaemonOwnerQuit(() => {
    if (activeRegistration) closeDaemonCoworkCreates();
  });
  return (): void => {
    activeRegistration = false;
    unregister();
  };
}
