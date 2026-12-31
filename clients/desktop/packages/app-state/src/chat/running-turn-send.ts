import {
  isSteerTurnId,
  isTypedSteerProvider,
  resolveSendWhileRunningPreference,
  type ChatSteeringCapabilities,
  type SendWhileRunning,
} from '@canopy/protocol/remote-control/shell';

export interface RunningTurnSendChoice {
  readonly preference: SendWhileRunning;
  readonly known: boolean;
}

export interface SendWhileRunningReadState {
  readonly loaded: boolean;
  readonly confirmed: SendWhileRunning | undefined;
  readonly saving: boolean;
}

export function runningTurnSendChoice(
  store: SendWhileRunningReadState,
): RunningTurnSendChoice {
  const known = store.loaded && !store.saving;
  return {
    known,
    preference: known
      ? resolveSendWhileRunningPreference(store.confirmed)
      : 'queue',
  };
}

export interface RunningTurnSendInput {
  readonly preference: SendWhileRunning | undefined;
  readonly hostAcceptsSteerIntent: boolean;
  readonly steeringCapabilities: ChatSteeringCapabilities | undefined;
  readonly runningTurnId: string | undefined;
  readonly typedSteerChat: boolean;
  readonly otherRowsWaiting: boolean;
}

export interface RunningTurnSteerIntent {
  readonly sendWhileRunning: 'steer';
  readonly steerTurnId: string;
}

export type RunningTurnSendDecision =
  | { readonly mode: 'steer'; readonly intent: RunningTurnSteerIntent }
  | { readonly mode: 'queue' };

const QUEUE: RunningTurnSendDecision = { mode: 'queue' };

export function decideRunningTurnSend(
  input: RunningTurnSendInput,
): RunningTurnSendDecision {
  const caps = input.steeringCapabilities;
  if (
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

export function steerIntentForLiveTurn(
  intent: RunningTurnSteerIntent | undefined,
  liveTurnId: string | undefined,
): RunningTurnSteerIntent | undefined {
  return intent !== undefined && intent.steerTurnId === liveTurnId
    ? intent
    : undefined;
}
