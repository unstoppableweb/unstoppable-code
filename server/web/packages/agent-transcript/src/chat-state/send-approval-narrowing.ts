import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';

/** The approval a turn starts with. */
export interface TurnApproval {
  approvalMode: ApprovalMode;
  sessionApprovalRules: readonly ApprovalRule[];
}
