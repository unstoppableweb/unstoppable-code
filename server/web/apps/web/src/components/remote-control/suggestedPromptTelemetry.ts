import type { SuggestedPrompt } from './suggestedPrompts';

export type SuggestedPromptSurface = 'chat' | 'home';

export const SUGGESTED_PROMPT_SELECTION_EVENT = 'suggested_prompt_selection';

export interface SuggestedPromptSelectionEvent {
  readonly surface: SuggestedPromptSurface;
  readonly id: string;
  readonly index: number;
}

export type SuggestedPromptReporter = (
  event: SuggestedPromptSelectionEvent,
) => void;

let reporter: SuggestedPromptReporter | null = null;

export function setSuggestedPromptReporter(
  next: SuggestedPromptReporter | null,
): void {
  reporter = next;
}

export function trackSuggestedPromptSelection(
  surface: SuggestedPromptSurface,
  prompt: SuggestedPrompt,
  index: number,
): void {
  const sink = reporter;
  if (sink === null) {
    return;
  }
  try {
    sink({ surface, id: prompt.id, index });
  } catch {}
}
