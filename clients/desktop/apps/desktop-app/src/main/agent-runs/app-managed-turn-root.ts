import { realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WorkerAgentTurnLaunch } from '@canopy/protocol/canopy-core';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  isWorkflowAssistantScopeId,
} from '@canopy/desktop-shared/types';
import {
  getPipelineEditorHomeDir,
  getWorkflowAssistantHomeDir,
  getWorkflowAssistantHomesDir,
} from '../lib/paths';

/** Every app-managed launch root id starts with this; the Files catalog never issues it. */
export const APP_MANAGED_ROOT_ID_PREFIX = 'app-managed:';
/** The shared Pipeline Editor home. */
export const PIPELINE_EDITOR_HOME_ROOT_ID = `${APP_MANAGED_ROOT_ID_PREFIX}pipeline-editor-home`;
/** One workflow assistant scope's own home; the scope id follows the prefix. */
export const WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX = `${APP_MANAGED_ROOT_ID_PREFIX}workflow-assistant-home:`;

export interface AppManagedTurnRoot {
  kind: 'pipeline-editor-home' | 'workflow-assistant-home';
  id: string;
  path: string;
}

export function isAppManagedRootId(id: string): boolean {
  return id.startsWith(APP_MANAGED_ROOT_ID_PREFIX);
}

/**
 * The app-managed home a Pipeline Editor scope runs in, derived only from the
 * scope ids (CAN-9113). Null for every other scope, and for an editor scope
 * id that could name a path.
 */
export function appManagedTurnRoot(scope: {
  workspaceId: string;
  worktreeId: string;
}): AppManagedTurnRoot | null {
  if (scope.workspaceId !== PIPELINE_EDITOR_PROJECT_ID) return null;
  if (isWorkflowAssistantScopeId(scope.worktreeId))
    return {
      kind: 'workflow-assistant-home',
      id: `${WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX}${scope.worktreeId}`,
      path: getWorkflowAssistantHomeDir(scope.worktreeId),
    };
  if (/[/\\\0]|\.\./.test(scope.worktreeId)) return null;
  return {
    kind: 'pipeline-editor-home',
    id: PIPELINE_EDITOR_HOME_ROOT_ID,
    path: getPipelineEditorHomeDir(),
  };
}

/** The workflow assistant scope's own home, by the same derivation; null for any other scope. */
export function getAppManagedWorkflowAssistantHomeDir(scope: {
  workspaceId: string;
  worktreeId: string;
}): string | null {
  return appManagedTurnRoot(scope)?.kind === 'workflow-assistant-home'
    ? getWorkflowAssistantHomeDir(scope.worktreeId)
    : null;
}

const canonical = (path: string): Promise<string | null> =>
  realpath(path).catch(() => null);

/**
 * The scope's app-managed root at its real path, or null when it does not
 * exist or a workflow assistant home resolves outside the homes folder.
 */
export async function resolveAppManagedTurnRoot(scope: {
  workspaceId: string;
  worktreeId: string;
}): Promise<{ id: string; path: string } | null> {
  const root = appManagedTurnRoot(scope);
  if (root === null) return null;
  const path = await canonical(root.path);
  if (path === null) return null;
  if (root.kind === 'workflow-assistant-home') {
    const homes = await canonical(getWorkflowAssistantHomesDir());
    if (homes === null || dirname(path) !== homes) return null;
  }
  return { id: root.id, path };
}

/**
 * The worker's directory for an app-managed launch root: only the scope's own
 * root, by its exact id, for a Pipeline Editor launch. Null otherwise.
 */
export async function appManagedRootPath(
  scope: { workspaceId: string; worktreeId: string },
  rootId: string,
  surface: WorkerAgentTurnLaunch['surface'],
): Promise<string | null> {
  if (surface !== 'pipeline_editor') return null;
  const root = await resolveAppManagedTurnRoot(scope);
  return root !== null && root.id === rootId ? root.path : null;
}
