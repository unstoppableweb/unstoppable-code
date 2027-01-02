import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  ChatAdhocMigratedCopy,
  ChatAdhocMigrateTabsRequest,
} from '@canopy/desktop-shared/types';
import { serializeEditorValue } from '@canopy/ui-rich/editor/editor-value';
import { Element, type Descendant } from 'slate';
import { hasPrivateDraft } from '@/stores/chat/local-refusal';
import { useChatStore } from '@/stores/chatStore';
import { draftHasContent } from './chat-draft-content';
import { deliverChatDraftText, moveReturnedDrafts } from './chatDraftInbox';
import {
  flushPendingChatDraftWrites,
  readStoredTabDraft,
  removeChatDraft,
  writeChatDraft,
} from './chatDraftStorage';
import { rewriteFilePathRoot } from './file-reference-paths';
import { movePromptStash } from './promptStashStorage';
import { readTryItDraft, startTryItDraft } from './tryItDraftStorage';

type FilePathRewrites = ChatAdhocMigrateTabsRequest['filePathRewrites'];
type Relocate = (content: readonly Descendant[]) => Descendant[];

function hasDraft(chatId: string): boolean {
  const state = useChatStore.getState();
  return (
    state.composerTextPresent[chatId] === true ||
    draftHasContent(state.getTabDraft(chatId) ?? [])
  );
}

function rewriteReferences(
  nodes: readonly Descendant[],
  rewrites: FilePathRewrites,
): void {
  for (const node of nodes) {
    if (!Element.isElement(node)) continue;
    if (node.type === 'file-reference') {
      node.absolutePath = rewriteFilePathRoot(node.absolutePath, rewrites);
      node.displayPath = rewriteFilePathRoot(node.displayPath, rewrites);
    } else rewriteReferences(node.children, rewrites);
  }
}

function moveOrdinaryDraft(
  from: string,
  to: string,
  relocate: Relocate,
): boolean {
  const state = useChatStore.getState();
  const stored = readStoredTabDraft(from);
  const draft =
    stored.kind === 'draft' ? stored.content : state.tabDrafts[from];
  if (!draft || !draftHasContent(draft)) return true;
  const tryIt = readTryItDraft(from);
  const content = relocate(draft);
  const { text, fileReferences } = serializeEditorValue(content);
  if (!tryIt) removeChatDraft(from);
  let moved = false;
  try {
    if (tryIt) startTryItDraft(to, tryIt.stagingIds);
    moved = deliverChatDraftText(to, text, undefined, false, fileReferences);
  } catch (error) {
    reportClientAppError(error, { source: 'chat_composer.combined_draft' });
  }
  if (moved) {
    state.clearTabDraft(from);
    return true;
  }
  if (!tryIt) writeChatDraft(from, draft);
  state.saveTabDraft(to, content);
  return false;
}

export function moveCombinedChatDrafts(
  copies: readonly ChatAdhocMigratedCopy[],
  rewrites: FilePathRewrites,
  stashScope: string,
): void {
  if (copies.length === 0) return;
  flushPendingChatDraftWrites();
  const relocate: Relocate = (content) => {
    const relocated = structuredClone([...content]);
    rewriteReferences(relocated, rewrites);
    return relocated;
  };
  for (const { sourceTabId, destinationTabId } of copies) {
    movePromptStash(sourceTabId, destinationTabId, stashScope, relocate);
    if (hasDraft(destinationTabId)) continue;
    if (
      hasPrivateDraft(sourceTabId) ||
      moveOrdinaryDraft(sourceTabId, destinationTabId, relocate)
    )
      moveReturnedDrafts(sourceTabId, destinationTabId, relocate);
  }
}
