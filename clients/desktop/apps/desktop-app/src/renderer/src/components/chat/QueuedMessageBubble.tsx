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
import {
  CHAT_META_TEXT_CLASS,
  type ScheduledMessageFooterDescriptor,
} from '@canopy/ui-shared/components/chat';
import {
  BubbleCopyBadge,
  Button,
  steeringRequestPresentation,
  MessageEditSurface,
  Stack,
} from '@canopy/ui-shared/components';
import { queuedMessageRetryBlock } from '@canopy/ui-shared/lib/queued-message-force';
import type { QueuedChatMessage } from '@/stores/chatStore';
import { MessageAttachments } from './MessageAttachments';
import { WatcherFiredTitle } from './WatcherFiredTitle';
import { CollapsibleUserMessageContent } from './CollapsibleUserMessageContent';
import { QueuedMessageEditFailureBanner } from './QueuedMessageEditFailureBanner';
import {
  formatScheduledSendLabel,
  type UnsentScheduledMessage,
} from '@/lib/worktreeSessionPromptAutomations';
import {
  SUBAGENT_REFERENCE_PREFIX,
  SubagentReferenceAttachment,
  splitSubagentReference,
} from '@canopy/ui-shared/components';

interface ScheduledMessageBubbleDescriptor {
  automationId: string;
  activityName: string;
  scheduledAt: string;
  running?: boolean;
  turnRunning?: boolean;
  onEdit?: () => void;
  onClear: () => void;
  onSendNow: () => void;
  onOpenWorkflow?: () => void;
  waitingLabel?: string;
  unsent?: UnsentScheduledMessage;
}

const UNSENT_STATUS = {
  paused: 'Paused before it finished sending',
  not_sent: 'Not sent',
  maybe_sent: 'May already be in the chat',
  unknown: 'Not known if it was sent',
} as const;

function scheduledStatus(
  unsent: UnsentScheduledMessage | undefined,
  waitingLabel: string | undefined,
  time: string | null,
): string {
  if (unsent?.state === 'sending') return 'Sending';
  const status = unsent ? UNSENT_STATUS[unsent.state] : waitingLabel;
  if (status === undefined) return time ? `Sends ${time}` : 'Scheduled';
  return time ? `${status}. It was due ${time}` : status;
}

function unsentReason(unsent: UnsentScheduledMessage): string | undefined {
  if (unsent.state === 'sending') return undefined;
  if (unsent.state === 'paused')
    return 'Its run was paused when the app closed. Resume the run to send this message, or cancel it.';
  return 'reason' in unsent && unsent.reason
    ? unsent.reason
    : 'No reason was recorded.';
}

function endedDelivery(
  unsent: UnsentScheduledMessage | undefined,
): ScheduledMessageFooterDescriptor['delivery'] {
  return unsent?.state === 'sending' || unsent?.state === 'paused'
    ? undefined
    : unsent?.state;
}

interface QueuedMessageBubbleProps {
  receivingContext?: AgentSentReceivingContext;
  message: QueuedChatMessage;
  index: number;
  onClear?: (index: number) => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onForce?: (index: number) => void;
  onRetry?: (index: number) => void;
  onRunNow?: (index: number) => void;
  onStartNow?: (index: number) => void;
  onSteer?: (index: number) => void;
  steeringSupported?: boolean;
  settingsHeld?: readonly SettingsHeldChange[];
  onEdit?: (index: number, message: QueuedChatMessage) => void;
  canForce?: boolean;
  turnPhase?: ChatTurnPhase;
  anyEditing?: boolean;
  scheduled?: ScheduledMessageBubbleDescriptor;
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
  onStartNow,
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
  const steeringRequest = steeringRequestPresentation(message.text);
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

  const handleStartNow = useCallback((): void => {
    onStartNow?.(index);
  }, [index, onStartNow]);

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
  const showStartNow = !isScheduled && canSendHere && Boolean(onStartNow);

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
      onStartNow={showStartNow ? handleStartNow : undefined}
      retryBlockedReason={
        !isScheduled && canForce ? queuedMessageRetryBlock(message) : undefined
      }
      steeringSupported={steeringSupported}
      steerBlockedByCapabilityChange={message.steerBlockedByCapabilityChange}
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
              sendTimeLabel: scheduled.unsent ? null : scheduledLabel,
              onChangeTime: showEdit ? handleEdit : undefined,
              onCancelSchedule: handleClear,
              onSendNow: scheduled.onSendNow,
              turnRunning: scheduled.turnRunning === true,
              sendNowBusy:
                scheduled.running === true ||
                scheduled.unsent?.state === 'sending' ||
                scheduled.unsent?.state === 'paused',
              delivery: endedDelivery(scheduled.unsent),
            }
          : undefined
      }
    />
  );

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
                      {scheduledStatus(
                        scheduled?.unsent,
                        scheduled?.waitingLabel,
                        scheduledLabel,
                      )}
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
              reason={
                isScheduled
                  ? scheduled.unsent && unsentReason(scheduled.unsent)
                  : message.reason
              }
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
