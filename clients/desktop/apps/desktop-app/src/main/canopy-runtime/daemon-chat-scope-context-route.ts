import { runAgentHostWrite } from '@canopy/core-client';
import type { WatcherStoreBotFence } from '@canopy/protocol/canopy-core';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import { scopeMeta } from './daemon-chat-scope-fence';
import { resolveChatScopeRoute } from './daemon-chat-scope-route';
import { daemonSession } from './daemon-chat-scope-session';
import { daemonOnly, typedChatDaemonError } from './daemon-chat-session';

export async function setDaemonChatExecutionContext(
  scope: { projectId: string; worktreeId: string },
  chatId: string,
  executionContext: string,
  botFences: WatcherStoreBotFence[] | undefined,
  beforePublish: () => void,
  deadlineAt: string,
  intent?: 'hookStart',
): Promise<void> {
  if (resolveChatScopeRoute()() !== 'daemon')
    throw daemonOnly('core.chat.scope.setExecutionContext');
  const params = {
    scope: canonicalDaemonChatScope(scope),
    chatId,
    executionContext,
    ...(intent === 'hookStart' && { hookStart: true as const }),
    botFences,
    _meta: { ...scopeMeta(), deadlineAt },
  };
  try {
    await runAgentHostWrite({
      operation: 'core.chat.scope.setExecutionContext',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        beforePublish();
        attempt.markDispatched();
        return client.instruction(
          'core.chat.scope.setExecutionContext',
          params,
        );
      },
    });
  } catch (error) {
    throw typedChatDaemonError(error);
  }
  beforePublish();
}
