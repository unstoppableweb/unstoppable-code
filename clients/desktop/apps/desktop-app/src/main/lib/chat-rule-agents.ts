import { usesPersonalTurnHost } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { ApprovalRule } from '@canopy/desktop-shared/types';
import { isOllamaModel } from '@canopy/execution-engine/model-catalog';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import { hasOwnDispatcher } from '../canopy-runtime/chat-send-route-facts';

interface RuleChat {
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly providerType?: string;
  readonly model?: string | null;
}

function isCodexWorktreeChat(
  { projectId, worktreeId, providerType, model }: RuleChat,
  provider: string,
): boolean {
  return (
    provider === 'codex' &&
    providerType !== 'ollama' &&
    !(model && isOllamaModel(model)) &&
    projectId !== undefined &&
    worktreeId !== COWORK_HOME_WORKTREE_ID &&
    !hasOwnDispatcher({ projectId, worktreeId })
  );
}

export function coreDaemonAppliesChatRules(
  provider: string | undefined,
  rules: readonly Pick<ApprovalRule, 'behavior'>[] | 'unread',
  chat: RuleChat,
): boolean {
  if (provider === 'claude' || usesPersonalTurnHost(provider)) return true;
  if ((provider !== 'codex' && provider !== 'ollama') || rules === 'unread')
    return false;
  const checksDenies = isCodexWorktreeChat(chat, provider);
  return rules.every(
    ({ behavior }) =>
      behavior === 'allow' || (checksDenies && behavior === 'deny'),
  );
}
