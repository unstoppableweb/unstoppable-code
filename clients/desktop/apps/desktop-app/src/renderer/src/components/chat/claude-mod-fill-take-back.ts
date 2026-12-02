import type { Descendant } from 'slate';
import { fillEditorDraft } from '@canopy/ui-rich/editor';
import type { ChatEditor } from '@canopy/ui-rich/types';

/** What the desktop composer knows about one Claude Mod fill. */
export interface ClaudeModFillTakeBackInput {
  /**
   * The fill's own take-back from the editor's history, from
   * `fillEditorDraft`: one undo, or the fill's redo step dropped.
   */
  readonly revert: () => boolean;
  /** Whether the composer that placed the fill is still mounted. */
  readonly isMounted: () => boolean;
  /** The tab the fill went into; `null` when the composer has no tab. */
  readonly tabAtFill: string | null;
  /** The tab the composer shows now. */
  readonly currentTabId: () => string | null;
  /**
   * Puts back what the fill cleared (the recall stash) after a take-back.
   */
  readonly onLiveTakeBack: () => void;
  /**
   * Saves the fill's tab's draft for save (the recall stash when it is for
   * that tab, else the composer's text) at once, in place of any queued
   * save.
   */
  readonly persist: () => void;
}

/**
 * Takes back a fill that main withdrew, only while the composer that placed
 * it is mounted, shows its tab, and its undo or redo history still holds the
 * fill's own step: as one undo, or, when the person already undid the fill,
 * by dropping the fill's redo step and every newer one (`fillEditorDraft`).
 * In every other state it returns false and leaves every draft as it is: if
 * the composer's history no longer holds the fill, the Mod cannot take its
 * text back, and the person removes it. After a take-back it saves the
 * tab's draft for save at once: a change of only the stash or the redo
 * history sends no change notice, so the queued save would keep the old
 * draft.
 */
export function claudeModFillTakeBack(
  input: ClaudeModFillTakeBackInput,
): () => boolean {
  return (): boolean => {
    // An unmounted composer's editor is detached, and another tab's draft is
    // not this editor's: only the live history of the composer that placed
    // the fill can tell that the fill is still the person's draft.
    if (!input.isMounted() || input.currentTabId() !== input.tabAtFill) {
      return false;
    }
    if (!input.revert()) return false;
    input.onLiveTakeBack();
    input.persist();
    return true;
  };
}

/** A draft the person stashed while browsing sent messages, for one tab. */
export interface ClaudeModRecallState {
  readonly tabId: string;
  readonly draft: Descendant[];
}

/** The composer's recall state, as a fill and its take-back use it. */
export interface ClaudeModRecallPort<State extends ClaudeModRecallState> {
  readonly read: () => State | null;
  readonly write: (state: State | null) => void;
  /** The tab the composer shows now. */
  readonly currentTabId: () => string | null;
  /**
   * Marks the editor's next change notice as the composer's own, so the
   * composer's change handler keeps the recall state.
   */
  readonly markOwnChange: () => void;
}

/**
 * Takes the composer's recall state for a fill and clears it: the filled
 * text is the draft now, not a recalled message's. Returns the take-back
 * input that gives the stashed draft back when a take-back succeeds.
 */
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
        // The take-back's undo reaches the composer's change handler only
        // after this (Slate sends the change in a microtask); as the
        // composer's own change, it keeps the stash put back here.
        port.markOwnChange();
        port.write(historyBefore);
      }
    },
  };
}

/** What the desktop composer gives a Mod fill: its editor and its drafts. */
export interface ClaudeModFillHost<State extends ClaudeModRecallState> {
  readonly editor: ChatEditor;
  /** The composer's recall state, and the tab the composer shows now. */
  readonly recall: ClaudeModRecallPort<State>;
  /** Whether the composer that placed the fill is still mounted. */
  readonly isMounted: () => boolean;
  readonly saveTabDraft: (tabId: string, draft: Descendant[]) => void;
  /**
   * The tab's draft for save: the recall stash when it is for that tab,
   * else `value`.
   */
  readonly draftForSave: (tabId: string, value: Descendant[]) => Descendant[];
}

/** One Mod fill, as the composer answerer gets it. */
export interface ClaudeModFillRequest {
  readonly text: string;
  readonly mode: 'replace' | 'append' | 'insert';
  readonly cursor?: number;
}

/**
 * Places a Mod's fill in the composer as one undoable change, and returns
 * its take-back for main's withdrawal (see `claudeModFillTakeBack`).
 */
export function placeClaudeModFill<State extends ClaudeModRecallState>(
  host: ClaudeModFillHost<State>,
  fill: ClaudeModFillRequest,
): () => boolean {
  const { editor } = host;
  const tabAtFill = host.recall.currentTabId();
  // The filled text is the draft now, not a recalled message's. The
  // draft stashed while browsing sent messages is kept for the
  // take-back: a withdrawn fill gives it back.
  const recall = claudeModFillRecall(host.recall);
  const revert = fillEditorDraft(editor, fill.text, fill.mode, fill.cursor);
  // Main can withdraw the fill: only this composer's live history takes it
  // back.
  return claudeModFillTakeBack({
    revert,
    isMounted: host.isMounted,
    tabAtFill,
    currentTabId: host.recall.currentTabId,
    ...recall,
    // A composer with no tab saves nothing (as saveDraftForExistingTab
    // does for a null tab).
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
