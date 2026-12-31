import {
  Editor,
  createEditor,
  Range,
  Transforms,
  type Descendant,
} from 'slate';
import { withHistory } from 'slate-history';
import { ReactEditor, withReact } from 'slate-react';
import {
  createEmptyValue,
  type ChatEditor,
  type FileReferenceElement,
  type SerializedFileReference,
} from '../types';
import { serializeEditorValue } from './editor-value';

export {
  buildEditorValueFromMessage,
  serializeEditorValue,
} from './editor-value';

function withFileReferences(editor: ChatEditor): ChatEditor {
  const { isInline, isVoid } = editor;

  editor.isInline = (element): boolean =>
    element.type === 'file-reference' ? true : isInline(element);
  editor.isVoid = (element): boolean =>
    element.type === 'file-reference' ? true : isVoid(element);

  return editor;
}

export function createChatEditor(): ChatEditor {
  return withFileReferences(withHistory(withReact(createEditor())));
}

const documentGenerations = new WeakMap<ChatEditor, number>();

export function editorDocumentGeneration(editor: ChatEditor): number {
  return documentGenerations.get(editor) ?? 0;
}

function replaceDocument(editor: ChatEditor, children: Descendant[]): void {
  documentGenerations.set(editor, editorDocumentGeneration(editor) + 1);
  editor.children = children;
}

export function resetEditor(editor: ChatEditor): void {
  replaceDocument(editor, createEmptyValue());
  editor.selection = {
    anchor: { path: [0, 0], offset: 0 },
    focus: { path: [0, 0], offset: 0 },
  };
  editor.history = { undos: [], redos: [] };
  editor.onChange();
}

export function restoreEditorContent(
  editor: ChatEditor,
  content: Descendant[],
): void {
  replaceDocument(editor, structuredClone(content));
  const point = Editor.end(editor, []);
  editor.selection = { anchor: point, focus: point };
  editor.history = { undos: [], redos: [] };
  editor.onChange();
}

export function focusEditor(editor: ChatEditor): void {
  try {
    if (!editor.selection) {
      const point = Editor.end(editor, []);
      editor.selection = { anchor: point, focus: point };
    }
    if (ReactEditor.isFocused(editor)) {
      const element = ReactEditor.toDOMNode(editor, editor);
      if (element.ownerDocument.activeElement !== element) {
        ReactEditor.blur(editor);
      }
    }
    ReactEditor.focus(editor);
  } catch (error) {
    if (!isDetachedSlateDomError(error)) {
      throw error;
    }
  }
}

export function isDetachedSlateDomError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    error.message.includes('Cannot resolve a DOM node from Slate node')
  );
}

export function insertTextAtCursor(editor: ChatEditor, text: string): void {
  if (!text) return;
  Transforms.insertText(editor, text);
}

export function textBeforeCursor(editor: ChatEditor): string | null {
  const selection = editor.selection;
  if (!selection || !Range.isCollapsed(selection)) return null;
  try {
    return Editor.string(editor, {
      anchor: Editor.start(editor, []),
      focus: selection.anchor,
    });
  } catch {
    return null;
  }
}

export function replaceTextBeforeCursor(
  editor: ChatEditor,
  length: number,
  text: string,
): void {
  if (length > 0)
    Transforms.delete(editor, {
      distance: length,
      unit: 'character',
      reverse: true,
    });
  Transforms.insertText(editor, text);
}

export function appendTextAtEnd(editor: ChatEditor, text: string): void {
  if (!text) return;
  Transforms.select(editor, Editor.end(editor, []));
  const hasContent =
    serializeEditorValue(editor.children).text.trim().length > 0;
  Transforms.insertText(editor, `${hasContent ? '\n\n' : ''}${text}`);
}

export function appendFileReference(
  editor: ChatEditor,
  reference: SerializedFileReference,
): void {
  const end = Editor.end(editor, []);
  Transforms.select(editor, end);

  const node: FileReferenceElement = {
    type: 'file-reference',
    displayPath: reference.displayPath,
    absolutePath: reference.absolutePath,
    ...(reference.repoName ? { repoName: reference.repoName } : {}),
    ...(reference.kind !== undefined ? { kind: reference.kind } : {}),
    children: [{ text: '' }],
  };
  Transforms.insertNodes(editor, node);
  Transforms.move(editor);
  Transforms.insertText(editor, ' ');
}

export function replaceInterimRange(
  editor: ChatEditor,
  previousRange: Range | null,
  text: string,
): Range | null {
  const start = previousRange ? Range.start(previousRange) : null;
  if (previousRange) {
    Transforms.select(editor, previousRange);
    Transforms.delete(editor);
  }
  if (!text) {
    return start
      ? { anchor: start, focus: start }
      : editor.selection
        ? {
            anchor: Range.start(editor.selection),
            focus: Range.start(editor.selection),
          }
        : null;
  }
  const anchorBeforeInsert =
    start ?? (editor.selection ? Range.start(editor.selection) : null);
  Transforms.insertText(editor, text);
  const focusAfterInsert = editor.selection
    ? Range.end(editor.selection)
    : null;
  if (!anchorBeforeInsert || !focusAfterInsert) {
    return null;
  }
  return { anchor: anchorBeforeInsert, focus: focusAfterInsert };
}
