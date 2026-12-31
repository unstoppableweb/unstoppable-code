export interface SuggestedPrompt {
  readonly id: string;
  readonly text: string;
}

export const MAX_SUGGESTED_PROMPTS = 3;

export const COWORK_SUGGESTED_PROMPTS: readonly SuggestedPrompt[] = [
  'Summarize a long document I paste in',
  'Turn my rough notes into a clear plan',
  'Draft an email I have been putting off',
  "Explain something I don't understand yet",
  'Compare two options and weigh the tradeoffs',
  'Break a big job into small steps',
  'Rewrite this so it sounds more like me',
  'Give me feedback on something I wrote',
  'Make a checklist I can actually follow',
  'Turn a messy list into a table',
  'Plan a trip around a few fixed dates',
  'Help me think through a decision',
  'Find the questions I should be asking',
  'Practice a conversation I am nervous about',
  'Suggest a name for something I am starting',
].map((text, index) => ({ id: `cowork-${index + 1}`, text }));

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function pickSuggestedPrompts(
  pool: readonly SuggestedPrompt[] = COWORK_SUGGESTED_PROMPTS,
  random: () => number = Math.random,
): readonly SuggestedPrompt[] {
  return shuffled(pool, random).slice(0, MAX_SUGGESTED_PROMPTS);
}

export function pickCoworkSuggestedPrompts(): readonly SuggestedPrompt[] {
  return pickSuggestedPrompts();
}

export function coworkSuggestedPromptsFromHandoff(
  value: string | string[] | undefined,
): readonly SuggestedPrompt[] | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ids = value.split(',');
  if (ids.length > MAX_SUGGESTED_PROMPTS || new Set(ids).size !== ids.length) {
    return null;
  }
  const prompts: SuggestedPrompt[] = [];
  for (const id of ids) {
    const prompt = COWORK_SUGGESTED_PROMPTS.find((entry) => entry.id === id);
    if (prompt === undefined) return null;
    prompts.push(prompt);
  }
  return prompts;
}
