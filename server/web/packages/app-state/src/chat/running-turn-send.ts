import {
  isSteerTurnId,
  isTypedSteerProvider,
  resolveSendWhileRunningPreference,
  type ChatSteeringCapabilities,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';

/** The person's "When a turn is running" choice and the Labs gate over it. */
export interface RunningTurnSendChoice {
  readonly steerByDefaultEnabled: boolean;
  readonly preference: SendWhileRunning;
  /**
   * A read of the host's store confirmed the choice and nothing is saving:
   * only then is `preference` the person's.
   */
  readonly known: boolean;
}

/** Where a host keeps the choice, as a send while a turn runs reads it. */
export interface SendWhileRunningReadState {
  /** A read answered (including one showing nothing is saved). */
  readonly loaded: boolean;
  /** The last value a read or save confirmed; never an optimistic pick. */
  readonly confirmed: SendWhileRunning | undefined;
  /** A pick is being saved, so what the store holds is unknown. */
  readonly saving: boolean;
}

/**
 * The choice a send while a turn runs follows: Queue until a read has
 * confirmed a value, then the confirmed choice, else Steer while Labs "Steer
 * by default" is on. A pending or failed read, or a choice still being saved,
 * is an unknown, and every unknown queues (CAN-7353): a Send pressed while a
 * switch to Queue saves must not steer (CAN-7355). The placeholder and the
 * send both resolve through here.
 */
export function runningTurnSendChoice(
  store: SendWhileRunningReadState,
  steerByDefaultEnabled: boolean,
): RunningTurnSendChoice {
  const known = store.loaded && !store.saving;
  return {
    steerByDefaultEnabled,
    known,
    preference: known
      ? resolveSendWhileRunningPreference(
          store.confirmed,
          steerByDefaultEnabled,
        )
      : 'queue',
  };
}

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
   * The chat is one the host steers typed sends in: a local Cowork or Bot
   * chat, not a cloud or paired-computer chat.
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
 * that turn, or wait in the queue. This predicts the host's steering scope
 * (CAN-8967, CAN-10286, CAN-10287, CAN-8542, CAN-10288): Claude and Codex
 * turns in local Cowork, Code worktree and Bot chats with nothing else
 * waiting. The host still decides and may queue a steer request; every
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
    !isTypedSteerProvider(caps.provider) ||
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
