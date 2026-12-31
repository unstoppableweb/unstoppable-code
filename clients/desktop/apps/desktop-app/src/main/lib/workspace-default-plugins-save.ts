import type { SaveDefaultPluginsRequest } from '@canopy/desktop-shared/types';
import type { WorkspaceMetadataUpdateRequest } from './workspace-metadata';
import {
  updateWorkspacePlugins,
  type WorkspacePluginsSource,
  type WorkspacePluginsUpdateOutcome,
  type WorkspacePluginsUserChangeRequest,
} from './workspace-plugin-defaults';

/**
 * The settings dialogs' save (`workspace:save-default-plugins`,
 * `project:save-default-plugins`). The payload carries two fields with
 * different owners (CAN-3799 field ownership), so it issues two typed
 * commands: the default plugins through `core.workspace.plugins.update`,
 * then Always show through `core.workspace.update`. Each writes only this
 * workspace's manifest; a refused plugins change writes neither. The IPC
 * handlers pass the projection of the registered plugins operation as
 * `updatePlugins` (W7b-1c), and the window's metadata save, which only the
 * daemon decides, as `saveMetadata` (CAN-9912 C1).
 */
export async function saveDefaultPluginsAndVisibility(
  request: SaveDefaultPluginsRequest,
  source: Extract<
    WorkspacePluginsSource,
    'workspace_settings' | 'project_settings'
  >,
  updatePlugins: (
    request: WorkspacePluginsUserChangeRequest,
  ) => Promise<WorkspacePluginsUpdateOutcome> = updateWorkspacePlugins,
  saveMetadata: (
    request: WorkspaceMetadataUpdateRequest & {
      source: 'desktop_canopy_client';
    },
  ) => Promise<void>,
): Promise<void> {
  const { expectedRevision } = request;
  if (
    expectedRevision !== undefined &&
    !(Number.isSafeInteger(expectedRevision) && expectedRevision >= 0)
  )
    throw new Error('Invalid workspace revision.');
  await updatePlugins({
    workspaceId: request.projectId,
    change: {
      kind: 'setDefaults',
      defaultPluginSelections: request.defaultPluginSelections,
    },
    source,
    ...(expectedRevision !== undefined && { expectedRevision }),
  });
  if (request.alwaysShow !== undefined) {
    await saveMetadata({
      workspaceId: request.projectId,
      patch: { alwaysShow: request.alwaysShow },
      source: 'desktop_canopy_client',
    });
  }
}
