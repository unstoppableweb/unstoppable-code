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
  /** The chat this renderer shows now, when it shows one. */
  readonly shownChatId: string | undefined;
  /**
   * Whether the person is looking at this renderer: main has it on the docked
   * page, or in the separate window while that window has focus. Not when
   * hidden, and not the floating panel, which shows only the Orchestrator.
   */
  readonly onScreen: boolean;
  /** Whether a composer in this renderer holds a draft the person is writing. */
  readonly composerHasDraft: boolean;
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
 * A question never takes the person away from what they are looking at or
 * typing in (CAN-10675). It waits in its chat, whose row and Bot show it
 * waiting, and a click opens it. That covers an Orchestrator question, a
 * question from a turn the person didn't start (CAN-10533), and a custom
 * Bot's question while that Bot's page is hidden or the person is on another
 * Bot or chat. Only the Bot and chat already on screen bring it into view in
 * place, and even then not while a composer holds a draft, so the cursor
 * stays where the person is typing.
 */
export function questionWindowOpen(
  context: QuestionOpenContext,
): QuestionCardPresentation {
  const onScreenInChat =
    context.askingBotId !== APP_ADVISOR_BOT_ID &&
    context.background !== true &&
    context.onScreen &&
    context.askingBotId === context.shownBotId &&
    context.askingChatId !== undefined &&
    context.askingChatId === context.shownChatId;
  if (!onScreenInChat || context.composerHasDraft) return 'waits';
  // The open names nothing, so the chat stays as it is and its composer asks
  // the question. Main takes OS focus only when this app is frontmost
  // (CAN-1993).
  return { focus: true };
}
