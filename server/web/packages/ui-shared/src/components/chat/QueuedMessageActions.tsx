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

/** Why a held row's Retry or Send now is disabled, by host-reported reason. */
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

/**
 * Where the strip renders inside a queued-message bubble:
 * - `corner`: the hover Edit and Clear badges over the bubble surface.
 * - `footer`: the Steer, Interrupt, Retry and Run now pills under the bubble,
 *   or a scheduled message's Change time, Cancel schedule and Send now.
 */
export type QueuedMessageActionsPlacement = 'corner' | 'footer';

/**
 * Visual treatment of the corner badges and footer row.
 * - `popover`: text Edit button on a popover chip; the footer does not wrap.
 * - `badge`: icon Edit button on the shared bubble action badge; the footer
 *   wraps on narrow panels.
 */
export type QueuedMessageActionsVariant = 'popover' | 'badge';

/**
 * A one-time scheduled message's footer (CAN-8932). When passed to the footer
 * placement it replaces every queued action: a scheduled row is not in the
 * chat queue, so Steer, Interrupt, Try again and Run now never apply.
 */
export interface ScheduledMessageFooterDescriptor {
  /**
   * Identifies the pending occurrence (for example the automation id and its
   * scheduled time). An open confirmation only sends the occurrence it opened
   * for; a change here dismisses it.
   */
  readonly occurrenceKey: string;
  /** The bubble's formatted send time (`Mon 9:00 AM`), or null without one. */
  readonly sendTimeLabel: string | null;
  /** Opens the time editor. Omitted when the message can't be edited here. */
  readonly onChangeTime?: () => void;
  /** Turns the schedule off without sending. */
  readonly onCancelSchedule: () => void;
  /** Sends the message now and consumes the scheduled occurrence. */
  readonly onSendNow: () => void;
  /**
   * A foreground turn is streaming or dispatching: Send now queues behind it
   * at once, so it skips the confirmation.
   */
  readonly turnRunning?: boolean;
  /** An early send is in flight: Send now and its confirmation are disabled. */
  readonly sendNowBusy?: boolean;
}

const SCHEDULED_SEND_NOW_MESSAGE =
  "The message sends now and won't send again at its scheduled time.";

interface OpenSendNowConfirmation {
  readonly occurrenceKey: string;
  readonly sendTimeLabel: string | null;
  readonly ownerDocument: Document;
}

/**
 * The scheduled-message footer: Change time, Cancel schedule, then Send now.
 * Visible at rest, without hover or focus.
 *
 * `Change time` and `Cancel schedule` deliberately depart from the global
 * Edit/Clear verbs: the reporter approved them for CAN-8932 because they name
 * what each control does to the schedule, beside a Send now that sends.
 */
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
  } = scheduled;
  const [confirmation, setConfirmation] =
    useState<OpenSendNowConfirmation | null>(null);
  // Consumes one activation until the next commit, so a repeated click or
  // Enter before the busy state renders can't send twice.
  const activationConsumedRef = useRef(false);
  // Where focus goes if this row is gone when the dialog closes.
  const fallbackFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    activationConsumedRef.current = false;
  });

  // A confirmation belongs to the occurrence and time it showed. A
  // rescheduled, replaced or busy occurrence invalidates it; a foreground
  // phase change alone does not.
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
    if (turnRunning) {
      sendOnce();
      return;
    }
    const trigger = event.currentTarget;
    trigger.focus({ preventScroll: true });
    // A focusable container in the same chat and window, for when the row
    // unmounts before the dialog closes.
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
  const cancelScheduleLabel = sendTimeLabel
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
        Cancel schedule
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
          message={SCHEDULED_SEND_NOW_MESSAGE}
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
  /** Moves this queued message one slot earlier in the queue (corner). */
  readonly onMoveUp?: () => void;
  /** Moves this queued message one slot later in the queue (corner). */
  readonly onMoveDown?: () => void;
  /**
   * The chat's turn phase, reported by the host on each queued row. Steer and
   * Interrupt act on a running foreground turn, so they render only in
   * `foreground`. In `idle` or `background` a send goes at once, so neither is
   * offered. `undefined` comes from an older host that reports no phase and
   * keeps the pre-phase behavior (both may render).
   */
  readonly turnPhase?: ChatTurnPhase;
  /** Moves the message into the running turn. Phase-gated. */
  readonly onSteer?: () => void;
  /**
   * Host-authoritative steer eligibility for this row. Defaults to true for
   * hosts that already withhold `onSteer` from ineligible rows. Does not
   * affect the disabled capability-change Steer.
   */
  readonly canSteer?: boolean;
  /** Stops the running turn so the message sends now. Phase-gated. */
  readonly onInterrupt?: () => void;
  /**
   * Re-sends a message whose delivery failed or is uncertain. Renders in any
   * phase, subject to the same head-row locks as Interrupt.
   */
  readonly onRetry?: () => void;
  /**
   * Starts a message that is waiting on something other than a running turn
   * (for example a hook concurrency slot). Renders in any phase, subject to
   * the same head-row locks as Interrupt.
   */
  readonly onRunNow?: () => void;
  /**
   * Why Run now can't run here: it renders disabled with this reason as its
   * tooltip and description, even without `onRunNow` (CAN-7947).
   */
  readonly runNowUnavailableReason?: string;
  /**
   * The host holds this row until something outside the queue changes (for
   * example the account has no AI credits). Retry renders disabled with the
   * reason's explanation, even without `onRetry`; Steer, Interrupt and Run now
   * are withheld. The head-row locks still hide Retry.
   */
  readonly retryBlockedReason?: QueuedMessageRetryBlockedReason;
  /**
   * The chat supports steering. Together with
   * `steerBlockedByCapabilityChange`, shows a disabled Steer that explains why
   * the message cannot be steered.
   */
  readonly steeringSupported?: boolean;
  readonly steerBlockedByCapabilityChange?: boolean;
  /**
   * Settings that wait for live background work (empty when the host did not
   * say which). When present, a warning before Steer and Interrupt names them
   * and says what each action does to this message now.
   */
  readonly settingsHeld?: readonly SettingsHeldChange[];
  /** Hides Edit and Steer. Also hides Interrupt unless `forceLocked` is set. */
  readonly editLocked?: boolean;
  /** Hides Interrupt, Retry and Run now. Defaults to `editLocked`. */
  readonly forceLocked?: boolean;
  /**
   * The message is being sent: hides Edit, Interrupt, Retry and Run now, and
   * disables Clear.
   */
  readonly pending?: boolean;
  /** Another queued message is being edited: hides every action but Clear. */
  readonly anyEditing?: boolean;
  /**
   * A one-time scheduled message (desktop only today). In the footer it
   * replaces every queued action; the corner placement ignores it.
   */
  readonly scheduled?: ScheduledMessageFooterDescriptor;
  /** Accessible name for the Edit button. */
  readonly editLabel?: string;
  /** Accessible name for the Clear button. */
  readonly cancelLabel?: string;
  /** Host-owned corner controls rendered before Edit (for example Copy). */
  readonly cornerLeading?: ReactNode;
}

/**
 * The queued-message action strip shared by every queued-message bubble.
 * Hosts decide which callbacks a row gets; the strip owns the controls'
 * markup, ordering and visibility rules.
 */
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
      // On touch each 28px Button's hit area reaches 8px past its sides, so
      // `pointer-coarse:gap-4` (16px) lets neighbouring 44px targets meet
      // without overlapping; a fine pointer keeps the 4px gap.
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

  // Steer and Interrupt act on a running foreground turn. A host that reports
  // no phase predates phase reporting and keeps its earlier behavior.
  const turnActionsAllowed =
    turnPhase === undefined || turnPhase === 'foreground';
  // A held row offers only its disabled Retry: every other path would send it.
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
  // While another message is being edited, a row that offers Steer keeps its
  // spacing so the queue does not shift as Steer hides.
  if (!steerOffered && !showInterrupt && !showRetry && !showRunNow) {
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
          {/* `aria-disabled` rather than `disabled`, so the held action stays in
              the tab order and its explanation is reachable from the keyboard. */}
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
          // The reason names a computer (CAN-7947), and a tap shows it.
          replayBlock
          showOnTouch={runNowUnavailableReason !== undefined}
        >
          {/* `aria-disabled` keeps the reason reachable by keyboard and tap. */}
          <Button
            variant="secondary"
            size="compact"
            data-testid="queued-message-run-now"
            onClick={runNowUnavailableReason ? undefined : onRunNow}
            aria-disabled={runNowUnavailableReason ? true : undefined}
            // The reason names a computer, and replay records attributes
            // verbatim, so it is read from a blocked element (CAN-7947).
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
    </div>
  );
});
