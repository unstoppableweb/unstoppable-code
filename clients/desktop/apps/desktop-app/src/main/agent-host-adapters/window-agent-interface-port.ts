import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
import { secretSafePromptSuggestion } from '../agent-secrets/prompt-suggestion';
import { sendToAllWindows, sendToWindow } from '../lib/window-send';
import { windowAgentBrokerPort } from './window-agent-broker-port';

export function windowAgentInterfacePort(
  getWindow: () => BrowserWindow | null,
): AgentInterfacePort {
  return {
    publishPromptSuggestion: (target, data, isCurrent): Promise<void> =>
      secretSafePromptSuggestion(
        {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
        },
        data.text,
      ).then((text) => {
        if (text === null || (isCurrent && !isCurrent())) return;
        sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, {
          ...target,
          data: { ...data, text },
        });
      }),
    publishIngestionLag: (target, data): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, { ...target, data });
    },
    publishDelegationLive: (target, data): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        data,
      });
    },
    publishDelegationDetached: (target, data): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.chatEvent, {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
        data,
      });
    },
    presentPlanExit: (event): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.planExitRequest, event);
    },
    publishWorktreeGitReady: (event): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.worktreeGitReady, event);
    },
    publishWorktreeGitFailed: (event): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.worktreeGitFailed, event);
    },
    publishWorktreeNeedsRepair: (event): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.worktreeNeedsRepair, event);
    },
    publishWorkspaceWorktrees: (workspaceId, worktrees): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.workspaceWorktreesUpdated, {
        workspaceId,
        worktrees,
      });
    },
    publishHookPauseChanged: (workspaceId, worktree): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.workspaceWorktreesUpdated, {
        workspaceId,
        ...(worktree ? { worktree } : {}),
      });
    },
    publishCreatedWorktreeGitReady: (event): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.worktreeGitReady, event);
    },
    publishCreatedWorktreeGitFailed: (event): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.worktreeGitFailed, event);
    },
    publishCreatedWorktreeNeedsRepair: (event): void => {
      sendToWindow(getWindow(), IPC_CHANNELS.worktreeNeedsRepair, event);
    },
    publishCreatedWorktree: (workspaceId): void => {
      const update = { workspaceId };
      if (
        !sendToWindow(
          getWindow(),
          IPC_CHANNELS.workspaceWorktreesUpdated,
          update,
        )
      )
        sendToAllWindows(IPC_CHANNELS.workspaceWorktreesUpdated, update);
    },
    broker: windowAgentBrokerPort(getWindow),
    worktreeActionRuntime(fields) {
      return { ...fields, getWindow, interfacePort: this };
    },
  };
}
