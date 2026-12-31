export const HOME_HEADINGS: readonly string[] = [
  "Say what you'd like to get done",
  'Describe what you need, in your own words',
  "Share what you're working on today",
  'Start with a goal, a question, or a rough idea',
  "Get help with whatever's on your plate today",
  'Explain what you need and let the work begin',
] as const;

declare global {
  var __CANOPY_E2E_HOME_HEADING_INDEX__: number | undefined;
}

export function pickHomeHeading(): string {
  const e2eIndex = globalThis.__CANOPY_E2E_HOME_HEADING_INDEX__;
  if (
    e2eIndex !== undefined &&
    Number.isFinite(e2eIndex) &&
    Number.isInteger(e2eIndex) &&
    e2eIndex >= 0 &&
    e2eIndex < HOME_HEADINGS.length
  ) {
    return HOME_HEADINGS[e2eIndex];
  }
  const index = Math.floor(Math.random() * HOME_HEADINGS.length);
  return HOME_HEADINGS[index];
}
