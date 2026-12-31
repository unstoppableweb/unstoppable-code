import { type Descendant } from 'slate';
import { isPairedComputerId } from '@canopy/protocol/authority-qualified-id';
import type { ChatCommand } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { appendSelectionToList } from '@/lib/editorSelectionContext';
import { draftHasContent } from '@/lib/chat-draft-content';
import {
  getWorktreeChatContext,
  type ActiveWorktreeChatContext,
  updateActiveTabInWorktree,
  updateCapturedChatTab,
} from '../context';
import { activeChatSelection } from '../active-chat-selection';
import { worktreeKey } from '../utils';
import { appendUniquePendingAttachments } from '../attachments';
import { clearAcceptedQueuedComposerAttachments } from '../optimistic-presentation';
import type { StateCreator } from 'zustand';
import type {
  ChatCommandDispatchOptions,
  ChatState,
  ChatComposerSlice,
} from '../state';
import {
  dropWhenSent,
  editOwnedDraft,
  forgetReturnedDraft,
  hasOwnedDraft,
  isPrivateReturn,
  rememberReturnedInputs,
  returnedMessageId,
  saveOwnedDraft,
  scheduleOwnedDraftSave,
} from '../local-refusal';
import { dropReturnedRetry } from '@/lib/stoppedSendCopies';
import { saveStagedTime } from '../staged-send-time';
import { isScopeRevisionedLive, waitForChatScopeLive } from './revisioned';
import { CHAT_SCHEDULE_FAILED_TITLE } from '../revisioned-copy';
import { saveTryItDraft, clearTryItDraft } from '@/lib/tryItDraftStorage';
import {
  cancelChatDraftWrite,
  claimChatDraftSaveFailureReport,
  commitChatDraft,
  readStoredTabDraft,
  removeChatDraft,
  removeOwnChatDrafts,
  scheduleChatDraftWrite,
  writeChatDraft,
} from '@/lib/chatDraftStorage';
import { noteUnsavedChatDraft } from '@/lib/unsavedChats';

type ComposerSet = Parameters<
  StateCreator<ChatState, [], [], ChatComposerSlice>
>[0];

function reportDraftSaveFailure(set: ComposerSet, tabId: string): void {
  noteUnsavedChatDraft(tabId, false);
  if (claimChatDraftSaveFailureReport()) set({ tabDraftSaveFailure: tabId });
}

function isReleasedPairedTab(state: ChatState, tabId: string): boolean {
  return (
    isPairedComputerId(tabId) &&
    !Object.values(state.worktreeChats).some((chats) =>
      chats.tabs.some((tab) => tab.id === tabId),
    )
  );
}

async function saveChatStagedTime(
  get: () => ChatState,
  { key, selection }: ActiveWorktreeChatContext,
  command: Extract<ChatCommand, { type: 'chat.set_scheduled_send_draft' }>,
  options?: ChatCommandDispatchOptions,
): Promise<void> {
  const { projectId, worktreeId } = selection;
  await saveStagedTime(
    `${key}/${command.chatId}`,
    command.draft ?? undefined,
    async (onResult) => {
      if (get().chatStateSync[key]?.phase === 'refreshing')
        await waitForChatScopeLive(projectId, worktreeId);
      return get().dispatchChatCommand(selection, command, {
        ...options,
        onResult,
      });
    },
  );
}

export const createComposerSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatComposerSlice
> = (set, get) => ({
  tabDrafts: {},

  tabDraftRestoreFailures: {},

  dismissTabDraftRestoreFailure: (tabId): void => {
    set((state) => {
      if (!(tabId in state.tabDraftRestoreFailures)) return state;
      const next = { ...state.tabDraftRestoreFailures };
      delete next[tabId];
      return { tabDraftRestoreFailures: next };
    });
  },

  tabDraftSaveFailure: null,

  dismissTabDraftSaveFailure: (): void => {
    set((state) =>
      state.tabDraftSaveFailure === null
        ? state
        : { tabDraftSaveFailure: null },
    );
  },

  composerTextPresent: {},

  setComposerTextPresent: (tabId, present): void => {
    set((state) => {
      const current = state.composerTextPresent[tabId] === true;
      if (current === present) return state;
      const next = { ...state.composerTextPresent };
      if (present) {
        next[tabId] = true;
      } else {
        delete next[tabId];
      }
      return { composerTextPresent: next };
    });
  },

  saveTabDraft: (tabId, content): void => {
    if (isReleasedPairedTab(get(), tabId)) {
      cancelChatDraftWrite(tabId);
      return;
    }
    if (hasOwnedDraft(tabId) && !draftHasContent(content)) {
      get().clearTabDraft(tabId);
      return;
    }
    if (editOwnedDraft(tabId, content) && isPrivateReturn(tabId, content)) {
      if (saveOwnedDraft(tabId) === 'failed')
        reportDraftSaveFailure(set, tabId);
      set((state) => ({ tabDrafts: { ...state.tabDrafts, [tabId]: content } }));
      return;
    }
    cancelChatDraftWrite(tabId);
    let stagedTryIt = true;
    try {
      stagedTryIt = saveTryItDraft(tabId, content);
    } catch (error) {
      reportClientAppError(error, { source: 'chat_composer.try_it_draft' });
    }
    if (stagedTryIt) {
      editOwnedDraft(tabId, content, true);
      removeChatDraft(tabId);
    } else if (writeChatDraft(tabId, content) === 'failed') {
      reportDraftSaveFailure(set, tabId);
    } else {
      editOwnedDraft(tabId, content, true);
      noteUnsavedChatDraft(tabId, true);
    }
    set((state) => ({
      tabDrafts: { ...state.tabDrafts, [tabId]: content },
    }));
  },

  commitTabDraft: (tabId, content): boolean => {
    if (isReleasedPairedTab(get(), tabId)) return false;
    if (isPrivateReturn(tabId, content)) {
      get().saveTabDraft(tabId, content);
      return true;
    }
    let stagedTryIt: boolean;
    try {
      stagedTryIt = saveTryItDraft(tabId, content);
    } catch (error) {
      reportClientAppError(error, { source: 'chat_composer.try_it_draft' });
      return false;
    }
    if (stagedTryIt) removeChatDraft(tabId);
    else if (!commitChatDraft(tabId, content)) return false;
    cancelChatDraftWrite(tabId);
    editOwnedDraft(tabId, content, true);
    set((state) => ({
      tabDrafts: { ...state.tabDrafts, [tabId]: content },
    }));
    return true;
  },

  scheduleTabDraftWrite: (tabId, content): void => {
    if (isReleasedPairedTab(get(), tabId)) return;
    if (editOwnedDraft(tabId, content)) {
      set((state) => ({ tabDrafts: { ...state.tabDrafts, [tabId]: content } }));
      if (isPrivateReturn(tabId, content)) {
        scheduleOwnedDraftSave(tabId, () => reportDraftSaveFailure(set, tabId));
        return;
      }
    }
    if (!draftHasContent(content)) {
      if (hasOwnedDraft(tabId)) {
        get().clearTabDraft(tabId);
        return;
      }
      removeChatDraft(tabId);
      noteUnsavedChatDraft(tabId, true);
      set((state) => {
        if (!(tabId in state.tabDrafts)) return state;
        const next = { ...state.tabDrafts };
        delete next[tabId];
        return { tabDrafts: next };
      });
      return;
    }
    scheduleChatDraftWrite(
      tabId,
      content,
      () => reportDraftSaveFailure(set, tabId),
      () => noteUnsavedChatDraft(tabId, true),
    );
  },

  getTabDraft: (tabId): Descendant[] | undefined => {
    const inMemory = get().tabDrafts[tabId];
    if (inMemory) return inMemory;
    const stored = readStoredTabDraft(tabId);
    return stored.kind === 'draft' ? stored.content : undefined;
  },

  clearTabDraft: (tabId): void => {
    const id = returnedMessageId(tabId);
    if (id) dropWhenSent(id, () => dropReturnedRetry(tabId, id));
    const owned = forgetReturnedDraft(tabId);
    if (owned) removeOwnChatDrafts(tabId, ...owned);
    else {
      clearTryItDraft(tabId);
      removeChatDraft(tabId);
    }
    set((state) => {
      if (
        !(tabId in state.tabDrafts) &&
        !(tabId in state.tabDraftRestoreFailures)
      )
        return state;
      const next = { ...state.tabDrafts };
      delete next[tabId];
      const failures = { ...state.tabDraftRestoreFailures };
      delete failures[tabId];
      return { tabDrafts: next, tabDraftRestoreFailures: failures };
    });
  },

  pendingEditorSelections: {},

  addPendingEditorSelection: (tabId, selection, owner): void => {
    set((state) => {
      const existing = state.pendingEditorSelections[tabId];
      const next = appendSelectionToList(existing, selection);
      if (next === existing) return state;
      rememberReturnedInputs(owner, next.slice(-1));
      return {
        pendingEditorSelections: {
          ...state.pendingEditorSelections,
          [tabId]: next,
        },
      };
    });
  },

  removePendingEditorSelection: (tabId, selectionId): void => {
    set((state) => {
      const existing = state.pendingEditorSelections[tabId];
      if (!existing) return state;
      const next = existing.filter((entry) => entry.id !== selectionId);
      if (next.length === existing.length) return state;
      const record = { ...state.pendingEditorSelections };
      if (next.length === 0) {
        delete record[tabId];
      } else {
        record[tabId] = next;
      }
      return { pendingEditorSelections: record };
    });
  },

  clearPendingEditorSelections: (tabId): void => {
    set((state) => {
      if (!(tabId in state.pendingEditorSelections)) return state;
      const record = { ...state.pendingEditorSelections };
      delete record[tabId];
      return { pendingEditorSelections: record };
    });
  },

  reservePendingRevertAttachment: (target): string | undefined => {
    const context = getWorktreeChatContext(get(), target);
    const path = context?.activeTab?.pendingRevertAttachmentPath;
    if (!context || !path) return undefined;
    set((state) =>
      updateCapturedChatTab(state, context, (tab) => {
        if (tab.pendingRevertAttachmentPath !== path) return tab;
        const next = { ...tab };
        delete next.pendingRevertAttachmentPath;
        delete next.returnedRevert;
        return next;
      }),
    );
    return path;
  },

  restorePendingRevertAttachment: (absolutePath, target, owner): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    set((state) =>
      updateCapturedChatTab(state, context, (tab) =>
        tab.pendingRevertAttachmentPath
          ? tab
          : {
              ...tab,
              pendingRevertAttachmentPath: absolutePath,
              returnedRevert:
                owner === undefined ? undefined : { path: absolutePath, owner },
            },
      ),
    );
  },

  scheduledSendModalOpen: false,

  setScheduledSendModalOpen: (open: boolean): void => {
    set((state) =>
      state.scheduledSendModalOpen === open
        ? state
        : { scheduledSendModalOpen: open },
    );
  },

  setScheduledSendDraft: async (draft, target): Promise<void> => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return;
    set((state) =>
      updateCapturedChatTab(state, context, (t) => {
        const next = { ...t };
        if (draft) {
          next.scheduledSendDraft = draft;
        } else {
          delete next.scheduledSendDraft;
        }
        return next;
      }),
    );
    if (
      isScopeRevisionedLive(
        get(),
        context.selection.projectId,
        context.selection.worktreeId,
      )
    ) {
      await saveChatStagedTime(
        get,
        context,
        {
          type: 'chat.set_scheduled_send_draft',
          chatId: context.chatId,
          draft: draft ?? null,
        },
        { failureNotice: { title: CHAT_SCHEDULE_FAILED_TITLE, scope: 'chat' } },
      );
    }
  },

  clearScheduledSendComposerState: (target, scheduled): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return;
    set((state) => {
      const next = updateCapturedChatTab(state, context, (t) => {
        const tab = {
          ...clearAcceptedQueuedComposerAttachments(
            t,
            scheduled?.attachments ?? t.pendingAttachments ?? [],
            scheduled
              ? scheduled.revertAttachmentPath
              : t.pendingRevertAttachmentPath,
          ),
        };
        delete tab.scheduledSendDraft;
        return tab;
      });
      return next;
    });
    if (
      isScopeRevisionedLive(
        get(),
        context.selection.projectId,
        context.selection.worktreeId,
      )
    ) {
      const left = getWorktreeChatContext(get(), {
        ...context.selection,
        chatId: context.chatId,
      })?.activeTab?.pendingRevertAttachmentPath;
      void saveChatStagedTime(get, context, {
        type: 'chat.set_scheduled_send_draft',
        chatId: context.chatId,
        draft: null,
        ...(left === undefined && { clearPendingRevertAttachment: true }),
      });
    }
  },

  addPendingAttachments: (attachments, target): void => {
    const sel = target
      ? { projectId: target.projectId, worktreeId: target.worktreeId }
      : activeChatSelection(get());
    if (!sel) return;
    const key = worktreeKey(sel);
    set((state) => {
      if (!target) {
        return updateActiveTabInWorktree(state, key, (tab) => ({
          ...tab,
          pendingAttachments: appendUniquePendingAttachments(
            tab.pendingAttachments,
            attachments,
          ),
        }));
      }

      const worktreeChat = state.worktreeChats[key];
      if (!worktreeChat) return state;

      return updateCapturedChatTab(
        state,
        {
          selection: sel,
          key,
          worktreeChat,
          chatId: target.chatId,
          activeTab: worktreeChat.tabs.find((tab) => tab.id === target.chatId),
        },
        (tab) => ({
          ...tab,
          pendingAttachments: appendUniquePendingAttachments(
            tab.pendingAttachments,
            attachments,
          ),
        }),
      );
    });
  },

  removePendingAttachment: (absolutePath, target): void => {
    const sel = target
      ? { projectId: target.projectId, worktreeId: target.worktreeId }
      : activeChatSelection(get());
    if (!sel) return;
    const key = worktreeKey(sel);
    set((state) => {
      if (!target) {
        return updateActiveTabInWorktree(state, key, (tab) => ({
          ...tab,
          pendingAttachments: (tab.pendingAttachments ?? []).filter(
            (attachment) => attachment.absolutePath !== absolutePath,
          ),
        }));
      }

      const worktreeChat = state.worktreeChats[key];
      if (!worktreeChat) return state;

      return updateCapturedChatTab(
        state,
        {
          selection: sel,
          key,
          worktreeChat,
          chatId: target.chatId,
          activeTab: worktreeChat.tabs.find((tab) => tab.id === target.chatId),
        },
        (tab) => ({
          ...tab,
          pendingAttachments: (tab.pendingAttachments ?? []).filter(
            (attachment) => attachment.absolutePath !== absolutePath,
          ),
        }),
      );
    });
  },

  clearPendingAttachments: (): void => {
    const sel = activeChatSelection(get());
    if (!sel) return;
    const key = worktreeKey(sel);
    set((state) =>
      updateActiveTabInWorktree(state, key, (tab) => ({
        ...tab,
        pendingAttachments: undefined,
      })),
    );
  },
});
