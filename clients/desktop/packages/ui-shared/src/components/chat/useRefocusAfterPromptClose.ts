import { type RefObject, useEffect, useRef } from 'react';
import {
  RECENT_KEYSTROKE_MS,
  trackKeystrokes,
} from '../../lib/approval-focus-policy';

export interface RefocusAfterPromptCloseOptions {
  /** The composer's root element; its document is the one checked. */
  readonly rootRef: RefObject<Element | null>;
  /** Puts the cursor back in the composer's editor. */
  readonly focusEditor: () => void;
  /**
   * Whether the composer may take focus now (it is visible, and on a touch
   * screen a focus would not raise the keyboard unasked).
   */
  readonly canFocus: () => boolean;
}

/**
 * Puts focus back into the composer's editor when a question or plan prompt
 * closes on its own (answered elsewhere, resolved by the agent, or its turn
 * ended) while the person is typing.
 *
 * The prompt hosts the editor in its own row, so closing it moves the editor
 * and drops their focus on the page body mid-word. Only that case is undone:
 * focus anywhere else stays, text they are selecting stays, and someone who
 * was not typing in this composer a moment ago (they typed elsewhere, or
 * clicked away since) is left alone.
 */
export function useRefocusAfterPromptClose(
  promptShown: boolean,
  { rootRef, focusEditor, canFocus }: RefocusAfterPromptCloseOptions,
): void {
  // The composer can move to another window's document without remounting
  // (a popped-out panel), so this follows it on every render; it is a
  // WeakMap lookup once the document is timed.
  useEffect(() => {
    const doc = rootRef.current?.ownerDocument;
    if (doc) trackKeystrokes(doc);
  });
  // When the person last typed inside this composer (its editor or its
  // prompt). The root outlives the editor the prompt remounts; a press
  // anywhere outside it means they moved on.
  const typedHereAtRef = useRef(Number.NEGATIVE_INFINITY);
  const listenedRootRef = useRef<Element | null>(null);
  const listenedDocRef = useRef<Document | null>(null);
  const stopListeningRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    // A popped-out panel moves the same root into another document.
    const root = rootRef.current;
    const doc = root?.ownerDocument ?? null;
    if (root === listenedRootRef.current && doc === listenedDocRef.current) {
      return;
    }
    stopListeningRef.current?.();
    stopListeningRef.current = null;
    listenedRootRef.current = root;
    listenedDocRef.current = doc;
    if (!root || !doc) return;
    // Only keys in the editor count. A key in the prompt's own fields
    // (a secret's, a question's) must never send focus to the draft.
    const onKeyDown = (event: Event): void => {
      typedHereAtRef.current = isInEditor(event.target)
        ? Date.now()
        : Number.NEGATIVE_INFINITY;
    };
    // Moving into a prompt field (a click or Tab) ends the draft's typing.
    const onFocusIn = (event: Event): void => {
      if (!isInEditor(event.target)) {
        typedHereAtRef.current = Number.NEGATIVE_INFINITY;
      }
    };
    // A press anywhere but the editor (outside the composer, or on its
    // padding or the prompt's text) means they moved on.
    const onPointerDown = (event: Event): void => {
      if (!isInEditor(event.target)) {
        typedHereAtRef.current = Number.NEGATIVE_INFINITY;
      }
    };
    root.addEventListener('keydown', onKeyDown, true);
    root.addEventListener('focusin', onFocusIn, true);
    doc.addEventListener('pointerdown', onPointerDown, true);
    stopListeningRef.current = (): void => {
      root.removeEventListener('keydown', onKeyDown, true);
      root.removeEventListener('focusin', onFocusIn, true);
      doc.removeEventListener('pointerdown', onPointerDown, true);
    };
  });
  useEffect(
    () => (): void => {
      stopListeningRef.current?.();
      stopListeningRef.current = null;
      listenedRootRef.current = null;
      listenedDocRef.current = null;
    },
    [],
  );
  const shownBeforeRef = useRef(promptShown);
  const focusEditorRef = useRef(focusEditor);
  const canFocusRef = useRef(canFocus);
  useEffect(() => {
    focusEditorRef.current = focusEditor;
    canFocusRef.current = canFocus;
  });
  useEffect(() => {
    const wasShown = shownBeforeRef.current;
    shownBeforeRef.current = promptShown;
    if (!wasShown || promptShown) return undefined;
    const doc = rootRef.current?.ownerDocument;
    if (!doc || Date.now() - typedHereAtRef.current >= RECENT_KEYSTROKE_MS) {
      return undefined;
    }
    // The composer's own window: a popped-out chat paints there, and the
    // main window's frames pause while it is hidden or minimized.
    const view = doc.defaultView ?? window;
    const frame = view.requestAnimationFrame(() => {
      // A press outside since the close cancels it too.
      if (Date.now() - typedHereAtRef.current >= RECENT_KEYSTROKE_MS) return;
      if (!canFocusRef.current()) return;
      const active = doc.activeElement;
      if (active !== null && active !== doc.body) return;
      if (doc.getSelection()?.isCollapsed === false) return;
      focusEditorRef.current();
    });
    return (): void => view.cancelAnimationFrame(frame);
  }, [promptShown, rootRef]);
}

/** A node from any window (an event target in a popped-out panel too). */
function isNode(target: EventTarget | null): target is Node {
  return target !== null && 'nodeType' in target;
}

/** An element from any window. */
function isElement(target: EventTarget | null): target is Element {
  return isNode(target) && target.nodeType === 1;
}

/** Whether a key landed in a rich-text editor (the chat draft). */
function isInEditor(target: EventTarget | null): boolean {
  return (
    isElement(target) &&
    target.closest('[contenteditable]:not([contenteditable="false"])') !== null
  );
}
