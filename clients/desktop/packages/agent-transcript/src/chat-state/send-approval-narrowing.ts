import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';

export interface TurnApproval {
  approvalMode: ApprovalMode;
  sessionApprovalRules: readonly ApprovalRule[];
}
