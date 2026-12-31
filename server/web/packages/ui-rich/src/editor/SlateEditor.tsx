import {
  Editable,
  Slate,
  useComposing,
  useSlateSelection,
  type RenderElementProps,
  type RenderLeafProps,
  type RenderPlaceholderProps,
} from 'slate-react';
import {
  type ComponentPropsWithoutRef,
  createContext,
  type FocusEvent,
  forwardRef,
  memo,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  type ClipboardEvent,
  type ForwardedRef,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { FileReferencePillElement } from './FileReferencePill';
import {
  Path,
  Text,
  type DecoratedRange,
  type Descendant,
  type Editor,
  type NodeEntry,
} from 'slate';
import type {
  ChatEditor,
  SerializedEditorValue,
  SerializedFileReference,
} from '../types';
import {
  appendFileReference,
  focusEditor,
  insertTextAtCursor,
  isDetachedSlateDomError,
  serializeEditorValue,
} from './slate-utils';
import { COMPOSER_DENSITY_CLASS_NAMES } from './composer-density';
import { useTypeToComposer } from './type-to-composer';
import {
  pendingInsertionPoint,
  spacedForInsertion,
  usePendingInsertion,
} from './pending-insertion';

export interface SlateEditorHandle {
  insertText: (text: string) => void;
  insertFileReference: (reference: SerializedFileReference) => void;
  focus: () => void;
  serialize: () => SerializedEditorValue;
}

export interface SlateEditorProps {
  editor: ChatEditor;
  value: Descendant[];
  placeholder: string;
  label?: string;
  placeholderSuffix?: ReactNode;
  onChange: (value: Descendant[]) => void;
  onSelectionChange?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void;
  monospace?: boolean;
  readOnly?: boolean;
  containerClassName?: string;
  editableClassName?: string;
  dataTestId?: string;
  typeToFocus?: boolean;
}

export const DEFAULT_CONTAINER_CLASS_NAME =
  COMPOSER_DENSITY_CLASS_NAMES.comfortable.container;
const DEFAULT_EDITABLE_CLASS_NAME =
  COMPOSER_DENSITY_CLASS_NAMES.comfortable.editable;

function renderEditorElement(props: RenderElementProps): JSX.Element {
  if (props.element.type === 'file-reference') {
    return <FileReferencePillElement {...props} />;
  }
  return (
    <p {...props.attributes} className={`${REPLAY_BLOCK_CLASS} m-0`}>
      {props.children}
    </p>
  );
}

function renderEditorLeaf({
  attributes,
  children,
  leaf,
  text,
}: RenderLeafProps): JSX.Element {
  const pending =
    leaf.pendingInsertion === undefined ? null : (
      <span
        contentEditable={false}
        data-testid="composer-pending-insertion"
        className={`select-none italic fg-tertiary ${REPLAY_BLOCK_CLASS}`}
      >
        {leaf.pendingInsertion}
      </span>
    );
  const emptyLine = text.text === '';
  return (
    <span {...attributes}>
      {emptyLine ? pending : null}
      {children}
      {emptyLine ? null : pending}
    </span>
  );
}

const LifecycleSafeEditableElement = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<'div'>
>(function LifecycleSafeEditableElement(
  { onBlur, ...props },
  ref,
): JSX.Element {
  const handleBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>): void => {
      try {
        onBlur?.(event);
      } catch (error) {
        if (!isDetachedSlateDomError(error)) {
          throw error;
        }
      }
    },
    [onBlur],
  );

  return <div {...props} ref={ref} onBlur={handleBlur} />;
});

function useLatestHandler<Input>(
  handler: ((input: Input) => void) | undefined,
): (input: Input) => void {
  const latest = useRef(handler);
  useLayoutEffect(() => {
    latest.current = handler;
  });
  return useCallback((input: Input): void => latest.current?.(input), []);
}

const PlaceholderSuffixContext = createContext<ReactNode>(undefined);

function PlaceholderContent({
  children,
}: {
  children: ReactNode;
}): JSX.Element {
  const suffix = useContext(PlaceholderSuffixContext);
  return suffix ? (
    <span className="inline-flex max-w-full items-center gap-2">
      <span className="min-w-0">{children}</span>
      {suffix}
    </span>
  ) : (
    <>{children}</>
  );
}

function renderEditorPlaceholder({
  attributes,
  children,
}: RenderPlaceholderProps): JSX.Element {
  return (
    <span
      {...attributes}
      style={{ ...attributes.style, opacity: 1 }}
      className="fg-tertiary"
    >
      <PlaceholderContent>{children}</PlaceholderContent>
    </span>
  );
}

function readSelectionBeforeDelete(event: InputEvent): void {
  if (event.inputType.startsWith('delete'))
    document.dispatchEvent(new Event('selectionchange'));
}

interface EditableSurfaceProps {
  content: Descendant[];
  selection: Editor['selection'];
  placeholder: string;
  label: string;
  readOnly: boolean;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  className: string;
  dataTestId: string | undefined;
  decorate: ((entry: NodeEntry) => DecoratedRange[]) | undefined;
}

const EditableSurface = memo(function EditableSurface({
  placeholder,
  label,
  readOnly,
  onKeyDown,
  onPaste,
  className,
  dataTestId,
  decorate,
}: EditableSurfaceProps): JSX.Element {
  return (
    <Editable
      {...(decorate ? { decorate } : {})}
      renderLeaf={renderEditorLeaf}
      as={LifecycleSafeEditableElement}
      data-chat-textarea
      data-testid={dataTestId}
      aria-label={label}
      placeholder={placeholder}
      renderPlaceholder={renderEditorPlaceholder}
      readOnly={readOnly}
      onDOMBeforeInput={readSelectionBeforeDelete}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      renderElement={renderEditorElement}
      spellCheck={false}
      className={className}
    />
  );
});

function EditableWithPendingInsertion({
  editor,
  placeholder,
  label = placeholder,
  ...surface
}: Omit<EditableSurfaceProps, 'decorate' | 'selection' | 'label'> & {
  readonly label: string | undefined;
  readonly editor: ChatEditor;
}): JSX.Element {
  const pending = usePendingInsertion(editor);
  const selection = useSlateSelection();
  const composing = useComposing();
  const decorate = useMemo(() => {
    if (!pending || composing) return undefined;
    const point = pendingInsertionPoint(editor, selection);
    return ([node, path]: NodeEntry): DecoratedRange[] =>
      Text.isText(node) && Path.equals(path, point.path)
        ? [
            {
              anchor: point,
              focus: point,
              pendingInsertion: spacedForInsertion(editor, point, pending),
            },
          ]
        : [];
  }, [editor, pending, selection, composing]);
  return (
    <EditableSurface
      {...surface}
      selection={selection}
      label={label}
      placeholder={pending ? '' : placeholder}
      decorate={decorate}
    />
  );
}

function SlateEditorInner(
  {
    editor,
    value,
    placeholder,
    label,
    placeholderSuffix,
    onChange,
    onSelectionChange,
    onKeyDown,
    onPaste,
    monospace = false,
    readOnly = false,
    containerClassName,
    editableClassName,
    dataTestId,
    typeToFocus = false,
  }: SlateEditorProps,
  ref: ForwardedRef<SlateEditorHandle>,
): JSX.Element {
  useImperativeHandle(
    ref,
    () => ({
      insertText: (text: string): void => {
        insertTextAtCursor(editor, text);
      },
      insertFileReference: (reference): void => {
        appendFileReference(editor, reference);
      },
      focus: (): void => {
        focusEditor(editor);
      },
      serialize: (): SerializedEditorValue =>
        serializeEditorValue(editor.children),
    }),
    [editor],
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const focusThisEditor = useCallback((): void => {
    focusEditor(editor);
  }, [editor]);
  useTypeToComposer(containerRef, focusThisEditor, typeToFocus);

  const handleKeyDown = useLatestHandler(onKeyDown);
  const handlePaste = useLatestHandler(onPaste);

  const handleSelectionChange = useCallback((): void => {
    onSelectionChange?.();
  }, [onSelectionChange]);

  const handleMouseDown = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest('[contenteditable="true"]')) return;
      event.preventDefault();
      focusEditor(editor);
    },
    [editor],
  );

  const mergedEditableClassName = useMemo(
    () =>
      `${editableClassName ?? DEFAULT_EDITABLE_CLASS_NAME}${
        monospace ? ' font-mono' : ''
      } selection:bg-muted`,
    [editableClassName, monospace],
  );

  return (
    <div
      ref={containerRef}
      className={containerClassName ?? DEFAULT_CONTAINER_CLASS_NAME}
      onMouseDown={handleMouseDown}
    >
      <Slate
        editor={editor}
        initialValue={value}
        onChange={onChange}
        onSelectionChange={
          onSelectionChange ? handleSelectionChange : undefined
        }
      >
        <PlaceholderSuffixContext.Provider value={placeholderSuffix}>
          <EditableWithPendingInsertion
            editor={editor}
            content={editor.children}
            placeholder={placeholder}
            label={label}
            readOnly={readOnly}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            className={mergedEditableClassName}
            dataTestId={dataTestId}
          />
        </PlaceholderSuffixContext.Provider>
      </Slate>
    </div>
  );
}

export const SlateEditor = forwardRef<SlateEditorHandle, SlateEditorProps>(
  SlateEditorInner,
);
SlateEditor.displayName = 'SlateEditor';
