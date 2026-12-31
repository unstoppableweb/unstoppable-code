import {
  type CoworkWorkEntryDeleteRequest,
  type CoworkWorkEntryDeleteResponse,
  type CoworkWorkEntryUpdateRequest,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { updateWorkEntry } from './cowork-work-entries';
import { getTelemetrySyncService } from '../services/telemetry-sync-service';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { getWorkspaceType, isCoworkWorkspace } from './workspace-registry';
import { validateId } from './validation';
import { deleteWorkEntry } from './work-entry-delete';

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

export async function updateWorkEntryMutation(
  request: CoworkWorkEntryUpdateRequest,
): Promise<void> {
  const workspaceId = assertWorkEntryWorkspace(request.projectId);
  validateId(request.entryId, 'entryId');
  if (
    request.status !== undefined &&
    request.status !== 'active' &&
    request.status !== 'done'
  ) {
    throw new Error(`Invalid work entry status ${String(request.status)}`);
  }
  if (request.pinned !== undefined && typeof request.pinned !== 'boolean') {
    throw new Error('Invalid work entry pinned state');
  }
  await updateWorkEntry(workspaceId, request.entryId, {
    ...(request.title !== undefined ? { title: request.title } : {}),
    ...(request.status !== undefined ? { status: request.status } : {}),
    ...(request.pinned !== undefined ? { pinned: request.pinned } : {}),
  });

  if (!isBotProjectId(workspaceId)) {
    const { emitStandaloneWorkEntrySummary } =
      await import('../services/standalone-chat-service');
    emitStandaloneWorkEntrySummary();
  }

  void getTelemetrySyncService()
    .refreshWorktreeMetadata(workspaceId, request.entryId)
    .catch(() => undefined);
}

export async function deleteWorkEntryMutation(
  request: CoworkWorkEntryDeleteRequest,
  options?: {
    authorize?: () => void;
  },
): Promise<CoworkWorkEntryDeleteResponse> {
  const workspaceId = assertWorkEntryWorkspace(request.projectId);
  validateId(request.entryId, 'entryId');
  return deleteWorkEntry({
    workspaceId,
    entryId: request.entryId,
    lockAfterArchive: request.lockAfterArchive,
    ...(options?.authorize ? { beforeTeardown: options.authorize } : {}),
  });
}
