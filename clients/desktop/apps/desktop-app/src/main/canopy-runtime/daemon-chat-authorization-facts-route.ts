import { runAgentHostRead } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { CoreChatAuthorizationFacts } from '@canopy/protocol/canopy-core';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { runWithWorkflowScopeAccess } from '../pipeline-editor/workflow-scope-access';
import { daemonSession } from './daemon-chat-route';
import {
  daemonOnly,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import { readRepeatingWhileBusy } from './service-overload-repeat';

export const DAEMON_CHAT_AUTHORIZATION_FACTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const READ_TIMEOUT_MS = 10_000;

export interface AuthorizationFactsReadOptions {
  readonly askOnce?: true;
}

export async function readChatAuthorizationFactsOnDaemon(
  projectId: string,
  worktreeId: string,
  chatId: string,
  { askOnce }: AuthorizationFactsReadOptions = {},
): Promise<CoreChatAuthorizationFacts | null> {
  if (
    resolveDaemonChatRoute(DAEMON_CHAT_AUTHORIZATION_FACTS_PLATFORMS)() !==
    'daemon'
  )
    throw daemonOnly('core.chat.authorizationFacts.get');
  const scope = canonicalDaemonRoutedChatScope({
    workspaceId: projectId,
    worktreeId,
  });
  try {
    const { chat } = await runWithWorkflowScopeAccess(
      { projectId, worktreeId },
      () =>
        runAgentHostRead({
          operation: 'core.chat.authorizationFacts.get',
          daemon: async (attempt) => {
            const client = await daemonSession();
            attempt.markReached();
            const deadlineAt = new Date(
              Date.now() + READ_TIMEOUT_MS,
            ).toISOString();
            const read = (): Promise<{
              chat: CoreChatAuthorizationFacts | null;
            }> =>
              client.query(
                'core.chat.authorizationFacts.get',
                { scope, chatId },
                { metadata: { deadlineAt } },
              );
            return askOnce ? read() : readRepeatingWhileBusy(read, deadlineAt);
          },
        }),
    );
    return chat;
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}
