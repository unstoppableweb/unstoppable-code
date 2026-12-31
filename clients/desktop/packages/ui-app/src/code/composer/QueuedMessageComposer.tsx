'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ComposerEditor,
  type ComposerEditorHandle,
} from '@canopy/ui-rich/editor';
import { ChatComposerShell, ChatComposerToolbar } from '@canopy/ui-shared';
import { MessageEditCancelSave } from '@canopy/ui-shared/components';

export interface QueuedMessageEditControls {
  readonly entryId: string;
  readonly initialText: string;
  readonly allowEmpty: boolean;
  readonly autoFocus?: boolean;
  readonly label?: ReactNode;
  readonly onTextChange?: (text: string) => void;
  readonly onSave: (text: string) => void;
  readonly onCancel: () => void;
}

export interface QueuedMessageComposerProps {
  readonly edit: QueuedMessageEditControls;
}

export function QueuedMessageComposer({
  edit,
}: QueuedMessageComposerProps): JSX.Element {
  const editorRef = useRef<ComposerEditorHandle | null>(null);
  const [text, setText] = useState(edit.initialText);
  const canSave = edit.allowEmpty || text.trim().length > 0;
  const { onSave, onCancel, onTextChange } = edit;
  const [focusOnOpen] = useState(edit.autoFocus ?? true);

  useEffect(() => {
    if (focusOnOpen) editorRef.current?.focus();
  }, [focusOnOpen]);

  const save = useCallback((): void => {
    const next = editorRef.current?.serialize().text ?? text;
    if (!edit.allowEmpty && next.trim().length === 0) return;
    onSave(next.trim());
  }, [edit.allowEmpty, onSave, text]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      onCancel();
    },
    [onCancel],
  );

  return (
    <div
      data-testid="queued-message-editor"
      className="relative z-30 mx-auto w-full max-w-[var(--chat-composer-shell-width)] shrink-0 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      <ChatComposerShell dataTestId="queued-message-edit-shell">
        {edit.label ? (
          <div className="px-4 pt-3 text-3xs fg-secondary">{edit.label}</div>
        ) : null}
        <ComposerEditor
          ref={editorRef}
          initialText={edit.initialText}
          placeholder="Edit the queued message"
          dataTestId="queued-message-edit-input"
          onTextChange={(next): void => {
            setText(next);
            onTextChange?.(next);
          }}
          onKeyDown={handleKeyDown}
          onSubmit={(payload): void => onSave(payload.text.trim())}
          canSubmit={(payload): boolean =>
            edit.allowEmpty || payload.text.trim().length > 0
          }
        />
        <ChatComposerToolbar
          compact
          trailingSlot={
            <MessageEditCancelSave
              onCancel={onCancel}
              onSave={save}
              saveDisabled={!canSave}
            />
          }
        />
      </ChatComposerShell>
    </div>
  );
}
