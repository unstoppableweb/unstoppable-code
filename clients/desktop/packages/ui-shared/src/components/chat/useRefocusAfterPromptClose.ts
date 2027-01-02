import { type RefObject, useEffect, useRef } from 'react';
import {
  RECENT_KEYSTROKE_MS,
  trackKeystrokes,
} from '../../lib/approval-focus-policy';

export interface RefocusAfterPromptCloseOptions {
  readonly rootRef: RefObject<Element | null>;
  readonly focusEditor: () => void;
  readonly canFocus: () => boolean;
}

export function useRefocusAfterPromptClose(
  promptShown: boolean,
  { rootRef, focusEditor, canFocus }: RefocusAfterPromptCloseOptions,
): void {
  useEffect(() => {
    const doc = rootRef.current?.ownerDocument;
    if (doc) trackKeystrokes(doc);
  });
  const typedHereAtRef = useRef(Number.NEGATIVE_INFINITY);
  const listenedRootRef = useRef<Element | null>(null);
  const listenedDocRef = useRef<Document | null>(null);
  const stopListeningRef = useRef<(() => void) | null>(null);
  useEffect(() => {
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
    const onKeyDown = (event: Event): void => {
      typedHereAtRef.current = isInEditor(event.target)
        ? Date.now()
        : Number.NEGATIVE_INFINITY;
    };
    const onFocusIn = (event: Event): void => {
      if (!isInEditor(event.target)) {
        typedHereAtRef.current = Number.NEGATIVE_INFINITY;
      }
    };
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
    const view = doc.defaultView ?? window;
    const frame = view.requestAnimationFrame(() => {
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

function isNode(target: EventTarget | null): target is Node {
  return target !== null && 'nodeType' in target;
}

function isElement(target: EventTarget | null): target is Element {
  return isNode(target) && target.nodeType === 1;
}

function isInEditor(target: EventTarget | null): boolean {
  return (
    isElement(target) &&
    target.closest('[contenteditable]:not([contenteditable="false"])') !== null
  );
}
