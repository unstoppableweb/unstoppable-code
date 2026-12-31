export const CODEX_PROMPT_SUGGESTION_PROMPT =
  'Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it, in under 20 words. Do not use tools. If there is no clear next step, reply with nothing.';

export const CODEX_PROMPT_SUGGESTION_EFFORT = 'low';

export function codexPromptSuggestionText(response: unknown): string | null {
  if (typeof response !== 'object' || response === null) return null;
  const text: unknown = Reflect.get(response, 'text');
  const trimmed = typeof text === 'string' ? text.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
}
