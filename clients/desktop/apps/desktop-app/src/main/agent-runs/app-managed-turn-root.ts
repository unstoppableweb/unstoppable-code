import { realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  isWorkflowAssistantScopeId,
} from '@canopy/desktop-shared/types';
import { WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX } from '@canopy/protocol/chat-targets';
import {
  getPipelineEditorHomeDir,
  getWorkflowAssistantHomeDir,
  getWorkflowAssistantHomesDir,
} from '../lib/paths';

export const APP_MANAGED_ROOT_ID_PREFIX = 'app-managed:';
export const PIPELINE_EDITOR_HOME_ROOT_ID = `${APP_MANAGED_ROOT_ID_PREFIX}pipeline-editor-home`;
export { WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX };

export interface AppManagedTurnRoot {
  kind: 'pipeline-editor-home' | 'workflow-assistant-home';
  id: string;
  path: string;
}

export function isAppManagedRootId(id: string): boolean {
  return id.startsWith(APP_MANAGED_ROOT_ID_PREFIX);
}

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
