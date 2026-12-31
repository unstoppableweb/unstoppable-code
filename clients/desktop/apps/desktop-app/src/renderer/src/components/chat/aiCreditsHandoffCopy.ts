import {
  AI_CREDITS_HANDOFF_COPY,
  type AiCreditsCheckFeedbackKind,
} from '@canopy/ui-shared';

export function aiCreditsHandoffCopy(
  feedback: AiCreditsCheckFeedbackKind | null,
): { readonly title: string; readonly message: string } {
  switch (feedback) {
    case 'uncovered':
      return AI_CREDITS_HANDOFF_COPY.uncovered;
    case 'check-failed':
      return AI_CREDITS_HANDOFF_COPY.checkFailed;
    default:
      return AI_CREDITS_HANDOFF_COPY.waiting;
  }
}
