import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { trackPendingCodexFork } from '@canopy/core-runtime/node/agent/providers/codex';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { AgentModelConfig } from '@canopy/desktop-shared/types';
import { CORE_CHAT_CODEX_THREAD_GRANTS } from '@canopy/protocol/canopy-core';
import { readCodexSpeedRecord } from '@canopy/protocol/codex-speed';
import { canonicalDaemonChatScope } from '../lib/cowork-migration-map';
import {
  chatHostPlatform,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';

const OPERATION = 'core.chat.codexThread.fork';

export const DAEMON_CODEX_THREAD_FORK_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export interface CodexThreadForkRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly selectedRepoId?: string;
  readonly sourceThreadId: string;
  readonly modelConfig?: Pick<AgentModelConfig, 'speed' | 'fastMode'>;
  readonly codexFastModeEnabled?: boolean;
}

async function forkInDaemon(
  request: CodexThreadForkRequest,
  saveToChat: boolean,
): Promise<string> {
  const platform = chatHostPlatform();
  if (platform === null || !DAEMON_CODEX_THREAD_FORK_PLATFORMS[platform])
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This computer cannot fork Codex threads.',
      retry: { kind: 'never' },
    });
  const { projectId, worktreeId, chatId, selectedRepoId } = request;
  const speed = readCodexSpeedRecord(
    request.modelConfig,
    request.codexFastModeEnabled,
  );
  try {
    const client = await openDaemonChatSession(
      'electron-main:chat-codex-thread-fork',
      [CORE_CHAT_CODEX_THREAD_GRANTS.fork],
    );
    const { threadId } = await client.instruction(OPERATION, {
      ...canonicalDaemonChatScope({ projectId, worktreeId }),
      chatId,
      ...(selectedRepoId !== undefined && { selectedRepoId }),
      sourceThreadId: request.sourceThreadId,
      ...(speed !== undefined && { speed }),
      saveToChat,
    });
    return threadId;
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

export function forkCodexThreadIntoChat(
  request: CodexThreadForkRequest,
): Promise<string> {
  return trackPendingCodexFork(request, () => forkInDaemon(request, true));
}

export function forkCodexThreadForNewChat(
  request: CodexThreadForkRequest,
): Promise<string> {
  return forkInDaemon(request, false);
}
