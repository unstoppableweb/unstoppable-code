import {
  CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION,
  type CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import {
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import { loginToSend } from './daemon-sender-login';

export type MessageLoginService = Parameters<typeof loginToSend>[0];

export async function messageLogin(
  service?: MessageLoginService,
): Promise<Pick<CoreChatTurnLaunchIntent, 'claudeLogin' | 'serviceLogins'>> {
  try {
    const session =
      service ??
      (await openDaemonChatSession('electron-main:chat-messaging', [
        'core.chat.write',
      ]));
    return (
      loginToSend(
        session,
        'core.chat.message.send',
        CORE_CHAT_MESSAGE_SEND_CLAUDE_LOGIN_REVISION,
      ) ?? {}
    );
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}
