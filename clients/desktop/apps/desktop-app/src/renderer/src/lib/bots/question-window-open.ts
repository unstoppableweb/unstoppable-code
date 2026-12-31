import { APP_ADVISOR_BOT_ID } from '@canopy/protocol/chat-targets';
import type { AppAdvisorWindowOpenRequest } from '@canopy/desktop-shared/types';

export interface QuestionOpenContext {
  readonly askingBotId: string;
  readonly askingChatId: string | undefined;
  readonly shownBotId: string;
  readonly shownChatId: string | undefined;
  readonly onScreen: boolean;
  readonly composerHasDraft: boolean;
  readonly background?: boolean;
}

export type QuestionCardPresentation = AppAdvisorWindowOpenRequest | 'waits';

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
  return { focus: true };
}
