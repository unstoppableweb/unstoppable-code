import { runAgentHostRead } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { CoreChatCopySources } from '@canopy/protocol/canopy-core';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { daemonSession } from './daemon-chat-route';
import {
  daemonOnly,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

export const DAEMON_CHAT_COPY_SOURCES_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const READ_TIMEOUT_MS = 10_000;

export async function readChatCopySourcesOnDaemon(
  projectId: string,
  worktreeId: string,
  chatId: string,
): Promise<CoreChatCopySources | null> {
  if (resolveDaemonChatRoute(DAEMON_CHAT_COPY_SOURCES_PLATFORMS)() !== 'daemon')
    throw daemonOnly('core.chat.copySources.get');
  const scope = canonicalDaemonRoutedChatScope({
    workspaceId: projectId,
    worktreeId,
  });
  try {
    const { chat } = await runAgentHostRead({
      operation: 'core.chat.copySources.get',
      daemon: async (attempt) => {
        const client = await daemonSession();
        attempt.markReached();
        const deadline = Date.now() + READ_TIMEOUT_MS;
        return client.query(
          'core.chat.copySources.get',
          { scope, chatId },
          { metadata: { deadlineAt: new Date(deadline).toISOString() } },
        );
      },
    });
    return chat;
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}
