import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { BotOpenOrigin } from '@canopy/ui-app/bots';

export interface OpenBotHandlers {
  readonly openAppAdvisor: () => void;
  readonly openCustomBot: (
    botId: string,
    contextProjectId: string | undefined,
  ) => void;
}

export function openBotFromSidebar(
  botId: string,
  handlers: OpenBotHandlers,
  origin?: BotOpenOrigin,
): void {
  if (botId === APP_ADVISOR_BOT_ID) {
    handlers.openAppAdvisor();
    return;
  }
  handlers.openCustomBot(botId, origin?.pinnedProjectId);
}
