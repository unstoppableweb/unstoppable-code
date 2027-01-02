import type { AttachmentMeta } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useChatStore } from '@/stores/chatStore';
import { isChatSending } from '@/stores/chat/chat-sends-in-flight';
import { nextTabId } from '@/stores/chat/ids';
import { moveReturnedDrafts } from '@/stores/chat/local-refusal';
import {
  isNewChatNeverSaved,
  settleOwedTabCreation,
} from '@/stores/chat/pending-tab-creation';
import { saveKeptHookTab } from '@/stores/chat/tab-lifecycle';
import type { ChatTab } from '@/stores/chat/types';
import { worktreeKey } from '@/stores/chat/utils';
import { saveOpenChatDrafts } from './chatDrafts';
import {
  hasSendingDraftAttachments,
  isStagedDraftAttachment,
  retireDraftAttachments,
  stageDraftAttachments,
  type DraftAttachmentChatTarget,
} from './draftAttachmentStaging';
import { movePromptStash, promptStashScope } from './promptStashStorage';

const SEND_WAIT_MS = 15_000;
const SEND_POLL_MS = 50;

export type HookChatMove = 'moved' | 'editing' | 'sending' | 'gone';

export function hasOpenQueuedEdit(
  tab: Pick<
    ChatTab,
    'editingQueuedMessageIndex' | 'pendingQueuedMessageEditId'
  >,
): boolean {
  return (
    tab.editingQueuedMessageIndex !== undefined ||
    tab.pendingQueuedMessageEditId !== undefined
  );
}

async function copyStagedFile(
  destination: DraftAttachmentChatTarget,
  { absolutePath, promptKind }: AttachmentMeta,
): Promise<AttachmentMeta> {
  const [copy] = await stageDraftAttachments(
    destination,
    [absolutePath],
    undefined,
  );
  if (!copy) throw new Error("Couldn't copy an attached file.");
  return { ...copy, ...(promptKind ? { promptKind } : {}) };
}

async function prepareMove(
  target: DraftAttachmentChatTarget,
  destination: DraftAttachmentChatTarget,
  copies: Map<string, AttachmentMeta>,
): Promise<HookChatMove> {
  const deadline = Date.now() + SEND_WAIT_MS;
  for (;;) {
    const tab = useChatStore
      .getState()
      .worktreeChats[worktreeKey(target)]?.tabs.find(
        ({ id }) => id === target.chatId,
      );
    if (tab?.hookTabSave !== 'refused' && tab?.hookTabSave !== 'failed')
      return 'gone';
    if (hasOpenQueuedEdit(tab)) return 'editing';
    if (isChatSending(target.chatId) || hasSendingDraftAttachments(target)) {
      if (Date.now() >= deadline) return 'sending';
      await new Promise((resolve) => setTimeout(resolve, SEND_POLL_MS));
      continue;
    }
    const file = tab.pendingAttachments?.find(
      ({ absolutePath }) =>
        isStagedDraftAttachment(absolutePath) && !copies.has(absolutePath),
    );
    if (!file) return 'moved';
    copies.set(file.absolutePath, await copyStagedFile(destination, file));
  }
}

function moveNow(
  target: DraftAttachmentChatTarget,
  movedId: string,
  copies: ReadonlyMap<string, AttachmentMeta>,
): void {
  const { projectId, worktreeId, chatId } = target;
  const key = worktreeKey(target);
  saveOpenChatDrafts();
  const draft = useChatStore.getState().getTabDraft(chatId);
  moveReturnedDrafts(chatId, movedId);
  if (draft)
    useChatStore.getState().saveTabDraft(movedId, structuredClone(draft));
  movePromptStash(chatId, movedId, promptStashScope(projectId, worktreeId));
  const movedKey = (id: string): string => (id === chatId ? movedId : id);
  const rekeyed = <T>(held: Record<string, T>): Record<string, T> =>
    Object.fromEntries(
      Object.entries(held).map(([id, value]) => [movedKey(id), value]),
    );
  const inMovedChat = <T extends { worktreeKey: string; chatId: string }>(
    held: T,
  ): T =>
    held.worktreeKey === key && held.chatId === chatId
      ? { ...held, chatId: movedId }
      : held;
  useChatStore.setState((state) => {
    const chats = state.worktreeChats[key];
    if (!chats) return {};
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: {
          ...chats,
          activeTabId: movedKey(chats.activeTabId),
          ...(chats.lastActiveEditableChatId
            ? {
                lastActiveEditableChatId: movedKey(
                  chats.lastActiveEditableChatId,
                ),
              }
            : {}),
          tabs: chats.tabs.map((tab): ChatTab =>
            tab.id === chatId
              ? {
                  ...tab,
                  id: movedId,
                  pendingAttachments: tab.pendingAttachments?.map(
                    (file) => copies.get(file.absolutePath) ?? file,
                  ),
                }
              : tab,
          ),
        },
      },
      composerTextPresent: rekeyed(state.composerTextPresent),
      pendingEditorSelections: rekeyed(state.pendingEditorSelections),
      unsavedQueuedEdits: state.unsavedQueuedEdits.map(inMovedChat),
      queuedMessageEditFailures: Object.fromEntries(
        Object.entries(state.queuedMessageEditFailures).map(([id, failure]) => [
          id,
          inMovedChat(failure),
        ]),
      ),
    };
  });
}

export async function moveUnsavedHookChat(
  target: DraftAttachmentChatTarget,
): Promise<HookChatMove> {
  const { projectId, worktreeId, chatId } = target;
  const scope = { projectId, worktreeId };
  const movedId = nextTabId();
  const destination = { ...scope, chatId: movedId };
  const copies = new Map<string, AttachmentMeta>();
  let outcome: HookChatMove | undefined;
  try {
    outcome = await prepareMove(target, destination, copies);
  } finally {
    if (outcome !== 'moved') retireDraftAttachments(destination);
  }
  if (outcome !== 'moved') return outcome;

  const neverSaved = isNewChatNeverSaved(projectId, worktreeId, chatId);
  moveNow(target, movedId, copies);
  settleOwedTabCreation(projectId, worktreeId, chatId);
  useChatStore.getState().clearTabDraft(chatId);
  saveKeptHookTab(scope, movedId, useChatStore.getState);
  if (!neverSaved)
    void useChatStore
      .getState()
      .dispatchChatCommand(
        scope,
        { type: 'chat.close_tab', tabId: chatId, mode: 'discard_empty' },
        { acceptNotFound: true, callerReportsFailure: true },
      )
      .catch((error: unknown) =>
        reportClientAppError(error, { source: 'chat.move_unsaved_hook_chat' }),
      );
  return 'moved';
}
