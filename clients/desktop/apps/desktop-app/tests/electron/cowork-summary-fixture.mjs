import { registerScenario } from './seeders/registerScenario.mjs';

export const HOME_COWORK_PROMPT =
  '[home-cowork-legacy] Start a fresh investigation';
export async function registerHomeCoworkScenario(baseUrl) {
  await registerScenario(baseUrl, 'home-cowork-legacy', {
    llm: {
      steps: [
        { text: 'Ready to investigate.', stopReason: 'end_turn', streamMs: 50 },
      ],
    },
  });
}

export const WORKSPACE_ID = 'cowork-default';

export function ordinal(index) {
  return String(index + 1).padStart(3, '0');
}

export function entryId(index) {
  return `summary-entry-${ordinal(index)}`;
}
