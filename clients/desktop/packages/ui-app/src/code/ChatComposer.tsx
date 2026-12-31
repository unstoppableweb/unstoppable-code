'use client';

import { ComposerPanel, useMediaQuery } from '@canopy/ui-shared/components';
import { useSuggestionsClaimApi } from '../suggestions/SuggestionsProvider';
import { liveShareMentionQuery } from '../sharing/live-share-room';

import {
  Button,
  ComposerSendButton,
  ComposerSuggestionMenu,
  ComposerTipArbiterProvider,
} from '@canopy/ui-shared/components';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { usePlanModeSuggestion } from './composer/usePlanModeSuggestion';
import { usePlanModeHintStore } from './composer/PlanModeHintContext';
import { PlanModeHint } from './composer/PlanModeHint';
import { useComposerHintActivity } from './composer/useComposerHintActivity';
import type { RemoteControlChatThinkingLevel } from '@canopy/protocol/remote-control/shell';
import {
  normalizeThinkingForUi,
  THINKING_LEVEL_LABELS,
} from '@canopy/protocol/thinking';
import { defaultChatPlaceholder } from '@canopy/ui-shared/lib';
import { resolveComposerThinking } from './composer/composer-helpers';
import {
  ChatComposerToolbar,
  PlanModeIcon,
  type ChatComposerToolbarChipConfig,
  type ChatThinkingProviderHint,
} from '@canopy/ui-shared';
// The `AppIcons` binding: the package barrel's `ThinkingIcon` is the
// legacy two-lobe glyph that transcript thinking blocks still use.
import { ThinkingIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  SlateEditor,
  appendDraftText,
  createChatEditor,
  createEmptyValue,
  focusEditor,
  replaceTextBeforeCursor,
  serializeEditorValue,
  textBeforeCursor,
} from '@canopy/ui-rich';
import {
  INSERT_CHAT_TEXT_EVENT,
  isInsertChatTextDetail,
} from '@canopy/app-core';

/** The Slate editor value shape (avoids a direct `slate` import). */
type EditorValue = ReturnType<typeof createEmptyValue>;

/**
 * The chat composer: the shared `@canopy/ui-rich` Slate editor plus the
 * send/stop control and the plan-mode / thinking-level chips. Using the shared
 * rich editor (instead of a plain textarea) closes the biggest desktop/web
 * parity gap for the shared ChatPanel: multiline rich input.
 *
 * It owns only its draft value; every action is an injected callback and every
 * setting is a prop, so it is host-agnostic. Send affordances are gated by
 * omission: a read-only host passes no `onSend`, disabling the control. Its
 * hosts supply no command catalog or file search, so it has no `/` or `@`
 * menu; the composers that do (desktop `ChatInput`, the web Portal) open the
 * shared `ComposerMenu`.
 */
export interface ChatComposerProps {
  /** Send the drafted text. Omit to disable sending (read-only host). */
  readonly onSend?: (text: string) => void | Promise<void>;
  /** Stop the in-flight turn. Shown in place of Send while `isStreaming`. */
  readonly onStop?: () => void;
  readonly isStreaming?: boolean;
  readonly planMode?: boolean;
  readonly onTogglePlanMode?: () => void;
  readonly onEnablePlanMode?: () => boolean | Promise<boolean>;
  readonly draftKey?: string;
  readonly planAvailable?: boolean;
  readonly thinkingLevel?: RemoteControlChatThinkingLevel;
  readonly onCycleThinking?: () => void;
  /**
   * Provider type for the thinking-level display clamp: Codex has no `max`
   * level, so a persisted `max` (e.g. after a provider switch) displays as
   * `xhigh` — mirrors the portal composer and the desktop cycler.
   */
  readonly providerType?: ChatThinkingProviderHint;
  readonly placeholder?: string;
  /** Fully disable the composer (e.g. while the thread is loading). */
  readonly disabled?: boolean;
  /** Take typing that starts outside the composer; for a page's main chat. */
  readonly typeToFocus?: boolean;
  /** Host content above the editor (pending attachments). */
  readonly aboveEditor?: ReactNode;
  /** Toolbar controls a host composer adds; see `ChatComposerToolbar`. */
  readonly leadingSlot?: ReactNode;
  readonly modelSlot?: ReactNode;
  readonly pluginsSlot?: ReactNode;
  /** Keeps Send off while the editor stays usable (an upload in flight). */
  readonly sendBlocked?: boolean;
  /**
   * `shell`: a host draws the box (`ChatComposerShell`), so the composer
   * drops its own divider. Defaults to `divider`.
   */
  readonly chrome?: 'divider' | 'shell';
  /**
   * Puts the sent draft back when `onSend` rejects, ahead of anything typed
   * since, so a refused send never loses the person's text.
   */
  readonly restoreDraftOnReject?: boolean;
  /**
   * The chat whose insert requests this composer takes (CAN-6801): text
   * another part of the chat hands it, such as an unsaved queued edit's
   * Restore, is appended to the draft. Omit to take none.
   */
  readonly insertChatId?: string;
  /**
   * `arrow`: the standard composer's circular send (`ComposerSendButton`),
   * as desktop's own composer draws it. Defaults to the labelled button.
   */
  readonly sendButton?: 'label' | 'arrow';
  /**
   * The arrow send's tone: `neutral` (the inverse fill, never the accent)
   * when the message starts no turn, such as a live share viewer's room
   * message, which everyone in the chat sees and the agent never receives
   * (CAN-10560). Defaults to the accent. `neutral` also names the send
   * "Send to everyone": the one composer that takes it posts to a room.
   */
  readonly sendTone?: 'accent' | 'neutral';
  /**
   * A host's `@` list (live share room mode, CAN-10563), shown above the
   * composer while the caret is in an `@` word. `tokens` are the rows that
   * can be picked for the word typed so far, in order: arrows move the
   * highlight, Enter or Tab picks it, Escape closes the list. `render` draws
   * the list; `pick` replaces the word with the chosen token.
   */
  readonly mentions?: {
    readonly tokens: (query: string) => readonly string[];
    readonly render: (params: {
      readonly query: string;
      readonly activeIndex: number;
      readonly pick: (token: string) => void;
    }) => ReactNode;
  };
}

/** The `@` word the caret is in: after an `@` at the start or a space. */
function mentionQuery(textBeforeCaret: string | null): string | null {
  return textBeforeCaret === null
    ? null
    : liveShareMentionQuery(textBeforeCaret);
}

// The editable owns the composer's min/max height, overflow, and padding, so
// the SlateEditor container is kept to click-to-focus only — passing an
// explicit containerClassName suppresses DEFAULT_CONTAINER_CLASS_NAME, whose
// min-h-26 + px-4 would otherwise dominate the height and double the pad.
const CONTAINER_CLASS = 'cursor-text';
const EDITABLE_CLASS =
  'min-h-11 max-h-64 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words bg-transparent px-1 py-1 text-s pointer-coarse:text-m leading-5 fg-primary outline-none placeholder:fg-secondary';

// Active chip treatments mirror the semantic warning tokens used by the
// portal composer, with the rainbow gradient reserved for `max`. The portal's
// `BrainIcon active` glyph and trailing `ThinkingDots` remain local to
// chat-input.tsx; promote them into ui-shared if this composer gains a host.
// The rainbow runs through the theme's own hue ramps at 35%, so it follows
// the theme and colour mode like every other surface.
const MAX_THINKING_RAINBOW_HUES = [
  'red',
  'orange',
  'green',
  'cyan',
  'blue',
  'purple',
] as const;
const MAX_THINKING_ACTIVE_STYLE: CSSProperties = {
  backgroundImage: `linear-gradient(90deg, ${MAX_THINKING_RAINBOW_HUES.map(
    (hue) =>
      `color-mix(in oklab, var(--primitive-${hue}-500) 35%, transparent)`,
  ).join(', ')})`,
  color: 'var(--fg-warning)',
};

export function ChatComposer(props: ChatComposerProps): JSX.Element {
  return (
    <ComposerTipArbiterProvider>
      <ChatComposerContent {...props} />
    </ComposerTipArbiterProvider>
  );
}

function ChatComposerContent({
  onSend,
  onStop,
  isStreaming = false,
  planMode = false,
  onTogglePlanMode,
  onEnablePlanMode,
  draftKey = 'chat',
  planAvailable = false,
  thinkingLevel,
  onCycleThinking,
  providerType,
  placeholder,
  disabled = false,
  typeToFocus = false,
  aboveEditor,
  leadingSlot,
  modelSlot,
  pluginsSlot,
  sendBlocked = false,
  chrome = 'divider',
  restoreDraftOnReject = false,
  insertChatId,
  sendButton = 'label',
  sendTone = 'accent',
  mentions,
}: ChatComposerProps): JSX.Element {
  // Remounting the editor (bumping the key + recreating the instance) is the
  // reliable way to clear an uncontrolled Slate editor after a send.
  const [editorKey, setEditorKey] = useState(0);
  // `editorKey` is an intentional dep: bumping it on send is what recreates the
  // editor instance so the remounted SlateEditor starts from an empty draft.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const editor = useMemo(() => createChatEditor(), [editorKey]);
  const [value, setValue] = useState<EditorValue>(() => createEmptyValue());
  // A ref mirrors the value so `send` reads the freshest draft without taking
  // `value` as a dependency (which would recreate the send/keydown callbacks
  // on every keystroke).
  const valueRef = useRef<EditorValue>(value);

  // One placeholder table for every composer: this used to keep its own copy
  // whose bare fallback read `Send a message…` while both hosts said
  // `Send a message` (web chat parity, slice 3). The table's phone forms stay
  // unreached here on purpose — this composer has no width awareness, and a
  // host that needs them passes `placeholder` itself.
  const resolvedPlaceholder =
    placeholder ?? defaultChatPlaceholder(false, false);

  const handleChange = useCallback((next: EditorValue): void => {
    valueRef.current = next;
    setValue(next);
  }, []);

  // The host's `@` list: open while the caret is in an `@` word the person
  // hasn't dismissed. Read again on each edit.
  const mentionAnchorRef = useRef<HTMLSpanElement>(null);
  const editorBoxRef = useRef<HTMLDivElement>(null);
  const before = mentions === undefined ? null : textBeforeCursor(editor);
  const query = mentionQuery(before);
  const [dismissedMention, setDismissedMention] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionTokens = useMemo(
    () =>
      mentions !== undefined && query !== null ? mentions.tokens(query) : [],
    [mentions, query],
  );
  const mentionOpen =
    mentions !== undefined && query !== null && before !== dismissedMention;
  const pickMention = useCallback(
    (token: string): void => {
      if (query === null) return;
      replaceTextBeforeCursor(editor, query.length + 1, `${token} `);
      setMentionIndex(0);
      const next = structuredClone(editor.children);
      valueRef.current = next;
      setValue(next);
    },
    [editor, query],
  );

  // Text handed to this chat's composer joins the draft after a blank line,
  // as on every other composer, and the composer takes focus to show it.
  const focusAfterInsert = useRef(false);
  useEffect(() => {
    if (insertChatId === undefined || disabled) return;
    const handler = (event: Event): void => {
      if (
        !(event instanceof CustomEvent) ||
        !isInsertChatTextDetail(event.detail)
      )
        return;
      const detail = event.detail;
      if (detail.targetChatId !== insertChatId || detail.text.length === 0)
        return;
      const next = appendDraftText(valueRef.current, detail.text);
      valueRef.current = next;
      setValue(next);
      focusAfterInsert.current = true;
      setEditorKey((key) => key + 1);
      detail.markHandled?.();
    };
    document.addEventListener(INSERT_CHAT_TEXT_EVENT, handler);
    return (): void => {
      document.removeEventListener(INSERT_CHAT_TEXT_EVENT, handler);
    };
  }, [insertChatId, disabled]);
  useEffect(() => {
    if (!focusAfterInsert.current) return;
    focusAfterInsert.current = false;
    focusEditor(editor);
  }, [editor]);

  const send = useCallback((): void => {
    const trimmed = serializeEditorValue(valueRef.current).text.trim();
    if (
      trimmed.length === 0 ||
      onSend === undefined ||
      disabled ||
      sendBlocked
    ) {
      return;
    }
    const draft = valueRef.current;
    const sent = onSend(trimmed);
    if (sent !== undefined)
      void sent.catch(() => {
        if (!restoreDraftOnReject) return;
        const typed = valueRef.current;
        const restored =
          serializeEditorValue(typed).text.trim().length === 0
            ? draft
            : [...draft, ...typed];
        valueRef.current = restored;
        setValue(restored);
        setEditorKey((key) => key + 1);
      });
    const empty = createEmptyValue();
    valueRef.current = empty;
    setValue(empty);
    setEditorKey((key) => key + 1);
  }, [onSend, disabled, sendBlocked, restoreDraftOnReject]);

  const isCoarsePointer = useMediaQuery('(pointer: coarse)');
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      // A disabled composer accepts no input at all — the editor is also
      // rendered read-only below, this guards the send/typeahead key paths.
      if (disabled) {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
        }
        return;
      }
      // Enter that confirms an IME candidate belongs to the composition, and
      // a phone keyboard has no Shift+Enter, so Enter adds a line on touch.
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      // The `@` list takes its keys first while open.
      if (mentionOpen) {
        const rows = mentionTokens.length;
        if (event.key === 'Escape') {
          event.preventDefault();
          setDismissedMention(before);
          return;
        }
        if (
          rows > 0 &&
          (event.key === 'ArrowDown' || event.key === 'ArrowUp')
        ) {
          event.preventDefault();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          setMentionIndex((index) => (index + step + rows) % rows);
          return;
        }
        const token = mentionTokens[Math.min(mentionIndex, rows - 1)];
        if (
          token !== undefined &&
          (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))
        ) {
          event.preventDefault();
          pickMention(token);
          return;
        }
      }
      if (event.key === 'Enter' && !event.shiftKey && !isCoarsePointer) {
        event.preventDefault();
        send();
      }
    },
    [
      disabled,
      send,
      isCoarsePointer,
      mentionOpen,
      mentionTokens,
      mentionIndex,
      before,
      pickMention,
    ],
  );

  const draftText = useMemo(
    () => serializeEditorValue(value).text.trim(),
    [value],
  );
  const hintRootRef = useRef<HTMLDivElement>(null);
  const hintActivity = useComposerHintActivity(
    hintRootRef,
    !disabled && onSend !== undefined,
  );
  const hint = usePlanModeSuggestion({
    suggestionsClaimApi: useSuggestionsClaimApi(),
    text: draftText,
    draftKey: `${draftKey}:${editorKey}`,
    activationKey: providerType,
    planMode,
    planAvailable: planAvailable && onEnablePlanMode !== undefined,
    planReadOnly: false,
    pipelineMode: false,
    ...hintActivity,
    store: usePlanModeHintStore(),
    onEnablePlanMode: onEnablePlanMode ?? ((): boolean => false),
    focusComposer: () =>
      hintRootRef.current
        ?.querySelector<HTMLElement>('[contenteditable="true"]')
        ?.focus(),
  });
  const canSend =
    draftText.length > 0 && onSend !== undefined && !disabled && !sendBlocked;

  // `resolveComposerThinking` owns the provider fallback both hosts use (Codex
  // shows a stored `max` as `xhigh`), and the label comes from the shared
  // table. The local versions capitalized the level by hand, which had no
  // entry for `low` and would have rendered it as a tier the UI does not have.
  const displayThinkingLevel =
    thinkingLevel === undefined
      ? undefined
      : resolveComposerThinking({
          current: normalizeThinkingForUi(thinkingLevel),
          executionHarness: providerType,
        }).display;
  const thinkingLabel =
    displayThinkingLevel === undefined || displayThinkingLevel === 'off'
      ? undefined
      : THINKING_LEVEL_LABELS[displayThinkingLevel];

  // Chips stay gated by omission: a host that passes no toggle/cycle handler
  // renders no chip at all (read-only or settings-less hosts).
  const planChip: ChatComposerToolbarChipConfig | undefined = onTogglePlanMode
    ? {
        onClick: onTogglePlanMode,
        disabled,
        active: planMode,
        ariaPressed: planMode,
        activeTone: 'warning',
        title: planMode ? 'Disable plan mode' : 'Enable plan mode',
        ariaLabel: 'Toggle plan mode',
        icon: <PlanModeIcon size="sm" active={planMode} />,
        label: planMode ? 'Plan' : undefined,
        dataTestId: 'chat-composer-plan',
      }
    : undefined;
  const thinkingChip: ChatComposerToolbarChipConfig | undefined =
    displayThinkingLevel !== undefined && onCycleThinking
      ? {
          onClick: onCycleThinking,
          disabled,
          active: displayThinkingLevel !== 'off',
          activeTone: displayThinkingLevel === 'max' ? 'default' : 'warning',
          activeStyle:
            displayThinkingLevel === 'max'
              ? MAX_THINKING_ACTIVE_STYLE
              : undefined,
          title: 'Effort',
          ariaLabel: 'Cycle thinking level',
          icon: <ThinkingIcon />,
          label: thinkingLabel,
          dataTestId: 'chat-composer-thinking',
        }
      : undefined;

  return (
    <ComposerPanel
      ref={hintRootRef}
      shell={chrome === 'shell'}
      data-testid="chat-composer"
    >
      {/* The composer's tip, as every host draws it. This plain box has no
          elevated surface for a top drawer to tuck under, so the tip's row
          sits on it directly. */}
      {hint.visible ? (
        <div className="">
          <PlanModeHint hint={hint} />
        </div>
      ) : null}

      {aboveEditor}

      <div ref={editorBoxRef} className="relative">
        <span
          ref={mentionAnchorRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
        />
        {mentions !== undefined && query !== null && (
          <ComposerSuggestionMenu
            open={mentionOpen}
            onDismiss={(): void => setDismissedMention(before)}
            anchorRef={mentionAnchorRef}
            boundaryRef={editorBoxRef}
            aria-label="Mention"
            data-testid="chat-composer-mentions"
          >
            {mentions.render({
              query,
              activeIndex: mentionIndex,
              pick: pickMention,
            })}
          </ComposerSuggestionMenu>
        )}
        <SlateEditor
          key={editorKey}
          editor={editor}
          value={value}
          placeholder={resolvedPlaceholder}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          readOnly={disabled}
          containerClassName={CONTAINER_CLASS}
          editableClassName={EDITABLE_CLASS}
          dataTestId="chat-composer-input"
          typeToFocus={typeToFocus}
        />
      </div>

      <div className="">
        <ChatComposerToolbar
          leadingSlot={leadingSlot}
          modelSlot={modelSlot}
          pluginsSlot={pluginsSlot}
          planMode={planChip}
          thinking={thinkingChip}
          trailingSlot={
            isStreaming ? (
              <Button
                variant="ghost-destructive"
                size="compact"
                onClick={onStop}
                disabled={onStop === undefined}
                data-testid="chat-composer-stop"
              >
                Stop
              </Button>
            ) : sendButton === 'arrow' ? (
              <ComposerSendButton
                kind="send"
                onSend={send}
                disabled={!canSend}
                pending={false}
                tone={sendTone}
                {...(sendTone === 'neutral' && {
                  actionLabel: 'Send to everyone',
                })}
                dataTestId="chat-composer-send"
              />
            ) : (
              <Button
                variant="primary"
                size="compact"
                onClick={send}
                disabled={!canSend}
                data-testid="chat-composer-send"
              >
                Send
              </Button>
            )
          }
        />
      </div>
    </ComposerPanel>
  );
}
