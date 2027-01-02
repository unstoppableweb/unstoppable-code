'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import {
  buildEditorValueFromMessage,
  restoreEditorContent,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import type {
  ChatEditor,
  SerializedFileReference,
} from '@canopy/ui-rich/types';

type EditorValue = ChatEditor['children'];

export interface ComposerDraftSnapshot {
  readonly text: string;
  readonly fileReferences: readonly SerializedFileReference[];
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraftSnapshot = Object.freeze({
  text: '',
  fileReferences: Object.freeze([]),
});

function fileReferencesEqual(
  a: SerializedFileReference,
  b: SerializedFileReference,
): boolean {
  return (
    a.displayPath === b.displayPath &&
    a.absolutePath === b.absolutePath &&
    a.repoName === b.repoName &&
    a.kind === b.kind &&
    a.textStart === b.textStart
  );
}

export function composerDraftContentEquals(
  a: ComposerDraftSnapshot,
  b: ComposerDraftSnapshot,
): boolean {
  if (a.text !== b.text) return false;
  if (a.fileReferences.length !== b.fileReferences.length) return false;
  return a.fileReferences.every((reference, index) =>
    fileReferencesEqual(reference, b.fileReferences[index]),
  );
}

export function cloneComposerDraft(draft: ComposerDraftSnapshot): {
  text: string;
  fileReferences: SerializedFileReference[];
} {
  return {
    text: draft.text,
    fileReferences: draft.fileReferences.map((reference) => ({
      ...reference,
    })),
  };
}

export interface ComposerDraftHolder {
  read: () => ComposerDraftSnapshot;
  revision: () => number;
  update: (patch: Partial<ComposerDraftSnapshot>) => void;
  clear: () => void;
}

export function createComposerDraftHolder(): ComposerDraftHolder {
  let current: ComposerDraftSnapshot = EMPTY_COMPOSER_DRAFT;
  let revision = 0;
  return {
    read: (): ComposerDraftSnapshot => cloneComposerDraft(current),
    revision: (): number => revision,
    update: (patch): void => {
      const next = cloneComposerDraft({
        text: patch.text ?? current.text,
        fileReferences: patch.fileReferences ?? current.fileReferences,
      });
      if (composerDraftContentEquals(current, next)) return;
      current = next;
      revision += 1;
    },
    clear: (): void => {
      if (!composerDraftContentEquals(current, EMPTY_COMPOSER_DRAFT))
        revision += 1;
      current = EMPTY_COMPOSER_DRAFT;
    },
  };
}

export function useComposerDraftHolder(ownerKey: string): ComposerDraftHolder {
  const [owned, setOwned] = useState(() => ({
    ownerKey,
    holder: createComposerDraftHolder(),
  }));
  if (owned.ownerKey !== ownerKey) {
    const next = { ownerKey, holder: createComposerDraftHolder() };
    setOwned(next);
    return next.holder;
  }
  return owned.holder;
}

export interface ComposerDraftRestorationOptions {
  editor: ChatEditor;
  active: boolean;
  resetRevision?: number;
  readDraft: () => ComposerDraftSnapshot;
  onRestore: (value: EditorValue, draft: ComposerDraftSnapshot) => void;
}

export function useComposerDraftRestoration({
  editor,
  active,
  resetRevision,
  readDraft,
  onRestore,
}: ComposerDraftRestorationOptions): void {
  const readDraftRef = useRef(readDraft);
  const onRestoreRef = useRef(onRestore);
  useLayoutEffect(() => {
    readDraftRef.current = readDraft;
    onRestoreRef.current = onRestore;
  });

  useLayoutEffect(() => {
    if (!active) return;
    const draft = readDraftRef.current();
    if (
      composerDraftContentEquals(serializeEditorValue(editor.children), draft)
    )
      return;
    const value = buildEditorValueFromMessage(draft.text, draft.fileReferences);
    onRestoreRef.current(value, draft);
    restoreEditorContent(editor, value);
  }, [active, editor, resetRevision]);
}
