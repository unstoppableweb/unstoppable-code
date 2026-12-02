import {
  Editor,
  Element as SlateElement,
  Node as SlateNode,
  Transforms,
  type BaseRange,
  type Point,
} from 'slate';
import { HistoryEditor } from 'slate-history';
import type { ChatEditor } from '../types';
import {
  buildEditorValueFromMessage,
  serializeEditorValue,
} from './slate-utils';

/**
 * Offsets here count the draft as `serializeEditorValue` writes it: lines
 * joined by `\n`, a file-reference pill as its display path.
 */
function childLength(child: SlateNode): number {
  if (SlateElement.isElement(child)) {
    return child.type === 'file-reference' ? child.displayPath.length : 0;
  }
  return SlateNode.string(child).length;
}

/** The serialized offset of `point`, which lies in a line's text child. */
function offsetOf(editor: ChatEditor, point: Point): number {
  const [line = 0, index = 0] = point.path;
  let offset = 0;
  for (let at = 0; at < line; at += 1) {
    const block = editor.children[at];
    offset +=
      block === undefined ? 0 : serializeEditorValue([block]).text.length;
    offset += 1;
  }
  const block = editor.children[line];
  const children =
    block !== undefined && SlateElement.isElement(block) ? block.children : [];
  for (let at = 0; at < index && at < children.length; at += 1) {
    offset += childLength(children[at]);
  }
  return offset + point.offset;
}

/** The point at serialized `offset`; inside a pill, the point just after it. */
function pointAt(editor: ChatEditor, offset: number): Point {
  let left = offset;
  for (const [line, block] of editor.children.entries()) {
    if (!SlateElement.isElement(block)) continue;
    const length = serializeEditorValue([block]).text.length;
    if (left > length) {
      left -= length + 1;
      continue;
    }
    for (const [index, child] of block.children.entries()) {
      const size = childLength(child);
      if (!SlateElement.isElement(child) && left <= size) {
        return { path: [line, index], offset: left };
      }
      left = Math.max(0, left - size);
    }
    return Editor.end(editor, [line]);
  }
  return Editor.end(editor, []);
}

/** The composer's whole draft and its caret, as the draft would send. */
export function readEditorDraft(editor: ChatEditor): {
  readonly text: string;
  readonly cursor: number;
} {
  const { text } = serializeEditorValue(editor.children);
  const caret = editor.selection?.focus;
  const cursor = caret === undefined ? text.length : offsetOf(editor, caret);
  return { text, cursor: Math.min(Math.max(cursor, 0), text.length) };
}

/** The newest undo batch, or `undefined` while the history is empty. */
function newestUndoBatch(
  editor: ChatEditor,
): ChatEditor['history']['undos'][number] | undefined {
  const { undos } = editor.history;
  return undos.length === 0 ? undefined : undos[undos.length - 1];
}

/**
 * Places `text` in the draft as one undoable change: over the whole draft
 * (`replace`), after it (`append`), or at the caret (`insert`). The caret
 * ends after the placed text, or at serialized offset `cursor` when given.
 *
 * Returns a function that takes this fill back, as one undo, while the
 * draft and its undo history are still as the fill left them. It returns
 * false and changes nothing once the person (or anything else) changed the
 * draft since, also by a change that joined the fill's own step. A
 * take-back also empties the redo history, so Redo cannot bring the fill
 * back. A fill the person already undid, with no change since, counts as
 * taken back: its redo step goes, with every redo step made after it, and
 * the redo steps made before it stay.
 */
export function fillEditorDraft(
  editor: ChatEditor,
  text: string,
  mode: 'replace' | 'append' | 'insert',
  cursor?: number,
): () => boolean {
  // The newest undo batch before the fill. slate-history keeps at most 100
  // batches and drops the oldest, so the count cannot tell whether the fill
  // added one. The batch object itself can.
  const lastBefore = newestUndoBatch(editor);
  // Its own history batch, so one undo takes back the fill and nothing the
  // person did before it.
  HistoryEditor.withNewBatch(editor, () => {
    const whole: BaseRange = {
      anchor: Editor.start(editor, []),
      focus: Editor.end(editor, []),
    };
    if (mode === 'replace') {
      Transforms.delete(editor, { at: whole });
      Transforms.select(editor, Editor.start(editor, []));
    } else if (mode === 'append' || editor.selection === null) {
      Transforms.select(editor, Editor.end(editor, []));
    }
    if (text !== '') {
      Transforms.insertFragment(editor, buildEditorValueFromMessage(text, []));
    }
  });
  if (cursor !== undefined) Transforms.select(editor, pointAt(editor, cursor));
  const filledText = serializeEditorValue(editor.children).text;
  const fillBatch = newestUndoBatch(editor);
  // A fill that changed nothing (empty text over a kept draft) made no undo
  // batch: an undo then would take back the person's own last edit.
  if (fillBatch === undefined || fillBatch === lastBefore) {
    return (): boolean => false;
  }
  // The person's text typed right after the fill can join its batch.
  const fillOperations = fillBatch.operations.length;
  return (): boolean => {
    const { redos } = editor.history;
    const at = redos.indexOf(fillBatch);
    if (at !== -1) {
      // The person undid the fill, and changed nothing since: any change
      // empties the redo history. Undo adds each undone step at the end and
      // Redo takes the last, so the steps before the fill's were made after
      // it and assume it, and the steps after it were made before it.
      // After the person's typing joined the fill's step, the fill stays.
      if (fillBatch.operations.length !== fillOperations) return false;
      editor.history.redos = redos.slice(at + 1);
      return true;
    }
    // Only while the fill is still the newest change, no change of the
    // person's joined its step (a file reference picked over the fill's
    // text can keep the text the same), and the draft is as it left it:
    // otherwise the undo would take back someone else's edit.
    if (
      newestUndoBatch(editor) !== fillBatch ||
      fillBatch.operations.length !== fillOperations ||
      serializeEditorValue(editor.children).text !== filledText
    ) {
      return false;
    }
    HistoryEditor.undo(editor);
    // Every redo step was made after the fill and assumes it: none may
    // bring the withdrawn fill back.
    editor.history.redos = [];
    return true;
  };
}
