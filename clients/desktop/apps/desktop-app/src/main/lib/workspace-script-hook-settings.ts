import {
  createWorkspaceSettingsCommands,
  type ScriptHookSettingsSource,
  type WorkspacePlanDetectionUpdateRequest,
  type WorkspaceScriptsUpdateRequest,
  type WorkspaceSettingsCommands,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import type { W5WorkspaceCommandHost } from '@canopy/core-runtime/node/w5/workspace-metadata/ports';
import { normalizeHookInputMap } from '@canopy/desktop-shared/types';
import { captureBackgroundExecutionContext } from '../services/background-execution-context';
import {
  routeWorkspaceScriptsUpdate,
  type WorkspaceScriptsRouteCaller,
} from './daemon-workspace-scripts-route';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';
import {
  desktopW5WorkspaceCommandHost,
  desktopW5WorkspaceManifestEditor,
} from './w5-workspace-command-host';

export {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
  type ScriptHookSettingsSource,
  type WorkspaceHooksChange,
  type WorkspaceHooksUpdateRequest,
  type WorkspacePlanDetectionUpdateRequest,
  type WorkspaceScriptsChange,
  type WorkspaceScriptsUpdateRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';

export function captureDesktopHookExecutionContext(): Promise<
  string | undefined
> {
  return captureBackgroundExecutionContext();
}

export function createDesktopWorkspaceSettingsCommands(
  host: W5WorkspaceCommandHost<ScriptHookSettingsSource>,
): WorkspaceSettingsCommands {
  return createWorkspaceSettingsCommands({
    ...host,
    manifest: desktopW5WorkspaceManifestEditor,
    isWritableScope: (workspaceId) => isWritableScope(workspaceId),
    readOnlyScopeMessage: READ_ONLY_SCOPE_ERROR,
    normalizeHookInputMap,
    captureHookExecutionContext: captureDesktopHookExecutionContext,
  });
}

let settingsCommands: WorkspaceSettingsCommands | undefined;

function workspaceSettingsCommands(): WorkspaceSettingsCommands {
  settingsCommands ??= createDesktopWorkspaceSettingsCommands(
    desktopW5WorkspaceCommandHost<ScriptHookSettingsSource>(),
  );
  return settingsCommands;
}

export async function updateWorkspaceScripts(
  request: WorkspaceScriptsUpdateRequest,
  routeCaller?: WorkspaceScriptsRouteCaller,
): Promise<void> {
  if (routeCaller !== undefined) {
    const routed = await routeWorkspaceScriptsUpdate(request, routeCaller);
    if (routed) return;
  }
  return workspaceSettingsCommands().updateScripts(request);
}

export async function updateWorkspacePlanDetection(
  request: WorkspacePlanDetectionUpdateRequest,
): Promise<void> {
  return workspaceSettingsCommands().updatePlanDetection(request);
}
