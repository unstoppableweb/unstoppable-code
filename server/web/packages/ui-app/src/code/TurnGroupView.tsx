'use client';

import {
  memo,
  useEffect,
  useMemo,
  type FocusEvent,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  setTurnHover,
  TurnHoverScope,
} from '@canopy/ui-shared/components/chat/TurnHoverScope';
import {
  chatPromptTiming,
  type ChatPromptTiming,
  computeRemoteControlTurnOutcomes,
  countRemoteControlRecoveredFailures,
  getRemoteControlTurnOutcomeSteps,
  isTurnReplyMessage,
} from '@canopy/app-state';
import type { AgentArtifactReceiptV1 } from '@canopy/protocol/agent-artifacts';
import { AgentSentRunsProvider } from '@canopy/ui-shared';
import type {
  RemoteControlChatMessage,
  RemoteControlChatTurnGroup,
} from '@canopy/protocol/remote-control/shell';
import {
  ChatCopyAction,
  ChatToolStepGroup,
  PlanCopyAction,
  CollapsedTurnSummary,
  getElapsedSecond,
  getToolDisplayFamily,
  isAskUserQuestionToolName,
  isToolDenial,
  remoteControlAskUserQuestionRecordState,
  parseAskUserQuestionTexts,
  TurnFooterReveal,
  TurnFooterRow,
  TurnTextDrawingScope,
  useTurnTextDrawing,
  useLiveThinkingDue,
  WakeTurnBoundary,
  TurnWorkHeader,
  turnHeaderStartedAt,
  type TurnStartingSetup,
  ToolApprovalWaitProvider,
  isStartingTurnOutput,
  orderTurnOutcomeSteps,
  resolveTurnCompletionStatus,
  type TurnTerminalStatus,
  STEP_GROUP_BODY_CLASS,
  useTurnCollapse,
  useGroupToolCalls,
  type TurnSummary,
  isTurnTimerPaused,
} from '@canopy/ui-shared/components';
import { ChatMessageView, normalizeChatMessageParts } from './ChatMessageView';
import {
  chatAgentSentRunText,
  useChatAgentSentRunRows,
} from './AgentSentRunFrame';
import {
  ToolTurnSettledContext,
  useAskUserQuestionInteraction,
  useTurnWorkingStatus,
} from './ChatPartView';
import {
  cleanLiveActivity,
  describeCleanTurnSteps,
  segmentCleanTurn,
} from './clean-turn-steps';
import { ChatVisualBlock } from './ChatVisualBlock';
import { readChatToolResultVisual } from './ChatToolResultPart';
import { useChatVisualHost } from './chat-visual-host';
import { TurnAgentArtifacts } from './agent-activity/TurnAgentArtifacts';
import { TurnFiles } from './TurnFiles';
import { remoteControlTurnApprovalWait } from './turn-approval-wait';
import { useRemoteControlTurnPlanCopy } from './plan-turn-tool-calls';
import { TurnReadAloudAction } from '../voice/TurnReadAloudAction';

export function isTurnAwaitingFirstOutput(
  turnGroup: RemoteControlChatTurnGroup,
  messagesById: Readonly<Record<string, RemoteControlChatMessage>>,
  awaitingTimer = false,
): boolean {
  return (
    (turnGroup.complete !== true ||
      (awaitingTimer &&
        turnGroup.finalMessageIds.length === 0 &&
        turnGroup.intermediateMessageIds.every((id) => {
          const message = messagesById[id];
          return (
            message?.role === 'assistant' &&
            !message.silent &&
            !message.text.trim() &&
            !message.parts?.length
          );
        }))) &&
    messagesById[turnGroup.userMessageId] !== undefined &&
    !lookup(
      [...turnGroup.intermediateMessageIds, ...turnGroup.finalMessageIds],
      messagesById,
    ).some(
      (message) =>
        message.status === 'failed' ||
        message.status === 'cancelled' ||
        (message.role === 'assistant' &&
          (message.text.trim().length > 0 ||
            message.parts?.some((part) =>
              isStartingTurnOutput(part.kind, part.data),
            ))) ||
        message.parts?.some(
          (part) =>
            part.kind === 'turn_timer' &&
            isRecord(part.data) &&
            typeof part.data.completedAt === 'number',
        ),
    )
  );
}

export function isFirstTurnHeldForSetup(
  turnGroups: readonly RemoteControlChatTurnGroup[],
  messagesById: Readonly<Record<string, RemoteControlChatMessage>>,
  worktreeSetupPhase: string | undefined,
): boolean {
  return (
    worktreeSetupPhase === 'git-pending' &&
    turnGroups.length === 1 &&
    isTurnAwaitingFirstOutput(turnGroups[0], messagesById, true)
  );
}

export interface TurnGroupViewProps {
  readonly outputlessAutoResume?: boolean;
  readonly starting?: boolean;
  readonly startingSetup?: TurnStartingSetup;
  readonly resultsComplete?: boolean;
  readonly turnGroup: RemoteControlChatTurnGroup;
  readonly messagesById: Readonly<Record<string, RemoteControlChatMessage>>;
  readonly appIcon?: ReactNode;
  readonly feedbackSlot?: ReactNode;
  readonly actionSlot?: ReactNode;
  readonly workingSlot?: ReactNode;
  readonly onShowSpawningCall?: (target: {
    readonly toolUseId?: string;
    readonly userMessageId?: string;
  }) => void;
  readonly revealRequest?: { readonly toolUseId: string };
  readonly latest?: boolean;
  readonly includeSubmissionTime?: boolean;
  readonly agentArtifacts?: readonly AgentArtifactReceiptV1[];
}

function toTurnSummary(
  summary: NonNullable<RemoteControlChatTurnGroup['summary']>,
  intermediates: readonly RemoteControlChatMessage[],
): TurnSummary {
  const displaySummary: TurnSummary = {
    thinking: summary.thinkingCount,
    messages: summary.messageCount,
    bash: summary.bashCount,
    read: summary.readCount,
    edit: summary.editCount,
    write: summary.writeCount,
    plan: summary.planCount,
    grep: summary.grepCount,
    glob: summary.globCount,
    todo: summary.todoCount,
    web: summary.webCount,
    agent: summary.agentCount,
    askUser: summary.askUserCount,
    scriptOutput: summary.scriptOutputCount,
    claude: summary.claudeCount,
    watcher: summary.watcherCount,
    canopy: summary.canopyCount,
    graph: summary.graphCount,
    computerUse: summary.computerUseCount,
    other: summary.otherCount,
  };
  if (!summary.bashCount) return displaySummary;
  for (const message of intermediates) {
    for (const part of normalizeChatMessageParts(message.parts ?? [])) {
      if (part.kind !== 'tool_use' || part.toolFamily !== 'bash') continue;
      const data = isRecord(part.data) ? part.data : {};
      const toolName = typeof data.toolName === 'string' ? data.toolName : '';
      const input =
        typeof data.input === 'string'
          ? data.input
          : JSON.stringify(data.input ?? '');
      const family = getToolDisplayFamily(toolName, input, part.toolFamily);
      if (family !== 'read' && family !== 'skill') continue;
      displaySummary.bash = Math.max(0, (displaySummary.bash ?? 0) - 1);
      const key = family === 'read' ? 'read' : 'other';
      displaySummary[key] = (displaySummary[key] ?? 0) + 1;
    }
  }
  return displaySummary;
}

function lookup(
  ids: readonly string[],
  messagesById: Readonly<Record<string, RemoteControlChatMessage>>,
): RemoteControlChatMessage[] {
  return ids
    .map((id) => messagesById[id])
    .filter(
      (message): message is RemoteControlChatMessage => message !== undefined,
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAskUserMatch(message: RemoteControlChatMessage): {
  toolName: string;
  toolUseId?: string;
  questionTexts?: string[];
} | null {
  for (const part of normalizeChatMessageParts(message.parts ?? [])) {
    if (part.kind !== 'tool_use') continue;
    const data = isRecord(part.data) ? part.data : {};
    const toolName =
      typeof data.toolName === 'string'
        ? data.toolName
        : typeof data.name === 'string'
          ? data.name
          : '';
    if (!isAskUserQuestionToolName(toolName)) continue;
    const rawInput = data.input;
    const input =
      typeof rawInput === 'string'
        ? rawInput
        : rawInput === undefined
          ? undefined
          : JSON.stringify(rawInput);
    const toolUseId =
      typeof data.toolUseId === 'string'
        ? data.toolUseId
        : typeof data.tool_use_id === 'string'
          ? data.tool_use_id
          : undefined;
    const questionTexts = input ? parseAskUserQuestionTexts(input) : undefined;
    return {
      toolName,
      ...(toolUseId ? { toolUseId } : {}),
      ...(questionTexts ? { questionTexts } : {}),
    };
  }
  return null;
}

function isTimerOnly(message: RemoteControlChatMessage): boolean {
  const parts = message.parts ?? [];
  return (
    message.text.trim().length === 0 &&
    parts.length > 0 &&
    parts.every((part) => part.kind === 'turn_timer')
  );
}

function rendersTimerRow(message: RemoteControlChatMessage): boolean {
  return (
    message.status === 'streaming' ||
    (message.parts ?? []).some(
      (part) =>
        part.kind === 'turn_timer' &&
        isRecord(part.data) &&
        typeof part.data.completedAt === 'number',
    )
  );
}

function hasFoldableContent(message: RemoteControlChatMessage): boolean {
  return (
    message.text.trim().length > 0 ||
    (message.parts ?? []).some((part) => part.kind !== 'turn_timer')
  );
}

function TurnGroupViewImpl({
  outputlessAutoResume,
  turnGroup,
  messagesById,
  appIcon,
  feedbackSlot,
  actionSlot,
  workingSlot,
  onShowSpawningCall,
  revealRequest,
  latest = false,
  includeSubmissionTime = false,
  starting: showStarting = false,
  startingSetup,
  agentArtifacts,
  resultsComplete: hostResultsComplete = false,
}: TurnGroupViewProps): JSX.Element {
  const complete = !showStarting && turnGroup.complete === true;
  const askUserInteraction = useAskUserQuestionInteraction();
  const visualHost = useChatVisualHost();

  const groupToolCalls = useGroupToolCalls();
  const [collapsed, setCollapsed] = useTurnCollapse(complete);
  const workingStatus = useTurnWorkingStatus();

  const user = messagesById[turnGroup.userMessageId];
  const leading = lookup(turnGroup.leadingMessageIds ?? [], messagesById);
  const spawningUserMessageId = turnGroup.wake?.spawningUserMessageId;
  const spawningToolUseId = turnGroup.wake?.spawningToolUseId;
  const intermediates = lookup(turnGroup.intermediateMessageIds, messagesById);
  const finals = lookup(turnGroup.finalMessageIds, messagesById);
  const expandedMessages = lookup(
    turnGroup.expandedMessageIds ?? [
      ...turnGroup.intermediateMessageIds,
      ...turnGroup.finalMessageIds,
    ],
    messagesById,
  );
  const assistantMessages = useMemo(
    () =>
      lookup(
        [...turnGroup.intermediateMessageIds, ...turnGroup.finalMessageIds],
        messagesById,
      ),
    [turnGroup.intermediateMessageIds, turnGroup.finalMessageIds, messagesById],
  );
  const lastFinal = finals[finals.length - 1];
  const trailingTimer =
    lastFinal !== undefined && isTimerOnly(lastFinal) ? lastFinal : undefined;
  const summary: TurnSummary = turnGroup.summary
    ? toTurnSummary(turnGroup.summary, intermediates)
    : {};
  const { timerData, turnSettled, recordedEnd, timer, runId } = readTurnHeader(
    assistantMessages,
    lastFinal,
    includeSubmissionTime && user?.role === 'user'
      ? chatPromptTiming(user)
      : undefined,
    user?.createdAtMs,
  );
  const resultsComplete =
    hostResultsComplete &&
    assistantMessages.length ===
      turnGroup.intermediateMessageIds.length +
        turnGroup.finalMessageIds.length;
  const outcomeEvidence = useMemo(
    () => ({ settled: complete && turnSettled, resultsComplete }),
    [complete, turnSettled, resultsComplete],
  );
  const approvalWait = useMemo(
    () =>
      remoteControlTurnApprovalWait({
        complete: complete || turnSettled,
        timer: timerData,
        messages: assistantMessages,
      }),
    [complete, turnSettled, timerData, assistantMessages],
  );
  const outcomes = useMemo(
    () =>
      computeRemoteControlTurnOutcomes(
        lookup(turnGroup.intermediateMessageIds, messagesById),
        assistantMessages,
        outcomeEvidence,
        isToolDenial,
      ),
    [
      turnGroup.intermediateMessageIds,
      messagesById,
      assistantMessages,
      outcomeEvidence,
    ],
  );
  const recoveredFailed = useMemo(
    () =>
      outcomes.failed === 0
        ? 0
        : countRemoteControlRecoveredFailures(
            lookup(turnGroup.intermediateMessageIds, messagesById),
            assistantMessages,
            outcomeEvidence,
            isToolDenial,
          ),
    [
      outcomes.failed,
      turnGroup.intermediateMessageIds,
      messagesById,
      assistantMessages,
      outcomeEvidence,
    ],
  );
  const outcomeSteps = useMemo(
    () =>
      outcomes.blocked === 0 &&
      outcomes.failed === 0 &&
      outcomes.interrupted === 0
        ? []
        : orderTurnOutcomeSteps(
            getRemoteControlTurnOutcomeSteps(
              lookup(turnGroup.intermediateMessageIds, messagesById),
              assistantMessages,
              outcomeEvidence,
              isToolDenial,
            ),
          ),
    [
      outcomes.blocked,
      outcomes.failed,
      outcomes.interrupted,
      turnGroup.intermediateMessageIds,
      messagesById,
      assistantMessages,
      outcomeEvidence,
    ],
  );
  const completionStatus = resolveTurnCompletionStatus({
    settled:
      complete ||
      turnSettled ||
      recordedEnd === 'failed' ||
      recordedEnd === 'cancelled',
    recorded: recordedEnd,
    outcomes,
  });
  const outcome =
    completionStatus === 'complete' ? undefined : completionStatus;
  const firstOutcomeStep = outcomeSteps[0];
  const onJumpToOutcome =
    onShowSpawningCall && firstOutcomeStep
      ? (toolUseId?: string): void =>
          onShowSpawningCall({
            toolUseId: toolUseId ?? firstOutcomeStep.toolUseId,
          })
      : undefined;
  const foldable = complete && intermediates.some(hasFoldableContent);
  useEffect(() => {
    if (revealRequest) setCollapsed(false);
  }, [revealRequest, setCollapsed]);
  const hasProjectedAskUser =
    askUserInteraction !== null &&
    intermediates.some((message) => {
      const match = readAskUserMatch(message);
      return (
        match !== null &&
        remoteControlAskUserQuestionRecordState(
          askUserInteraction.states,
          match,
        ).kind === 'unanswered'
      );
    });
  const isExpanded = !collapsed || hasProjectedAskUser;
  const showTrailingTimer =
    trailingTimer !== undefined &&
    (!foldable || !isExpanded || expandedMessages.includes(trailingTimer));
  const inTimerRow =
    showTrailingTimer &&
    trailingTimer !== undefined &&
    rendersTimerRow(trailingTimer);
  const feedback = feedbackSlot ? (
    <span
      data-testid="chat-turn-feedback"
      className="flex items-center gap-0.5"
    >
      {feedbackSlot}
    </span>
  ) : undefined;
  const textOf = (messages: readonly RemoteControlChatMessage[]): string =>
    messages
      .filter(isTurnReplyMessage)
      .map(replyTextOf)
      .filter((text) => text.trim() !== '')
      .join('\n\n');
  const replyCopyText = textOf(finals) || textOf(intermediates);
  const planCopy = useRemoteControlTurnPlanCopy(assistantMessages, complete);
  const collapsedVisuals = intermediates.flatMap((message) =>
    (message.parts ?? []).flatMap((part, index) => {
      const owner =
        part.kind === 'tool_result'
          ? readChatToolResultVisual(part.data, message.messageId)
          : undefined;
      return owner
        ? [
            <ChatVisualBlock
              key={`${message.messageId}-${index}`}
              owner={owner}
              variant="visual-only"
            />,
          ]
        : [];
    }),
  );
  const cleanSegments = segmentCleanTurn(
    (foldable && !isExpanded
      ? finals
      : foldable
        ? expandedMessages
        : [...intermediates, ...finals]
    ).filter((message) => message !== trailingTimer),
  );
  const agentSentRows = useChatAgentSentRunRows(
    cleanSegments.map((segment) =>
      segment.kind === 'message' && segment.message.role === 'user'
        ? segment.message
        : null,
    ),
  );
  const lastCleanSegment = cleanSegments[cleanSegments.length - 1];
  const liveRun =
    !complete && lastCleanSegment?.kind === 'steps'
      ? lastCleanSegment
      : undefined;
  const shownMessages = [...intermediates, ...finals].filter(
    (message) => message !== trailingTimer,
  );
  const lastParts = shownMessages[shownMessages.length - 1]?.parts ?? [];
  const lastPart = lastParts[lastParts.length - 1];
  const stepShimmersOnScreen =
    lastPart !== undefined &&
    ((lastPart.kind === 'tool_use' &&
      !(isRecord(lastPart.data) && lastPart.data.result != null)) ||
      lastPart.kind === 'thinking');
  const liveLineInSteps = !groupToolCalls && lastCleanSegment?.kind === 'steps';
  const turnPaused = isTurnTimerPaused({
    pausedAt: timer.pausedAt,
    resumedAt: timer.resumedAt,
  });
  const liveLineAfterSteps =
    groupToolCalls &&
    !showStarting &&
    workingSlot == null &&
    liveRun === undefined &&
    !turnPaused;
  const lineKeyAfter = (index: number): string =>
    `clean-run-after-${index === 0 ? 'start' : cleanSegments[index - 1].key}`;
  const timerRowHoldsNoLine = groupToolCalls || liveLineInSteps || turnPaused;
  const thinkingDue = useLiveThinkingDue(
    !complete && !turnPaused && !stepShimmersOnScreen,
  );
  const liveLine =
    !complete &&
    (groupToolCalls
      ? liveLineAfterSteps
      : thinkingDue || (workingStatus !== null && !stepShimmersOnScreen)) ? (
      <ChatToolStepGroup
        key={
          groupToolCalls
            ? lineKeyAfter(cleanSegments.length)
            : `clean-live-${lastCleanSegment?.key ?? 'start'}`
        }
        summary=""
        inset={liveLineInSteps || groupToolCalls}
        live={cleanLiveActivity(undefined, workingStatus, approvalWait)}
      />
    ) : null;
  const readAloud =
    complete && replyCopyText.trim() !== '' ? (
      <TurnReadAloudAction
        key={`${turnGroup.userMessageId}:read-aloud`}
        readKey={turnGroup.userMessageId}
        text={replyCopyText}
      />
    ) : null;
  const textDrawing = useTurnTextDrawing();
  const fallbackCopy =
    planCopy !== undefined ? (
      <PlanCopyAction
        key={turnGroup.userMessageId}
        state={planCopy}
        appearance="footer"
        dataTestId="turn-copy-plan"
      />
    ) : complete && replyCopyText.trim() !== '' ? (
      <ChatCopyAction
        key={turnGroup.userMessageId}
        text={replyCopyText}
        dataTestId="turn-copy-message"
      />
    ) : undefined;
  const actions = actionSlot ? (
    <TurnFooterReveal
      completed={complete}
      completionStatus={outcome}
      alwaysVisible={true}
      data-testid="chat-turn-action-slot"
    >
      {actionSlot}
    </TurnFooterReveal>
  ) : undefined;

  return (
    <ToolTurnSettledContext.Provider
      value={outcomeEvidence.settled && outcomeEvidence.resultsComplete}
    >
      <ToolApprovalWaitProvider value={approvalWait}>
        <div
          className="flex flex-col gap-2"
          data-testid="chat-turn-group"
          data-chat-turn-group={turnGroup.userMessageId}
          onMouseEnter={reportTurnPointerEnter}
          onMouseLeave={reportTurnPointerLeave}
          onFocus={reportTurnFocus}
          onBlur={reportTurnBlur}
        >
          {leading.map((message) => (
            <ChatMessageView
              key={message.messageId}
              message={message}
              appIcon={appIcon}
            />
          ))}
          {turnGroup.wake ? (
            <WakeTurnBoundary
              taskLabel={turnGroup.wake.taskLabel}
              event={turnGroup.wake.event === true}
              scheduled={turnGroup.wake.scheduled === true}
              toolsLoaded={turnGroup.wake.toolsLoaded === true}
              peerMessage={turnGroup.wake.peerMessage === true}
              onShowSpawningTurn={
                (spawningToolUseId !== undefined ||
                  spawningUserMessageId !== undefined) &&
                onShowSpawningCall
                  ? (): void =>
                      onShowSpawningCall({
                        toolUseId: spawningToolUseId,
                        userMessageId: spawningUserMessageId,
                      })
                  : undefined
              }
            />
          ) : (
            user && (
              <ChatMessageView
                message={user}
                appIcon={appIcon}
                outputlessAutoResume={outputlessAutoResume}
              />
            )
          )}

          {!complete ? (
            <TurnWorkHeader
              starting={showStarting}
              keepInitialStart={includeSubmissionTime}
              setup={startingSetup}
              key={runId ?? turnGroup.userMessageId}
              startedAt={timer.startedAt}
              finishedAt={null}
              pausedAt={timer.pausedAt}
              resumedAt={timer.resumedAt}
              accumulatedPausedDurationMs={timer.accumulatedPausedDurationMs}
              live
              trailing={showStarting ? undefined : actionSlot}
              dataTestId={
                showStarting ? 'turn-starting-status' : 'turn-work-header'
              }
            />
          ) : (
            !foldable && (
              <TurnWorkHeader
                live={false}
                completionStatus={outcome}
                dataTestId="turn-work-header"
                {...(timer.elapsedMs === undefined
                  ? {}
                  : { elapsedMs: timer.elapsedMs })}
              />
            )
          )}

          <AgentSentRunsProvider
            rows={agentSentRows}
            messageText={chatAgentSentRunText}
          >
            {foldable && (
              <CollapsedTurnSummary
                summary={summary}
                isExpanded={isExpanded}
                onToggle={() => setCollapsed((value) => !value)}
                completionStatus={outcome}
                outcomes={outcomes}
                recoveredFailed={recoveredFailed}
                outcomeSteps={outcomeSteps}
                onJumpToOutcome={onJumpToOutcome}
                {...(timer.elapsedMs === undefined
                  ? {}
                  : { elapsedMs: timer.elapsedMs })}
              />
            )}
            {[...cleanSegments, null].map((segment, index) => {
              if (segment === null) return liveLineAfterSteps ? liveLine : null;
              if (segment.kind === 'message') {
                return (
                  <ChatMessageView
                    key={segment.key}
                    message={segment.message}
                    appIcon={appIcon}
                  />
                );
              }
              const steps = segment.messages.map(({ key, message }) => (
                <ChatMessageView
                  key={key}
                  message={message}
                  appIcon={appIcon}
                />
              ));
              if (!groupToolCalls) {
                return (
                  <div
                    key={`clean-steps-${segment.key}`}
                    className={STEP_GROUP_BODY_CLASS}
                    data-testid="chat-tool-step-detailed"
                  >
                    {steps}
                    {segment === lastCleanSegment &&
                      liveLineInSteps &&
                      liveLine}
                  </div>
                );
              }
              const done = describeCleanTurnSteps(segment, outcomeEvidence);
              const liveHere = segment === liveRun;
              const holdsRevealedCall =
                revealRequest !== undefined &&
                segment.messages.some(({ message }) =>
                  (message.parts ?? []).some(
                    (part) =>
                      (part.kind === 'tool_use' || part.kind === 'agent') &&
                      isRecord(part.data) &&
                      part.data.toolUseId === revealRequest.toolUseId,
                  ),
                );
              return (
                <ChatToolStepGroup
                  key={lineKeyAfter(index)}
                  summary={done.label}
                  failedCount={done.failed}
                  blockedCount={done.blocked}
                  thoughtsOnly={done.thoughtsOnly}
                  interruptedCount={done.interrupted}
                  icon={done.icon}
                  openRequest={holdsRevealedCall ? revealRequest : undefined}
                  live={cleanLiveActivity(
                    segment,
                    workingStatus,
                    approvalWait,
                    liveHere,
                  )}
                >
                  {steps}
                </ChatToolStepGroup>
              );
            })}
            {foldable && !isExpanded && visualHost && collapsedVisuals}
          </AgentSentRunsProvider>

          <TurnAgentArtifacts
            messages={assistantMessages}
            receipts={agentArtifacts}
          />

          <TurnFiles
            messages={assistantMessages}
            retained={turnGroup.files}
            complete={complete}
            latest={latest}
            turnId={turnGroup.userMessageId}
          />

          <TurnHoverScope>
            {!showStarting && showTrailingTimer && (
              <ChatMessageView
                key={trailingTimer.messageId}
                message={trailingTimer}
                appIcon={appIcon}
                {...(inTimerRow
                  ? {
                      turnTimerStampAccessory: feedback,
                      turnTimerTrailing: actions,
                    }
                  : {})}
                turnTimerHostTurnGap={workingSlot == null}
                turnTimerOutcomeInHeader={complete}
                turnTimerLiveLine={timerRowHoldsNoLine ? null : liveLine}
                {...(inTimerRow && complete
                  ? planCopy !== undefined
                    ? { turnTimerPlanCopy: planCopy }
                    : { turnTimerCopyText: replyCopyText }
                  : {})}
                {...(inTimerRow && readAloud !== null
                  ? { turnTimerReadAloud: readAloud }
                  : {})}
                {...(outcome === undefined
                  ? {}
                  : { turnTimerCompletionStatus: outcome })}
              />
            )}

            {!showStarting &&
              !(groupToolCalls && liveRun !== undefined) &&
              workingSlot}

            {!inTimerRow &&
              (actions || feedback || (fallbackCopy && !textDrawing)) &&
              !!complete && (
                <TurnFooterRow
                  variant="actions"
                  data-testid="chat-turn-actions"
                >
                  <>
                    {textDrawing ? null : fallbackCopy}
                    {textDrawing ? null : readAloud}
                    <TurnFooterReveal
                      completed={complete}
                      completionStatus={outcome}
                      alwaysVisible
                    >
                      <span className="flex items-center gap-0.5 pointer-coarse:gap-4">
                        {feedback}
                        {actions}
                      </span>
                    </TurnFooterReveal>
                  </>
                </TurnFooterRow>
              )}
          </TurnHoverScope>
        </div>
      </ToolApprovalWaitProvider>
    </ToolTurnSettledContext.Provider>
  );
}

function reportTurnPointerEnter(event: MouseEvent<HTMLElement>): void {
  setTurnHover(event.currentTarget, 'pointer', true);
}

function reportTurnPointerLeave(event: MouseEvent<HTMLElement>): void {
  setTurnHover(event.currentTarget, 'pointer', false);
}

function reportTurnFocus(event: FocusEvent<HTMLElement>): void {
  setTurnHover(event.currentTarget, 'focus', true);
}

function reportTurnBlur(event: FocusEvent<HTMLElement>): void {
  const next = event.relatedTarget;
  if (next instanceof Node && event.currentTarget.contains(next)) return;
  setTurnHover(event.currentTarget, 'focus', false);
}

function replyTextOf(message: RemoteControlChatMessage): string {
  if (message.text.trim() !== '') return message.text;
  return (message.parts ?? [])
    .flatMap((part) => {
      const data: unknown = part.data;
      return part.kind === 'text' &&
        typeof data === 'object' &&
        data !== null &&
        'text' in data &&
        typeof data.text === 'string'
        ? [data.text]
        : [];
    })
    .join('\n\n');
}

export function readTurnHeader(
  messages: readonly RemoteControlChatMessage[],
  lastFinal: RemoteControlChatMessage | undefined,
  submission?: ChatPromptTiming,
  hostPromptAt?: number,
): {
  timerData: unknown;
  turnSettled: boolean;
  recordedEnd: TurnTerminalStatus | undefined;
  timer: ReturnType<typeof readTurnHeaderTimer>;
  timerId: string | undefined;
  runId: string | undefined;
} {
  const timerMessages = messages.filter((message) =>
    message.parts?.some((part) => part.kind === 'turn_timer'),
  );
  const currentTimer = timerMessages[timerMessages.length - 1];
  const timerMessage = currentTimer ?? lastFinal;
  const timerData = timerMessage?.parts?.find(
    (part) => part.kind === 'turn_timer',
  )?.data;
  const turnSettled =
    isRecord(timerData) && typeof timerData.completedAt === 'number';
  const endReason = isRecord(timerData) ? timerData.endReason : undefined;
  const recordedEnd =
    timerMessage?.status === 'failed' || timerMessage?.status === 'cancelled'
      ? timerMessage.status
      : endReason === 'failed' ||
          endReason === 'cancelled' ||
          endReason === 'interrupted'
        ? endReason
        : undefined;
  const timerId = currentTimer?.messageId;
  const resumed =
    timerMessages.length > 1 ||
    (isRecord(timerData) && timerData.resumedTurnTimer === true);
  return {
    timerData,
    turnSettled,
    recordedEnd,
    timerId,
    runId: resumed ? timerId : undefined,
    timer: readTurnHeaderTimer(
      timerData,
      resumed ? undefined : submission,
      hostPromptAt,
    ),
  };
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function readTurnHeaderTimer(
  data: unknown,
  submission?: ChatPromptTiming,
  hostPromptAt?: number,
): {
  startedAt?: number;
  pausedAt?: number;
  resumedAt?: number;
  accumulatedPausedDurationMs?: number;
  elapsedMs?: number;
} {
  const submittedAt = submission?.startedAt;
  if (data === undefined && submittedAt !== undefined && submittedAt > 0)
    return { startedAt: submittedAt };
  if (!isRecord(data)) return {};
  const hostStart = readNumber(data.startedAt);
  const startedAt = turnHeaderStartedAt(hostStart, submittedAt);
  const hostOrigin =
    hostPromptAt !== undefined && hostPromptAt > 0
      ? Math.min(hostPromptAt, hostStart ?? hostPromptAt)
      : hostStart;
  let offset = 0;
  if (hostOrigin !== undefined && submission && submission.startedAt > 0) {
    if (hostOrigin < submission.startedAt) {
      offset = submission.startedAt - hostOrigin;
    } else if (
      submission.acknowledgedAt !== undefined &&
      hostOrigin > submission.acknowledgedAt
    ) {
      offset = submission.acknowledgedAt - hostOrigin;
    }
  }
  const localTime = (value: unknown): number | undefined => {
    const time = readNumber(value);
    return time === undefined ? undefined : time + offset;
  };
  const completedAt = localTime(data.completedAt);
  const pausedAt = localTime(data.pausedAt);
  const resumedAt = localTime(data.resumedAt);
  const pausedMs = readNumber(data.accumulatedPausedDurationMs);
  const elapsedSecond =
    completedAt === undefined
      ? null
      : getElapsedSecond(startedAt, completedAt, pausedAt, resumedAt, pausedMs);
  return {
    startedAt,
    pausedAt,
    resumedAt,
    accumulatedPausedDurationMs: pausedMs,
    elapsedMs: elapsedSecond === null ? undefined : elapsedSecond * 1000,
  };
}

export const TurnGroupView = memo(function TurnGroupView(
  props: TurnGroupViewProps,
): JSX.Element {
  return (
    <TurnTextDrawingScope>
      <TurnGroupViewImpl {...props} />
    </TurnTextDrawingScope>
  );
});
