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

type EditorValue = ReturnType<typeof createEmptyValue>;

export interface ChatComposerProps {
  readonly onSend?: (text: string) => void | Promise<void>;
  readonly onStop?: () => void;
  readonly isStreaming?: boolean;
  readonly planMode?: boolean;
  readonly onTogglePlanMode?: () => void;
  readonly onEnablePlanMode?: () => boolean | Promise<boolean>;
  readonly draftKey?: string;
  readonly planAvailable?: boolean;
  readonly thinkingLevel?: RemoteControlChatThinkingLevel;
  readonly onCycleThinking?: () => void;
  readonly providerType?: ChatThinkingProviderHint;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly typeToFocus?: boolean;
  readonly aboveEditor?: ReactNode;
  readonly leadingSlot?: ReactNode;
  readonly modelSlot?: ReactNode;
  readonly pluginsSlot?: ReactNode;
  readonly sendBlocked?: boolean;
  readonly chrome?: 'divider' | 'shell';
  readonly restoreDraftOnReject?: boolean;
  readonly insertChatId?: string;
  readonly sendButton?: 'label' | 'arrow';
  readonly sendTone?: 'accent' | 'neutral';
  readonly mentions?: {
    readonly tokens: (query: string) => readonly string[];
    readonly render: (params: {
      readonly query: string;
      readonly activeIndex: number;
      readonly pick: (token: string) => void;
    }) => ReactNode;
  };
}

function mentionQuery(textBeforeCaret: string | null): string | null {
  return textBeforeCaret === null
    ? null
    : liveShareMentionQuery(textBeforeCaret);
}

const CONTAINER_CLASS = 'cursor-text';
const EDITABLE_CLASS =
  'min-h-11 max-h-64 overflow-x-hidden overflow-y-auto whitespace-pre-wrap break-words bg-transparent px-1 py-1 text-s pointer-coarse:text-m leading-5 fg-primary outline-none placeholder:fg-secondary';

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
  const [editorKey, setEditorKey] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const editor = useMemo(() => createChatEditor(), [editorKey]);
  const [value, setValue] = useState<EditorValue>(() => createEmptyValue());
  const valueRef = useRef<EditorValue>(value);

  const resolvedPlaceholder =
    placeholder ?? defaultChatPlaceholder(false, false);

  const handleChange = useCallback((next: EditorValue): void => {
    valueRef.current = next;
    setValue(next);
  }, []);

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
      if (disabled) {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
        }
        return;
      }
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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
