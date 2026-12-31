import type {
  ApprovalCheck,
  ApprovalRequestDetails,
  ApprovalRuleTarget,
} from '../../types';

export interface NativeToolApprovalPort {
  check(
    check: ApprovalCheck,
    display: {
      title: string;
      details: ApprovalRequestDetails;
      suggestedTarget?: ApprovalRuleTarget;
      toolUseId?: string;
      signal?: AbortSignal;
    },
  ): Promise<{
    decision: 'allow' | 'deny';
    message?: string;
    stopTurn?: boolean;
  }>;
}
