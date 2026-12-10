import {
  isSteerTurnId,
  type ChatSteeringCapabilities,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';

/** What a composer knows when a person sends while a turn runs. */
export interface RunningTurnSendInput {
  /** Labs "Steer by default" is on for this person. */
  readonly steerByDefaultEnabled: boolean;
  /** The choice that applies ("When a turn is running"), if the host has one. */
  readonly preference: SendWhileRunning | undefined;
  /** The chat's host accepts `sendWhileRunning` and `steerTurnId` on a send. */
  readonly hostAcceptsSteerIntent: boolean;
  readonly steeringCapabilities: ChatSteeringCapabilities | undefined;
  /** The running turn's root user message id. */
  readonly runningTurnId: string | undefined;
  /**
   * The chat is one the host steers typed sends in: a local Cowork chat, not
   * a Bot, App Advisor, cloud or paired-computer chat.
   */
  readonly typedSteerChat: boolean;
  /** Another message already waits for this turn to end. */
  readonly otherRowsWaiting: boolean;
}

/** A send's request to steer the running turn it names. */
export interface RunningTurnSteerIntent {
  readonly sendWhileRunning: 'steer';
  readonly steerTurnId: string;
}

export type RunningTurnSendDecision =
  | { readonly mode: 'steer'; readonly intent: RunningTurnSteerIntent }
  | { readonly mode: 'queue' };

const QUEUE: RunningTurnSendDecision = { mode: 'queue' };

/**
 * Whether a message a person sends while a turn runs should ask to steer
 * that turn, or wait in the queue. This predicts the host's first-release
 * steering scope (CAN-8967): Codex turns in local Cowork chats with nothing
 * else waiting. The host still decides and may queue a steer request; every
 * input the composer cannot confirm decides queue.
 */
export function decideRunningTurnSend(
  input: RunningTurnSendInput,
): RunningTurnSendDecision {
  const caps = input.steeringCapabilities;
  if (
    !input.steerByDefaultEnabled ||
    input.preference !== 'steer' ||
    !input.hostAcceptsSteerIntent ||
    !input.typedSteerChat ||
    input.otherRowsWaiting ||
    caps?.steer !== true ||
    caps.provider !== 'codex' ||
    !isSteerTurnId(input.runningTurnId)
  ) {
    return QUEUE;
  }
  return {
    mode: 'steer',
    intent: { sendWhileRunning: 'steer', steerTurnId: input.runningTurnId },
  };
}

/**
 * A steer request captured when Send was pressed, as it may go to the host:
 * kept only while the chat still runs the turn it names. Any other turn, or
 * none, means the message queues.
 */
export function steerIntentForLiveTurn(
  intent: RunningTurnSteerIntent | undefined,
  liveTurnId: string | undefined,
): RunningTurnSteerIntent | undefined {
  return intent !== undefined && intent.steerTurnId === liveTurnId
    ? intent
    : undefined;
}
