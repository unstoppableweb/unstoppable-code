import type { BrowserWindow } from 'electron';
import {
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import type {
  AppAdvisorActionResponse,
  AppAdvisorUiStateSnapshot,
} from '@canopy/desktop-shared/types';
import type { ReadAppAdvisorPipelineAssistantContext } from '../ipc/app-advisor';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { getClaudeTerminalSessionService } from '../integration/claude-terminal-session-service';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { committedSelectionsStillStored } from '../ipc/committed-plugin-selections';
import { advisorPluginSelections } from './advisor-chat-reads';
import { advisorChatCommandId } from './advisor-chat-command-id';
import { withWorkflowSettingsSelection } from '../pipeline-editor/workflow-settings-commit';
import { mainAdvisorChatReadHost } from './advisor-chat-read-host';
import type {
  AdvisorChatSettingAction,
  AdvisorChatSettingsHost,
} from './advisor-chat-settings';

export function mainAdvisorChatSettingsHost(options: {
  chatId: string;
  readUiState: () => Promise<AppAdvisorUiStateSnapshot | null>;
  readPipelineAssistantContext?: ReadAppAdvisorPipelineAssistantContext;
  signal?: AbortSignal;
  getMainWindow: () => BrowserWindow | null;
  hasPresentationLease: () => Promise<boolean>;
  presentInMainWindow: (
    action: AdvisorChatSettingAction,
  ) => Promise<AppAdvisorActionResponse>;
}): AdvisorChatSettingsHost {
  const reads = mainAdvisorChatReadHost({
    chatId: options.chatId,
    readUiState: options.readUiState,
    ...(options.readPipelineAssistantContext
      ? { readPipelineAssistantContext: options.readPipelineAssistantContext }
      : {}),
  });
  return {
    readUiState: () => reads.readUiState(),
    readTabs: (projectId, worktreeId) => reads.readTabs(projectId, worktreeId),
    pipelineAssistantScope: (chatId) => reads.pipelineAssistantScope(chatId),
    locateCoworkChat: (projectId, chatId) =>
      reads.locateCoworkChat(projectId, chatId),
    isMainWindowOpen: () => {
      const window = options.getMainWindow();
      return window !== null && !window.isDestroyed();
    },
    hasPresentationLease: options.hasPresentationLease,
    presentInMainWindow: options.presentInMainWindow,
    updateChat: (request) => {
      const commandId = advisorChatCommandId(request.idempotencyKey);
      const apply = async (): ReturnType<
        AdvisorChatSettingsHost['updateChat']
      > => {
        if (options.signal?.aborted)
          return {
            outcome: 'conflict',
            reason: 'The settings action was cancelled.',
          };
        if (request.isCurrent?.() === false)
          return {
            outcome: 'conflict',
            reason: 'The selected workflow owner changed.',
          };
        const result = CoreChatLifecycleResultSchema.parse(
          await getActiveDesktopRuntime().instruction(
            'core.chat.update',
            CoreChatUpdateParamsSchema.parse({
              projectId: request.projectId,
              worktreeId: request.worktreeId,
              commandId,
              origin: 'desktop',
              action: request.action,
              _meta: { idempotencyKey: commandId },
            }),
            {
              caller: {
                principalId: 'local-desktop-user',
                clientInstanceId: `agent-action:${options.chatId}`,
                authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                interfaceKind: 'mcp',
                grants: ['core.chat.write'],
              },
              metadata: { idempotencyKey: commandId },
            },
          ),
        );
        return {
          outcome: result.outcome,
          ...(result.reason ? { reason: result.reason } : {}),
        };
      };
      return request.isCurrent || request.isRouteCurrent
        ? withWorkflowSettingsSelection(
            {
              ...request,
              commandId,
              ...(options.signal ? { signal: options.signal } : {}),
            },
            apply,
          )
        : apply();
    },
    applyLivePluginSelections: async (
      { projectId, worktreeId, chatId, tab },
      pluginSelections,
    ) => {
      try {
        const target = { projectId, worktreeId, chatId };
        if (tab.daemonSnapshot) {
          const { updateTerminalPlugins } =
            await import('../canopy-runtime/daemon-chat-plugin-save');
          const saved = await advisorPluginSelections(tab, worktreeId);
          if (
            saved === null ||
            !committedSelectionsStillStored(saved, pluginSelections)
          )
            return false;
          await updateTerminalPlugins(target, {
            pluginSelections: saved ?? pluginSelections,
          });
          return true;
        }
        const { applyChatPluginSelectionsUpdate } = await import('../ipc/chat');
        await applyChatPluginSelectionsUpdate(
          { ...target, pluginSelections },
          { committed: true },
        );
        return true;
      } catch (error: unknown) {
        logMainProcessWarn(
          '[app-advisor] Could not apply plugin selections to the live session',
          { error: error instanceof Error ? error.message : String(error) },
        );
        return false;
      }
    },
    restartTerminal: async (target) => {
      try {
        await getClaudeTerminalSessionService().restartForSettingsChange(
          target,
        );
      } catch (error: unknown) {
        logMainProcessWarn(
          '[app-advisor] Could not restart the Claude terminal after a settings change',
          { error: error instanceof Error ? error.message : String(error) },
        );
      }
    },
  };
}
