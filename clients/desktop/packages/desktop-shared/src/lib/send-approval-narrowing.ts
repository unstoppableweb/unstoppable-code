import {
  APPROVAL_MODES,
  type ApprovalMode,
  type ApprovalRule,
} from '@canopy/execution-engine/types/approvals';
import {
  limitAllowRules,
  sendDenyRulesBeyond,
} from '@canopy/protocol/approval-policy';
import type { TurnApproval } from '@canopy/agent-transcript/chat-state/send-approval-narrowing';
export {
  limitAllowRules,
  narrowSessionApprovalRules,
  sendDenyRulesBeyond,
  turnSessionApprovalRules,
} from '@canopy/protocol/approval-policy';
export type { TurnApproval } from '@canopy/agent-transcript/chat-state/send-approval-narrowing';

export function isStricterApprovalMode(
  mode: ApprovalMode,
  than: ApprovalMode,
): boolean {
  return APPROVAL_MODES.indexOf(mode) < APPROVAL_MODES.indexOf(than);
}

export function narrowApprovalMode(
  saved: ApprovalMode,
  requested: ApprovalMode | undefined,
): ApprovalMode {
  return requested !== undefined && isStricterApprovalMode(requested, saved)
    ? requested
    : saved;
}

export function sessionApprovalRulesWithin(
  held: readonly ApprovalRule[],
  rules: readonly ApprovalRule[],
): boolean {
  return (
    limitAllowRules(held, rules).length === held.length &&
    sendDenyRulesBeyond(held, rules).length === 0
  );
}

export function sessionApprovalWithinTurn(
  mode: ApprovalMode | undefined,
  rules: readonly ApprovalRule[] | undefined,
  turn: TurnApproval,
  tabRules: readonly ApprovalRule[],
): boolean {
  const rulesWithin = rules
    ? sessionApprovalRulesWithin(rules, turn.sessionApprovalRules)
    : sessionApprovalRulesWithin(tabRules, turn.sessionApprovalRules) &&
      sessionApprovalRulesWithin(turn.sessionApprovalRules, tabRules);
  return (
    !isStricterApprovalMode(turn.approvalMode, mode ?? 'full-access') &&
    rulesWithin
  );
}
