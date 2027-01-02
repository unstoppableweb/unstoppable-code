import type { Descendant } from 'slate';
import { useChatStore, type WorktreeChatState } from '@/stores/chatStore';
import { noteChatDraftChanged } from './chatDraftRevision';
import {
  isSameChatDraft,
  isWaitingChatDraft,
  readStoredTabDraft,
  removeOwnChatDrafts,
} from './chatDraftStorage';
import { retireDraftAttachmentsForTab } from './draftAttachmentStaging';

export const DISCARD_CHAT_DRAFT_EVENT = 'canopy:discard-chat-draft';

export function discardChatDraft(tabId: string): void {
  retireDraftAttachmentsForTab(tabId);
  useChatStore.getState().clearTabDraft(tabId);
  document.dispatchEvent(
    new CustomEvent(DISCARD_CHAT_DRAFT_EVENT, { detail: { tabId } }),
  );
}

export const TAKE_SENT_CHAT_DRAFT_EVENT = 'canopy:take-sent-chat-draft';

export interface TakeSentChatDraftDetail {
  readonly tabId: string;
  readonly sent: readonly Descendant[];
  readonly prior?: Descendant[];
  readonly departed?: { readonly own: readonly Descendant[][] };
}

export function takeSentChatDraft(detail: TakeSentChatDraftDetail): void {
  const { tabId, sent } = detail;
  noteChatDraftChanged(tabId);
  const state = useChatStore.getState();
  const matches = isSameChatDraft(state.tabDrafts[tabId], sent);
  let replacement = detail.prior;
  if (detail.departed) {
    const own = [sent, ...detail.departed.own];
    removeOwnChatDrafts(tabId, ...own);
    const stored = readStoredTabDraft(tabId);
    if (!matches && state.tabDrafts[tabId])
      replacement = state.tabDrafts[tabId];
    else if (
      stored.kind === 'draft' &&
      !own.some((revision) => isSameChatDraft(stored.content, revision))
    )
      replacement = stored.content;
    else if (replacement && stored.kind === 'none')
      state.saveTabDraft(tabId, replacement);
    useChatStore.setState((current) => {
      const tabDrafts = { ...current.tabDrafts };
      if (replacement) tabDrafts[tabId] = replacement;
      else delete tabDrafts[tabId];
      return { tabDrafts };
    });
  } else if (
    isSameChatDraft(state.getTabDraft(tabId), sent) ||
    isWaitingChatDraft(tabId, sent)
  ) {
    state.clearTabDraft(tabId);
  }
  document.dispatchEvent(
    new CustomEvent(TAKE_SENT_CHAT_DRAFT_EVENT, {
      detail: { ...detail, prior: replacement },
    }),
  );
}

export const SAVE_CHAT_DRAFTS_EVENT = 'canopy:save-chat-drafts';

export function saveOpenChatDrafts(): void {
  document.dispatchEvent(new CustomEvent(SAVE_CHAT_DRAFTS_EVENT));
}

export interface ChatDraftStoreSnapshot {
  worktreeChats: Record<string, WorktreeChatState>;
  saveTabDraft: (tabId: string, content: Descendant[]) => void;
}

export function tabExistsInWorktreeChats(
  tabId: string,
  worktreeChats: Record<string, WorktreeChatState>,
): boolean {
  return Object.values(worktreeChats).some((wc) =>
    wc.tabs.some((tab) => tab.id === tabId),
  );
}

export function saveDraftForExistingTab(
  state: ChatDraftStoreSnapshot,
  tabId: string | null,
  content: Descendant[],
): void {
  if (tabId === null) {
    return;
  }

  if (!tabExistsInWorktreeChats(tabId, state.worktreeChats)) {
    return;
  }

  state.saveTabDraft(tabId, structuredClone(content));
}
