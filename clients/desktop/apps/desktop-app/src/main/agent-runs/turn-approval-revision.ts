import { approvalPolicyWorkspaceId } from '../approvals/approval-rule-sources';
import {
  getApprovalDefaultsRevision,
  getChatApprovalStateRevision,
  getGlobalApprovalRulesRevision,
  getGlobalApprovalRulesSaveGeneration,
  getWorkspaceApprovalRulesRevision,
  getWorkspaceApprovalRulesSaveGeneration,
} from '../approvals/rule-revisions';

export interface ChatTurnApprovalChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export function chatTurnApprovalRevision(chat: ChatTurnApprovalChat): number {
  const workspaceId = approvalPolicyWorkspaceId(chat);
  return (
    getApprovalDefaultsRevision() +
    getChatApprovalStateRevision(chat) +
    getWorkspaceApprovalRulesRevision(workspaceId) +
    getWorkspaceApprovalRulesSaveGeneration(workspaceId) +
    getGlobalApprovalRulesRevision() +
    getGlobalApprovalRulesSaveGeneration()
  );
}

export function chatTurnPolicyTierRevision(chat: ChatTurnApprovalChat): number {
  const workspaceId = approvalPolicyWorkspaceId(chat);
  return (
    getApprovalDefaultsRevision() +
    getWorkspaceApprovalRulesRevision(workspaceId) +
    getWorkspaceApprovalRulesSaveGeneration(workspaceId) +
    getGlobalApprovalRulesRevision() +
    getGlobalApprovalRulesSaveGeneration()
  );
}
