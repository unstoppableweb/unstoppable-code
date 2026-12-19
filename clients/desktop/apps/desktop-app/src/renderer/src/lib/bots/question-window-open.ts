import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { AppAdvisorWindowOpenRequest } from '@canopy/desktop-shared/types';

/** What a question's open is decided from. */
export interface QuestionOpenContext {
  /** The Bot whose chat asked. */
  readonly askingBotId: string;
  /** The chat that asked, when main reports it. */
  readonly askingChatId: string | undefined;
  /** The Bot this renderer shows now. */
  readonly shownBotId: string;
  /**
   * Whether main has this renderer on the docked page or in the separate
   * window: not hidden, and not the floating panel, which shows only the
   * Orchestrator.
   */
  readonly onScreen: boolean;
  /**
   * CAN-10533: main marked the asking turn as one the person didn't start
   * (a watcher, a schedule or another chat), so its card never moves them.
   */
  readonly background?: boolean;
}

/**
 * How a question's card is presented: the open to send, or `waits` when it
 * stays in its chat unopened.
 */
export type QuestionCardPresentation = AppAdvisorWindowOpenRequest | 'waits';

/**
 * CAN-9517: how a question's card is brought into view. This is the one
 * place a question opens the Bot renderer; main only makes sure the renderer
 * exists to receive it.
 *
 * An Orchestrator question sends no open at all, not even a raise: the card
 * waits in its chat, whose row shows the question waiting, and the person
 * sees it there when they look. A custom Bot's question opens that Bot on
 * the chat that asked (BOTS-09, CAN-9867); main puts a custom Bot on the
 * docked page (`botWindowLayout`) and opens nothing when it can't show it.
 * A question from a turn the person didn't start always waits (CAN-10533):
 * its chat row and the Bot's badge show it, and a click opens it.
 */
export function questionWindowOpen(
  context: QuestionOpenContext,
): QuestionCardPresentation {
  if (context.background === true) return 'waits';
  if (context.askingBotId !== APP_ADVISOR_BOT_ID) {
    // Main takes OS focus only when this app is frontmost (CAN-1993).
    // For a Bot already on screen the open names nothing, so the chat stays
    // as it is and its composer asks the question.
    if (context.askingBotId === context.shownBotId && context.onScreen) {
      return { focus: true };
    }
    return {
      botId: context.askingBotId,
      ...(context.askingChatId === undefined
        ? {}
        : { chatId: context.askingChatId }),
      focus: true,
    };
  }
  return 'waits';
}
