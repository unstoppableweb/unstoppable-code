import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { getWorkspaceType, isCoworkWorkspace } from './workspace-registry';
import { validateId } from './validation';

export class CoworkWorkspaceNotRegisteredError extends Error {
  constructor(readonly workspaceId: string) {
    super(`Project ${workspaceId} is not a cowork project`);
    this.name = 'CoworkWorkspaceNotRegisteredError';
  }
}

export function assertWorkEntryWorkspace(projectId: string): string {
  validateId(projectId, 'projectId');
  if (isBotProjectId(projectId)) {
    return projectId;
  }
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  if (isCoworkWorkspace(workspaceId)) return workspaceId;
  if (getWorkspaceType(workspaceId) !== null)
    throw new Error(`Project ${workspaceId} is not a cowork project`);
  throw classifyError(
    new CoworkWorkspaceNotRegisteredError(workspaceId),
    'external.service_unavailable',
  );
}
