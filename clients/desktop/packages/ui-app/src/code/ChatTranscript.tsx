'use client';

import {
  AutomaticResumesProvider,
  automaticProjectedResumes,
  CHAT_META_TEXT_CLASS,
  outputlessProjectedAutoResumes,
} from '@canopy/ui-shared/components/chat';
import {
  BotSilentRunFold,
  ChatEmptyState,
  ForkContextNotice,
  InterruptedCreditRefusalsProvider,
  TRANSCRIPT_PAGE_LOAD_ERROR,
  TranscriptPagingControls,
  TranscriptViewport,
} from '@canopy/ui-shared/components';
import {
  findSilentRuns,
  type BotSilentRun,
} from '@canopy/ui-shared/lib/bot-silent-runs';
import type { CanopyClient } from '@canopy/app-core';
import {
  foldToolResultsIntoToolUses,
  partitionRecoveredCreditHoldArtifacts,
} from '@canopy/ui-shared/lib';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  RemoteControlChatMessage,
  RemoteControlChatSummaryEntity,
  RemoteControlChatTurnGroup,
  RemoteControlAskUserQuestionState,
} from '@canopy/protocol/remote-control/shell';
import {
  ChatToolStepGroup,
  ThinkingSpinner,
  TurnFooterRow,
  isAskUserQuestionToolName,
  remoteControlAskUserQuestionRecordState,
  parseAskUserQuestionTexts,
  readToolCallResult,
  resolveTurnStartingStatus,
  TurnStartingAnnouncement,
  StreamingTranscript,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import {
  detectSentPrompt,
  hasLiveTurnTimer,
  readStructuredChatFailureHeadline,
  useOptionalCanopyClient,
  type ChatThreadStatus,
  type SentPromptSummary,
} from '@canopy/app-state';
import { ChatMessageView, normalizeChatMessageParts } from './ChatMessageView';
import {
  TurnGroupView,
  isFirstTurnHeldForSetup,
  isTurnAwaitingFirstOutput,
} from './TurnGroupView';
import { useChatAgentActivityPlacement } from './agent-activity/chat-agent-activity-placement';
import { useChatVisualHost } from './chat-visual-host';
import {
  collectChatVisualOwners,
  useChatVisualsPublisher,
} from './chat-visuals-source';
import {
  useAskUserQuestionInteraction,
  useTurnWorkingStatus,
} from './ChatPartView';
import { summarizeTranscriptPrompts } from './sent-prompt-summary';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { turnMessagesByTurn, type TurnMessages } from './turn-messages';
import { TurnNotices, type ChatTurnNotice } from './TurnNotices';

export interface ChatTranscriptProps {
  readonly firstSendStartingEnabled?: boolean;
  readonly chatId?: string;
  readonly initialized?: boolean;
  readonly resultsComplete?: boolean;
  readonly messages: readonly RemoteControlChatMessage[];
  readonly turnGroups: readonly RemoteControlChatTurnGroup[];
  readonly liveRunKeys?: ReadonlySet<string>;
  readonly status: ChatThreadStatus;
  readonly error?: string | null;
  readonly errorDetails?: string;
  readonly appIcon?: ReactNode;
  readonly emptyState?: ReactNode;
  readonly forkContext?: RemoteControlChatSummaryEntity['forkContext'];
  readonly renderTurnFeedback?: (localMessageId: string) => ReactNode;
  readonly turnNotices?: Readonly<Record<string, readonly ChatTurnNotice[]>>;
  readonly renderLatestTurnAction?: (context: {
    readonly disabled: boolean;
  }) => ReactNode;
  readonly footerSlot?: ReactNode;
  readonly footerStatus?: ReactNode;
  readonly deliveringMessages?: readonly RemoteControlChatMessage[];
  readonly queuedPromptCount?: number;
  readonly queuedPromptIds?: readonly string[];
  readonly queuedPromptMessageIds?: readonly string[];
  readonly onLoadOlder?: () => Promise<void>;
  readonly hasOlderMessages?: boolean;
  readonly olderPagesKey?: string | number;
  readonly worktreeSetup?: ChatTranscriptWorktreeSetup;
  readonly foldSilentRuns?: boolean;
}

export interface ChatTranscriptWorktreeSetup {
  readonly phase?: string;
  readonly createdAt?: string | number;
  readonly projectName?: string;
}

const EMPTY_DELIVERING_MESSAGES: readonly RemoteControlChatMessage[] = [];
const NO_SILENT_RUNS: ReadonlyMap<string, BotSilentRun> = new Map();

const pendingFirstSendPresentations = new WeakMap<CanopyClient, Set<string>>();

export function getLatestMessageSignal(
  messages: readonly RemoteControlChatMessage[],
): string {
  const latestMessage = messages[messages.length - 1];
  return latestMessage
    ? [
        latestMessage.messageId,
        latestMessage.updatedAtMs ?? latestMessage.createdAtMs,
        latestMessage.text.length,
        latestMessage.parts?.length ?? 0,
      ].join(':')
    : '';
}

const CALL_FOCUS_HIGHLIGHT_MS = 2400;
const CALL_FOCUS_MAX_FRAMES = 30;

function pendingQuestionToolUseId(
  messages: readonly RemoteControlChatMessage[],
  question: RemoteControlAskUserQuestionState,
): string | undefined {
  if (question.toolUseId !== undefined) return question.toolUseId;
  for (const message of messages) {
    for (const part of normalizeChatMessageParts(message.parts ?? [])) {
      const data = part.data;
      if (
        part.kind !== 'tool_use' ||
        typeof data !== 'object' ||
        data === null ||
        !('toolName' in data) ||
        typeof data.toolName !== 'string' ||
        !isAskUserQuestionToolName(data.toolName)
      )
        continue;
      if ('result' in data && readToolCallResult(data.result) !== null)
        continue;
      const toolUseId =
        'toolUseId' in data && typeof data.toolUseId === 'string'
          ? data.toolUseId
          : undefined;
      const input =
        'input' in data && typeof data.input === 'string'
          ? data.input
          : undefined;
      if (
        toolUseId !== undefined &&
        remoteControlAskUserQuestionRecordState([question], {
          toolName: data.toolName,
          toolUseId,
          questionTexts: parseAskUserQuestionTexts(input),
        }).kind === 'unanswered'
      )
        return toolUseId;
    }
  }
  return undefined;
}

function turnHoldsToolCall(
  turnGroup: RemoteControlChatTurnGroup,
  messagesById: Readonly<Record<string, RemoteControlChatMessage | undefined>>,
  toolUseId: string,
): boolean {
  return [
    ...turnGroup.intermediateMessageIds,
    ...turnGroup.finalMessageIds,
  ].some((id) =>
    messagesById[id]?.parts?.some(
      (part) =>
        (part.kind === 'tool_use' || part.kind === 'agent') &&
        typeof part.data === 'object' &&
        part.data !== null &&
        'toolUseId' in part.data &&
        part.data.toolUseId === toolUseId,
    ),
  );
}

const ESTIMATED_TURN_HEIGHT_PX = 200;
const TURN_GAP_PX = 8;
const INITIAL_VIEWPORT_HEIGHT_PX = 600;

function latestTurnShowsError(
  turnGroups: readonly RemoteControlChatTurnGroup[],
  messagesById: Readonly<Record<string, RemoteControlChatMessage | undefined>>,
  error: string,
): boolean {
  const latest = turnGroups[turnGroups.length - 1];
  if (!latest) return false;
  const text = error.trim();
  return latest.finalMessageIds.some((id) => {
    const message = messagesById[id];
    return (
      message !== undefined &&
      message.role !== 'user' &&
      (message.text.trim() === text ||
        readStructuredChatFailureHeadline(message) === text)
    );
  });
}

export function ChatTranscript({
  chatId,
  firstSendStartingEnabled = true,
  initialized = true,
  messages: inputMessages,
  turnGroups,
  liveRunKeys,
  status,
  error,
  errorDetails,
  appIcon,
  emptyState,
  forkContext,
  renderTurnFeedback,
  turnNotices,
  renderLatestTurnAction,
  footerSlot,
  footerStatus,
  deliveringMessages,
  queuedPromptCount = 0,
  queuedPromptIds,
  queuedPromptMessageIds,
  onLoadOlder,
  hasOlderMessages = false,
  olderPagesKey,
  resultsComplete = false,
  worktreeSetup,
  foldSilentRuns = false,
}: ChatTranscriptProps): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const readerScrollTop = useRef(0);
  const scheduledScroll = useRef<number | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const touchY = useRef<number | null>(null);
  const loadingOlder = useRef(false);
  const olderKey = `${chatId ?? ''}\u0000${olderPagesKey ?? ''}`;
  const failureKey = `${olderKey}\u0000${inputMessages[0]?.messageId ?? ''}`;
  const olderRequest = useRef(0);
  const [olderFailure, setOlderFailure] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const olderError =
    olderFailure?.key === failureKey ? olderFailure.message : null;
  const [olderRetry, setOlderRetry] = useState<string | null>(null);
  useEffect(() => {
    olderRequest.current += 1;
    loadingOlder.current = false;
  }, [olderKey]);
  const loadOlder = useCallback((): void => {
    const viewport = scrollRef.current;
    if (!viewport || !onLoadOlder || loadingOlder.current) return;
    const request = ++olderRequest.current;
    const key = failureKey;
    loadingOlder.current = true;
    setOlderFailure(null);
    const height = viewport.scrollHeight;
    const top = viewport.scrollTop;
    void onLoadOlder()
      .then(
        () => {
          if (request !== olderRequest.current) return;
          const paging = viewport.querySelector(
            '[data-testid="chat-transcript-paging"]',
          );
          if (paging?.contains(viewport.ownerDocument.activeElement))
            viewport.focus({ preventScroll: true });
          setOlderRetry(null);
          requestAnimationFrame(() => {
            viewport.scrollTop = top + viewport.scrollHeight - height;
          });
        },
        () => {
          if (request !== olderRequest.current) return;
          setOlderRetry(null);
          setOlderFailure({ key, message: TRANSCRIPT_PAGE_LOAD_ERROR });
        },
      )
      .finally(() => {
        if (request === olderRequest.current) loadingOlder.current = false;
      });
  }, [onLoadOlder, failureKey]);
  const retryOlder = useCallback((): void => {
    setOlderRetry(failureKey);
    loadOlder();
  }, [loadOlder, failureKey]);
  const outputlessResumes = useMemo(
    () => outputlessProjectedAutoResumes(inputMessages, status === 'streaming'),
    [inputMessages, status],
  );
  const automaticResumes = useMemo(
    () => automaticProjectedResumes(inputMessages),
    [inputMessages],
  );
  const creditHold = useMemo(
    () => partitionRecoveredCreditHoldArtifacts(inputMessages),
    [inputMessages],
  );
  const messages = useMemo(
    () => foldToolResultsIntoToolUses(creditHold.messages),
    [creditHold.messages],
  );
  const visualHost = useChatVisualHost();
  const visualsSourceKey = visualHost?.sourceKey ?? null;
  const visualOwners = useMemo(
    () => (visualsSourceKey === null ? [] : collectChatVisualOwners(messages)),
    [visualsSourceKey, messages],
  );
  useChatVisualsPublisher(visualsSourceKey, visualOwners, visualHost);
  const hasMessages = messages.length > 0;
  const virtualized = turnGroups.length > 50;
  const virtualizer = useVirtualizer({
    count: turnGroups.length,
    enabled: virtualized,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_TURN_HEIGHT_PX,
    gap: TURN_GAP_PX,
    getItemKey: (index) => turnGroups[index].userMessageId,
    overscan: 5,
    initialRect: { width: 800, height: INITIAL_VIEWPORT_HEIGHT_PX },
    initialOffset: () =>
      Math.max(
        0,
        turnGroups.length * (ESTIMATED_TURN_HEIGHT_PX + TURN_GAP_PX) -
          TURN_GAP_PX -
          INITIAL_VIEWPORT_HEIGHT_PX,
      ),
  });
  const virtualHeight = virtualizer.getTotalSize();
  const messagesById = useMemo(() => {
    const byId: Record<string, RemoteControlChatMessage> = {};
    for (const message of messages) {
      byId[message.messageId] = message;
    }
    return byId;
  }, [messages]);
  const silentRuns = useMemo(
    () =>
      foldSilentRuns
        ? findSilentRuns(turnGroups, (group) => ({
            id: group.userMessageId,
            complete: group.complete === true,
            replies: [
              ...group.intermediateMessageIds,
              ...group.finalMessageIds,
            ].flatMap((id) => messagesById[id] ?? []),
          }))
        : NO_SILENT_RUNS,
    [foldSilentRuns, turnGroups, messagesById],
  );
  const turnMessagesRef = useRef<ReadonlyMap<string, TurnMessages>>(new Map());
  const turnMessages = useMemo(() => {
    const next = turnMessagesByTurn(
      turnGroups,
      messagesById,
      turnMessagesRef.current,
    );
    turnMessagesRef.current = next;
    return next;
  }, [turnGroups, messagesById]);
  const [openSilentRuns, setOpenSilentRuns] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleSilentRun = useCallback((headId: string): void => {
    setOpenSilentRuns((current) => {
      const next = new Set(current);
      if (!next.delete(headId)) next.add(headId);
      return next;
    });
  }, []);
  const client = useOptionalCanopyClient();
  const pendingPresentations = useMemo(() => {
    if (!client) return new Set<string>();
    const existing = pendingFirstSendPresentations.get(client);
    if (existing) return existing;
    const pending = new Set<string>();
    pendingFirstSendPresentations.set(client, pending);
    return pending;
  }, [client]);
  const pendingInThisChat =
    chatId !== undefined && pendingPresentations.has(chatId);
  const heldForSetup = isFirstTurnHeldForSetup(
    turnGroups,
    messagesById,
    worktreeSetup?.phase,
  );
  const startingFirstTurn =
    firstSendStartingEnabled &&
    status !== 'error' &&
    turnGroups.length === 1 &&
    isTurnAwaitingFirstOutput(
      turnGroups[0],
      messagesById,
      pendingInThisChat || heldForSetup,
    ) &&
    (status === 'streaming' || pendingInThisChat || heldForSetup);
  useLayoutEffect(() => {
    const active =
      firstSendStartingEnabled &&
      status !== 'error' &&
      (footerStatus != null || startingFirstTurn);
    if (chatId === undefined) return;
    if (active) pendingPresentations.add(chatId);
    else pendingPresentations.delete(chatId);
  }, [
    chatId,
    firstSendStartingEnabled,
    footerStatus,
    pendingPresentations,
    startingFirstTurn,
    status,
  ]);
  const startingStatus = resolveTurnStartingStatus({
    starting: startingFirstTurn || footerStatus != null,
    worktreeSetupPhase: worktreeSetup?.phase,
    worktreeCreatedAt: worktreeSetup?.createdAt,
    fallbackStartedAtMs:
      turnGroups.length > 0
        ? messagesById[turnGroups[0].userMessageId]?.createdAtMs
        : undefined,
    projectName: worktreeSetup?.projectName,
    nowMs: Date.now(),
  });
  const hasStatus = footerStatus != null || startingFirstTurn;
  const hasFooter = footerSlot != null || hasStatus;
  const agentArtifactsByTurn = useChatAgentActivityPlacement(
    turnGroups,
    messagesById,
    liveRunKeys,
  );
  const latestMessageSignal = getLatestMessageSignal(messages);
  const liveTurnTimer = useMemo(() => hasLiveTurnTimer(messages), [messages]);

  const workingStatus = useTurnWorkingStatus();
  const delivering = deliveringMessages ?? EMPTY_DELIVERING_MESSAGES;
  const working =
    !hasStatus &&
    (status === 'streaming' || delivering.length > 0) &&
    !liveTurnTimer;
  const workingRow = working ? (
    <TurnFooterRow
      hostTurnGap
      {...(workingStatus === null ? {} : { role: 'status' })}
      data-testid="chat-transcript-streaming"
    >
      <ChatToolStepGroup
        summary=""
        live={{
          label: workingStatus ?? 'Thinking',
          icon: null,
        }}
      />
    </TurnFooterRow>
  ) : working ? (
    <div
      {...(workingStatus === null ? {} : { role: 'status' })}
      className={`flex items-center gap-2 px-3 py-1 ${CHAT_META_TEXT_CLASS}`}
      data-testid="chat-transcript-streaming"
    >
      <ThinkingSpinner />
      {workingStatus !== null && <span>{workingStatus}</span>}
    </div>
  ) : null;
  const turnWorkingRow = delivering.length === 0 ? workingRow : null;

  const leaveBottom = (): void => {
    pinned.current = false;
    readerScrollTop.current = scrollRef.current?.scrollTop ?? 0;
  };

  const [revealedCall, setRevealedCall] = useState<{
    turnId: string;
    request: { toolUseId: string };
  } | null>(null);
  const callFocusFrame = useRef<number | null>(null);
  const callHighlight = useRef<{
    element: HTMLElement;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const clearCallFocus = useCallback((): void => {
    const active = callHighlight.current;
    if (active) {
      clearTimeout(active.timer);
      delete active.element.dataset.chatCallFocus;
      callHighlight.current = null;
    }
    if (callFocusFrame.current !== null) {
      cancelAnimationFrame(callFocusFrame.current);
      callFocusFrame.current = null;
    }
  }, []);
  useEffect(() => clearCallFocus, [clearCallFocus]);

  const showSpawningCall = ({
    toolUseId,
    userMessageId,
    onReveal,
  }: {
    readonly toolUseId?: string;
    readonly userMessageId?: string;
    readonly onReveal?: () => void;
  }): void => {
    const callIndex =
      toolUseId === undefined
        ? -1
        : turnGroups.findIndex((group) =>
            turnHoldsToolCall(group, messagesById, toolUseId),
          );
    const showsCall = callIndex >= 0 && toolUseId !== undefined;
    const index = showsCall
      ? callIndex
      : turnGroups.findIndex((group) => group.userMessageId === userMessageId);
    const turnGroup = turnGroups[index];
    if (!turnGroup) return;
    leaveBottom();
    clearCallFocus();
    if (showsCall)
      setRevealedCall({
        turnId: turnGroup.userMessageId,
        request: { toolUseId },
      });
    const findRow = (): HTMLElement | null | undefined => {
      const turn = Array.from(
        scrollRef.current?.querySelectorAll<HTMLElement>('[data-turn-id]') ??
          [],
      ).find((element) => element.dataset.turnId === turnGroup.userMessageId);
      if (!showsCall)
        return turn?.querySelector<HTMLElement>('[data-role="user"]');
      return Array.from(
        turn?.querySelectorAll<HTMLElement>('[data-tool-use-id]') ?? [],
      ).find((element) => element.dataset.toolUseId === toolUseId);
    };
    let framesLeft = CALL_FOCUS_MAX_FRAMES;
    const reveal = (): void => {
      callFocusFrame.current = null;
      const row = findRow();
      if (row) {
        row.scrollIntoView({ block: showsCall ? 'center' : 'start' });
        onReveal?.();
        row.dataset.chatCallFocus = 'true';
        const timer = setTimeout(() => {
          delete row.dataset.chatCallFocus;
          callHighlight.current = null;
        }, CALL_FOCUS_HIGHLIGHT_MS);
        callHighlight.current = { element: row, timer };
        return;
      }
      if (virtualized) virtualizer.scrollToIndex(index, { align: 'start' });
      framesLeft -= 1;
      if (framesLeft > 0)
        callFocusFrame.current = requestAnimationFrame(reveal);
      else if (showsCall) showSpawningCall({ userMessageId });
    };
    if (showsCall) callFocusFrame.current = requestAnimationFrame(reveal);
    else reveal();
  };

  const questionInteraction = useAskUserQuestionInteraction();
  const revealedQuestionRef = useRef<string | undefined>(undefined);
  const showSpawningCallRef = useRef(showSpawningCall);
  showSpawningCallRef.current = showSpawningCall;
  const stableShowSpawningCall = useCallback(
    (target: Parameters<typeof showSpawningCall>[0]): void =>
      showSpawningCallRef.current(target),
    [],
  );
  useEffect(() => {
    if (!initialized) return;
    const question = questionInteraction?.states.find(
      (state) => !state.answered,
    );
    if (question === undefined) return;
    const identity = JSON.stringify([chatId, question.requestId]);
    if (revealedQuestionRef.current === identity) return;
    const toolUseId = pendingQuestionToolUseId(messages, question);
    if (toolUseId === undefined) return;
    if (
      !turnGroups.some((group) =>
        turnHoldsToolCall(group, messagesById, toolUseId),
      )
    )
      return;
    showSpawningCallRef.current({
      toolUseId,
      onReveal: (): void => {
        revealedQuestionRef.current = identity;
      },
    });
  }, [
    initialized,
    chatId,
    questionInteraction?.states,
    turnGroups,
    messagesById,
    messages,
  ]);

  const followBottom = useCallback(() => {
    if (!pinned.current || scheduledScroll.current !== null) return;
    scheduledScroll.current = requestAnimationFrame(() => {
      scheduledScroll.current = null;
      const viewport = scrollRef.current;
      if (pinned.current && viewport)
        viewport.scrollTop = viewport.scrollHeight;
    });
  }, []);

  useEffect(followBottom, [
    followBottom,
    latestMessageSignal,
    messages.length,
    delivering.length,
    status,
  ]);

  const transcriptPrompts = useMemo(
    () => summarizeTranscriptPrompts(messages),
    [messages],
  );
  const sentPromptTracker = useRef<
    | (SentPromptSummary & {
        chatId: string | undefined;
        initialized: boolean;
        seenQueuedIds: Set<string>;
        seenQueuedPromptIds: Set<string>;
      })
    | null
  >(null);
  useLayoutEffect(() => {
    const previous = sentPromptTracker.current;
    const seenQueuedIds =
      previous !== null && previous.chatId === chatId
        ? previous.seenQueuedIds
        : new Set<string>();
    const seenQueuedPromptIds =
      previous !== null && previous.chatId === chatId
        ? previous.seenQueuedPromptIds
        : new Set<string>();
    for (const id of queuedPromptMessageIds ?? []) seenQueuedPromptIds.add(id);
    const next: SentPromptSummary = {
      ...transcriptPrompts,
      queuedCount: queuedPromptCount,
      queuedIds: queuedPromptIds,
      seenQueuedPromptIds,
    };
    const sentNewPrompt = previous !== null && detectSentPrompt(previous, next);
    for (const id of queuedPromptIds ?? []) seenQueuedIds.add(id);
    sentPromptTracker.current = {
      ...next,
      chatId,
      initialized,
      seenQueuedIds,
      seenQueuedPromptIds,
    };
    if (
      previous === null ||
      previous.chatId !== chatId ||
      !previous.initialized ||
      !initialized
    )
      return;
    if (!sentNewPrompt) return;
    pinned.current = true;
    const viewport = scrollRef.current;
    if (!viewport) return;
    viewport.scrollTop = viewport.scrollHeight;
    readerScrollTop.current = viewport.scrollTop;
  }, [
    chatId,
    initialized,
    queuedPromptCount,
    queuedPromptIds,
    queuedPromptMessageIds,
    transcriptPrompts,
  ]);

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (pinned.current && viewport) viewport.scrollTop = viewport.scrollHeight;
  }, [virtualHeight, messages.length]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const viewport = scrollRef.current;
      if (pinned.current && viewport)
        viewport.scrollTop = viewport.scrollHeight;
    });
    observer.observe(content);
    if (columnRef.current) observer.observe(columnRef.current);
    if (scrollRef.current) observer.observe(scrollRef.current);
    return (): void => observer.disconnect();
  }, [hasMessages, hasFooter]);

  useEffect(
    () => (): void => {
      if (scheduledScroll.current !== null) {
        cancelAnimationFrame(scheduledScroll.current);
        scheduledScroll.current = null;
      }
    },
    [],
  );

  if (
    messages.length === 0 &&
    delivering.length === 0 &&
    (forkContext == null || emptyState != null) &&
    footerSlot == null &&
    !hasStatus
  ) {
    return (
      <div
        className="flex h-full items-center justify-center p-6 text-center text-s fg-secondary"
        data-testid="chat-transcript-empty"
      >
        {emptyState ?? <ChatEmptyState />}
      </div>
    );
  }

  const transcript = (
    <TranscriptViewport
      data-testid="chat-transcript"
      data-turn-count={turnGroups.length}
      ref={scrollRef}
      style={{ overflowAnchor: 'none' }}
      tabIndex={0}
      onClickCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-step-row][aria-expanded]')
        )
          leaveBottom();
      }}
      onWheel={(event) => {
        if (event.deltaY < 0) leaveBottom();
      }}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          (event.target instanceof Element &&
            event.target.closest(
              'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
            ))
        )
          return;
        if (
          ['ArrowUp', 'PageUp', 'Home'].includes(event.key) ||
          (event.key === ' ' && event.shiftKey)
        )
          leaveBottom();
      }}
      onPointerDown={(event) => {
        const viewport = event.currentTarget;
        const rect = viewport.getBoundingClientRect();
        if (event.clientX >= rect.left + viewport.clientWidth) leaveBottom();
      }}
      onTouchStart={(event) => {
        touchY.current = event.touches[0]?.clientY ?? null;
      }}
      onTouchMove={(event) => {
        const nextY = event.touches[0]?.clientY;
        if (
          nextY !== undefined &&
          touchY.current !== null &&
          nextY > touchY.current
        )
          leaveBottom();
        touchY.current = nextY ?? null;
      }}
      onScroll={() => {
        const viewport = scrollRef.current;
        if (!viewport) return;
        const nearBottom =
          viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <
          64;
        if (viewport.scrollTop > readerScrollTop.current && nearBottom)
          pinned.current = true;
        else if (viewport.scrollTop < readerScrollTop.current && !nearBottom)
          pinned.current = false;
        readerScrollTop.current = viewport.scrollTop;
        if (!pinned.current && viewport.scrollTop < 64 && olderError === null)
          loadOlder();
      }}
    >
      <div
        ref={columnRef}
        className="mx-auto flex w-full max-w-[var(--chat-reading-width)] chat-width-transition shrink-0 flex-col gap-2"
      >
        {olderError !== null || olderRetry === failureKey ? (
          <TranscriptPagingControls
            loading={olderError === null}
            error={olderError}
            hasEarlier={false}
            onLoadEarlier={retryOlder}
            onReload={retryOlder}
          />
        ) : null}
        {turnGroups.length === 0 && forkContext ? (
          <ForkContextNotice mode={forkContext} />
        ) : null}
        <div
          ref={contentRef}
          className={virtualized ? 'relative shrink-0' : 'flex flex-col gap-2'}
          style={
            virtualized ? { height: virtualizer.getTotalSize() } : undefined
          }
        >
          {(virtualized
            ? virtualizer.getVirtualItems()
            : turnGroups.map((_, index) => ({
                index,
                key: turnGroups[index].userMessageId,
                start: 0,
              }))
          ).map((item) => {
            const index = item.index;
            const turnGroup = turnGroups[index];
            const startContext = index === 0 ? forkContext : undefined;
            const silentRun = silentRuns.get(turnGroup.userMessageId);
            const silentRunOpen =
              silentRun !== undefined && openSilentRuns.has(silentRun.headId);
            const showTurn = silentRun === undefined || silentRunOpen;
            const silentRunHead = silentRun?.headId === turnGroup.userMessageId;
            if (!showTurn && !silentRunHead && !virtualized) return null;
            return (
              <div
                key={turnGroup.userMessageId}
                data-testid={
                  virtualized ? 'chat-transcript-virtual-turn' : undefined
                }
                data-turn-id={turnGroup.userMessageId}
                data-index={index}
                ref={virtualized ? virtualizer.measureElement : undefined}
                className={`${virtualized ? 'absolute top-0 w-full' : ''} ${startContext || silentRunHead ? 'flex flex-col gap-2' : ''}`}
                style={
                  virtualized
                    ? { transform: `translateY(${item.start}px)` }
                    : undefined
                }
              >
                {startContext ? (
                  <ForkContextNotice mode={startContext} />
                ) : null}
                {silentRunHead ? (
                  <BotSilentRunFold
                    count={silentRun.memberIds.length}
                    open={silentRunOpen}
                    onToggle={(): void => toggleSilentRun(silentRun.headId)}
                  />
                ) : null}
                {showTurn ? (
                  <TurnGroupView
                    key={turnGroup.userMessageId}
                    turnGroup={turnGroup}
                    outputlessAutoResume={outputlessResumes.has(
                      turnGroup.userMessageId,
                    )}
                    resultsComplete={resultsComplete}
                    messagesById={
                      turnMessages.get(turnGroup.userMessageId) ?? messagesById
                    }
                    agentArtifacts={
                      agentArtifactsByTurn[turnGroup.userMessageId]
                    }
                    appIcon={appIcon}
                    onShowSpawningCall={stableShowSpawningCall}
                    {...(revealedCall?.turnId === turnGroup.userMessageId
                      ? { revealRequest: revealedCall.request }
                      : {})}
                    latest={index === turnGroups.length - 1}
                    includeSubmissionTime={
                      index === 0 &&
                      !hasOlderMessages &&
                      !creditHold.retriedPromptIds.has(turnGroup.userMessageId)
                    }
                    starting={startingFirstTurn && index === 0}
                    startingSetup={
                      startingStatus?.kind === 'setup'
                        ? startingStatus
                        : undefined
                    }
                    {...(index === turnGroups.length - 1 &&
                    renderLatestTurnAction
                      ? {
                          actionSlot: renderLatestTurnAction({
                            disabled: status === 'streaming',
                          }),
                        }
                      : {})}
                    {...(index === turnGroups.length - 1 &&
                    turnWorkingRow !== null
                      ? { workingSlot: turnWorkingRow }
                      : {})}
                    {...(renderTurnFeedback
                      ? {
                          feedbackSlot: renderTurnFeedback(
                            turnGroup.userMessageId,
                          ),
                        }
                      : {})}
                  />
                ) : null}
                {showTurn ? (
                  <TurnNotices
                    notices={turnNotices?.[turnGroup.userMessageId]}
                  />
                ) : null}
              </div>
            );
          })}
        </div>

        {turnGroups.length === 0 && turnWorkingRow !== null && (
          <div className="-mt-1">{turnWorkingRow}</div>
        )}

        {delivering.length > 0 && (
          <div
            className="flex flex-col gap-2"
            data-testid="chat-transcript-delivering"
          >
            {delivering.map((message) => (
              <ChatMessageView
                key={message.messageId}
                message={message}
                appIcon={appIcon}
              />
            ))}
            {!hasStatus && (
              <>
                <div aria-hidden="true" className="h-2.5" />
                {workingRow}
              </>
            )}
          </div>
        )}

        {status === 'error' &&
          error &&
          !latestTurnShowsError(turnGroups, messagesById, error) && (
            <div className={REPLAY_BLOCK_CLASS}>
              <ErrorBanner
                errorSource="chat-transcript-error"
                className=""
                error={error}
                details={errorDetails}
                testId="chat-transcript-error"
              />
            </div>
          )}

        {footerSlot}

        {!startingFirstTurn && footerStatus}

        <div />
      </div>
    </TranscriptViewport>
  );
  return (
    <StreamingTranscript id={chatId ?? ''} hasContent>
      <InterruptedCreditRefusalsProvider ids={creditHold.interruptedRefusalIds}>
        <AutomaticResumesProvider ids={automaticResumes}>
          <TurnStartingAnnouncement status={startingStatus}>
            {transcript}
          </TurnStartingAnnouncement>
        </AutomaticResumesProvider>
      </InterruptedCreditRefusalsProvider>
    </StreamingTranscript>
  );
}
