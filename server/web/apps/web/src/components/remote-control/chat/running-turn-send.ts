import {
  decideRunningTurnSend,
  type RunningTurnSendChoice,
  type RunningTurnSendDecision,
} from '@canopy/app-state';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { RemoteControlStandaloneChatEntity } from '../remote-control-types';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';

const DELIVERY_ROW_WAITING_STATES: ReadonlySet<string> = new Set([
  'sending',
  'pending',
  'cancelling',
]);

export interface WebRunningTurnSendInputs {
  readonly choice: RunningTurnSendChoice;
  readonly hostAcceptsSteerIntent: boolean;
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
  readonly sendsInFlight?: number;
}

export function decideWebRunningTurnSend({
  choice,
  hostAcceptsSteerIntent,
  chat,
  sendsInFlight = 0,
}: WebRunningTurnSendInputs): RunningTurnSendDecision {
  const projectLocalId = chat?.projectLocalId;
  return decideRunningTurnSend({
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
