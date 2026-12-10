/**
 * Draft text for a chat whose composer lives in another renderer (CAN-9556
 * Rule D). A Bot's chats mount only in the Bot renderer, while a migration
 * finishes in the main window, so that window posts the handoff here, in
 * the storage every renderer of this app shares, and writes no draft
 * itself. The Bot renderer receives it when it starts and whenever another
 * window posts, and `deliverChatDraftText` is the one place it lands.
 */
import type { Descendant } from 'slate';
import { z } from 'zod';
import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { appendDraftText } from '@canopy/ui-rich/editor/append-draft-text';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@/lib/editorSelectionContext';
import { useChatStore } from '@/stores/chatStore';

const PREFIX = 'canopy:chat-draft-inbox:v1:';

const PostedSchema = z.strictObject({
  chatId: z.string().min(1),
  text: z.string().min(1),
});

/**
 * The chats whose posted text is still queued because it didn't fit beside
 * their draft (Rule D2), for the composer's notice. Each receive pass
 * replaces the list.
 */
export const useWaitingChatDrafts = create<{
  readonly chatIds: readonly string[];
}>(() => ({ chatIds: [] }));

/**
 * Merges `text` into `draft`, the draft a composer would save (its stash
 * while it shows a recalled message), and stores the result (Rules D2, D3).
 * Returns it once stored. Null when it is over the stored draft's limit or
 * storage refused it: the write is all or nothing (Rule B), so the stored
 * draft and the chat store's copy stay as they were.
 */
export function saveInsertedDraftText(
  chatId: string,
  draft: Descendant[] | undefined,
  text: string,
): Descendant[] | null {
  const next = appendDraftText(draft, text);
  return useChatStore.getState().commitTabDraft(chatId, next) ? next : null;
}

/**
 * Puts `text` in a chat's composer in this renderer, as a draft; nothing is
 * sent. A mounted composer for the chat, visible or hidden, merges it into
 * the draft it would save and stores that. Otherwise it follows the stored
 * draft as new paragraphs. True once a stored draft holds it; false when it
 * doesn't fit beside that draft or wasn't stored, with the stored draft and
 * any composer left as they were.
 */
export function deliverChatDraftText(chatId: string, text: string): boolean {
  let handled = false;
  let refused = false;
  const detail: InsertChatTextDetail = {
    text,
    targetTabId: chatId,
    persist: true,
    markHandled: (): void => {
      handled = true;
    },
    markFailed: (): void => {
      refused = true;
    },
  };
  document.dispatchEvent(new CustomEvent(INSERT_CHAT_TEXT_EVENT, { detail }));
  if (handled) return true;
  // A live composer holds a newer draft than storage: never merge into the
  // stored one behind it.
  if (refused) return false;
  // No composer took it, or one editing a queued message deferred it: the
  // stored draft is the one that composer restores when its edit ends.
  return (
    saveInsertedDraftText(
      chatId,
      useChatStore.getState().getTabDraft(chatId),
      text,
    ) !== null
  );
}

/**
 * Posts `text` for the renderer that shows `chatId`. A chat holds one posted
 * text, a Bot's one handoff (CAN-9556 Rule A), so posting it again replaces
 * one still queued rather than adding a second.
 */
export function postChatDraftText(chatId: string, text: string): void {
  localStorage.setItem(`${PREFIX}${chatId}`, JSON.stringify({ chatId, text }));
}

/**
 * Delivers every posted text in this renderer (Rule D2). A text is removed
 * only after a stored draft holds it (Rule B); one that doesn't fit or isn't
 * stored stays queued for a later pass. An unparseable one is dropped.
 */
export function receiveChatDraftTexts(): void {
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key?.startsWith(PREFIX)) keys.push(key);
  }
  const waiting = new Set<string>();
  for (const key of keys.sort()) {
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      reportClientAppError(error);
      localStorage.removeItem(key);
      continue;
    }
    const posted = PostedSchema.safeParse(parsed);
    if (!posted.success) {
      localStorage.removeItem(key);
      continue;
    }
    const { chatId, text } = posted.data;
    if (waiting.has(chatId) || !deliverChatDraftText(chatId, text)) {
      waiting.add(chatId);
      continue;
    }
    localStorage.removeItem(key);
  }
  useWaitingChatDrafts.setState({ chatIds: [...waiting] });
}

/**
 * Receives posted texts in the renderer that owns the chats they name (the
 * Bot renderer): those posted before it started, then each one another
 * window posts. A text left queued is tried again on each of those passes
 * and from the composer's notice. Returns the unsubscribe.
 */
export function installChatDraftInbox(): () => void {
  receiveChatDraftTexts();
  const onStorage = (event: StorageEvent): void => {
    if (event.newValue !== null && event.key?.startsWith(PREFIX) === true)
      receiveChatDraftTexts();
  };
  window.addEventListener('storage', onStorage);
  return (): void => {
    window.removeEventListener('storage', onStorage);
  };
}
