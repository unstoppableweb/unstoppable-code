import type { InsertChatTextDetail } from '@canopy/app-core';

export function isChatComposerFocusRequest(value: unknown): value is {
  targetTabId: string;
  markHandled: (result: 'focused' | 'modal-blocked') => void;
} {
  return (
    typeof value === 'object' &&
    value !== null &&
    'targetTabId' in value &&
    typeof value.targetTabId === 'string' &&
    'markHandled' in value &&
    typeof value.markHandled === 'function'
  );
}

export interface EditorSelectionContext {
  id: string;
  projectId: string;
  worktreeId: string;
  absolutePath: string;
  displayPath: string;
  repoId?: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  text: string;
  language?: string;
  capturedDirty: boolean;
  capturedModifiedAt?: string;
}

export type SelectionFreshness = 'fresh' | 'stale' | 'missing' | 'checking';

export interface SelectionWithFreshness {
  selection: EditorSelectionContext;
  freshness: SelectionFreshness;
}

export type AddEditorSelectionDetail = Omit<EditorSelectionContext, 'id'>;

export const SEND_EDITOR_SELECTION_TO_CHAT_EVENT =
  'canopy:send-editor-selection-to-chat';

export {
  INSERT_CHAT_TEXT_EVENT,
  isInsertChatTextDetail,
  type InsertChatTextDetail,
} from '@canopy/app-core';

export function shouldHandleChatTextInsertion(
  detail: InsertChatTextDetail,
  composerTabId: string | undefined,
  composerVisible: boolean,
  composerEditing = false,
): boolean {
  if (composerEditing) return false;
  return detail.targetTabId === undefined
    ? composerVisible
    : detail.targetTabId === composerTabId;
}

export interface SendEditorSelectionToChatDetail {
  tabId: string;
  markHandled: () => void;
}

export function isSendEditorSelectionToChatDetail(
  value: unknown,
): value is SendEditorSelectionToChatDetail {
  if (typeof value !== 'object' || value === null) return false;
  return (
    'tabId' in value &&
    typeof value.tabId === 'string' &&
    'markHandled' in value &&
    typeof value.markHandled === 'function'
  );
}

export const REVEAL_EDITOR_RANGE_EVENT = 'canopy:reveal-editor-range';

export interface RevealEditorRangeDetail {
  absolutePath: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

const pendingEditorRangeReveals = new Map<string, RevealEditorRangeDetail>();

export function stashPendingEditorRangeReveal(
  detail: RevealEditorRangeDetail,
): void {
  pendingEditorRangeReveals.set(detail.absolutePath, detail);
}

export function peekPendingEditorRangeReveal(
  absolutePath: string,
): RevealEditorRangeDetail | null {
  return pendingEditorRangeReveals.get(absolutePath) ?? null;
}

export function consumePendingEditorRangeReveal(
  absolutePath: string,
): RevealEditorRangeDetail | null {
  const detail = pendingEditorRangeReveals.get(absolutePath) ?? null;
  pendingEditorRangeReveals.delete(absolutePath);
  return detail;
}

export interface SelectionTargetTabLike {
  id: string;
  kind?: string;
  readOnly?: boolean;
}

export function resolveSelectionTargetTabId(args: {
  tabs: readonly SelectionTargetTabLike[];
  activeTabId: string;
  lastActiveEditableChatId?: string;
}): string | null {
  const isEditableChatTab = (tab: SelectionTargetTabLike): boolean =>
    tab.kind !== 'file' && !tab.readOnly;
  const activeTab = args.tabs.find((tab) => tab.id === args.activeTabId);
  if (activeTab && isEditableChatTab(activeTab)) {
    return activeTab.id;
  }
  const remembered = args.lastActiveEditableChatId
    ? args.tabs.find(
        (tab) =>
          tab.id === args.lastActiveEditableChatId && isEditableChatTab(tab),
      )
    : undefined;
  if (remembered) {
    return remembered.id;
  }
  return args.tabs.find(isEditableChatTab)?.id ?? null;
}

function formatSelectionLines(
  selection: Pick<
    EditorSelectionContext,
    'startLine' | 'endLine' | 'endColumn'
  >,
): string {
  const inclusiveEndLine =
    selection.endLine > selection.startLine && selection.endColumn === 1
      ? selection.endLine - 1
      : selection.endLine;
  return selection.startLine === inclusiveEndLine
    ? `${selection.startLine}`
    : `${selection.startLine}-${inclusiveEndLine}`;
}

export function formatSelectionLabel(
  selection: Pick<
    EditorSelectionContext,
    'displayPath' | 'startLine' | 'endLine' | 'endColumn'
  >,
): string {
  const filename =
    selection.displayPath.split('/').pop() ?? selection.displayPath;
  return `${filename}:${formatSelectionLines(selection)}`;
}

export function computeSelectionFreshness(
  selection: Pick<
    EditorSelectionContext,
    'startLine' | 'startColumn' | 'endLine' | 'endColumn' | 'text'
  >,
  currentContent: string | null,
): SelectionFreshness {
  if (currentContent === null) {
    return 'missing';
  }

  const {
    startLine,
    startColumn,
    endLine,
    endColumn,
    text: capturedText,
  } = selection;
  if (
    startLine < 1 ||
    endLine < startLine ||
    startColumn < 1 ||
    endColumn < 1
  ) {
    return 'stale';
  }

  let currentLine = 1;
  let currentLineStart = 0;
  let startLineStart = startLine === 1 ? 0 : -1;
  let startLineEnd = -1;
  let endLineStart = endLine === 1 ? 0 : -1;
  let endLineEnd = -1;

  for (let index = 0; index <= currentContent.length; index += 1) {
    if (
      index !== currentContent.length &&
      currentContent.charCodeAt(index) !== 10
    ) {
      continue;
    }

    const lineEnd =
      index !== currentContent.length &&
      index > currentLineStart &&
      currentContent.charCodeAt(index - 1) === 13
        ? index - 1
        : index;
    if (currentLine === startLine) {
      startLineStart = currentLineStart;
      startLineEnd = lineEnd;
    }
    if (currentLine === endLine) {
      endLineStart = currentLineStart;
      endLineEnd = lineEnd;
      break;
    }

    currentLine += 1;
    currentLineStart = index + 1;
  }

  if (
    startLineStart < 0 ||
    startLineEnd < 0 ||
    endLineStart < 0 ||
    endLineEnd < 0
  ) {
    return 'stale';
  }

  const firstLineLength = startLineEnd - startLineStart;
  const lastLineLength = endLineEnd - endLineStart;
  if (
    startColumn > firstLineLength + 1 ||
    endColumn > lastLineLength + 1 ||
    (startLine === endLine && endColumn < startColumn)
  ) {
    return 'stale';
  }

  const selectionStart = startLineStart + startColumn - 1;
  const selectionEnd = endLineStart + endColumn - 1;
  const currentSelection = currentContent
    .slice(selectionStart, selectionEnd)
    .replace(/\r\n/g, '\n');
  return currentSelection === capturedText.replace(/\r\n/g, '\n')
    ? 'fresh'
    : 'stale';
}

export function isDuplicateSelection(
  existing: readonly EditorSelectionContext[],
  candidate: Omit<EditorSelectionContext, 'id'>,
): boolean {
  return existing.some(
    (entry) =>
      entry.absolutePath === candidate.absolutePath &&
      entry.startLine === candidate.startLine &&
      entry.startColumn === candidate.startColumn &&
      entry.endLine === candidate.endLine &&
      entry.endColumn === candidate.endColumn &&
      entry.text === candidate.text,
  );
}

export function appendSelectionToList(
  existing: readonly EditorSelectionContext[] | undefined,
  detail: AddEditorSelectionDetail,
): readonly EditorSelectionContext[] {
  const current = existing ?? [];
  if (isDuplicateSelection(current, detail)) {
    return current;
  }
  return [...current, { ...detail, id: crypto.randomUUID() }];
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function serializeSelectionBlock(entry: SelectionWithFreshness): string {
  const { selection, freshness } = entry;
  const attributes: string[] = [
    `file="${escapeXmlAttribute(selection.displayPath)}"`,
  ];
  if (selection.repoId) {
    attributes.push(`repo="${escapeXmlAttribute(selection.repoId)}"`);
  }
  attributes.push(`lines="${formatSelectionLines(selection)}"`);
  if (selection.language) {
    attributes.push(`language="${escapeXmlAttribute(selection.language)}"`);
  }
  if (selection.capturedDirty) {
    attributes.push('unsaved="true"');
  }
  if (freshness !== 'fresh') {
    attributes.push(`status="${freshness}"`);
  }
  return `<code_selection ${attributes.join(' ')}>\n${escapeXmlText(selection.text)}\n</code_selection>`;
}

export function appendSelectionContextBlocks(
  text: string,
  selections: readonly SelectionWithFreshness[],
): string {
  if (selections.length === 0) {
    return text;
  }
  const blocks = selections.map(serializeSelectionBlock).join('\n\n');
  return text.length > 0 ? `${text}\n\n${blocks}` : blocks;
}
