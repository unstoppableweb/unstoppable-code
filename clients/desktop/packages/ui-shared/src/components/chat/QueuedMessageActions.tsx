import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type MouseEvent,
  type ReactNode,
} from 'react';
import type {
  ChatTurnPhase,
  QueuedMessageRetryBlockedReason,
  SettingsHeldChange,
} from '@canopy/protocol/remote-control/shell';
import { PlayCircleIcon, RetryIcon, SteerIcon } from '../../icons';
import {
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  StopIcon,
  TrashIcon,
} from '../../icons/AppIcons';
import { Tooltip } from '../../primitives/Tooltip';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Button } from '../../primitives/Button';
import { ConfirmDialog } from '../../primitives/ConfirmDialog';
import { MessageEditBadge, type MessageEditHandler } from './MessageEditEntry';
import { QueuedMessageSettingsHeldWarning } from './QueuedMessageSettingsHeldWarning';

export const QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP =
  'This message changes agent capabilities. Interrupt the active turn to send it immediately, or wait for the turn to finish.';
export const QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP_TITLE =
  'Steering unavailable';

export const QUEUED_MESSAGE_RETRY_BLOCKED_TOOLTIPS: Readonly<
  Record<
    QueuedMessageRetryBlockedReason,
    { readonly title: string; readonly description: string }
  >
> = {
  insufficient_credits: {
    title: 'Switch provider to send this',
    description:
      'Your queued message is saved. Try again sends it once a provider can run it.',
  },
};

export type QueuedMessageActionsPlacement = 'corner' | 'footer';

export type QueuedMessageActionsVariant = 'popover' | 'badge';

export interface ScheduledMessageFooterDescriptor {
  readonly occurrenceKey: string;
  readonly sendTimeLabel: string | null;
  readonly onChangeTime?: () => void;
  readonly onCancelSchedule: () => void;
  readonly onSendNow: () => void;
  readonly turnRunning?: boolean;
  readonly sendNowBusy?: boolean;
  readonly delivery?: 'not_sent' | 'maybe_sent' | 'unknown';
}

const SCHEDULED_SEND_NOW_MESSAGE =
  "The message sends now and won't send again at its scheduled time.";
const ENDED_SEND_NOW_MESSAGES = {
  not_sent: 'This message was not sent when it was due. It sends now, once.',
  maybe_sent:
    'This message may already be in the chat. Sending it now could send a second copy.',
  unknown:
    'It is not known whether this message was sent when it was due. Sending it now could send a second copy.',
} as const;

interface OpenSendNowConfirmation {
  readonly occurrenceKey: string;
  readonly sendTimeLabel: string | null;
  readonly ownerDocument: Document;
}

function ScheduledMessageFooter({
  scheduled,
  variant,
}: {
  readonly scheduled: ScheduledMessageFooterDescriptor;
  readonly variant: QueuedMessageActionsVariant;
}): JSX.Element {
  const {
    occurrenceKey,
    sendTimeLabel,
    onChangeTime,
    onCancelSchedule,
    onSendNow,
    turnRunning = false,
    sendNowBusy = false,
    delivery,
  } = scheduled;
  const [confirmation, setConfirmation] =
    useState<OpenSendNowConfirmation | null>(null);
  const activationConsumedRef = useRef(false);
  const fallbackFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    activationConsumedRef.current = false;
  });

  const confirmationStale =
    confirmation !== null &&
    (sendNowBusy ||
      confirmation.occurrenceKey !== occurrenceKey ||
      confirmation.sendTimeLabel !== sendTimeLabel);
  useEffect(() => {
    if (confirmationStale) setConfirmation(null);
  }, [confirmationStale]);

  const sendOnce = (): void => {
    if (activationConsumedRef.current || sendNowBusy) return;
    activationConsumedRef.current = true;
    onSendNow();
  };

  const handleSendNowClick = (event: MouseEvent<HTMLButtonElement>): void => {
    if (sendNowBusy || activationConsumedRef.current) return;
    if (turnRunning && (delivery === undefined || delivery === 'not_sent')) {
      sendOnce();
      return;
    }
    const trigger = event.currentTarget;
    trigger.focus({ preventScroll: true });
    fallbackFocusRef.current =
      trigger.parentElement?.closest<HTMLElement>('[tabindex]') ?? null;
    setConfirmation({
      occurrenceKey,
      sendTimeLabel,
      ownerDocument: trigger.ownerDocument,
    });
  };

  const handleConfirm = (): void => {
    const opened = confirmation;
    setConfirmation(null);
    if (
      opened === null ||
      opened.occurrenceKey !== occurrenceKey ||
      opened.sendTimeLabel !== sendTimeLabel
    ) {
      return;
    }
    sendOnce();
  };

  const changeTimeLabel = sendTimeLabel
    ? `Change time for message sending ${sendTimeLabel}`
    : 'Change time for scheduled message';
  const cancelScheduleLabel = delivery
    ? delivery === 'not_sent'
      ? 'Remove message that was not sent'
      : 'Remove this message from the list'
    : sendTimeLabel
      ? `Cancel schedule for message sending ${sendTimeLabel}`
      : 'Cancel schedule for scheduled message';
  const sendNowLabel = sendTimeLabel
    ? `Send now instead of ${sendTimeLabel}`
    : 'Send now';
  const shownConfirmation = confirmationStale ? null : confirmation;

  return (
    <div
      className={
        variant === 'badge'
          ? 'flex flex-wrap justify-end gap-2 pt-1'
          : 'flex justify-end gap-2 pt-1 pointer-coarse:gap-4'
      }
    >
      {onChangeTime ? (
        <Button
          variant="secondary"
          size="compact"
          data-testid="scheduled-message-change-time"
          aria-label={changeTimeLabel}
          onClick={onChangeTime}
        >
          Change time
        </Button>
      ) : null}
      <Button
        variant="secondary"
        size="compact"
        data-testid="scheduled-message-cancel-schedule"
        aria-label={cancelScheduleLabel}
        onClick={onCancelSchedule}
      >
        {delivery ? 'Remove' : 'Cancel schedule'}
      </Button>
      <Button
        variant="secondary"
        size="compact"
        leadingIcon
        data-testid="scheduled-message-send-now"
        aria-label={sendNowLabel}
        disabled={sendNowBusy}
        onClick={handleSendNowClick}
      >
        <ArrowUpIcon size="sm" className="-my-1" />
        Send now
      </Button>
      {shownConfirmation ? (
        <ConfirmDialog
          dataTestId="scheduled-message-send-now-dialog"
          confirmTestId="scheduled-message-send-now-confirm"
          title={
            shownConfirmation.sendTimeLabel
              ? `Send now instead of ${shownConfirmation.sendTimeLabel}?`
              : 'Send this scheduled message now?'
          }
          message={
            delivery
              ? ENDED_SEND_NOW_MESSAGES[delivery]
              : SCHEDULED_SEND_NOW_MESSAGE
          }
          confirmLabel="Send now"
          confirmDisabled={sendNowBusy}
          onConfirm={handleConfirm}
          onCancel={() => setConfirmation(null)}
          ownerDocument={shownConfirmation.ownerDocument}
          restoreFocusRef={fallbackFocusRef}
        />
      ) : null}
    </div>
  );
}

export interface QueuedMessageActionsProps {
  readonly placement: QueuedMessageActionsPlacement;
  readonly variant?: QueuedMessageActionsVariant;
  readonly onEdit?: MessageEditHandler;
  readonly onCancel?: () => void;
  readonly onMoveUp?: () => void;
  readonly onMoveDown?: () => void;
  readonly turnPhase?: ChatTurnPhase;
  readonly onSteer?: () => void;
  readonly canSteer?: boolean;
  readonly onInterrupt?: () => void;
  readonly onRetry?: () => void;
  readonly onRunNow?: () => void;
  readonly runNowUnavailableReason?: string;
  readonly onStartNow?: () => void;
  readonly retryBlockedReason?: QueuedMessageRetryBlockedReason;
  readonly steeringSupported?: boolean;
  readonly steerBlockedByCapabilityChange?: boolean;
  readonly settingsHeld?: readonly SettingsHeldChange[];
  readonly editLocked?: boolean;
  readonly forceLocked?: boolean;
  readonly pending?: boolean;
  readonly anyEditing?: boolean;
  readonly scheduled?: ScheduledMessageFooterDescriptor;
  readonly editLabel?: string;
  readonly cancelLabel?: string;
  readonly cornerLeading?: ReactNode;
}

export const QueuedMessageActions = memo(function QueuedMessageActions({
  placement,
  variant = 'popover',
  onEdit,
  onCancel,
  onMoveUp,
  onMoveDown,
  turnPhase,
  onSteer,
  canSteer = true,
  onInterrupt,
  onRetry,
  onRunNow,
  runNowUnavailableReason,
  onStartNow,
  retryBlockedReason,
  steeringSupported = false,
  steerBlockedByCapabilityChange = false,
  settingsHeld,
  editLocked = false,
  forceLocked,
  pending = false,
  anyEditing = false,
  scheduled,
  editLabel,
  cancelLabel = 'Clear queued message',
  cornerLeading,
}: QueuedMessageActionsProps): JSX.Element | null {
  const runNowReasonId = useId();
  if (placement === 'corner') {
    const canReorderCorner = !editLocked && !pending && !anyEditing;
    const showMoveUp = Boolean(onMoveUp) && canReorderCorner;
    const showMoveDown = Boolean(onMoveDown) && canReorderCorner;
    if (
      cornerLeading == null &&
      !showMoveUp &&
      !showMoveDown &&
      !onEdit &&
      !onCancel
    )
      return null;
    const showEdit = Boolean(onEdit) && !editLocked && !pending && !anyEditing;
    const isBadge = variant === 'badge';
    return (
      <div className="absolute -right-2 -top-2 z-10 flex gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:gap-4 pointer-coarse:opacity-100">
        {cornerLeading}
        {showMoveUp && onMoveUp ? (
          <Tooltip label="Move up" delay="long">
            <Button
              variant="secondary"
              size="compact"
              iconOnly
              data-testid="queued-message-move-up"
              onClick={onMoveUp}
              aria-label="Move queued message up"
            >
              <ChevronUpIcon size="sm" aria-hidden="true" />
            </Button>
          </Tooltip>
        ) : null}
        {showMoveDown && onMoveDown ? (
          <Tooltip label="Move down" delay="long">
            <Button
              variant="secondary"
              size="compact"
              iconOnly
              data-testid="queued-message-move-down"
              onClick={onMoveDown}
              aria-label="Move queued message down"
            >
              <ChevronDownIcon size="sm" aria-hidden="true" />
            </Button>
          </Tooltip>
        ) : null}
        {showEdit && onEdit && isBadge ? (
          <MessageEditBadge
            testId="queued-message-edit"
            label={editLabel ?? 'Edit queued message'}
            onEdit={onEdit}
          />
        ) : showEdit && onEdit ? (
          <Button
            variant="secondary"
            size="compact"
            data-testid="queued-message-edit"
            onClick={() => void onEdit()}
            aria-label={editLabel}
          >
            Edit
          </Button>
        ) : null}
        {onCancel ? (
          <Button
            variant="secondary"
            size="compact"
            iconOnly
            data-testid="queued-message-cancel"
            disabled={pending}
            onClick={onCancel}
            aria-label={cancelLabel}
          >
            <TrashIcon size="sm" />
          </Button>
        ) : null}
      </div>
    );
  }

  if (scheduled) {
    return <ScheduledMessageFooter scheduled={scheduled} variant={variant} />;
  }

  const turnActionsAllowed =
    turnPhase === undefined || turnPhase === 'foreground';
  const retryBlock =
    retryBlockedReason === undefined
      ? undefined
      : QUEUED_MESSAGE_RETRY_BLOCKED_TOOLTIPS[retryBlockedReason];
  const sendAllowed = retryBlock === undefined;
  const showDisabledSteer = steeringSupported && steerBlockedByCapabilityChange;
  const steerOffered =
    sendAllowed &&
    turnActionsAllowed &&
    ((Boolean(onSteer) && canSteer) || showDisabledSteer) &&
    !editLocked;
  const showSteer = steerOffered && !anyEditing;
  const forceAvailable =
    !(forceLocked ?? editLocked) && !pending && !anyEditing;
  const showInterrupt =
    sendAllowed && turnActionsAllowed && Boolean(onInterrupt) && forceAvailable;
  const showRetry = (!sendAllowed || Boolean(onRetry)) && forceAvailable;
  const showRunNow =
    sendAllowed &&
    (Boolean(onRunNow) || runNowUnavailableReason !== undefined) &&
    forceAvailable;
  const showStartNow = sendAllowed && Boolean(onStartNow) && forceAvailable;
  if (
    !steerOffered &&
    !showInterrupt &&
    !showRetry &&
    !showRunNow &&
    !showStartNow
  ) {
    return null;
  }
  return (
    <div
      className={
        variant === 'badge'
          ? 'flex flex-wrap justify-end gap-2 pt-1'
          : 'flex justify-end gap-2 pt-1 pointer-coarse:gap-4'
      }
    >
      {settingsHeld && (showSteer || showInterrupt) ? (
        <QueuedMessageSettingsHeldWarning
          changes={settingsHeld}
          steer={showSteer && !showDisabledSteer}
          interrupt={showInterrupt}
        />
      ) : null}
      {showSteer ? (
        <Tooltip
          label={QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP_TITLE}
          description={QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP}
          disabled={!showDisabledSteer}
        >
          <Button
            variant="secondary"
            size="compact"
            onClick={onSteer}
            aria-disabled={showDisabledSteer || undefined}
            aria-description={
              showDisabledSteer
                ? QUEUED_MESSAGE_CAPABILITY_CHANGE_TOOLTIP
                : undefined
            }
            data-testid="queued-message-steer"
          >
            <SteerIcon
              data-testid="queued-message-steer-icon"
              className="-my-1"
            />
            Steer
          </Button>
        </Tooltip>
      ) : null}
      {showInterrupt ? (
        <Button
          variant="secondary"
          size="compact"
          data-testid="queued-message-interrupt"
          onClick={onInterrupt}
        >
          <StopIcon
            data-testid="queued-message-interrupt-icon"
            size="sm"
            className="-my-1"
          />
          Interrupt
        </Button>
      ) : null}
      {showRetry ? (
        <Tooltip
          label={retryBlock?.title ?? ''}
          description={retryBlock?.description ?? ''}
          disabled={retryBlock === undefined}
        >
          <Button
            variant="secondary"
            size="compact"
            data-testid="queued-message-retry"
            onClick={retryBlock ? undefined : onRetry}
            aria-disabled={retryBlock ? true : undefined}
            aria-description={retryBlock?.description}
          >
            <RetryIcon
              data-testid="queued-message-retry-icon"
              size="sm"
              className="-my-1"
            />
            Try again
          </Button>
        </Tooltip>
      ) : null}
      {showRunNow ? (
        <Tooltip
          label={runNowUnavailableReason ?? ''}
          disabled={runNowUnavailableReason === undefined}
          replayBlock
          showOnTouch={runNowUnavailableReason !== undefined}
        >
          <Button
            variant="secondary"
            size="compact"
            data-testid="queued-message-run-now"
            onClick={runNowUnavailableReason ? undefined : onRunNow}
            aria-disabled={runNowUnavailableReason ? true : undefined}
            aria-describedby={
              runNowUnavailableReason ? runNowReasonId : undefined
            }
          >
            <PlayCircleIcon
              data-testid="queued-message-run-now-icon"
              size="sm"
              className="-my-1"
            />
            Run now
          </Button>
        </Tooltip>
      ) : null}
      {showRunNow && runNowUnavailableReason ? (
        <span id={runNowReasonId} className={`sr-only ${REPLAY_BLOCK_CLASS}`}>
          {runNowUnavailableReason}
        </span>
      ) : null}
      {showStartNow ? (
        <Button
          variant="secondary"
          size="compact"
          data-testid="queued-message-start-now"
          onClick={onStartNow}
        >
          <PlayCircleIcon
            data-testid="queued-message-start-now-icon"
            size="sm"
            className="-my-1"
          />
          Start now
        </Button>
      ) : null}
    </div>
  );
});
