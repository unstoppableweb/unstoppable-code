import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ApprovalMode } from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_TURN_LAUNCH_WAKE_REVISION,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchReceipt,
  type CoreChatTurnLaunchWake,
} from '@canopy/protocol/canopy-core';

const LAUNCH = 'core.chat.turn.launch';

export interface MainHostedRunFacts {
  readonly receipt: CoreChatTurnLaunchReceipt;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly turnRunId: string;
}

export interface MainHostedWakeAsk {
  readonly after: MainHostedRunFacts;
  readonly launchRequestId: string;
  readonly eventNamespace: string;
  readonly wake: CoreChatTurnLaunchWake;
}

export interface MainHostedWakeAnswer {
  readonly turnRunId: string;
  readonly approvalMode?: ApprovalMode;
  readonly planMode?: boolean;
}

export function servesHostedWakes(
  revisions: ReadonlyMap<string, number> | undefined,
): boolean {
  return (revisions?.get(LAUNCH) ?? 1) >= CORE_CHAT_TURN_LAUNCH_WAKE_REVISION;
}

export function isScopeDeleting(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.chat.scope.deleting'
  );
}
