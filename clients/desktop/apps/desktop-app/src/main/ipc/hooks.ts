import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  IPC_CHANNELS,
  type HookPauseChangeRequest,
  type HookPauseChangeResponse,
  type HookRunRequest,
  type HookRunResponse,
  type HookRunSnapshot,
  type HookSourceInfoRequest,
  type HookSourceInfoResponse,
  type InspectHookChatPluginDependenciesRequest,
  type InspectHookChatPluginDependenciesResponse,
  type HookStopRequest,
  type LoadWorktreeHookRunsRequest,
  type SaveProjectHooksRequest,
  type SaveWorkspaceHooksRequest,
  type SaveWorkspaceRepoHooksRequest,
  type SetWorktreePausedHooksRequest,
} from '@canopy/desktop-shared/types';
import { validateId } from '../lib/validation';
import { RemoteControlServiceError } from '../services/remote-control-service-error';
import { assertWritableScope } from '../lib/read-only-scope';
import { registerIpcHandler } from './register';
import {
  createHookCompleteEvent,
  createHookOutputEvent,
  createHookStartedEvent,
} from '../lib/hook-events';
import { inspectHookChatPluginDependencies } from '../lib/hook-chat-plugin-dependencies';
import {
  cancelHook,
  changeListedHookPause,
  loadWorktreeHookRuns,
  runHookCommand,
  saveProjectHooksFromService,
  setWorktreePausedHookKeys,
  saveWorkspaceHooksFromService,
  saveWorkspaceRepoHooksFromService,
} from '../services/hooks-service';
import type { RunHookOptions } from '../lib/hook-runner';
import { sendToWebContents } from '../lib/web-contents-send';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { DesktopIpcCallerResolver } from './file-tree';
import { getHookSourceInfoThroughCore } from '../canopy-runtime/hook-source-dispatch';
import {
  inspectHookChatPluginDependenciesThroughCore,
  loadWorktreeHookRunsThroughCore,
  runHookThroughCore,
  stopHookThroughCore,
} from '../canopy-runtime/core-initiated-work-hook-run-adapter';

function createManualHookRunCallbacks(
  event: IpcMainInvokeEvent,
  projectId: string,
  worktreeId: string,
): Pick<RunHookOptions, 'onStarted' | 'onOutput' | 'onComplete'> {
  return {
    onStarted: (startedHook): void => {
      sendToWebContents(
        event.sender,
        IPC_CHANNELS.hookStarted,
        createHookStartedEvent(projectId, worktreeId, startedHook),
      );
    },
    onOutput: (outputHook, lines, _ref, activeActionIndex): void => {
      sendToWebContents(
        event.sender,
        IPC_CHANNELS.hookOutput,
        createHookOutputEvent(
          projectId,
          worktreeId,
          outputHook,
          lines,
          activeActionIndex,
        ),
      );
    },
    onComplete: (completedHook, result): void => {
      sendToWebContents(
        event.sender,
        IPC_CHANNELS.hookComplete,
        createHookCompleteEvent(projectId, worktreeId, completedHook, result),
      );
    },
  };
}

export function registerHookHandlers(
  getWindow: () => BrowserWindow | null,
  runtime: {
    dispatcher: Pick<DesktopCanopyDispatcher, 'query' | 'instruction'>;
    resolveCaller: DesktopIpcCallerResolver;
  },
): void {
  registerIpcHandler(
    IPC_CHANNELS.projectSaveHooks,
    async (event, request: SaveProjectHooksRequest): Promise<void> => {
      runtime.resolveCaller(event);
      assertWritableScope(request.projectId);
      await saveProjectHooksFromService(request);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceSaveHooks,
    async (event, request: SaveWorkspaceHooksRequest): Promise<void> => {
      runtime.resolveCaller(event);
      assertWritableScope(request.workspaceId);
      await saveWorkspaceHooksFromService(request);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.workspaceSaveRepoHooks,
    async (event, request: SaveWorkspaceRepoHooksRequest): Promise<void> => {
      runtime.resolveCaller(event);
      assertWritableScope(request.workspaceId);
      await saveWorkspaceRepoHooksFromService(request);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.hookRun,
    async (event, request: HookRunRequest): Promise<HookRunResponse> => {
      const projectId =
        request.target === 'project' ? request.projectId : request.workspaceId;
      assertWritableScope(projectId);
      const callbacks = createManualHookRunCallbacks(
        event,
        projectId,
        request.worktreeId,
      );
      return runHookThroughCore(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
        {
          getWindow,
          onStarted: (startedHook, runId) => {
            callbacks.onStarted?.(startedHook, {
              projectId,
              worktreeId: request.worktreeId,
              hook: startedHook,
              runId,
            });
          },
          onOutput: (outputHook, lines, runId, activeActionIndex) => {
            callbacks.onOutput?.(
              outputHook,
              lines,
              {
                projectId,
                worktreeId: request.worktreeId,
                hook: outputHook,
                runId,
              },
              activeActionIndex,
            );
          },
          onComplete: (completedHook, result, runId) => {
            callbacks.onComplete?.(completedHook, result, {
              projectId,
              worktreeId: request.worktreeId,
              hook: completedHook,
              runId,
            });
          },
        },
        () =>
          runHookCommand(request, {
            getWindow,
            ...callbacks,
          }),
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.hookStop,
    async (
      event,
      request: HookStopRequest,
    ): Promise<HookRunResponse | null> => {
      return stopHookThroughCore(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
        () => cancelHook(request),
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.hookLoadWorktreeRuns,
    async (
      event,
      request: LoadWorktreeHookRunsRequest,
    ): Promise<HookRunSnapshot[]> =>
      loadWorktreeHookRunsThroughCore(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
        () => loadWorktreeHookRuns(request),
      ),
  );

  // Pause or resume one listed hook or every listed hook on the latest
  // worktree row, as Portal's hook pause does (browser Remote Control,
  // CAN-5985). An unknown hook or worktree is a definite refusal.
  registerIpcHandler(
    IPC_CHANNELS.hookChangePause,
    async (
      event,
      request: HookPauseChangeRequest,
    ): Promise<HookPauseChangeResponse> => {
      runtime.resolveCaller(event);
      const hookKey =
        typeof request.hookKey === 'string' && request.hookKey.length > 0
          ? request.hookKey
          : undefined;
      if (
        (request.kind !== 'pause' && request.kind !== 'resume') ||
        (hookKey !== undefined) === (request.all === true)
      ) {
        return {
          ok: false,
          code: 'invalid_payload',
          error: 'Provide exactly one of hookKey or all: true.',
        };
      }
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      assertWritableScope(request.projectId);
      try {
        const { pausedHookKeys } = await changeListedHookPause({
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          kind: request.kind,
          selection: hookKey === undefined ? { all: true } : { hookKey },
          source: 'desktop',
        });
        return { ok: true, pausedHookKeys };
      } catch (error) {
        if (
          error instanceof RemoteControlServiceError &&
          error.code === 'not_found'
        ) {
          return { ok: false, code: 'not_found', error: error.message };
        }
        throw error;
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.worktreeSetPausedHooks,
    async (event, request: SetWorktreePausedHooksRequest): Promise<void> => {
      runtime.resolveCaller(event);
      assertWritableScope(request.projectId);
      await setWorktreePausedHookKeys(request);
    },
  );

  // core.initiatedWork.source.get
  registerIpcHandler(
    IPC_CHANNELS.hookSourceInfo,
    async (
      event,
      request: HookSourceInfoRequest,
    ): Promise<HookSourceInfoResponse> =>
      getHookSourceInfoThroughCore(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
      ),
  );

  registerIpcHandler(
    IPC_CHANNELS.hookChatPluginDependenciesInspect,
    async (
      event,
      request: InspectHookChatPluginDependenciesRequest,
    ): Promise<InspectHookChatPluginDependenciesResponse> => {
      validateId(request.projectId, 'projectId');
      validateId(request.worktreeId, 'worktreeId');
      return inspectHookChatPluginDependenciesThroughCore(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
        () => inspectHookChatPluginDependencies(request),
      );
    },
  );
}
