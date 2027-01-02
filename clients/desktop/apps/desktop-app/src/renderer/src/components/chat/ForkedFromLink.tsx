import { memo, useCallback, type JSX } from 'react';
import type { AgentProviderType } from '@canopy/desktop-shared/types';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { ForkContextNotice } from '@canopy/ui-shared';
import { Button, Divider } from '@canopy/ui-shared/components';
import { CHAT_META_TEXT_CLASS } from '@canopy/ui-shared/components/chat';
import { getProviderLabel } from '@/lib/providerLabels';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  useChatStore,
  WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT,
} from '@/stores/chatStore';
import { __chatStoreSurface } from '@/stores/chat/surface';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { BranchIcon as AppCatalogBranchIcon } from '@canopy/ui-shared/icons/AppIcons';

interface ForkSource {
  projectId: string;
  worktreeId: string;
  chatId: string;
  atMessageId?: string;
  continuedFromProvider?: AgentProviderType;
  modelContext?: 'fresh' | 'visible-transcript';
}

function isSourceChatActive(source: ForkSource): boolean {
  const key = `${source.projectId}/${source.worktreeId}`;
  const tabs = useChatStore.getState().worktreeChats[key]?.tabs;
  return Boolean(tabs?.some((tab) => tab.id === source.chatId));
}

async function navigateToStandaloneSource(source: ForkSource): Promise<void> {
  const store = useStandaloneChatStore.getState();
  const sourceWorkspaceId =
    source.projectId === STANDALONE_CHAT_PROJECT_ID
      ? source.worktreeId
      : source.projectId;
  if (store.activeChatProjectId !== sourceWorkspaceId) {
    await store.switchChatProject(sourceWorkspaceId);
  }
  await useStandaloneChatStore.getState().selectChat(source.chatId);
}

async function navigateToWorktreeSource(source: ForkSource): Promise<void> {
  const chatStore = useChatStore.getState();
  useNavigationStore.getState().navigate('main');

  await chatStore.loadTabsForTarget(source.projectId, source.worktreeId);
  useChatStore.getState().selectWorktree(source.projectId, source.worktreeId);

  if (isSourceChatActive(source)) {
    useChatStore.getState().switchTab(source.chatId, {
      projectId: source.projectId,
      worktreeId: source.worktreeId,
    });
    return;
  }

  const detail = {
    projectId: source.projectId,
    worktreeId: source.worktreeId,
    chatId: source.chatId,
  };
  requestAnimationFrame(() => {
    window.dispatchEvent(
      new CustomEvent(WORKTREE_CHAT_OPEN_ARCHIVE_TRANSCRIPT_EVENT, { detail }),
    );
  });
}

interface ForkedFromLinkProps {
  forkedFrom: ForkSource;
}

export const ForkedFromLink = memo(function ForkedFromLink({
  forkedFrom,
}: ForkedFromLinkProps): JSX.Element {
  const handleClick = useCallback((): void => {
    if (isBotProjectId(forkedFrom.projectId)) {
      if (__chatStoreSurface === 'app-advisor') {
        void useStandaloneChatStore.getState().selectChat(forkedFrom.chatId);
      } else {
        void window.api.appAdvisor.openWindow({
          chatId: forkedFrom.chatId,
          focus: true,
        });
      }
      return;
    }
    if (isCoworkChatTarget(forkedFrom.projectId)) {
      void navigateToStandaloneSource(forkedFrom);
    } else {
      void navigateToWorktreeSource(forkedFrom);
    }
  }, [forkedFrom]);

  return (
    <>
      <div className={`flex items-center gap-3 py-3 ${CHAT_META_TEXT_CLASS}`}>
        <Divider className="flex-1" />
        <span className="flex items-center gap-1.5 fg-accent">
          <AppCatalogBranchIcon aria-hidden="true" />
          <Button variant="link" onClick={handleClick}>
            {forkedFrom.continuedFromProvider
              ? `Continued from ${getProviderLabel(forkedFrom.continuedFromProvider)}, summary only`
              : 'Forked from conversation'}
          </Button>
        </span>
        <Divider className="flex-1" />
      </div>
      {forkedFrom.modelContext && (
        <ForkContextNotice mode={forkedFrom.modelContext} />
      )}
    </>
  );
});
