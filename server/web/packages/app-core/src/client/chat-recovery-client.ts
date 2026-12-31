import type { ChatPlanReviewApproval } from '@canopy/protocol/canopy-core';

export interface ChatRecoveryTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface ChatResolvePlanExitArgs extends ChatRecoveryTarget {
  readonly approval: ChatPlanReviewApproval;
}

export type ChatResolvePlanExitOutcome =
  | 'started'
  | 'conflict'
  | 'approved_not_started'
  | 'rejected';

export interface ChatResolvePlanExitResult {
  readonly outcome: ChatResolvePlanExitOutcome;
}

export interface ChatFailedTurnRetryArgs extends ChatRecoveryTarget {
  readonly turnUserMessageId: string;
  readonly noticeText: string;
}

export type ChatFailedTurnRetryUnavailableReason =
  | 'busy'
  | 'not_current'
  | 'out_of_range'
  | 'unavailable';

export type ChatFailedTurnRetryCheckResult =
  | {
      readonly available: true;
      readonly resendsUserMessage: boolean;
    }
  | {
      readonly available: false;
      readonly reason: ChatFailedTurnRetryUnavailableReason;
    };

export interface ChatFailedTurnRetryResult {
  readonly userMessageId: string;
  readonly disposition: 'applied' | 'already_applied';
}

export interface ChatRecoveryQueryMap {
  'chat.checkFailedTurnRetry': {
    args: ChatFailedTurnRetryArgs;
    result: ChatFailedTurnRetryCheckResult;
  };
}

export interface ChatRecoveryCommandMap {
  'chat.resolvePlanExit': {
    args: ChatResolvePlanExitArgs;
    result: ChatResolvePlanExitResult;
  };
  'chat.retryFailedTurn': {
    args: ChatFailedTurnRetryArgs;
    result: ChatFailedTurnRetryResult;
  };
}
