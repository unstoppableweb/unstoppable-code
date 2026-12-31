import { chatTabHasConversationContent } from './tab-utils';
import type { ChatTab, WorktreeChatState } from './types';

const STREAMED_TAB_FIELDS: ReadonlySet<string> = new Set([
  'messages',
  'transcript',
  'transcriptWindow',
  'currentTodos',
  'currentTaskTodos',
  'lastEventAt',
  'markerRevision',
] as const satisfies readonly (keyof ChatTab)[]);

const WORKTREE_TABS_FIELD: ReadonlySet<string> = new Set([
  'tabs',
] as const satisfies readonly (keyof WorktreeChatState)[]);

function sameFieldsExcept(
  previous: object,
  next: object,
  ignored: ReadonlySet<string>,
): boolean {
  for (const [key, value] of Object.entries(next)) {
    if (!ignored.has(key) && !Object.is(value, Reflect.get(previous, key)))
      return false;
  }
  for (const [key, value] of Object.entries(previous)) {
    if (value !== undefined && !ignored.has(key) && !(key in next))
      return false;
  }
  return true;
}

function sameTabApartFromStream(previous: ChatTab, next: ChatTab): boolean {
  return (
    chatTabHasConversationContent(previous) ===
      chatTabHasConversationContent(next) &&
    sameFieldsExcept(previous, next, STREAMED_TAB_FIELDS)
  );
}

export function onlyStreamedChatContentChanged(
  previous: Readonly<Record<string, WorktreeChatState>>,
  next: Readonly<Record<string, WorktreeChatState>>,
): boolean {
  const keys = Object.keys(next);
  if (keys.length !== Object.keys(previous).length) return false;
  let streamed = false;
  for (const key of keys) {
    const before = previous[key];
    const after = next[key];
    if (before === after) continue;
    if (
      before === undefined ||
      before.tabs.length !== after.tabs.length ||
      !sameFieldsExcept(before, after, WORKTREE_TABS_FIELD)
    )
      return false;
    for (const [index, tab] of after.tabs.entries()) {
      const prior = before.tabs[index];
      if (prior === tab) continue;
      if (!sameTabApartFromStream(prior, tab)) return false;
      streamed = true;
    }
  }
  return streamed;
}
