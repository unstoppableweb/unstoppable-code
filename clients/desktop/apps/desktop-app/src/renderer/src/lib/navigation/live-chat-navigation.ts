import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isCoworkChatTarget } from '@/lib/cowork';
import { requestChatPanelReveal } from '@/lib/chatPanelReveal';
import { useNavigationStore } from '@/stores/navigationStore';
import { useChatStore, navigateToWorktreeChat } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useGitHubStore } from '@/stores/githubStore';

export interface LiveChatNavigationTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly workspaceId?: string;
}

export async function navigateToLiveChat(
  target: LiveChatNavigationTarget,
): Promise<void> {
  try {
    await openLiveChat(target);
  } catch (error) {
    useGitHubStore
      .getState()
      .addToast(
        target.projectId === CODE_REVIEW_CHAT_PROJECT_ID
          ? 'This interrupted review chat has no available chat view.'
          : "Couldn't open the chat. It may no longer be available. Try opening it from the sidebar.",
        'error',
        undefined,
        { caught: error },
      );
  }
}

function requireLiveTab(target: LiveChatNavigationTarget): void {
  const tabs =
    useChatStore.getState().worktreeChats[
      `${target.projectId}/${target.worktreeId}`
    ]?.tabs;
  if (!tabs?.some((tab) => tab.id === target.chatId)) {
    throw new Error('The requested live chat is unavailable');
  }
}

async function currentCoworkEntryId(
  projectId: string,
  chatId: string,
): Promise<string> {
  const owner = await window.api.workEntries
    .resolveChat({ projectId, chatId })
    .catch((error: unknown) => {
      reportClientAppError(error);
      return { entryId: null, archivedInEntryId: null };
    });
  if (owner.archivedInEntryId && !owner.entryId) {
    throw new Error('The chat has been archived');
  }
  return owner.entryId ?? COWORK_HOME_WORKTREE_ID;
}

async function openLiveChat(target: LiveChatNavigationTarget): Promise<void> {
  if (target.projectId === STANDALONE_CHAT_PROJECT_ID) {
    if (!target.workspaceId) throw new Error('Missing chat workspace');
    await window.api.standaloneChat.init(target.workspaceId);
    await openLiveChat({
      projectId: target.workspaceId,
      worktreeId: await currentCoworkEntryId(target.workspaceId, target.chatId),
      chatId: target.chatId,
    });
    return;
  }
  if (target.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    throw new Error('The legacy review chat view is unavailable');
  }
  if (isBotProjectId(target.projectId)) {
    useNavigationStore.getState().openAppAdvisor({ chatId: target.chatId });
    return;
  }
  if (isCoworkChatTarget(target.projectId)) {
    const chat =
      target.worktreeId === COWORK_HOME_WORKTREE_ID
        ? {
            ...target,
            worktreeId: await currentCoworkEntryId(
              target.projectId,
              target.chatId,
            ),
          }
        : target;
    await useStandaloneChatStore
      .getState()
      .openWorkEntryFromSidebar(chat.projectId, chat.worktreeId);
    requireLiveTab(chat);
    const destination = useStandaloneChatStore.getState();
    if (
      destination.activeChatProjectId !== chat.projectId ||
      destination.activeWorkEntryId !== chat.worktreeId
    )
      return;
    useChatStore.getState().switchTab(chat.chatId, {
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
    });
    useNavigationStore.getState().navigate('chat');
    requestChatPanelReveal(chat.projectId, chat.worktreeId, chat.chatId);
    return;
  }
  await navigateToWorktreeChat({
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
    openArchivedTranscript: false,
  });
  requireLiveTab(target);
}
