'use client';

import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ForwardedRef,
  type JSX,
  type KeyboardEvent,
} from 'react';
import dynamic from 'next/dynamic';
import {
  releaseComposerIslandHandoff,
  takeComposerIslandCapture,
  type ComposerIslandCapture,
} from './composer-island-capture';
import type {
  RemoteControlSlateEditorHandle,
  RemoteControlSlateEditorProps,
} from './remote-control-slate-editor';
import {
  COMPOSER_DENSITY_CLASS_NAMES,
  type ComposerDensity,
} from '@canopy/ui-rich/editor';

const ISLAND_TEXTAREA_CLASS_NAME =
  'block w-full resize-none border-0 p-0 placeholder:fg-tertiary';

interface ComposerIsland {
  readonly density: ComposerDensity;
  readonly containerClassName?: string;
  readonly editableClassName?: string;
  readonly draftRevision: string | undefined;

  readonly placeholder: string | undefined;
  readonly initialText: string | undefined;
  readonly disabled: boolean;
  readonly onTextChange: (text: string) => void;
  readonly reportFocusAtHandoff: (focused: boolean) => void;
  readonly requestSubmit: () => void;
  readonly hostSync: { readonly revision: number; readonly text: string };
}

const ComposerIslandContext = createContext<ComposerIsland | null>(null);

function shouldTakeFocusAtHandoff(
  captured: ComposerIslandCapture,
  doc: Document,
): boolean {
  if (captured.focused) return true;
  const active = doc.activeElement;
  return active === null || active === doc.body;
}

function ComposerEditorIsland(): JSX.Element {
  const island = useContext(ComposerIslandContext);
  const densityClasses =
    COMPOSER_DENSITY_CLASS_NAMES[island?.density ?? 'comfortable'];
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const onTextChange = island?.onTextChange;
  const reportFocusAtHandoff = island?.reportFocusAtHandoff;
  const initialText = island?.initialText ?? '';
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [island?.draftRevision, island?.hostSync, island?.containerClassName]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const handoffField = releaseComposerIslandHandoff();
    if (textarea && handoffField === textarea) {
      textarea.defaultValue = initialText;
      textarea.value = initialText;
    }
    const captured = takeComposerIslandCapture();
    if (textarea && captured !== null) {
      if (captured.text !== '' && textarea.value !== captured.text) {
        textarea.value = captured.text;
      }
      if (
        shouldTakeFocusAtHandoff(captured, textarea.ownerDocument) &&
        textarea.ownerDocument.activeElement !== textarea
      ) {
        textarea.focus();
        textarea.setSelectionRange(
          textarea.value.length,
          textarea.value.length,
        );
      }
    }
    if (textarea && textarea.value !== initialText) {
      onTextChange?.(textarea.value);
    }
    return (): void => {
      reportFocusAtHandoff?.(
        textarea !== null && textarea.ownerDocument.activeElement === textarea,
      );
      takeComposerIslandCapture();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hostSync = island?.hostSync;
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (hostSync && hostSync.revision > 0 && textarea) {
      textarea.value = hostSync.text;
    }
  }, [hostSync]);

  const handleChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>): void => {
      onTextChange?.(event.currentTarget.value);
    },
    [onTextChange],
  );
  const requestSubmit = island?.requestSubmit;
  const islandDisabled = island?.disabled ?? false;
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): void => {
      if (event.key !== 'Enter' || event.shiftKey || event.metaKey) return;
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (window.matchMedia?.('(pointer: coarse)').matches) return;
      event.preventDefault();
      if (islandDisabled) return;
      if (event.currentTarget.value.trim().length > 0) requestSubmit?.();
    },
    [islandDisabled, requestSubmit],
  );

  return (
    <div className="relative">
      <div className={island?.containerClassName ?? densityClasses.container}>
        <textarea
          ref={textareaRef}
          data-testid="remote-control-chat-composer"
          data-composer-island=""
          defaultValue={initialText}
          placeholder={island?.placeholder}
          readOnly={island?.disabled}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          rows={1}
          className={`${island?.editableClassName ?? densityClasses.editable} ${ISLAND_TEXTAREA_CLASS_NAME}`}
        />
      </div>
    </div>
  );
}

const RemoteControlSlateEditor = dynamic(
  () =>
    import('./remote-control-slate-editor').then((mod) => ({
      default: mod.RemoteControlSlateEditor,
    })),
  { ssr: false, loading: ComposerEditorIsland },
);

let unclaimedSubmit: {
  readonly text: string;
  readonly workspaceLocalId: string | undefined;
  readonly computer: string | null;
} | null = null;

function assignRef<T>(ref: ForwardedRef<T>, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}

interface RemoteControlComposerEditorProps extends RemoteControlSlateEditorProps {
  readonly draftText?: string;
  readonly workspaceLocalId?: string;
  readonly computer?: string | null;
}

function RemoteControlComposerEditorInner(
  {
    draftText,
    workspaceLocalId,
    computer = null,
    ...props
  }: RemoteControlComposerEditorProps,
  ref: ForwardedRef<RemoteControlSlateEditorHandle>,
): JSX.Element {
  const {
    placeholder,
    initialText,
    disabled = false,
    onTextChange,
    onDraftChange,
    initialFileReferences,
    onSubmit,
  } = props;
  const [islandText, setIslandText] = useState<string | null>(null);
  const focusedAtHandoff = useRef(false);
  const submitRequestedAt = useRef<number | null>(null);
  const submitRequestedText = useRef('');
  const editorHandle = useRef<RemoteControlSlateEditorHandle | null>(null);
  const currentText = useRef(initialText ?? '');
  const latestOnSubmit = useRef(onSubmit);
  useLayoutEffect(() => {
    latestOnSubmit.current = onSubmit;
  }, [onSubmit]);
  const handleIslandText = useCallback(
    (text: string): void => {
      setIslandText(text);
      if (onDraftChange) {
        onDraftChange({ text, fileReferences: initialFileReferences ?? [] });
      } else {
        onTextChange?.(text);
      }
    },
    [initialFileReferences, onDraftChange, onTextChange],
  );
  const latestIslandSeed = useRef({
    refs: initialFileReferences ?? [],
    report: handleIslandText,
  });
  useLayoutEffect(() => {
    latestIslandSeed.current = {
      refs: initialFileReferences ?? [],
      report: handleIslandText,
    };
  }, [initialFileReferences, handleIslandText]);
  const reportFocusAtHandoff = useCallback((focused: boolean): void => {
    focusedAtHandoff.current = focused;
  }, []);
  const [hostSync, setHostSync] = useState({ revision: 0, text: '' });
  const [seededText, setSeededText] = useState(initialText ?? '');
  if (islandText === null && (initialText ?? '') !== seededText) {
    setSeededText(initialText ?? '');
    setHostSync({ revision: hostSync.revision + 1, text: initialText ?? '' });
  }
  if (
    draftText !== undefined &&
    islandText !== null &&
    draftText !== islandText &&
    (draftText === '' || islandText === '')
  ) {
    setIslandText(draftText);
    setHostSync({ revision: hostSync.revision + 1, text: draftText });
  }
  const hostSyncRevision = useRef(0);
  useLayoutEffect(() => {
    hostSyncRevision.current = hostSync.revision;
  }, [hostSync.revision]);
  const requestSubmit = useCallback((): void => {
    submitRequestedAt.current = hostSyncRevision.current;
    submitRequestedText.current = currentText.current;
  }, []);
  useLayoutEffect(() => {
    currentText.current = islandText ?? initialText ?? '';
  }, [islandText, initialText]);
  const sendWaitingSubmit = useCallback((): void => {
    const handle = editorHandle.current;
    const requestedAt = submitRequestedAt.current;
    if (handle === null || requestedAt === null) return;
    submitRequestedAt.current = null;
    if (requestedAt !== hostSyncRevision.current) return;
    queueMicrotask((): void => {
      const payload = handle.serialize();
      if (payload.text.trim().length > 0) {
        latestOnSubmit.current?.(payload);
      }
    });
  }, []);
  useLayoutEffect(() => {
    const handed = unclaimedSubmit;
    unclaimedSubmit = null;
    const sameProject =
      handed?.workspaceLocalId === undefined ||
      handed.workspaceLocalId === workspaceLocalId;
    const otherComputer =
      computer !== null &&
      handed !== null &&
      handed.computer !== null &&
      handed.computer !== computer;
    if (
      handed !== null &&
      sameProject &&
      !otherComputer &&
      handed.text === currentText.current
    ) {
      submitRequestedAt.current = hostSyncRevision.current;
      submitRequestedText.current = handed.text;
      sendWaitingSubmit();
    }
    return (): void => {
      if (submitRequestedAt.current === null || editorHandle.current !== null)
        return;
      const handoff = {
        text: submitRequestedText.current,
        workspaceLocalId,
        computer,
      };
      unclaimedSubmit = handoff;
      queueMicrotask((): void => {
        if (unclaimedSubmit === handoff) unclaimedSubmit = null;
      });
    };
  }, [sendWaitingSubmit, workspaceLocalId, computer]);
  useLayoutEffect(() => {
    if (disabled) submitRequestedAt.current = null;
  }, [disabled]);
  const island = useMemo(
    (): ComposerIsland => ({
      density: props.density ?? 'comfortable',
      containerClassName: props.containerClassName,
      editableClassName: props.editableClassName,
      placeholder,
      initialText,
      disabled,
      onTextChange: handleIslandText,
      reportFocusAtHandoff,
      requestSubmit,
      hostSync,
      draftRevision: islandText ?? initialText,
    }),
    [
      props.density,
      props.containerClassName,
      props.editableClassName,
      placeholder,
      initialText,
      disabled,
      handleIslandText,
      reportFocusAtHandoff,
      requestSubmit,
      hostSync,
      islandText,
    ],
  );
  const attach = useCallback(
    (handle: RemoteControlSlateEditorHandle | null): void => {
      assignRef(ref, handle);
      editorHandle.current = handle;
      const captured = handle ? takeComposerIslandCapture() : null;
      if (handle && captured !== null) {
        if (captured.text !== '' && captured.text !== currentText.current) {
          handle.replaceDraft(captured.text, latestIslandSeed.current.refs);
          latestIslandSeed.current.report(captured.text);
        }
        if (shouldTakeFocusAtHandoff(captured, document))
          focusedAtHandoff.current = true;
      }
      if (handle && focusedAtHandoff.current) {
        focusedAtHandoff.current = false;
        handle.focus();
      }
      sendWaitingSubmit();
    },
    [ref, sendWaitingSubmit],
  );

  return (
    <ComposerIslandContext.Provider value={island}>
      <RemoteControlSlateEditor
        {...props}
        ref={attach}
        initialText={islandText ?? initialText}
      />
    </ComposerIslandContext.Provider>
  );
}

export const RemoteControlComposerEditor = forwardRef<
  RemoteControlSlateEditorHandle,
  RemoteControlComposerEditorProps
>(RemoteControlComposerEditorInner);
RemoteControlComposerEditor.displayName = 'RemoteControlComposerEditor';
