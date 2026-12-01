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
// The shared editor's own classes, so the island has the editor's geometry.
// The editor barrel is already in this bundle (`usePendingSlashCommand`).
import {
  COMPOSER_DENSITY_CLASS_NAMES,
  type ComposerDensity,
} from '@canopy/ui-rich/editor';

// DESIGN.md exception to "Text fields use the shared TextInput, TextArea, and
// Select": the composer stand-in is a raw textarea. It is not a field; it
// stands in for the composer editor until the editor chunk loads, inside the
// composer box that already draws the edge and focus. The shared TextArea's
// own `shadow-field` edge and focus halo would draw a second field inside it,
// and its padding would shift the text when the editor replaces it.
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
  /** Records whether the island owned focus when the editor replaced it. */
  readonly reportFocusAtHandoff: (focused: boolean) => void;
  /** Enter was pressed in the island; the editor sends once it attaches. */
  readonly requestSubmit: () => void;
  /**
   * Text the host put into the draft itself (cleared it on send, or restored
   * it after a failed send). The field takes it on each new revision.
   */
  readonly hostSync: { readonly revision: number; readonly text: string };
}

const ComposerIslandContext = createContext<ComposerIsland | null>(null);

/**
 * Whether the composer should hold focus after replacing the server field.
 * Hydration can client-render the boundary around the composer, deleting the
 * field while it has focus; the capture then records a blur and focus falls to
 * the body, so later keys go nowhere. Nothing focused after an interaction
 * means that, not a user who moved on.
 */
function shouldTakeFocusAtHandoff(
  captured: ComposerIslandCapture,
  doc: Document,
): boolean {
  if (captured.focused) return true;
  const active = doc.activeElement;
  return active === null || active === doc.body;
}

/**
 * What the composer shows until the Slate editor's chunk has arrived: a plain
 * textarea with the editor's own geometry and placeholder, so nothing on
 * screen changes when the editor replaces it. It is a real input, so anything
 * typed (including before hydration, from the server-rendered HTML) is handed
 * to the editor as its initial text, and focus moves with it.
 */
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
    // On a send handoff the capture script showed the sent message in the
    // server-rendered field and held typing there. That hold ends here, always.
    // Should this be that very field, its text goes back to the host's seed:
    // the host restores the message itself, and must be what the field shows.
    const handoffField = releaseComposerIslandHandoff();
    if (textarea && handoffField === textarea) {
      textarea.defaultValue = initialText;
      textarea.value = initialText;
    }
    // Hydration resets the server-rendered field to the value it was rendered
    // with, wiping anything typed before the page hydrated. The root layout's
    // capture script recorded it; put it back (with focus) before the first
    // paint, then hand it to the composer.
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
      // Runs before React removes the textarea, while focus is still on it.
      reportFocusAtHandoff?.(
        textarea !== null && textarea.ownerDocument.activeElement === textarea,
      );
      // What this field recorded is handed off with it; a later stand-in
      // must not restore it.
      takeComposerIslandCapture();
    };
    // Mount-time only: `initialText` is a seed, like the editor's.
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
  // The editor sends on Enter (fine pointers only, like the editor). The
  // island cannot send, so it records the request and the editor sends what
  // was typed once it attaches; a plain Enter never becomes a newline the user
  // did not mean to type. Shift+Enter still inserts one.
  const requestSubmit = island?.requestSubmit;
  const islandDisabled = island?.disabled ?? false;
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): void => {
      if (event.key !== 'Enter' || event.shiftKey || event.metaKey) return;
      // An input method confirms its candidate with Enter; that Enter is
      // the input method's, not a send. Safari reports it as keyCode 229.
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (window.matchMedia?.('(pointer: coarse)').matches) return;
      event.preventDefault();
      // A disabled composer cannot send, so it records nothing either.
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

// Slate has no SSR support, so the editor is code-split and client-only; the
// island above stands in for it (also in the server HTML) until it arrives.
// `preloadRemoteControlSlateEditor` fetches the same chunk ahead of the composer.
const RemoteControlSlateEditor = dynamic(
  () =>
    import('./remote-control-slate-editor').then((mod) => ({
      default: mod.RemoteControlSlateEditor,
    })),
  { ssr: false, loading: ComposerEditorIsland },
);

/**
 * An Enter still waiting for the editor when its composer unmounted. A host
 * that remounts the composer in place (New Task re-keys it when the provisioned
 * workspace arrives) mounts the replacement in the same commit, which claims
 * it; anything unclaimed by the end of that task is dropped, so a composer
 * mounted later never inherits a stale send.
 */
let unclaimedSubmit: { readonly text: string } | null = null;

function assignRef<T>(ref: ForwardedRef<T>, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref) ref.current = value;
}

interface RemoteControlComposerEditorProps extends RemoteControlSlateEditorProps {
  /**
   * The host's live draft. The island cannot be reset through the editor
   * handle (there is none yet), so a host that sends from its own state and
   * clears the draft must say so here, or the sent text would seed the editor.
   */
  readonly draftText?: string;
}

function RemoteControlComposerEditorInner(
  { draftText, ...props }: RemoteControlComposerEditorProps,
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
  // `null` until something is typed into the island; then that text seeds the
  // editor instead of the host's (which the island itself started from).
  const [islandText, setIslandText] = useState<string | null>(null);
  const focusedAtHandoff = useRef(false);
  // The host-sync revision an Enter in the island was pressed at; any host
  // change to the draft since (a send, a restore) makes it stale.
  const submitRequestedAt = useRef<number | null>(null);
  const submitRequestedText = useRef('');
  const editorHandle = useRef<RemoteControlSlateEditorHandle | null>(null);
  const currentText = useRef(initialText ?? '');
  const latestOnSubmit = useRef(onSubmit);
  useLayoutEffect(() => {
    latestOnSubmit.current = onSubmit;
  }, [onSubmit]);
  // A draft owner (New Task) takes text and references together and passes
  // no text setter. The island holds no pills, so the references are the ones
  // the editor will start from.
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
  // Read by `attach`, which stays stable so the editor ref is not re-attached.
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
  // The island only reports what is typed into it; drafts the host changes
  // itself flow back here, adjusted during render. A clear means the host sent
  // the draft. A restore after that clear means the send failed; it only fills
  // an island the user has not typed into since.
  const [hostSync, setHostSync] = useState({ revision: 0, text: '' });
  // Until something is typed into it, the island shows the host's seed: the
  // text the editor will start from. A seed set after the island mounted (New
  // Task restores a guest's sent message from storage on the client) is put
  // in here too, because a field whose value has been written, as the server
  // stand-in's has, no longer follows `defaultValue`.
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
  // Sends an Enter waiting for the editor once both exist: the editor attaches
  // either before or after a handed-over Enter is taken, so both call this.
  const sendWaitingSubmit = useCallback((): void => {
    const handle = editorHandle.current;
    const requestedAt = submitRequestedAt.current;
    if (handle === null || requestedAt === null) return;
    submitRequestedAt.current = null;
    if (requestedAt !== hostSyncRevision.current) return;
    // After the commit that mounted the editor, as its own Enter would.
    queueMicrotask((): void => {
      const payload = handle.serialize();
      if (payload.text.trim().length > 0) {
        latestOnSubmit.current?.(payload);
      }
    });
  }, []);
  // Hand an Enter waiting for the editor to an in-place replacement, and take
  // one handed over by the composer this one replaces, if the draft is the
  // one it was pressed on.
  useLayoutEffect(() => {
    const handed = unclaimedSubmit;
    unclaimedSubmit = null;
    if (handed !== null && handed.text === currentText.current) {
      submitRequestedAt.current = hostSyncRevision.current;
      submitRequestedText.current = handed.text;
      sendWaitingSubmit();
    }
    return (): void => {
      if (submitRequestedAt.current === null || editorHandle.current !== null)
        return;
      const handoff = { text: submitRequestedText.current };
      unclaimedSubmit = handoff;
      queueMicrotask((): void => {
        if (unclaimedSubmit === handoff) unclaimedSubmit = null;
      });
    };
  }, [sendWaitingSubmit]);
  // Disabling the composer withdraws an Enter still waiting for the editor.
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
      // An editor whose chunk was already loaded replaces the server-rendered
      // stand-in directly, so no stand-in mounted to restore what was typed
      // into it before hydration (the stand-in's removal takes the capture,
      // so this only finds one when it never mounted).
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

/**
 * The web composer's editor with its island fallback (see
 * `ComposerEditorIsland`). Same props and handle as `RemoteControlSlateEditor`.
 */
export const RemoteControlComposerEditor = forwardRef<
  RemoteControlSlateEditorHandle,
  RemoteControlComposerEditorProps
>(RemoteControlComposerEditorInner);
RemoteControlComposerEditor.displayName = 'RemoteControlComposerEditor';
