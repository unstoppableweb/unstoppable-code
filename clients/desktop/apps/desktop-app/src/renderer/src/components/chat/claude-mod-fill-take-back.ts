import type { Descendant } from 'slate';
import { fillEditorDraft } from '@canopy/ui-rich/editor';
import type { ChatEditor } from '@canopy/ui-rich/types';

export interface ClaudeModFillTakeBackInput {
  readonly revert: () => boolean;
  readonly isMounted: () => boolean;
  readonly tabAtFill: string | null;
  readonly currentTabId: () => string | null;
  readonly onLiveTakeBack: () => void;
  readonly persist: () => void;
}

export function claudeModFillTakeBack(
  input: ClaudeModFillTakeBackInput,
): () => boolean {
  return (): boolean => {
    if (!input.isMounted() || input.currentTabId() !== input.tabAtFill) {
      return false;
    }
    if (!input.revert()) return false;
    input.onLiveTakeBack();
    input.persist();
    return true;
  };
}

export interface ClaudeModRecallState {
  readonly tabId: string;
  readonly draft: Descendant[];
}

export interface ClaudeModRecallPort<State extends ClaudeModRecallState> {
  readonly read: () => State | null;
  readonly write: (state: State | null) => void;
  readonly currentTabId: () => string | null;
  readonly markOwnChange: () => void;
}

export function claudeModFillRecall<State extends ClaudeModRecallState>(
  port: ClaudeModRecallPort<State>,
): Pick<ClaudeModFillTakeBackInput, 'onLiveTakeBack'> {
  const historyBefore = port.read();
  port.write(null);
  return {
    onLiveTakeBack: () => {
      if (
        historyBefore !== null &&
        port.read() === null &&
        historyBefore.tabId === port.currentTabId()
      ) {
        port.markOwnChange();
        port.write(historyBefore);
      }
    },
  };
}

export interface ClaudeModFillHost<State extends ClaudeModRecallState> {
  readonly editor: ChatEditor;
  readonly recall: ClaudeModRecallPort<State>;
  readonly isMounted: () => boolean;
  readonly saveTabDraft: (tabId: string, draft: Descendant[]) => void;
  readonly draftForSave: (tabId: string, value: Descendant[]) => Descendant[];
}

export interface ClaudeModFillRequest {
  readonly text: string;
  readonly mode: 'replace' | 'append' | 'insert';
  readonly cursor?: number;
}

export function placeClaudeModFill<State extends ClaudeModRecallState>(
  host: ClaudeModFillHost<State>,
  fill: ClaudeModFillRequest,
): () => boolean {
  const { editor } = host;
  const tabAtFill = host.recall.currentTabId();
  const recall = claudeModFillRecall(host.recall);
  const revert = fillEditorDraft(editor, fill.text, fill.mode, fill.cursor);
  return claudeModFillTakeBack({
    revert,
    isMounted: host.isMounted,
    tabAtFill,
    currentTabId: host.recall.currentTabId,
    ...recall,
    persist: () => {
      if (tabAtFill !== null) {
        host.saveTabDraft(
          tabAtFill,
          host.draftForSave(tabAtFill, editor.children),
        );
      }
    },
  });
}
