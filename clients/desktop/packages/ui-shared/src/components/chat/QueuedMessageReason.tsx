import { memo, type JSX, type ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Stack } from '../../primitives/Stack';
import type {
  QueuedMessageSteerRefusal,
  QueuedMessageWaitingReason,
} from '@canopy/protocol/remote-control/shell';
import { Tooltip } from '../../primitives/Tooltip';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

/**
 * Copy for each host-reported reason a queued message is waiting. Product
 * copy, not conversation content: it describes what will happen, never the
 * turn or steering internals behind it.
 */
export const QUEUED_MESSAGE_WAITING_REASON_COPY: Readonly<
  Record<QueuedMessageWaitingReason, string>
> = {
  steer_unavailable: 'Sends as soon as the agent can take it.',
  background_work:
    'Sends when background work finishes, so your new settings can apply. Run now sends it without them.',
  settings_change:
    'Sends after the current reply so your new settings can apply.',
  remote_held:
    'Sent from a paired computer before a restart. Send it from here, or delete it.',
};

/**
 * Why a typed steer went back to the queue, one fixed phrase per code: never
 * provider text or the message itself (CAN-9857).
 */
const QUEUED_MESSAGE_STEER_REFUSAL_COPY: Readonly<
  Record<QueuedMessageSteerRefusal, string>
> = {
  'steering-unavailable': 'this session doesn’t take messages mid-reply',
  'session-not-steerable': 'this session stopped taking messages mid-reply',
  'not-steerable': 'this reply stopped taking new messages',
  'compact-turn': 'the agent is compacting the conversation',
  'review-turn': 'the agent is running a review',
  'delivery-backlog': 'too many messages are waiting to be delivered',
  'handoff-interrupted': 'the send was interrupted before the agent got it',
};

/**
 * Set when the viewer controls the computer that holds a `remote_held` row,
 * which only that computer can send (CAN-7947). The host's name comes from
 * the viewer's own record of that computer, never from text the host sent.
 */
export interface QueuedMessageHeldOn {
  readonly hostLabel?: string;
}

/** The computer a held remote row can be sent from (CAN-7947). */
function heldRowSource(heldOn?: QueuedMessageHeldOn): string {
  return heldOn ? (heldOn.hostLabel ?? 'the computer it’s queued on') : 'here';
}

/** Where a held remote row can be sent from (CAN-7947). */
export function queuedMessageHeldAction(heldOn?: QueuedMessageHeldOn): string {
  return `Send it from ${heldRowSource(heldOn)}, or delete it.`;
}

/**
 * On a viewer that controls the computer holding a `remote_held` row: why its
 * Run now is disabled there. Undefined when the viewer can send the row.
 */
export function queuedMessageHeldElsewhereReason(
  waitingReason: QueuedMessageWaitingReason | undefined,
  heldOn: QueuedMessageHeldOn | undefined,
  /**
   * A drawer shows the reason on a menu item portaled outside the row's
   * replay-blocked name, so there it doesn't name the computer (CAN-8684).
   */
  surface?: 'drawer' | 'tray',
): string | undefined {
  if (waitingReason !== 'remote_held' || !heldOn) return undefined;
  return queuedMessageHeldAction(surface === 'drawer' ? {} : heldOn);
}

/**
 * The copy for a host-reported reason. A held remote row names its sending
 * computer when the host's pairing record had a name for it.
 */
export function queuedMessageWaitingReasonCopy(
  waitingReason: QueuedMessageWaitingReason,
  senderLabel?: string,
  heldOn?: QueuedMessageHeldOn,
  steerRefusal?: QueuedMessageSteerRefusal,
): string {
  if (waitingReason === 'remote_held')
    return `Sent from ${senderLabel ?? 'a paired computer'} before a restart. ${queuedMessageHeldAction(heldOn)}`;
  // A refused steer waits for this reply to end (CAN-9857).
  if (waitingReason === 'steer_unavailable' && steerRefusal)
    return `Couldn’t steer: ${QUEUED_MESSAGE_STEER_REFUSAL_COPY[steerRefusal]}. Sends after this reply.`;
  return QUEUED_MESSAGE_WAITING_REASON_COPY[waitingReason];
}

export type QueuedMessageReasonProps = {
  /** The surrounding queued-content group owns the gap. Inline rows are unchanged. */
  readonly spacing?: 'parent';
} & (
  | {
      /** Free-text reason supplied by the caller, rendered as given. */
      readonly reason: string;
      readonly waitingReason?: never;
    }
  | {
      /** Host-reported reason; the unit maps it to its copy. */
      readonly waitingReason: QueuedMessageWaitingReason;
      /** A held remote row's sending computer, shown as plain text. */
      readonly senderLabel?: string;
      /** The viewer controls the computer holding the row. */
      readonly heldOn?: QueuedMessageHeldOn;
      /** Why a typed steer was refused, with `steer_unavailable` (CAN-9857). */
      readonly steerRefusal?: QueuedMessageSteerRefusal;
      /** Compact queue rows keep the full explanation in their tooltip. */
      readonly layout?: 'stack' | 'inline';
      readonly reason?: never;
    }
);

/** The label and reason share one readable size and ink. */
export const QUEUED_MESSAGE_LABEL_TEXT_CLASS = CHAT_META_TEXT_CLASS;
/** Compatibility for callers whose parent has not adopted the queued content group. */
export const QUEUED_MESSAGE_LABEL_CLASS = `pb-1 ${QUEUED_MESSAGE_LABEL_TEXT_CLASS}`;

export const QueuedMessageReason = memo(function QueuedMessageReason(
  props: QueuedMessageReasonProps,
): JSX.Element {
  const reasonClass =
    props.spacing === 'parent'
      ? QUEUED_MESSAGE_LABEL_TEXT_CLASS
      : QUEUED_MESSAGE_LABEL_CLASS;
  if (props.waitingReason !== undefined) {
    const text = queuedMessageWaitingReasonCopy(
      props.waitingReason,
      props.senderLabel,
      props.heldOn,
      props.steerRefusal,
    );
    if (props.waitingReason === 'remote_held') {
      // Computer names can identify people, so session replay never records
      // them. Inline, the sentence is plain text over at most two lines: only
      // a name truncates, past about 16 characters, and the tooltip keeps the
      // whole sentence. "here" and the generic wording never truncate.
      const inline = props.layout === 'inline';
      const name = (value: string | undefined, fallback: string): ReactNode =>
        value ? (
          <span
            className={
              inline
                ? `${REPLAY_BLOCK_CLASS} inline-block max-w-28 truncate align-bottom`
                : REPLAY_BLOCK_CLASS
            }
          >
            {value}
          </span>
        ) : (
          fallback
        );
      const sentence = (
        <>
          Sent from {name(props.senderLabel, 'a paired computer')} before a
          restart. Send it from{' '}
          {name(props.heldOn?.hostLabel, heldRowSource(props.heldOn))}, or
          delete it.
        </>
      );
      return inline ? (
        <Tooltip label={text} allowShrink replayBlock showOnTouch>
          {/* Focusable, so a clipped name can be read by keyboard too. */}
          <span
            tabIndex={0}
            className={`line-clamp-2 min-w-0 ${CHAT_META_TEXT_CLASS}`}
            data-testid="queued-message-waiting-reason"
            data-waiting-reason={props.waitingReason}
          >
            {sentence}
          </span>
        </Tooltip>
      ) : (
        <div
          className={reasonClass}
          data-testid="queued-message-waiting-reason"
          data-waiting-reason={props.waitingReason}
        >
          {sentence}
        </div>
      );
    }
    if (props.layout === 'inline') {
      return (
        <Tooltip whenClipped label={text} allowShrink>
          <span
            className={`min-w-0 truncate ${CHAT_META_TEXT_CLASS}`}
            data-testid="queued-message-waiting-reason"
            data-waiting-reason={props.waitingReason}
          >
            {text}
          </span>
        </Tooltip>
      );
    }
    return (
      <div
        className={reasonClass}
        data-testid="queued-message-waiting-reason"
        data-waiting-reason={props.waitingReason}
      >
        {text}
      </div>
    );
  }
  return <div className={reasonClass}>{props.reason}</div>;
});

/** Shared queued/scheduled label, reason and body rhythm inside MessageEditSurface. */
export function QueuedMessageContent({
  label = 'Queued',
  heading,
  reason,
  waitingReason,
  senderLabel,
  heldOn,
  steerRefusal,
  children,
}: {
  readonly label?: ReactNode;
  /** Existing title controls retain their internal spacing in this normal-flow slot. */
  readonly heading?: ReactNode;
  readonly reason?: string;
  readonly waitingReason?: QueuedMessageWaitingReason;
  /** A held remote row's sending computer (CAN-7947). */
  readonly senderLabel?: string;
  /** The viewer controls the computer holding the row (CAN-7947). */
  readonly heldOn?: QueuedMessageHeldOn;
  /** Why a typed steer was refused (CAN-9857). */
  readonly steerRefusal?: QueuedMessageSteerRefusal;
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <Stack gap="tight">
      <div className={QUEUED_MESSAGE_LABEL_TEXT_CLASS + ' empty:hidden'}>
        {label}
      </div>
      <div>
        {heading}
        <Stack gap="tight">
          {reason ? (
            <QueuedMessageReason reason={reason} spacing="parent" />
          ) : waitingReason !== undefined ? (
            <QueuedMessageReason
              waitingReason={waitingReason}
              {...(senderLabel ? { senderLabel } : {})}
              {...(heldOn ? { heldOn } : {})}
              {...(steerRefusal ? { steerRefusal } : {})}
              spacing="parent"
            />
          ) : null}
          <div>{children}</div>
        </Stack>
      </div>
    </Stack>
  );
}
