'use client';

import {
  forwardRef,
  useCallback,
  useRef,
  type ForwardedRef,
  type JSX,
} from 'react';
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerEditorProps,
} from '@canopy/ui-rich/editor';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import {
  cloneComposerDraft,
  type ComposerDraftSnapshot,
} from './composer-draft';

export interface DraftComposerEditorProps extends ComposerEditorProps {
  onDraftChange?: (draft: ComposerDraftSnapshot) => void;
}

function DraftComposerEditorInner(
  {
    onDraftChange,
    onTextChange,
    onFileReferencesChange,
    ...props
  }: DraftComposerEditorProps,
  ref: ForwardedRef<ComposerEditorHandle>,
): JSX.Element {
  const textRef = useRef(props.initialText ?? '');
  const handleText = useCallback(
    (text: string): void => {
      textRef.current = text;
      onTextChange?.(text);
    },
    [onTextChange],
  );
  const handleReferences = useCallback(
    (fileReferences: SerializedFileReference[]): void => {
      onDraftChange?.(
        cloneComposerDraft({ text: textRef.current, fileReferences }),
      );
      onFileReferencesChange?.(fileReferences);
    },
    [onDraftChange, onFileReferencesChange],
  );

  return (
    <ComposerEditor
      ref={ref}
      {...props}
      onTextChange={handleText}
      onFileReferencesChange={handleReferences}
    />
  );
}

export const DraftComposerEditor = forwardRef<
  ComposerEditorHandle,
  DraftComposerEditorProps
>(DraftComposerEditorInner);
DraftComposerEditor.displayName = 'DraftComposerEditor';
