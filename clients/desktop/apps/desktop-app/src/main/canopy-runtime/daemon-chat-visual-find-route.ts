import { runAgentHostRead } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CoreChatVisualFindParams,
  CoreChatVisualFindResult,
} from '@canopy/protocol/canopy-core';
import { daemonChatReadScope } from './daemon-chat-cowork-scope';
import { daemonSession } from './daemon-chat-route';
import {
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

export const DAEMON_CHAT_VISUAL_FIND_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const routesChatVisualFindToDaemon = (): boolean =>
  resolveDaemonChatRoute(DAEMON_CHAT_VISUAL_FIND_PLATFORMS)() === 'daemon';

export async function findChatVisualOnDaemon(
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  match: CoreChatVisualFindParams['match'],
): Promise<CoreChatVisualFindResult['visual']> {
  const local = {
    workspaceId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId,
  };
  const { daemonScope } = daemonChatReadScope(local);
  try {
    const { visual } = await runAgentHostRead({
      operation: 'core.chat.visual.find',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        return client.query('core.chat.visual.find', {
          scope: daemonScope,
          match,
        });
      },
    });
    return visual;
  } catch (error) {
    const typed = typedChatDaemonError(error);
    if (
      typed instanceof CanopyOperationError &&
      typed.payload.kind === 'not_found'
    )
      return null;
    throw typed;
  }
}
