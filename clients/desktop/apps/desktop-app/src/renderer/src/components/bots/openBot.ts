import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { BotOpenOrigin } from '@canopy/ui-app/bots';

export interface OpenBotHandlers {
  /** Opens the Orchestrator exactly as its nav row did. */
  readonly openAppAdvisor: () => void;
  /**
   * Opens a custom Bot on its Primary chat in the one Bot renderer
   * (BOTS-09).
   */
  readonly openCustomBot: (
    botId: string,
    contextProjectId: string | undefined,
  ) => void;
}

/**
 * Opens a Bot from a sidebar row (BOTS-08). The default Bot opens the
 * Orchestrator as before; a custom Bot opens its Primary chat in the same
 * Bot renderer (BOTS-09).
 */
export function openBotFromSidebar(
  botId: string,
  handlers: OpenBotHandlers,
  origin?: BotOpenOrigin,
): void {
  if (botId === APP_ADVISOR_BOT_ID) {
    handlers.openAppAdvisor();
    return;
  }
  // A pinned row offers its project as the composer's context chip.
  handlers.openCustomBot(botId, origin?.pinnedProjectId);
}
