import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type ForwardedRef,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { Descendant } from 'slate';
import {
  defaultChatPlaceholder,
  useIsPhone,
  useMediaQuery,
} from '@canopy/ui-shared';
import type {
  ChatEditor,
  SerializedEditorValue,
  SerializedFileReference,
} from '../types';
import { createEmptyValue } from '../types';
import type { ComposerMenuChannel } from './composer-menu-channel';
import { SlateEditor, type SlateEditorHandle } from './SlateEditor';
import {
  COMPOSER_DENSITY_CLASS_NAMES,
  type ComposerDensity,
} from './composer-density';
import {
  appendFileReference,
  appendTextAtEnd,
  buildEditorValueFromMessage,
  createChatEditor,
  insertTextAtCursor,
  resetEditor,
  restoreEditorContent,
  serializeEditorValue,
} from './slate-utils';
import { useComposerMenu } from './useComposerMenu';
import { fillEditorDraft, readEditorDraft } from './editor-draft';

export interface ComposerEditorHandle {
  readonly editor: ChatEditor;
  insertText: (text: string) => void;
  appendText: (text: string) => void;
  insertFileReference: (ref: SerializedFileReference) => void;
  reset: () => void;
  replaceDraft: (
    text: string,
    fileReferences?: SerializedFileReference[],
  ) => void;
  focus: () => void;
  serialize: () => SerializedEditorValue;
  insertSlashCommand: (insertText: string) => void;
  readDraft: () => { readonly text: string; readonly cursor: number };
  fillDraft: (
    text: string,
    mode: 'replace' | 'append' | 'insert',
    cursor?: number,
  ) => () => boolean;
}

export interface ComposerEditorProps {
  editor?: ChatEditor;
  value?: Descendant[];
  onChange?: (value: Descendant[]) => void;
  disabled?: boolean;
  typeToFocus?: boolean;
  initialText?: string;
  initialFileReferences?: SerializedFileReference[];
  placeholder?: string;
  label?: string;
  placeholderSuffix?: ReactNode;
  density?: ComposerDensity;
  containerClassName?: string;
  className?: string;
  editableClassName?: string;
  monospace?: boolean;
  dataTestId?: string;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onSelectionChange?: () => void;
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void;
  onTextChange?: (text: string) => void;
  onFileReferencesChange?: (fileReferences: SerializedFileReference[]) => void;
  onSubmit?: (payload: SerializedEditorValue) => void;
  canSubmit?: (payload: SerializedEditorValue) => boolean;
  onPasteFiles?: (files: File[]) => void;
  composerMenu?: ComposerEditorMenuSession;
}

export interface ComposerEditorMenuSession {
  readonly channel: ComposerMenuChannel;
  readonly enabled: boolean;
  readonly dollar?: boolean;
  readonly scopeKey: string;
  readonly hasCommands: boolean;
  readonly hasFiles: boolean;
}

function ComposerEditorInner(
  {
    editor: hostEditor,
    value: controlledValue,
    onChange,
    disabled = false,
    typeToFocus,
    initialText,
    initialFileReferences,
    placeholder,
    label,
    placeholderSuffix,
    density = 'comfortable',
    containerClassName,
    className,
    editableClassName,
    monospace = false,
    dataTestId,
    onKeyDown,
    onSelectionChange,
    onPaste,
    onTextChange,
    onFileReferencesChange,
    onSubmit,
    canSubmit,
    onPasteFiles,
    composerMenu,
  }: ComposerEditorProps,
  ref: ForwardedRef<ComposerEditorHandle>,
): JSX.Element {
  const editor = useMemo(() => hostEditor ?? createChatEditor(), [hostEditor]);
  const isControlled = controlledValue !== undefined;
  const [ownValue, setOwnValue] = useState<Descendant[]>(() =>
    initialText
      ? buildEditorValueFromMessage(initialText, initialFileReferences ?? [])
      : createEmptyValue(),
  );
  const value = isControlled ? controlledValue : ownValue;
  const editorRef = useRef<SlateEditorHandle | null>(null);
  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const isPhonePlaceholderWidth = useIsPhone();

  const commit = useCallback(
    (next: Descendant[]): void => {
      if (isControlled) {
        onChange?.(next);
      } else {
        setOwnValue(next);
      }
    },
    [isControlled, onChange],
  );

  const resolvedPlaceholder =
    placeholder ??
    defaultChatPlaceholder(
      composerMenu?.hasCommands ?? false,
      composerMenu?.hasFiles ?? false,
      isPhonePlaceholderWidth,
    );

  const publishSerialized = useCallback((): void => {
    const serialized = serializeEditorValue(editor.children);
    onTextChange?.(serialized.text);
    onFileReferencesChange?.(serialized.fileReferences);
  }, [editor, onFileReferencesChange, onTextChange]);

  const handleChange = useCallback(
    (next: Descendant[]): void => {
      commit([...next]);
      const serialized = serializeEditorValue(next);
      onTextChange?.(serialized.text);
      onFileReferencesChange?.(serialized.fileReferences);
    },
    [commit, onFileReferencesChange, onTextChange],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      onKeyDown?.(event);
      if (event.defaultPrevented) return;
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (composerMenu?.channel.getSnapshot()?.handleKeyDown(event)) return;
      if (
        onSubmit !== undefined &&
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.metaKey &&
        !isCoarsePointer
      ) {
        event.preventDefault();
        const payload = serializeEditorValue(editor.children);
        if (!(canSubmit?.(payload) ?? payload.text.trim().length > 0)) return;
        onSubmit(payload);
      }
    },
    [editor, composerMenu, onKeyDown, onSubmit, canSubmit, isCoarsePointer],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement>): void => {
      if (onPaste) {
        onPaste(event);
        return;
      }
      const files = Array.from(event.clipboardData.files);
      if (files.length === 0 || onPasteFiles === undefined) return;
      event.preventDefault();
      onPasteFiles(files);
    },
    [onPaste, onPasteFiles],
  );

  useImperativeHandle(
    ref,
    () => ({
      editor,
      insertText: (text: string): void => {
        editorRef.current?.focus();
        insertTextAtCursor(editor, text);
        commit([...editor.children]);
        publishSerialized();
      },
      appendText: (text: string): void => {
        editorRef.current?.focus();
        appendTextAtEnd(editor, text);
        commit([...editor.children]);
        publishSerialized();
      },
      insertFileReference: (reference: SerializedFileReference): void => {
        editorRef.current?.focus();
        appendFileReference(editor, reference);
        commit([...editor.children]);
        publishSerialized();
      },
      reset: (): void => {
        resetEditor(editor);
        commit([...editor.children]);
        onTextChange?.('');
        onFileReferencesChange?.([]);
      },
      replaceDraft: (
        text: string,
        fileReferences: SerializedFileReference[] = [],
      ): void => {
        const next = buildEditorValueFromMessage(text, fileReferences);
        restoreEditorContent(editor, next);
        commit([...editor.children]);
      },
      focus: (): void => {
        editorRef.current?.focus();
      },
      serialize: (): SerializedEditorValue =>
        serializeEditorValue(editor.children),
      insertSlashCommand: (insertText: string): void => {
        editorRef.current?.focus();
        insertTextAtCursor(editor, insertText);
        commit([...editor.children]);
        publishSerialized();
      },
      readDraft: (): { readonly text: string; readonly cursor: number } =>
        readEditorDraft(editor),
      fillDraft: (text, mode, cursor): (() => boolean) => {
        const revert = fillEditorDraft(editor, text, mode, cursor);
        commit([...editor.children]);
        publishSerialized();
        return (): boolean => {
          if (!revert()) return false;
          commit([...editor.children]);
          publishSerialized();
          return true;
        };
      },
    }),
    [commit, editor, onFileReferencesChange, onTextChange, publishSerialized],
  );

  const densityClasses = COMPOSER_DENSITY_CLASS_NAMES[density];

  return (
    <div
      className={className ? `relative ${className}` : 'relative'}
      aria-disabled={disabled || undefined}
    >
      <SlateEditor
        ref={editorRef}
        editor={editor}
        value={value}
        readOnly={disabled}
        placeholder={resolvedPlaceholder}
        label={label}
        placeholderSuffix={placeholderSuffix}
        onChange={handleChange}
        onSelectionChange={onSelectionChange}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        monospace={monospace}
        containerClassName={containerClassName ?? densityClasses.container}
        editableClassName={editableClassName ?? densityClasses.editable}
        dataTestId={dataTestId}
        typeToFocus={typeToFocus}
      />
      {composerMenu ? (
        <ComposerMenuSession
          editor={editor}
          session={composerMenu}
          onChange={(): void => {
            commit([...editor.children]);
            publishSerialized();
          }}
        />
      ) : null}
    </div>
  );
}

function ComposerMenuSession({
  editor,
  session,
  onChange,
}: {
  editor: ChatEditor;
  session: ComposerEditorMenuSession;
  onChange: () => void;
}): null {
  const controller = useComposerMenu(editor, {
    enabled: session.enabled,
    slash: session.hasCommands,
    at: session.hasFiles,
    dollar: session.dollar ?? false,
    scopeKey: session.scopeKey,
    onChange,
  });
  const { channel } = session;
  useLayoutEffect(() => {
    channel.publish(controller);
  }, [channel, controller]);
  useLayoutEffect(() => (): void => channel.publish(null), [channel]);
  return null;
}

export const ComposerEditor = forwardRef<
  ComposerEditorHandle,
  ComposerEditorProps
>(ComposerEditorInner);
ComposerEditor.displayName = 'ComposerEditor';
