import type { TaskCreator } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';

export function creatingBot(
  chatProjectId: string | undefined,
): TaskCreator | undefined {
  const botId =
    chatProjectId === undefined ? null : botIdForProjectId(chatProjectId);
  return botId === null || botId === APP_ADVISOR_BOT_ID
    ? undefined
    : { kind: 'bot', botId };
}
