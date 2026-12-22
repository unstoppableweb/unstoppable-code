import {
  isRemoteBridgeSender,
  listGoneRemoteBridgeIds,
} from '../remote-control/host/bridge-window';
import { randomUUID } from 'node:crypto';
import {
  IPC_CHANNELS,
  type CoworkWorkEntryCreateRequest,
  type CoworkWorkEntryCreateResponse,
  type CoworkWorkEntryDeleteRequest,
  type CoworkWorkEntryDeleteResponse,
  type CoworkWorkEntryListRequest,
  type CoworkWorkEntryListResponse,
  type CoworkWorkEntryReorderRequest,
  type CoworkWorkEntryResolveChatRequest,
  type CoworkWorkEntryResolveChatResponse,
  type CoworkWorkEntryUpdateRequest,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS,
  CoreWorkEntryUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { withConversationChannels } from '../remote-control/host/hosted-orchestrator-desktop';
import { getActiveChatIds } from '@canopy/core-runtime/node/agent/session';
import {
  listWorkEntries,
  onWorkEntryListChanged,
  withWorkEntryUpdateGuards,
} from '../lib/cowork-work-entries';
import {
  createWorkEntryOnDaemon,
  listWorkEntryRowsOnDaemon,
  reorderWorkEntriesOnDaemon,
  updateWorkEntryOnDaemon,
} from '../canopy-runtime/daemon-work-entry-route';
import { afterWorkEntryUpdate } from '../canopy-runtime/core-work-entry-adapter';
import { validateId } from '../lib/validation';
import { assertCoworkChatRootPresent } from '../lib/cowork-folder-guard';
import { assertBotAdmitsNewTask } from '../bots/bot-chat-scope';
import { assertWritableScope } from '../lib/read-only-scope';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { preserveRuntimeCauseError } from '../canopy-runtime/runtime-cause-error';
import { registerIpcHandler } from './register';
import { assertWorkEntryWorkspace } from '../lib/work-entry-mutations';

export { assertWorkEntryWorkspace };

let stopWorkEntryListProjection: (() => void) | null = null;

/**
 * `work-entries:delete` on the desktop dispatcher (CAN-4727): the direct
 * path's checks in its order, then `core.workEntry.delete`, rethrowing the
 * host's own error.
 */
async function deleteWorkEntryThroughRuntime(
  request: CoworkWorkEntryDeleteRequest,
): Promise<CoworkWorkEntryDeleteResponse> {
  const workspaceId = assertWorkEntryWorkspace(request.projectId);
  validateId(request.entryId, 'entryId');
  return preserveRuntimeCauseError(
    getActiveDesktopRuntime().instruction(
      'core.workEntry.delete',
      {
        workspaceId,
        entryId: request.entryId,
        ...(request.lockAfterArchive === true
          ? { lockAfterArchive: true }
          : {}),
      },
      {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'desktop-main-work-entries',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: ['core.workEntry.write'],
        },
        metadata: { idempotencyKey: randomUUID() },
      },
    ),
  );
}

/**
 * `work-entries:update` on the desktop dispatcher (CAN-4727). The checks run
 * first, in the direct path's order, so every refusal keeps its message. A
 * local window sends every patch to W5. Remote bridges keep their dispatcher.
 */
async function updateWorkEntryThroughRuntime(
  request: CoworkWorkEntryUpdateRequest,
  local: boolean,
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
  const params = {
    workspaceId,
    entryId: request.entryId,
    ...(request.title !== undefined ? { title: request.title } : {}),
    ...(request.status !== undefined ? { status: request.status } : {}),
    ...(request.pinned !== undefined ? { pinned: request.pinned } : {}),
  };
  if (local) {
    // Reject malformed IPC input before acquiring a reservation or sending.
    const parsed = CoreWorkEntryUpdateParamsSchema.safeParse(params);
    if (!parsed.success)
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'Invalid work entry update.',
        retry: { kind: 'never' },
      });
    await withWorkEntryUpdateGuards(workspaceId, request.entryId, params, () =>
      updateWorkEntryOnDaemon(parsed.data),
    );
    return afterWorkEntryUpdate(workspaceId, request.entryId);
  }
  await preserveRuntimeCauseError(
    getActiveDesktopRuntime().instruction('core.workEntry.update', params, {
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'desktop-main-work-entries',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['core.workEntry.write'],
      },
      metadata: { idempotencyKey: randomUUID() },
    }),
  );
}

/**
 * A sparse list crosses IPC in a few bytes but would cost the dispatcher's
 * schema check one issue per hole, so refuse it, a non-list or an over-long
 * list before dispatch (CAN-4727).
 */
function assertReorderableEntryIds(entryIds: unknown): void {
  if (
    !Array.isArray(entryIds) ||
    entryIds.length > CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS ||
    Object.keys(entryIds).length !== entryIds.length
  )
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `Work entry reorder needs a list of at most ${String(CORE_WORK_ENTRY_REORDER_MAX_ENTRY_IDS)} entry ids with no gaps.`,
      retry: { kind: 'never' },
    });
}

/**
 * Creating, deleting, restoring or reordering a Work Entry shifts every
 * sibling's registry index, so stale the desktop session snapshot for the
 * whole cowork workspace.
 */
function projectWorkEntryListChanges(workspaceId: string): void {
  if (isBotProjectId(workspaceId)) return;
  // Keep the large standalone-chat service graph off Electron startup, as the
  // handlers below do; the projection is only needed once an entry changes.
  void import('../services/standalone-chat-service')
    .then(({ emitStandaloneWorkspaceWorkEntrySummaries }) =>
      emitStandaloneWorkspaceWorkEntrySummaries(),
    )
    .catch(() => undefined);
}

export function registerWorkEntryHandlers(): void {
  stopWorkEntryListProjection?.();
  stopWorkEntryListProjection = onWorkEntryListChanged(
    projectWorkEntryListChanges,
  );
  registerIpcHandler<[CoworkWorkEntryListRequest], CoworkWorkEntryListResponse>(
    IPC_CHANNELS.workEntriesList,
    async (event, request) => {
      const workspaceId = assertWorkEntryWorkspace(request.projectId);
      // A local window's rows come from core-daemon when it answers (CAN-9912
      // L6 W5); a paired remote window keeps the in-process read (CAN-8398).
      const daemonRows = isRemoteBridgeSender(event.sender)
        ? null
        : await listWorkEntryRowsOnDaemon(workspaceId);
      // Live session lookup injected here (not statically imported by the
      // registry lib) so hasActiveChat reflects in-flight turns at list time.
      const entries = await listWorkEntries(workspaceId, {
        getActiveChatIds,
        ...(daemonRows && { rows: daemonRows.entries }),
      });
      return {
        entries:
          workspaceId === APP_ADVISOR_PROJECT_ID
            ? await withConversationChannels(entries)
            : entries,
      };
    },
  );

  registerIpcHandler<
    [CoworkWorkEntryCreateRequest],
    CoworkWorkEntryCreateResponse
  >(IPC_CHANNELS.workEntriesCreate, async (_event, request) => {
    const workspaceId = assertWorkEntryWorkspace(request.projectId);
    // A custom Bot's Task needs an active Bot with Bots on (CAN-7400 F1), so
    // a stale target never leaves a Work Entry behind.
    await assertBotAdmitsNewTask(workspaceId);
    await assertCoworkChatRootPresent(workspaceId, 'home');
    return createWorkEntryOnDaemon(workspaceId, request);
  });

  registerIpcHandler<[CoworkWorkEntryUpdateRequest], void>(
    IPC_CHANNELS.workEntriesUpdate,
    async (event, request) =>
      updateWorkEntryThroughRuntime(
        request,
        // A bridge torn down after the call was queued is still no local
        // window: its update keeps the in-process dispatcher.
        !isRemoteBridgeSender(event.sender) &&
          !listGoneRemoteBridgeIds().includes(event.sender.id),
      ),
  );

  registerIpcHandler<[CoworkWorkEntryReorderRequest], void>(
    IPC_CHANNELS.workEntriesReorder,
    async (event, request) => {
      const workspaceId = assertWorkEntryWorkspace(request.projectId);
      assertReorderableEntryIds(request.entryIds);
      request.entryIds.forEach((entryId) => validateId(entryId, 'entryId'));
      // A local window's reorder is decided by core-daemon (CAN-9912 L6 W5);
      // a paired remote window keeps the in-process path (CAN-8398).
      if (!isRemoteBridgeSender(event.sender)) {
        if (await reorderWorkEntriesOnDaemon(workspaceId, request.entryIds))
          return;
      }
      await preserveRuntimeCauseError(
        getActiveDesktopRuntime().instruction(
          'core.workEntry.reorder',
          { workspaceId, entryIds: request.entryIds },
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'desktop-main-work-entries',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'desktop',
              grants: ['core.workEntry.write'],
            },
            metadata: { idempotencyKey: randomUUID() },
          },
        ),
      );
    },
  );

  registerIpcHandler<
    [CoworkWorkEntryDeleteRequest],
    CoworkWorkEntryDeleteResponse
  >(IPC_CHANNELS.workEntriesDelete, async (_event, request) => {
    // A read-only scope deletes nothing, for every caller (CAN-7446).
    assertWritableScope(request.projectId);
    return deleteWorkEntryThroughRuntime(request);
  });

  registerIpcHandler<
    [CoworkWorkEntryResolveChatRequest],
    CoworkWorkEntryResolveChatResponse
  >(IPC_CHANNELS.workEntriesResolveChat, async (event, request) => {
    const workspaceId = assertWorkEntryWorkspace(request.projectId);
    validateId(request.chatId, 'chatId');
    const located = await preserveRuntimeCauseError(
      getActiveDesktopRuntime().query(
        'core.chat.locate',
        { scope: { workspaceId }, chatId: request.chatId },
        {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId:
              isBotProjectId(workspaceId) && !isRemoteBridgeSender(event.sender)
                ? 'desktop-main-work-entries-local'
                : 'desktop-main-work-entries',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: ['core.chat.read'],
          },
        },
      ),
    );
    return {
      entryId: located.worktreeId,
      archivedInEntryId: located.archivedInWorktreeId,
    };
  });
}
