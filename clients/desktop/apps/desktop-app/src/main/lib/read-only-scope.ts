import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';

export const READ_ONLY_SCOPE_ERROR =
  'Shared-container recipient workspaces are read-only';

/** Whether a renderer-selected scope may reach a content writer. */
export function isWritableScope(projectId: string): boolean {
  return projectId !== SHARED_CONTAINER_VIEWER_PROJECT_ID;
}

/** Fail closed before a renderer-selected scope reaches any content writer. */
export function assertWritableScope(projectId: string): void {
  if (!isWritableScope(projectId)) {
    throw new Error(READ_ONLY_SCOPE_ERROR);
  }
}
