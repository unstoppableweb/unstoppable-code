import { useSyncExternalStore } from 'react';
import { Editor, Range, Transforms, type Point } from 'slate';
import type { ChatEditor } from '../types';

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

export function setPendingInsertion(editor: Editor, text: string): void {
  const store = storeFor(editor);
  if (store.text === text) return;
  store.text = text;
  for (const listener of store.listeners) listener();
}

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
