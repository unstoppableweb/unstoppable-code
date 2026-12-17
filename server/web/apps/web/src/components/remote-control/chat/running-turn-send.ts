import {
  decideRunningTurnSend,
  type RunningTurnSendChoice,
  type RunningTurnSendDecision,
} from '@canopy/app-state';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { RemoteControlStandaloneChatEntity } from '../remote-control-types';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

/** Delivery rows still on their way to the running turn, as desktop reads them. */
const DELIVERY_ROW_WAITING_STATES: ReadonlySet<string> = new Set([
  'sending',
  'pending',
  'cancelling',
]);

/** What web Remote Control knows when a person sends in a Cowork chat. */
export interface WebRunningTurnSendInputs {
  /** The account's "When a turn is running" choice and its Labs gate. */
  readonly choice: RunningTurnSendChoice;
  /** The selected computer's open session announced `chatSendSteerIntent`. */
  readonly hostAcceptsSteerIntent: boolean;
  /** The chat's live summary from that computer, if it has one. */
  readonly chat:
    | Pick<
        RemoteControlStandaloneChatEntity,
        | 'projectLocalId'
        | 'runningTurnId'
        | 'steeringCapabilities'
        | 'queuedMessages'
        | 'inputDelivery'
      >
    | undefined;
  /** This view's own sends to the chat still waiting for their receipt. */
  readonly sendsInFlight?: number;
}

/**
 * Whether a person's typed send in a Cowork chat on the paired computer asks
 * to steer its running turn (CAN-10289), from this browser's view of it. A
 * Cowork chat that is not a Bot's is the one the computer steers typed sends
 * in; every input it cannot confirm queues, and the computer still decides.
 */
export function decideWebRunningTurnSend({
  choice,
  hostAcceptsSteerIntent,
  chat,
  sendsInFlight = 0,
}: WebRunningTurnSendInputs): RunningTurnSendDecision {
  const projectLocalId = chat?.projectLocalId;
  return decideRunningTurnSend({
    steerByDefaultEnabled: choice.steerByDefaultEnabled,
    preference: choice.known ? choice.preference : undefined,
    hostAcceptsSteerIntent,
    steeringCapabilities: chat?.steeringCapabilities,
    runningTurnId: chat?.runningTurnId,
    typedSteerChat:
      projectLocalId !== undefined &&
      !isBotProjectId(projectLocalId) &&
      !isCloudLocalId(projectLocalId),
    otherRowsWaiting:
      sendsInFlight > 0 ||
      (chat?.queuedMessages?.length ?? 0) > 0 ||
      chat?.inputDelivery?.some((row) =>
        DELIVERY_ROW_WAITING_STATES.has(row.state),
      ) === true,
  });
}
