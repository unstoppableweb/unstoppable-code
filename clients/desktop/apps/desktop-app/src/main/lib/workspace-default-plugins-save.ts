import type { SaveDefaultPluginsRequest } from '@canopy/desktop-shared/types';
import type { WorkspaceMetadataUpdateRequest } from './workspace-metadata';
import {
  updateWorkspacePlugins,
  type WorkspacePluginsSource,
  type WorkspacePluginsUpdateOutcome,
  type WorkspacePluginsUserChangeRequest,
} from './workspace-plugin-defaults';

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
