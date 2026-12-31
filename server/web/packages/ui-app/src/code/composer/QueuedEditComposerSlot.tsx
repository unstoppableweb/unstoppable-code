'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  type JSX,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  ComposerNoticeSuspend,
  ComposerTrayHost,
} from '@canopy/ui-shared/components';

export interface QueuedEditComposerSlotProps {
  readonly editor: ReactElement | null;
  readonly children: ReactNode;
}

export function QueuedEditComposerSlot({
  editor,
  children,
}: QueuedEditComposerSlotProps): JSX.Element {
  const editing = editor !== null;
  const composerRef = useRef<HTMLDivElement>(null);
  const editorFocusedRef = useRef(false);
  const wasEditingRef = useRef(editing);
  const composerCaretRef = useRef<Range | null>(null);

  useEffect(() => {
    const composer = composerRef.current;
    if (editing || !composer) return undefined;
    const document = composer.ownerDocument;
    const recordCaret = (): void => {
      const selection = document.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (composer.contains(range.startContainer)) {
        composerCaretRef.current = range.cloneRange();
      }
    };
    document.addEventListener('selectionchange', recordCaret);
    return (): void => {
      document.removeEventListener('selectionchange', recordCaret);
    };
  }, [editing]);

  useLayoutEffect(() => {
    const ended = wasEditingRef.current && !editing;
    wasEditingRef.current = editing;
    if (!ended) return;
    const returnFocus = editorFocusedRef.current;
    editorFocusedRef.current = false;
    if (!returnFocus) return;
    const input = composerRef.current?.querySelector<HTMLElement>(
      '[contenteditable="true"], textarea',
    );
    if (!input) return;
    input.focus();
    const caret = composerCaretRef.current;
    if (
      input instanceof HTMLTextAreaElement ||
      !caret ||
      !input.contains(caret.startContainer)
    ) {
      return;
    }
    const selection = input.ownerDocument.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(caret);
  }, [editing]);

  return (
    <>
      {editing ? (
        <div
          className="contents"
          onFocus={(): void => {
            editorFocusedRef.current = true;
          }}
          onBlur={(event): void => {
            const next = event.relatedTarget;
            editorFocusedRef.current =
              next instanceof Node && event.currentTarget.contains(next);
          }}
        >
          <ComposerTrayHost active>{editor}</ComposerTrayHost>
        </div>
      ) : null}
      <div
        ref={composerRef}
        className={editing ? 'hidden' : 'contents'}
        data-queued-edit-hidden={editing ? 'true' : undefined}
      >
        <ComposerNoticeSuspend suspended={editing}>
          <ComposerTrayHost active={!editing}>{children}</ComposerTrayHost>
        </ComposerNoticeSuspend>
      </div>
    </>
  );
}
