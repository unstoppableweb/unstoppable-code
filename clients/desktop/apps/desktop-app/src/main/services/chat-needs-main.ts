import { getSession } from '@canopy/core-runtime/node/agent/session';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { readHostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { withStatedTools } from '../canopy-runtime/own-usage-resume';
import { appSendKeptBy } from '../lib/stored-send-settings';

interface WatcherSend {
  readonly send: ChatSendMessageRequest;
  readonly needsMain: boolean;
}

export async function watcherSendOf(
  send: ChatSendMessageRequest,
): Promise<WatcherSend> {
  const stays = { send, needsMain: true };
  if (getSession(send.projectId, send.worktreeId, send.chatId) !== undefined)
    return stays;
  try {
    if ((await appSendKeptBy('watcher', send)) !== undefined) return stays;
    const stated = await withStatedTools(
      send,
      await readHostedTurnSettings(send),
    );
    return stated ? { send: stated, needsMain: false } : stays;
  } catch {
    return stays;
  }
}
