import { Stack } from '../../primitives/Stack';
import type { AgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  AgentSentTitle,
  type AgentSentReceivingContext,
} from './AgentSentTitle';
import { useAgentSentReceivingContext } from './AgentSentReceivingContext';
import { memo, type JSX, type ReactNode } from 'react';
import type {
  ChatTurnPhase,
  ChatWatcherFiredInfo,
  QueuedMessageRetryBlockedReason,
  QueuedMessageSteerRefusal,
  QueuedMessageWaitingReason,
  SettingsHeldChange,
} from '@canopy/protocol/remote-control/shell';
import { queuedMessageRetryBlock } from '../../lib/queued-message-force';
import { QueuedMessageActions } from './QueuedMessageActions';
import {
  QueuedMessageContent,
  queuedMessageHeldElsewhereReason,
  type QueuedMessageHeldOn,
} from './QueuedMessageReason';
import { hostMessagePresentation } from './SteeringRequestTitle';
import { QueuedWatcherRow } from './QueuedWatcherRow';
import {
  MessageEditSurface,
  type MessageEditHandler,
} from './MessageEditEntry';

export {
  QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP,
  QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP_TITLE,
  QUEUED_MESSAGE_RETRY_BLOCKED_TOOLTIPS,
} from './QueuedMessageActions';

export interface QueuedMessageBubbleMessage {
  readonly agentSent?: AgentSentInfo;
  readonly id: string;
  readonly text: string;
  readonly watcherFired?: ChatWatcherFiredInfo;
  readonly reason?: string;
  readonly waitingReason?: QueuedMessageWaitingReason;
  readonly heldRemoteSenderLabel?: string;
  readonly steerRefusal?: QueuedMessageSteerRefusal;
  readonly editLocked?: boolean;
  readonly editLockAdvisory?: boolean;
  readonly forceLocked?: boolean;
  readonly retryBlockedReason?: QueuedMessageRetryBlockedReason;
  readonly heldUntilRetry?: boolean;
  readonly steerBlockedByCapabilityChange?: boolean;
  readonly restartHeldChanges?: readonly SettingsHeldChange[];
}

export interface QueuedMessageBubbleProps {
  readonly receivingContext?: AgentSentReceivingContext;
  readonly message: QueuedMessageBubbleMessage;
  readonly attachment?: ReactNode;
  readonly onCancel?: () => void;
  readonly onEdit?: MessageEditHandler;
  readonly onMoveUp?: () => void;
  readonly onMoveDown?: () => void;
  readonly onForce?: () => void;
  readonly onSteer?: () => void;
  readonly onRetry?: () => void;
  readonly onRunNow?: () => void;
  readonly onStartNow?: () => void;
  readonly steeringSupported?: boolean;
  readonly turnPhase?: ChatTurnPhase;
  readonly heldOn?: QueuedMessageHeldOn;
}

export const QueuedMessageBubble = memo(function QueuedMessageBubble({
  message,
  receivingContext: explicitContext,
  attachment,
  onCancel,
  onEdit,
  onMoveUp,
  onMoveDown,
  onForce,
  onSteer,
  onRetry,
  onRunNow,
  onStartNow,
  steeringSupported = false,
  turnPhase,
  heldOn,
}: QueuedMessageBubbleProps): JSX.Element {
  const heldElsewhere = queuedMessageHeldElsewhereReason(
    message.waitingReason,
    heldOn,
  );
  const receivingContext = useAgentSentReceivingContext(explicitContext);
  const steeringRequest = hostMessagePresentation(
    message.text,
    undefined,
    'block',
    message.watcherFired,
  );
  const paragraphs = (steeringRequest?.text ?? message.text).split(/\n{2,}/);
  const editHandler = message.editLocked ? undefined : onEdit;
  const footer = (
    <QueuedMessageActions
      placement="footer"
      turnPhase={turnPhase}
      onSteer={onSteer}
      onInterrupt={heldElsewhere ? undefined : onForce}
      onRetry={heldElsewhere ? undefined : onRetry}
      onRunNow={heldElsewhere ? undefined : onRunNow}
      runNowUnavailableReason={heldElsewhere}
      onStartNow={heldElsewhere ? undefined : onStartNow}
      retryBlockedReason={queuedMessageRetryBlock(message)}
      steeringSupported={steeringSupported}
      steerBlockedByCapabilityChange={message.steerBlockedByCapabilityChange}
      editLocked={message.editLocked}
      forceLocked={message.forceLocked}
      settingsHeld={message.restartHeldChanges}
    />
  );
  if (message.watcherFired && !message.agentSent) {
    return (
      <QueuedWatcherRow
        watcherFired={message.watcherFired}
        text={message.text}
        reason={message.reason}
        waitingReason={message.waitingReason}
        onCancel={onCancel}
        footer={footer}
      />
    );
  }
  return (
    <div className="flex justify-end" data-testid="queued-message-bubble">
      <div className="group relative min-w-0 max-w-full">
        <Stack gap="tight" className="min-w-0">
          {attachment ? (
            <div className="flex justify-end" data-no-double-click-edit>
              {attachment}
            </div>
          ) : null}
          <MessageEditSurface
            onEdit={message.editLockAdvisory ? undefined : editHandler}
            variant="draft"
            tone={steeringRequest?.variant === 'info' ? 'info' : 'default'}
          >
            <QueuedMessageActions
              placement="corner"
              variant="badge"
              onMoveUp={onMoveUp}
              onMoveDown={onMoveDown}
              onEdit={onEdit}
              onCancel={onCancel}
              editLocked={message.editLocked}
              editLabel="Edit queued message"
            />
            <QueuedMessageContent
              reason={message.reason}
              waitingReason={message.waitingReason}
              {...(message.heldRemoteSenderLabel
                ? { senderLabel: message.heldRemoteSenderLabel }
                : {})}
              {...(heldOn ? { heldOn } : {})}
              {...(message.steerRefusal
                ? { steerRefusal: message.steerRefusal }
                : {})}
              heading={
                <>
                  {message.agentSent && (
                    <AgentSentTitle
                      agentSent={message.agentSent}
                      receivingContext={receivingContext}
                    />
                  )}
                  {steeringRequest?.title}
                </>
              }
            >
              <div className="flex flex-col gap-2 break-words">
                {paragraphs.map((paragraph, index) => (
                  <p
                    key={`${message.id}-${index}`}
                    className="whitespace-pre-wrap"
                  >
                    {paragraph}
                  </p>
                ))}
              </div>
            </QueuedMessageContent>
          </MessageEditSurface>
        </Stack>
        {footer}
      </div>
    </div>
  );
});
