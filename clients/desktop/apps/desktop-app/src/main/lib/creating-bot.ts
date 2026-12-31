import type { TaskCreator } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
} from '@canopy/protocol/chat-targets';

/**
 * The custom Bot whose chat is in `chatProjectId`, or undefined (CAN-8697):
 * the Orchestrator and every other project record no creator. Callers pass
 * the chat's project from a trusted record, never from an action or request.
 */
export function creatingBot(
  chatProjectId: string | undefined,
): TaskCreator | undefined {
  const botId =
    chatProjectId === undefined ? null : botIdForProjectId(chatProjectId);
  return botId === null || botId === APP_ADVISOR_BOT_ID
    ? undefined
    : { kind: 'bot', botId };
}
