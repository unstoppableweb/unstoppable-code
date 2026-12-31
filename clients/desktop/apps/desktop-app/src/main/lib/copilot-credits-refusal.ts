import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { effectiveTabAiCreditsRouting } from '../agents/effective-ai-credits-routing';
import { MessageRefusedBeforeSaveError } from './message-refusal';

export function copilotCreditsRefusal(
  agent: string | undefined,
  choice: ChatSendMessageRequest['aiCreditsRouting'],
): MessageRefusedBeforeSaveError | undefined {
  return agent === 'copilot' && effectiveTabAiCreditsRouting(choice, undefined)
    ? new MessageRefusedBeforeSaveError(
        "This chat is set to AI Credits, and Copilot can't use them. Nothing was sent. Turn AI Credits off for this chat or choose another model, then send again.",
      )
    : undefined;
}
