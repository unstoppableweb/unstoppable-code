/**
 * IPC handlers for per-worktree panel-layout persistence (Phase 5).
 * Thin validation + dispatch onto the existing grid/default stores and the
 * injected mode-persistence contract. Persistence implementations own all
 * file shapes and write semantics.
 */
import {
  IPC_CHANNELS,
  isPanelLayoutSurface,
  isWorkspaceLayoutMode,
  type DeleteWorktreePanelLayoutRequest,
  type InitializeWorktreeModeRequest,
  type InitializeWorktreeModeResponse,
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

const unconfiguredPanelLayoutModePersistence: PanelLayoutModePersistence = {
  load: () => Promise.reject(panelLayoutModePersistenceUnavailable()),
  initialize: () => Promise.reject(panelLayoutModePersistenceUnavailable()),
  save: () => Promise.reject(panelLayoutModePersistenceUnavailable()),
};

function panelLayoutModePersistenceUnavailable(): Error {
  return new Error('Panel layout mode persistence is not configured');
}

const workEntryGridLayoutOps = new KeyedAsyncLock();
const workEntryModeLayoutOps = new KeyedAsyncLock();

function workEntryLayoutLockKey(projectId: string, worktreeId: string): string {
  return JSON.stringify([projectId, worktreeId]);
}

export function registerPanelLayoutHandlers(
  modePersistence: PanelLayoutModePersistence = unconfiguredPanelLayoutModePersistence,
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
      // Serialize the customization check and persistence submission per Work
      // Entry in IPC arrival order so an earlier check finishing late cannot
      // overwrite a newer edit.
      await workEntryGridLayoutOps.run(
        workEntryLayoutLockKey(request.projectId, request.worktreeId),
        async () => {
          if (!hasUserChanges) {
            await save();
            return;
          }
          // Marked before it is written, so a rollback of a new Work Entry
          // either sees the change and keeps the entry, or removed it first
          // and nothing is written for it.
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
    async (_event, request): Promise<void> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const remove = (): Promise<void> =>
        deleteWorktreePanelLayoutInDaemon(
          request.projectId,
          request.worktreeId,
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

  registerIpcHandler<
    [InitializeWorktreeModeRequest],
    InitializeWorktreeModeResponse
  >(
    IPC_CHANNELS.panelLayoutInitializeMode,
    async (_event, request): Promise<InitializeWorktreeModeResponse> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      const validatedMode = validateWorkspaceLayoutMode(request.mode);
      const run = async (): Promise<InitializeWorktreeModeResponse> => ({
        mode: await modePersistence.initialize(
          request.projectId,
          request.worktreeId,
          validatedMode,
        ),
      });
      if (!isWorkEntryWorkspace(request.projectId)) return run();
      return workEntryModeLayoutOps.run(
        workEntryLayoutLockKey(request.projectId, request.worktreeId),
        run,
      );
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
      // Serialize the customization check and mode submission per Work Entry
      // in IPC arrival order; see panelLayoutSave.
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

/**
 * Existing unmigrated panel persistence owns these entry-local UI changes.
 * Marks the Work Entry customized before its change is written; false only
 * when the entry is proven gone (a rollback removed it), so nothing is
 * written for it.
 */
async function markWorkEntryCustomized(
  projectId: string,
  entryId: string,
): Promise<boolean> {
  if (!isWorkEntryWorkspace(projectId)) return true;
  const { updateWorkEntry, readWorkEntryRegistryRowState } =
    await import('../lib/cowork-work-entries');
  if (await updateWorkEntry(projectId, entryId, { hasUserChanges: true }))
    return true;
  return (await readWorkEntryRegistryRowState(projectId, entryId)) !== 'absent';
}
