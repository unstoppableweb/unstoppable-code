import { useSyncExternalStore } from 'react';
import { Editor, Range, Transforms, type Point } from 'slate';
import type { ChatEditor } from '../types';

/*
 * Text waiting to land at the caret, such as a dictation take's words while
 * they are heard. The editor draws it at the caret in its own style without
 * putting it in the draft, so typing, undo and the saved draft never see it
 * until `commitPendingInsertion` inserts it.
 */

interface PendingStore {
  text: string;
  readonly listeners: Set<() => void>;
}

const stores = new WeakMap<Editor, PendingStore>();

function storeFor(editor: Editor): PendingStore {
  let store = stores.get(editor);
  if (!store) {
    store = { text: '', listeners: new Set() };
    stores.set(editor, store);
  }
  return store;
}

/** Shows `text` at the caret, or nothing for an empty string. */
export function setPendingInsertion(editor: Editor, text: string): void {
  const store = storeFor(editor);
  if (store.text === text) return;
  store.text = text;
  for (const listener of store.listeners) listener();
}

/** The text waiting at the caret; re-renders when it changes. */
export function usePendingInsertion(editor: Editor): string {
  const store = storeFor(editor);
  return useSyncExternalStore(
    (listener) => {
      store.listeners.add(listener);
      return (): void => {
        store.listeners.delete(listener);
      };
    },
    () => store.text,
  );
}

/**
 * Where pending text lands: the start of the selection, or the end of the
 * draft when the editor was never focused.
 */
export function pendingInsertionPoint(
  editor: Editor,
  selection: Range | null = editor.selection,
): Point {
  return selection ? Range.start(selection) : Editor.end(editor, []);
}

function characterAt(
  editor: Editor,
  point: Point,
  direction: 'before' | 'after',
): string | null {
  const next =
    direction === 'before'
      ? Editor.before(editor, point, { unit: 'character' })
      : Editor.after(editor, point, { unit: 'character' });
  if (!next) return null;
  const range =
    direction === 'before'
      ? Editor.range(editor, next, point)
      : Editor.range(editor, point, next);
  return Editor.string(editor, range) || null;
}

/**
 * `text` as it reads at `point`: a space keeps it apart from a word on
 * either side.
 */
export function spacedForInsertion(
  editor: Editor,
  point: Point,
  text: string,
): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const before = characterAt(editor, point, 'before');
  const after = characterAt(editor, point, 'after');
  return `${before && !/\s/.test(before) ? ' ' : ''}${trimmed}${
    after && !/\s/.test(after) ? ' ' : ''
  }`;
}

/**
 * Inserts `text` at the caret, where its pending text showed, and clears the
 * pending text. A selection is replaced.
 */
export function commitPendingInsertion(editor: ChatEditor, text: string): void {
  setPendingInsertion(editor, '');
  if (!text.trim()) return;
  if (!editor.selection) {
    Transforms.select(editor, Editor.end(editor, []));
  } else if (Range.isExpanded(editor.selection)) {
    Transforms.delete(editor);
  }
  const point = pendingInsertionPoint(editor);
  Transforms.insertText(editor, spacedForInsertion(editor, point, text));
}
