import type { RepoRulesStatus } from '@canopy/protocol/repo-rules';
import { ruleCountLabel } from './repoRulesCopy';

export interface RepoRulesAppliedToastCopy {
  readonly title: string;
  readonly message: string;
}

export function repoRulesAppliedToastCopy(result: {
  readonly status: Pick<RepoRulesStatus, 'enabled'>;
  readonly ruleCount: number;
}): RepoRulesAppliedToastCopy {
  if (!result.status.enabled)
    return {
      title: 'Cursor rules off',
      message: "New chats won't use this project's Cursor rules.",
    };
  return {
    title: 'Cursor rules on',
    message: `${ruleCountLabel(result.ruleCount)} ${
      result.ruleCount === 1 ? 'applies' : 'apply'
    } to new chats.`,
  };
}
