import {
  IPC_CHANNELS,
  isPanelLayoutSurface,
  isWorkspaceLayoutMode,
  type DeleteWorktreePanelLayoutRequest,
  type LoadDefaultPanelLayoutRequest,
  type LoadDefaultPanelLayoutResponse,
  type LoadWorktreeModeRequest,
  type LoadWorktreeModeResponse,
  type LoadWorktreePanelLayoutRequest,
  type LoadWorktreePanelLayoutResponse,
  type PanelLayoutSurface,
  type SaveDefaultPanelLayoutRequest,
  type SaveWorktreeModeRequest,
  type SaveWorktreeModeResponse,
  type SaveWorktreePanelLayoutRequest,
  type WorkspaceLayoutMode,
} from '@canopy/desktop-shared/types';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';
import { isTombstonedBotPrimaryScope } from '../bots/primary-chat';
import { isWorkEntryWorkspace } from '../lib/workspace-registry';
import { KeyedAsyncLock } from '../lib/keyed-async-lock';
import { validateId } from '../lib/validation';
import { canonicalizePanelAuxWindowBounds } from '../panels/aux-window-service';
import {
  deleteWorktreePanelLayoutInDaemon,
  loadDefaultPanelLayoutInDaemon,
  loadWorktreePanelLayoutWithStateInDaemon,
  saveDefaultPanelLayoutInDaemon,
  saveWorktreePanelLayoutInDaemon,
} from '../panels/daemon-panel-layout-route';
import { remoteBridgeRemovalCheck } from '../remote-control/host/removal-authorization';
import { registerIpcHandler } from './register';

export interface PanelLayoutModePersistence {
  load(
    projectId: string,
    worktreeId: string,
  ): Promise<WorkspaceLayoutMode | null>;
  initialize(
    projectId: string,
    worktreeId: string,
    mode: WorkspaceLayoutMode,
  ): Promise<WorkspaceLayoutMode>;
  save(
    projectId: string,
    worktreeId: string,
    mode: WorkspaceLayoutMode,
  ): Promise<void>;
}

const workEntryGridLayoutOps = new KeyedAsyncLock();
const workEntryModeLayoutOps = new KeyedAsyncLock();

function workEntryLayoutLockKey(projectId: string, worktreeId: string): string {
  return JSON.stringify([projectId, worktreeId]);
}

export function registerPanelLayoutHandlers(
  modePersistence: PanelLayoutModePersistence,
): void {
  registerIpcHandler<
    [LoadWorktreePanelLayoutRequest],
    LoadWorktreePanelLayoutResponse
  >(
    IPC_CHANNELS.panelLayoutLoad,
    async (_event, request): Promise<LoadWorktreePanelLayoutResponse> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const result = await loadWorktreePanelLayoutWithStateInDaemon(
        request.projectId,
        request.worktreeId,
      );
      return {
        layout: result.layout,
        ...(result.fileState !== undefined
          ? { fileState: result.fileState }
          : {}),
      };
    },
  );

  registerIpcHandler<[SaveWorktreePanelLayoutRequest], void>(
    IPC_CHANNELS.panelLayoutSave,
    async (event, request): Promise<void> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const layout = canonicalizePanelAuxWindowBounds(
        request.layout,
        event.sender,
      );
      const hasUserChanges = request.hasUserChanges !== false;
      const save = async (): Promise<void> => {
        await saveWorktreePanelLayoutInDaemon(
          request.projectId,
          request.worktreeId,
          layout,
          hasUserChanges,
        );
      };
      if (!isWorkEntryWorkspace(request.projectId)) {
        await save();
        return;
      }
      await workEntryGridLayoutOps.run(
        workEntryLayoutLockKey(request.projectId, request.worktreeId),
        async () => {
          if (!hasUserChanges) {
            await save();
            return;
          }
          if (
            await markWorkEntryCustomized(request.projectId, request.worktreeId)
          ) {
            await save();
          }
        },
      );
    },
  );

  registerIpcHandler<[DeleteWorktreePanelLayoutRequest], void>(
    IPC_CHANNELS.panelLayoutDelete,
    async (event, request): Promise<void> => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const remove = (): Promise<void> =>
        deleteWorktreePanelLayoutInDaemon(
          request.projectId,
          request.worktreeId,
          assertCanRemove,
        );
      if (!isWorkEntryWorkspace(request.projectId)) {
        await remove();
        return;
      }
      await workEntryGridLayoutOps.run(
        workEntryLayoutLockKey(request.projectId, request.worktreeId),
        remove,
      );
    },
  );

  registerIpcHandler<[LoadWorktreeModeRequest], LoadWorktreeModeResponse>(
    IPC_CHANNELS.panelLayoutLoadMode,
    async (_event, request): Promise<LoadWorktreeModeResponse> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const mode = await modePersistence.load(
        request.projectId,
        request.worktreeId,
      );
      return { mode };
    },
  );

  registerIpcHandler<[SaveWorktreeModeRequest], SaveWorktreeModeResponse>(
    IPC_CHANNELS.panelLayoutSaveMode,
    async (_event, request): Promise<SaveWorktreeModeResponse> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const mode = validateWorkspaceLayoutMode(request.mode);
      if (!isWorkEntryWorkspace(request.projectId)) {
        await modePersistence.save(request.projectId, request.worktreeId, mode);
        return;
      }
      await workEntryModeLayoutOps.run(
        workEntryLayoutLockKey(request.projectId, request.worktreeId),
        async () => {
          if (
            !(await markWorkEntryCustomized(
              request.projectId,
              request.worktreeId,
            ))
          )
            return;
          await modePersistence.save(
            request.projectId,
            request.worktreeId,
            mode,
          );
        },
      );
    },
  );

  registerIpcHandler<[SaveDefaultPanelLayoutRequest], void>(
    IPC_CHANNELS.panelLayoutSaveDefault,
    (_event, request): Promise<void> =>
      saveDefaultPanelLayoutInDaemon(
        validatePanelLayoutSurface(request.surface),
        request.layout,
      ),
  );

  registerIpcHandler<
    [LoadDefaultPanelLayoutRequest],
    LoadDefaultPanelLayoutResponse
  >(
    IPC_CHANNELS.panelLayoutLoadDefault,
    async (_event, request): Promise<LoadDefaultPanelLayoutResponse> => ({
      layout: await loadDefaultPanelLayoutInDaemon(
        validatePanelLayoutSurface(request.surface),
      ),
    }),
  );
}

function validatePanelLayoutSurface(value: unknown): PanelLayoutSurface {
  if (!isPanelLayoutSurface(value)) {
    throw new Error(`Invalid panel layout surface: ${String(value)}`);
  }
  return value;
}

function validateWorkspaceLayoutMode(value: unknown): WorkspaceLayoutMode {
  if (!isWorkspaceLayoutMode(value)) {
    throw new Error(`Invalid project layout mode: ${String(value)}`);
  }
  return value;
}

async function markWorkEntryCustomized(
  projectId: string,
  entryId: string,
): Promise<boolean> {
  if (!isWorkEntryWorkspace(projectId)) return true;
  const { updateWorkEntry, readWorkEntryRegistryRowState } =
    await import('../lib/cowork-work-entries');
  if (await updateWorkEntry(projectId, entryId, { hasUserChanges: true }))
    return true;
  if ((await readWorkEntryRegistryRowState(projectId, entryId)) !== 'absent')
    return true;
  return (
    entryId === BOT_PRIMARY_SCOPE_ID &&
    botIdForProjectId(projectId) !== null &&
    !isTombstonedBotPrimaryScope(projectId, entryId)
  );
}
