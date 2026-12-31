import type {
  RemoteControlArchivedWorkEntriesListResult,
  RemoteControlArchivedWorkEntry,
} from '@canopy/protocol/remote-control/shell';
import { CHAT_UNIT_LABEL } from '@canopy/protocol';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { isArchivedContainerExpired } from '@canopy/desktop-shared/lib/archive-retention';
import { chatDisplayLabel } from '@canopy/desktop-shared/lib/chat-display-label';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { listArchivedWorkEntriesInDaemon } from '../lib/daemon-archive-list-route';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { IdentifierValidationError, validateId } from '../lib/validation';
import { RemoteControlServiceError } from '../services/remote-control-service-error';
import { registerIpcHandler } from './register';
import { listChats } from './standalone-chat';

export const ARCHIVED_WORK_ENTRIES_MAX_BYTES = 256 * 1024;

const LOAD_FAILED = "Couldn't load archived and deleted items.";

export interface ArchivedWorkEntriesListRequest {
  readonly projectLocalId: string;
  readonly offset?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readArchivedWorkEntriesRequest(
  request: unknown,
): ArchivedWorkEntriesListRequest {
  if (
    !isRecord(request) ||
    typeof request.projectLocalId !== 'string' ||
    (request.offset !== undefined && request.offset !== 0)
  ) {
    throw new RemoteControlServiceError(
      'invalid_payload',
      'A matching project is required.',
    );
  }
  try {
    validateId(request.projectLocalId, 'projectLocalId');
  } catch (error) {
    if (error instanceof IdentifierValidationError)
      throw new RemoteControlServiceError('invalid_payload', error.message);
    throw error;
  }
  return { projectLocalId: request.projectLocalId };
}

export async function readArchivedWorkEntries(
  projectLocalId: string,
): Promise<RemoteControlArchivedWorkEntriesListResult> {
  validateId(projectLocalId, 'projectLocalId');
  let result: RemoteControlArchivedWorkEntriesListResult;
  try {
    const projectId = resolveCoworkWorkspaceId(projectLocalId);
    result = await listArchivedWorkEntriesInDaemon(projectId, () =>
      readArchivedWorkEntriesInProcess(projectId),
    );
    if (
      Buffer.byteLength(JSON.stringify(result), 'utf8') >
      ARCHIVED_WORK_ENTRIES_MAX_BYTES
    ) {
      throw new Error('Archive overview result exceeded its size budget');
    }
  } catch (error) {
    if (error instanceof RemoteControlServiceError) throw error;
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.archive.workEntry.projectNotFound'
    )
      throw new RemoteControlServiceError(
        'not_found',
        'The cowork project is unavailable.',
      );
    logMainProcessWarn('Archived Work Entry list failed', { error });
    throw new RemoteControlServiceError('execution_failed', LOAD_FAILED);
  }
  return result;
}

async function readArchivedWorkEntriesInProcess(
  projectId: string,
): Promise<RemoteControlArchivedWorkEntriesListResult> {
  const { listCoworkWorkspacesAsChatProjects } =
    await import('../lib/cowork-workspace-crud');
  const { readAllSidebarItemsSnapshot } = await import('../lib/sidebar-items');
  const sidebar = await readAllSidebarItemsSnapshot({
    persistRemovalCleanup: false,
  });
  const projects = await listCoworkWorkspacesAsChatProjects(sidebar, {
    provisionDefaults: false,
  });
  if (!projects.some((project) => project.id === projectId)) {
    throw new RemoteControlServiceError(
      'not_found',
      'The cowork project is unavailable.',
    );
  }
  const { listArchivedContainerManifests } =
    await import('../lib/archived-containers');
  const [manifests, legacy] = await Promise.all([
    listArchivedContainerManifests(projectId),
    listChats(projectId, { readOnly: true }),
  ]);
  const now = Date.now();
  const items: RemoteControlArchivedWorkEntry[] = [];
  for (const manifest of manifests) {
    if (
      manifest.kind !== 'work-entry' ||
      isArchivedContainerExpired(manifest, now)
    )
      continue;
    items.push({
      id: manifest.id,
      title: manifest.name.slice(0, 512),
      state: manifest.lockedAt === undefined ? 'deleted' : 'archived',
      archivedAt: manifest.lockedAt ?? manifest.archivedAt,
      expiresAt: manifest.expiresAt,
    });
  }
  for (const chat of legacy.chats) {
    if (chat.archived !== true) continue;
    items.push({
      id: chat.id,
      title: chatDisplayLabel({
        customTitle: chat.customTitle,
        title: chat.title,
        description: chat.description,
        fallback: `New ${CHAT_UNIT_LABEL}`,
      }).slice(0, 512),
      state: 'archived',
      archivedAt: chat.archivedAt ?? chat.lastMessageAt ?? chat.createdAt,
      legacyChat: true,
    });
  }
  return { items, nextOffset: null };
}

export function registerArchivedWorkEntryHandlers(): void {
  registerIpcHandler<[unknown], RemoteControlArchivedWorkEntriesListResult>(
    IPC_CHANNELS.workEntriesListArchived,
    async (_event, request) =>
      readArchivedWorkEntries(
        readArchivedWorkEntriesRequest(request).projectLocalId,
      ),
  );
}
