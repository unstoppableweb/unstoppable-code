import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ApprovalRule } from '@canopy/protocol/approval-policy';
import { stableStringify } from '@canopy/protocol/plans';

export interface ChatSessionRuleTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type ChatSessionRuleSave = 'saved' | 'chat_missing' | 'rule_conflict';

export async function saveChatSessionRule(
  repository: Pick<ChatStateV2Repository, 'transactWith'>,
  target: ChatSessionRuleTarget,
  rule: ApprovalRule,
): Promise<ChatSessionRuleSave> {
  let outcome: ChatSessionRuleSave = 'chat_missing';
  await repository.transactWith(
    { projectId: target.projectId, worktreeId: target.worktreeId },
    (current) => {
      const tab = current.tabsFile.tabs.find(({ id }) => id === target.chatId);
      if (!tab || tab.kind === 'file') {
        outcome = 'chat_missing';
        return [];
      }
      const stored = tab.sessionApprovalRules ?? [];
      const same = stored.find(({ id }) => id === rule.id);
      if (same) {
        outcome =
          stableStringify(same) === stableStringify(rule)
            ? 'saved'
            : 'rule_conflict';
        return [];
      }
      outcome = 'saved';
      return [
        {
          type: 'tab.metadata_patched',
          tabId: tab.id,
          patch: { sessionApprovalRules: [...stored, rule] },
        },
      ];
    },
    { source: 'renderer-command', chatIds: [target.chatId] },
  );
  return outcome;
}
