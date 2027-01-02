import {
  isRemoteBridgeSender,
  listGoneRemoteBridgeIds,
} from '../remote-control/host/bridge-window';
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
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
import { assertExternalCoworkRootForCreate } from '@canopy/core-runtime/node/workspace/cowork-folder';
import { withConversationChannels } from '../remote-control/host/hosted-orchestrator-desktop';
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
import {
  afterWorkEntryUpdate,
  runWithWorkEntryRemovalCheck,
} from '../canopy-runtime/core-work-entry-adapter';
import { validateId } from '../lib/validation';
import { assertCoworkChatRootPresent } from '../lib/cowork-folder-guard';
import { assertBotAdmitsNewTask } from '../bots/bot-chat-scope';
import { assertWritableScope } from '../lib/read-only-scope';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { preserveRuntimeCauseError } from '../canopy-runtime/runtime-cause-error';
import { registerIpcHandler } from './register';
import { assertWorkEntryWorkspace } from '../lib/work-entry-mutations';
import { refuseForOtherProject } from '../lib/other-project-refusal';

export { assertWorkEntryWorkspace };

let stopWorkEntryListProjection: (() => void) | null = null;

async function deleteWorkEntryThroughRuntime(
  request: CoworkWorkEntryDeleteRequest,
  assertCanRemove: (() => void) | undefined,
): Promise<CoworkWorkEntryDeleteResponse> {
  const workspaceId = assertWorkEntryWorkspace(request.projectId);
  validateId(request.entryId, 'entryId');
  return preserveRuntimeCauseError(
    runWithWorkEntryRemovalCheck(assertCanRemove, () =>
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
    ),
  );
}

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

function projectWorkEntryListChanges(workspaceId: string): void {
  if (isBotProjectId(workspaceId)) return;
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
      const daemonRows = isRemoteBridgeSender(event.sender)
        ? null
        : await listWorkEntryRowsOnDaemon(workspaceId);
      const { getActiveChatIdsOfAnyHost } =
        await import('../services/daemon-chat-scope-status');
      const entries = await listWorkEntries(workspaceId, {
        getActiveChatIds: getActiveChatIdsOfAnyHost,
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
    await assertBotAdmitsNewTask(workspaceId);
    await assertCoworkChatRootPresent(
      workspaceId,
      'home',
      assertExternalCoworkRootForCreate,
    );
    return createWorkEntryOnDaemon(workspaceId, request);
  });

  registerIpcHandler<[CoworkWorkEntryUpdateRequest], void>(
    IPC_CHANNELS.workEntriesUpdate,
    async (event, request) =>
      updateWorkEntryThroughRuntime(
        request,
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
  >(IPC_CHANNELS.workEntriesDelete, async (event, request) => {
    const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
    assertWritableScope(request.projectId);
    refuseForOtherProject(request.projectId);
    assertCanRemove?.();
    return deleteWorkEntryThroughRuntime(request, assertCanRemove);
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
