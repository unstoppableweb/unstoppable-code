import type { ChatTab, WorktreeChatState } from '@/stores/chat/types';
import type { WorktreeSelection } from '@canopy/desktop-shared/types';

const CHAT_TAB_UI_STATE_FIELDS = [
  'id',
  'kind',
  'title',
  'status',
  'approvalMode',
  'providerType',
  'executionHarness',
  'model',
  'modelConfig',
  'interfaceMode',
  'claudeTerminal',
  'selectedRepoId',
  'filePath',
  'fileViewMode',
] as const satisfies readonly (keyof ChatTab)[];

type CurrentUiStateChatTab = Pick<
  ChatTab,
  (typeof CHAT_TAB_UI_STATE_FIELDS)[number]
>;

interface CurrentUiStateWorktreeChat extends Pick<
  WorktreeChatState,
  'activeTabId'
> {
  readonly tabs: readonly CurrentUiStateChatTab[];
}

export interface CurrentUiStateChat {
  readonly selectedWorktree: WorktreeSelection | null;
  readonly worktreeChats: Readonly<Record<string, CurrentUiStateWorktreeChat>>;
}

function selectedWorktreeChat(
  chat: CurrentUiStateChat,
): CurrentUiStateWorktreeChat | undefined {
  return chat.selectedWorktree
    ? chat.worktreeChats[
        `${chat.selectedWorktree.projectId}/${chat.selectedWorktree.worktreeId}`
      ]
    : undefined;
}

function tabInputsChanged(
  tab: CurrentUiStateChatTab,
  previous: CurrentUiStateChatTab | undefined,
): boolean {
  if (tab === previous) return false;
  return (
    previous === undefined ||
    CHAT_TAB_UI_STATE_FIELDS.some((field) => tab[field] !== previous[field])
  );
}

export function chatUiStateInputsChanged(
  chat: CurrentUiStateChat,
  previous: CurrentUiStateChat,
): boolean {
  if (chat.selectedWorktree !== previous.selectedWorktree) return true;
  const current = selectedWorktreeChat(chat);
  const before = selectedWorktreeChat(previous);
  if (current === before) return false;
  if (current === undefined || before === undefined) return true;
  return (
    current.activeTabId !== before.activeTabId ||
    current.tabs.length !== before.tabs.length ||
    current.tabs.some((tab, index) => tabInputsChanged(tab, before.tabs[index]))
  );
}
