import {
  LiveShareQuoteReference,
  LiveShareRoomAttachedReference,
} from '@canopy/ui-app/sharing';
import { parseLiveShareQuoteMarker } from '@canopy/protocol/untrusted-quote';
import { useLiveShareCommentActions } from '@/live-share/live-share-comments';
import {
  AgentSentTitle,
  useAgentSentBotTint,
  useAgentSentReceivingContext,
  type AgentSentReceivingContext,
} from '@canopy/ui-shared';
import { memo, useCallback, type JSX } from 'react';
import type {
  ChatTurnPhase,
  SettingsHeldChange,
} from '@canopy/desktop-shared/types';
import {
  QueuedMessageActions,
  QueuedMessageContent,
  QueuedWatcherRow,
  queuedMessageHeldElsewhereReason,
  type QueuedMessageHeldOn,
} from '@canopy/ui-shared';
import { ScheduleIcon } from '@canopy/ui-shared/icons';
import { CHAT_META_TEXT_CLASS } from '@canopy/ui-shared/components/chat';
import {
  BubbleCopyBadge,
  Button,
  steeringRequestPresentation,
  MessageEditSurface,
  Stack,
} from '@canopy/ui-shared/components';
import type { QueuedChatMessage } from '@/stores/chatStore';
import { MessageAttachments } from './MessageAttachments';
import { WatcherFiredTitle } from './WatcherFiredTitle';
import { CollapsibleUserMessageContent } from './CollapsibleUserMessageContent';
import { QueuedMessageEditFailureBanner } from './QueuedMessageEditFailureBanner';
import { formatScheduledSendLabel } from '@/lib/worktreeSessionPromptAutomations';
import {
  SUBAGENT_REFERENCE_PREFIX,
  SubagentReferenceAttachment,
  splitSubagentReference,
} from '@canopy/ui-shared/components';

/**
 * Scheduled-message descriptor. When present, the bubble renders the derived
 * one-time `worktree_session_prompt` scheduled-send variant (a single
 * "Sends 6:00 PM" row over the prompt, clamped like a sent message) with the
 * shared scheduled footer (Change time, Cancel schedule, Send now) routed to
 * the automation-backed handlers rather than the chat-queue handlers.
 * Recurring automations never render as a bubble; they surface as
 * `ScheduledAutomationsNotice` above the composer.
 */
export interface ScheduledMessageBubbleDescriptor {
  automationId: string;
  activityName: string;
  scheduledAt: string;
  /** While true, the Send now action is mid-flight (runNow + disable). */
  running?: boolean;
  /**
   * The chat's foreground turn is streaming or dispatching, so Send now queues
   * behind it without a confirmation. Separate from `running`.
   */
  turnRunning?: boolean;
  onEdit?: () => void;
  onClear: () => void;
  onSendNow: () => void;
  /**
   * CAN-5782: the message is read-only here because other schedules share
   * its workflow; it has no Edit and links to that Workflow page instead.
   */
  onOpenWorkflow?: () => void;
}

interface QueuedMessageBubbleProps {
  receivingContext?: AgentSentReceivingContext;
  message: QueuedChatMessage;
  index: number;
  onClear?: (index: number) => void;
  /** Moves this queued message one slot earlier in the queue. */
  onMoveUp?: () => void;
  /** Moves this queued message one slot later in the queue. */
  onMoveDown?: () => void;
  /** Interrupt: stops the running turn so this message sends now. */
  onForce?: (index: number) => void;
  /** Retry a send that failed, for example a Claude terminal launch. */
  onRetry?: (index: number) => void;
  /** Start a message that waits on something other than a running turn. */
  onRunNow?: (index: number) => void;
  onSteer?: (index: number) => void;
  steeringSupported?: boolean;
  /** Settings that wait for live background work; see `QueuedMessageActions`. */
  settingsHeld?: readonly SettingsHeldChange[];
  /**
   * Opens the editor. `message` identifies the target so the store can
   * resolve it again if the queue advanced since this bubble rendered.
   */
  onEdit?: (index: number, message: QueuedChatMessage) => void;
  /** Head-row gate for Interrupt, Retry and Run now. */
  canForce?: boolean;
  /**
   * Host-reported turn phase of the chat. Steer and Interrupt render only in
   * `foreground`; `undefined` keeps the pre-phase rule for older hosts.
   */
  turnPhase?: ChatTurnPhase;
  /**
   * True when a queued or scheduled message in this tab is being edited (in
   * the composer's place). Hides Edit, since only one editor can be open, and
   * a queued row's Interrupt so the user can't bypass the queue while an edit
   * is pending.
   */
  anyEditing?: boolean;
  /**
   * When provided, render the scheduled-automation variant of the bubble and
   * route actions to the automation handlers instead of the chat queue.
   */
  scheduled?: ScheduledMessageBubbleDescriptor;
  /** This desktop controls the computer holding the row (CAN-7947). */
  heldOn?: QueuedMessageHeldOn;
}

export const QueuedMessageBubble = memo(function QueuedMessageBubble({
  message,
  receivingContext: explicitContext,
  index,
  onClear,
  onMoveUp,
  onMoveDown,
  onForce,
  onRetry,
  onRunNow,
  onSteer,
  steeringSupported = false,
  settingsHeld,
  onEdit,
  canForce = false,
  turnPhase,
  anyEditing = false,
  scheduled,
  heldOn,
}: QueuedMessageBubbleProps): JSX.Element {
  const receivingContext = useAgentSentReceivingContext(explicitContext);
  const agentSent = message.agentSent ?? message.dispatchOptions?.agentSent;
  const botTint = useAgentSentBotTint(agentSent);
  const referenceSplit = message.text.startsWith(
    `${SUBAGENT_REFERENCE_PREFIX} `,
  )
    ? splitSubagentReference(message.text)
    : null;
  const attachedSubagentReference = referenceSplit?.reference
    ? { title: referenceSplit.reference.title, body: referenceSplit.body }
    : null;
  // A delegate's steering request arrives as a hidden instruction block; show
  // the request and its sender instead.
  const steeringRequest = steeringRequestPresentation(message.text);
  // An attached live share message's marker reads as its chip (CAN-10119).
  const quote =
    agentSent || attachedSubagentReference
      ? null
      : parseLiveShareQuoteMarker(message.text);
  const liveShareActions = useLiveShareCommentActions();
  const visibleText =
    steeringRequest?.text ??
    attachedSubagentReference?.body ??
    quote?.rest ??
    message.text;
  const paragraphs = visibleText.split(/\n{2,}/);
  const isScheduled = scheduled !== undefined;
  // Host-mirror rows carry the marker directly; renderer-local rows carry it
  // inside their queued dispatch options.
  const watcherFired =
    message.watcherFired ?? message.dispatchOptions?.watcherFired;

  const copyText = [
    ...(message.fileReferences?.map((file) => `@${file.displayPath}`) ?? []),
    ...(message.attachmentPaths?.map((p) => `[attachment: ${p}]`) ?? []),
    visibleText,
  ]
    .filter(Boolean)
    .join('\n');

  const handleForce = useCallback((): void => {
    onForce?.(index);
  }, [index, onForce]);

  const handleRetry = useCallback((): void => {
    onRetry?.(index);
  }, [index, onRetry]);

  const handleRunNow = useCallback((): void => {
    onRunNow?.(index);
  }, [index, onRunNow]);

  const handleSteer = useCallback((): void => {
    onSteer?.(index);
  }, [index, onSteer]);

  const handleEdit = useCallback((): void => {
    if (scheduled) {
      scheduled.onEdit?.();
      return;
    }
    onEdit?.(index, message);
  }, [index, message, onEdit, scheduled]);

  const handleClear = useCallback((): void => {
    if (scheduled) {
      scheduled.onClear();
      return;
    }
    onClear?.(index);
  }, [index, onClear, scheduled]);

  const scheduledLabel = scheduled
    ? formatScheduledSendLabel(scheduled.scheduledAt)
    : null;

  const messageParagraphs = (
    <div className="flex flex-col gap-2 break-words">
      {paragraphs.map((paragraph, paragraphIndex) => (
        <p key={`${index}-${paragraphIndex}`} className="whitespace-pre-wrap">
          {paragraph}
        </p>
      ))}
    </div>
  );

  // A message carrying an attached live share message isn't edited in
  // place: the editor is plain text, without the chip or its send checks.
  // Cancelling it and sending again goes through the composer.
  const showEdit =
    quote === null &&
    (isScheduled
      ? !anyEditing &&
        scheduled.onEdit !== undefined &&
        scheduled.onOpenWorkflow === undefined
      : !message.pendingSend &&
        !message.editLocked &&
        Boolean(onEdit) &&
        message.queuedHookQueueId === undefined &&
        !anyEditing);
  // Only the computer holding the row can send it (CAN-7947).
  const heldElsewhere = isScheduled
    ? undefined
    : queuedMessageHeldElsewhereReason(message.waitingReason, heldOn);
  const canSendHere = canForce && heldElsewhere === undefined;
  const showInterrupt =
    !isScheduled &&
    !message.pendingSend &&
    Boolean(canSendHere && onForce) &&
    !anyEditing;
  const showRetry = !isScheduled && canSendHere && Boolean(onRetry);
  const showRunNow = !isScheduled && canSendHere && Boolean(onRunNow);

  const footer = (
    <QueuedMessageActions
      placement="footer"
      variant="badge"
      turnPhase={isScheduled ? undefined : turnPhase}
      onSteer={onSteer ? handleSteer : undefined}
      onInterrupt={showInterrupt ? handleForce : undefined}
      onRetry={showRetry ? handleRetry : undefined}
      onRunNow={showRunNow ? handleRunNow : undefined}
      runNowUnavailableReason={heldElsewhere}
      // Like Retry, only the head row explains a hold.
      retryBlockedReason={
        !isScheduled && canForce ? message.retryBlockedReason : undefined
      }
      steeringSupported={steeringSupported}
      steerBlockedByCapabilityChange={message.steerBlockedByCapabilityChange}
      // A row behind a turn its worktree's setup holds keeps Edit and
      // Clear; Run now waits for that turn.
      forceLocked={
        !isScheduled && message.forceLocked === true ? true : undefined
      }
      settingsHeld={isScheduled ? undefined : settingsHeld}
      pending={!isScheduled && message.pendingSend === true}
      anyEditing={!isScheduled && anyEditing}
      scheduled={
        scheduled
          ? {
              occurrenceKey: `${scheduled.automationId}:${scheduled.scheduledAt}`,
              sendTimeLabel: scheduledLabel,
              onChangeTime: showEdit ? handleEdit : undefined,
              onCancelSchedule: handleClear,
              onSendNow: scheduled.onSendNow,
              turnRunning: scheduled.turnRunning === true,
              sendNowBusy: scheduled.running === true,
            }
          : undefined
      }
    />
  );

  // A fired watcher waits as the quiet row it becomes, not an info bubble
  // (chat-blocks.md, Watchers). A message with a sender keeps its bubble and
  // sender title, as the transcript does.
  if (watcherFired && !agentSent && !isScheduled) {
    return (
      <QueuedWatcherRow
        watcherFired={watcherFired}
        text={message.text}
        reason={message.reason}
        waitingReason={message.waitingReason}
        onCancel={onClear || scheduled ? handleClear : undefined}
        pending={message.pendingSend === true}
        footer={footer}
      />
    );
  }

  return (
    <div
      className={
        attachedSubagentReference || quote
          ? 'flex flex-col items-end'
          : 'flex justify-end'
      }
      data-testid="queued-message-bubble"
    >
      {attachedSubagentReference ? (
        <SubagentReferenceAttachment title={attachedSubagentReference.title} />
      ) : null}
      {quote ? (
        <div className="flex gap-1.5 pb-1">
          {quote.quotedCommentId !== null && (
            <LiveShareQuoteReference
              authorName={
                liveShareActions?.quotedAuthor?.(quote.quotedCommentId) ?? null
              }
            />
          )}
          {quote.roomCommentIds.length > 0 && (
            <LiveShareRoomAttachedReference
              count={quote.roomCommentIds.length}
            />
          )}
        </div>
      ) : null}
      {/*
        `min-w-0` is load-bearing: as a flex item this bubble's automatic
        minimum size is its content's min-content width, so a single
        unbreakable token (a pasted URL) would size the box wider than the
        row and `justify-end` would push the excess off the panel's left
        edge, where the transcript viewport's overflow-x-hidden clips it.
        The inner `break-words` can only wrap once the box is constrained.
      */}
      <div className="group relative min-w-0 max-w-full">
        <Stack gap="tight">
          <MessageEditSurface
            onEdit={showEdit ? handleEdit : undefined}
            tone={
              watcherFired || steeringRequest?.variant === 'info'
                ? 'info'
                : botTint
                  ? 'bot'
                  : 'default'
            }
            botColor={botTint}
          >
            {/* A scheduled row's Change time and Cancel schedule sit in its
                footer at rest, so its corner keeps only Copy. */}
            <QueuedMessageActions
              placement="corner"
              variant="badge"
              cornerLeading={<BubbleCopyBadge copyText={copyText} />}
              onMoveUp={!isScheduled ? onMoveUp : undefined}
              onMoveDown={!isScheduled ? onMoveDown : undefined}
              onEdit={showEdit && !isScheduled ? handleEdit : undefined}
              onCancel={onClear && !isScheduled ? handleClear : undefined}
              editLocked={!isScheduled && message.editLocked === true}
              anyEditing={!isScheduled && anyEditing}
              pending={message.pendingSend === true}
              editLabel="Edit queued message"
              cancelLabel="Clear queued message"
            />
            <QueuedMessageContent
              label={
                isScheduled ? (
                  <div
                    data-testid="scheduled-message-send-label"
                    className={`flex items-center gap-1 ${CHAT_META_TEXT_CLASS}`}
                  >
                    <ScheduleIcon size="sm" className="shrink-0" />
                    <span>
                      {scheduledLabel ? `Sends ${scheduledLabel}` : 'Scheduled'}
                    </span>
                    {scheduled?.onOpenWorkflow ? (
                      <Button
                        variant="link"
                        data-testid="scheduled-message-open-workflow"
                        onClick={scheduled.onOpenWorkflow}
                      >
                        Open workflow
                      </Button>
                    ) : null}
                  </div>
                ) : undefined
              }
              heading={
                !isScheduled ? (
                  <>
                    {agentSent && (
                      <AgentSentTitle
                        agentSent={agentSent}
                        receivingContext={receivingContext}
                      />
                    )}
                    {watcherFired ? (
                      <WatcherFiredTitle watcherFired={watcherFired} />
                    ) : (
                      steeringRequest?.title
                    )}
                  </>
                ) : undefined
              }
              reason={isScheduled ? undefined : message.reason}
              waitingReason={isScheduled ? undefined : message.waitingReason}
              {...(!isScheduled && message.heldRemoteSenderLabel
                ? { senderLabel: message.heldRemoteSenderLabel }
                : {})}
              {...(!isScheduled && heldOn ? { heldOn } : {})}
              {...(!isScheduled && message.steerRefusal
                ? { steerRefusal: message.steerRefusal }
                : {})}
            >
              {isScheduled ? (
                // Keep the sent bubble's clamp for long scheduled prompts.
                <CollapsibleUserMessageContent>
                  {messageParagraphs}
                </CollapsibleUserMessageContent>
              ) : (
                messageParagraphs
              )}
            </QueuedMessageContent>
          </MessageEditSurface>
          <MessageAttachments attachmentPaths={message.attachmentPaths} />
          {!isScheduled && <QueuedMessageEditFailureBanner message={message} />}
        </Stack>
        {footer}
      </div>
    </div>
  );
});
