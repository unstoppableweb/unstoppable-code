import { memo, type JSX, type ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { Stack } from '../../primitives/Stack';
import type {
  QueuedMessageSteerRefusal,
  QueuedMessageWaitingReason,
} from '@canopy/protocol/remote-control/shell';
import { Tooltip } from '../../primitives/Tooltip';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

const HELD_CONNECTION_REASON = 'on a connection that has ended.';
const PAYER_REFUSED =
  'Couldn’t send this message, because what pays for this chat changed or isn’t confirmed.';

export const QUEUED_MESSAGE_WAITING_REASON_COPY: Readonly<
  Record<QueuedMessageWaitingReason, string>
> = {
  policy_unavailable:
    'Waiting for the desktop app to check whether this model is allowed.',
  approval_unavailable: 'Waiting for approval settings to be available.',
  voice_approval:
    'Voice messages need Ask mode. Change the approval setting to send.',
  pairing_unavailable:
    'Waiting for the desktop app to check the phone connection.',
  steer_unavailable: 'Sends as soon as the agent can take it.',
  background_work:
    'Sends when background work finishes, so your new settings or saved secrets can apply. Run now sends it without them.',
  settings_change:
    'Sends after the current reply so your new settings can apply.',
  remote_held: `Sent from a paired computer ${HELD_CONNECTION_REASON} Send it from here, or delete it.`,
  desktop_app:
    'Waiting for the desktop app. Sends as soon as the app can run it.',
  settings_variables:
    'Waiting to read the environment variables from your Settings. Sends as soon as they can be read.',
  gateway_settings:
    'Waiting to read your AI gateway settings. Sends as soon as they can be read.',
  model_needed: 'Choose a model for this chat to send this message.',
  terminal_view:
    'Queued message waiting. Switch from Claude Code or Auto to the normal view to send it, or remove it.',
  terminal_turn: 'Sends when Claude Code finishes in this chat’s terminal.',
  plan_mode:
    'Waiting because Codex can’t use this chat’s MCP servers in plan mode. Turn off plan mode to send it, or remove it.',
  sign_in_check:
    'Waiting to check this agent’s login. Sends as soon as it can be checked.',
  worktree_setup: 'Waiting until the worktree is ready. Sends by itself.',
  usage_limit: 'Waiting for your usage limit to reset. Sends by itself.',
  memory: 'Starts when memory frees up. Nothing is lost.',
  turn_limit:
    'Waiting because the maximum number of chats is running. Sends by itself when one finishes.',
  billing_check: `${PAYER_REFUSED} Check the provider shown below the message box, then edit and save the message.`,
};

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

export interface QueuedMessageHeldOn {
  readonly hostLabel?: string;
}

function heldRowSource(heldOn?: QueuedMessageHeldOn): string {
  return heldOn ? (heldOn.hostLabel ?? 'the computer it’s queued on') : 'here';
}

export function queuedMessageHeldAction(heldOn?: QueuedMessageHeldOn): string {
  return `Send it from ${heldRowSource(heldOn)}, or delete it.`;
}

export function queuedMessageHeldElsewhereReason(
  waitingReason: QueuedMessageWaitingReason | undefined,
  heldOn: QueuedMessageHeldOn | undefined,
  surface?: 'drawer' | 'tray',
): string | undefined {
  if (waitingReason !== 'remote_held' || !heldOn) return undefined;
  return queuedMessageHeldAction(surface === 'drawer' ? {} : heldOn);
}

export function queuedMessageWaitingReasonCopy(
  waitingReason: QueuedMessageWaitingReason,
  senderLabel?: string,
  heldOn?: QueuedMessageHeldOn,
  steerRefusal?: QueuedMessageSteerRefusal,
): string {
  if (waitingReason === 'remote_held')
    return `Sent from ${senderLabel ?? 'a paired computer'} ${HELD_CONNECTION_REASON} ${queuedMessageHeldAction(heldOn)}`;
  if (waitingReason === 'billing_check' && heldOn)
    return `${PAYER_REFUSED} Edit and save it on the computer it’s queued on.`;
  if (waitingReason === 'steer_unavailable' && steerRefusal)
    return `Couldn’t steer: ${QUEUED_MESSAGE_STEER_REFUSAL_COPY[steerRefusal]}. Sends after this reply.`;
  return QUEUED_MESSAGE_WAITING_REASON_COPY[waitingReason];
}

export type QueuedMessageReasonProps = {
  readonly spacing?: 'parent';
} & (
  | {
      readonly reason: string;
      readonly waitingReason?: never;
    }
  | {
      readonly waitingReason: QueuedMessageWaitingReason;
      readonly senderLabel?: string;
      readonly heldOn?: QueuedMessageHeldOn;
      readonly steerRefusal?: QueuedMessageSteerRefusal;
      readonly layout?: 'stack' | 'inline';
      readonly reason?: never;
    }
);

export const QUEUED_MESSAGE_LABEL_TEXT_CLASS = CHAT_META_TEXT_CLASS;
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
          Sent from {name(props.senderLabel, 'a paired computer')}{' '}
          {HELD_CONNECTION_REASON} Send it from{' '}
          {name(props.heldOn?.hostLabel, heldRowSource(props.heldOn))}, or
          delete it.
        </>
      );
      return inline ? (
        <Tooltip label={text} allowShrink replayBlock showOnTouch>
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
  readonly heading?: ReactNode;
  readonly reason?: string;
  readonly waitingReason?: QueuedMessageWaitingReason;
  readonly senderLabel?: string;
  readonly heldOn?: QueuedMessageHeldOn;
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
