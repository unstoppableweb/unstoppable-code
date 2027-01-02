import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  readHostedTurnSettings,
  type HostedTurnSettings,
} from './daemon-chat-hosted-turn-settings';

type Chat = Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId'>;

export async function daemonHidesCopilotSecrets(
  chat: Chat,
  read: HostedTurnSettings,
): Promise<boolean> {
  if (read.status === 'unread' || read.hidesCopilotSecrets !== true)
    return false;
  try {
    const { daemonHidesSavedSecrets } =
      await import('../agent-secrets/daemon-guard-feed');
    return await daemonHidesSavedSecrets(chat);
  } catch (error) {
    logMainProcessWarn(
      "[chat] Couldn't confirm that core-daemon hides saved secrets, so a Copilot turn stays in the app",
      { error: error instanceof Error ? error.name : 'unknown' },
    );
    return false;
  }
}

export async function daemonHidesSecretsOfCopilotChat({
  projectId,
  worktreeId,
  chatId,
}: Chat & Pick<ChatSendMessageRequest, 'chatId'>): Promise<boolean> {
  if (!chatId) return false;
  const chat = { projectId, worktreeId, chatId };
  return daemonHidesCopilotSecrets(
    chat,
    await readHostedTurnSettings(chat, { checkCopilotTurn: true }),
  );
}
