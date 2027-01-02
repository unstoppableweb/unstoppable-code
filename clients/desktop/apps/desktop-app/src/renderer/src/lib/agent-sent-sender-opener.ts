import type { AgentSentSender, AgentSentSenderOpener } from '@canopy/ui-shared';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { openAgentArtifactNavigation } from '@/components/chat/agent-artifact-navigation';
import { openBotTaskInPlace } from '@/lib/bots/open-bot-task-in-place';
import { isArchivedChat } from '@/lib/chat-archive-status';
import { navigateToUnreadChat } from '@/stores/chat/notifications';

export async function openSender(sender: AgentSentSender): Promise<void> {
  if (sender.kind === 'pipeline' || sender.kind === 'cloud_chat') return;
  const projectId =
    sender.kind === 'project'
      ? sender.projectId
      : isBotId(sender.botId)
        ? projectIdForBotId(sender.botId)
        : undefined;
  if (projectId === undefined) return;
  const target = {
    projectId,
    worktreeId: sender.taskId,
    chatId: sender.chatId,
  };
  const archived =
    sender.kind === 'project' && (await isArchivedChat(target, target.chatId));
  await navigateToUnreadChat({
    ...target,
    ...(archived ? { openArchivedTranscript: true } : {}),
  });
}

function open(sender: AgentSentSender): void {
  void openSender(sender);
}

export const mainWindowSenderOpener: AgentSentSenderOpener = {
  canOpen: (sender) =>
    sender.kind === 'project' ||
    (sender.kind === 'bot' && isBotId(sender.botId)),
  open,
};

async function openSenderFromBotWindow(sender: AgentSentSender): Promise<void> {
  if (sender.kind === 'bot') {
    if (!isBotId(sender.botId)) return;
    await openBotTaskInPlace(
      { botId: sender.botId, taskId: sender.taskId, chatId: sender.chatId },
      ipcCanopyClient.bots,
    );
    return;
  }
  if (sender.kind !== 'project') return;
  await openAgentArtifactNavigation({
    kind: 'worktree_chat',
    projectId: sender.projectId,
    worktreeId: sender.taskId,
    chatId: sender.chatId,
  });
}

export const appAdvisorWindowSenderOpener: AgentSentSenderOpener = {
  canOpen: (sender) =>
    sender.kind === 'project' ||
    (sender.kind === 'bot' && isBotId(sender.botId)),
  open: (sender) => {
    void openSenderFromBotWindow(sender).catch((error: unknown) => {
      reportClientAppError(error);
    });
  },
};
