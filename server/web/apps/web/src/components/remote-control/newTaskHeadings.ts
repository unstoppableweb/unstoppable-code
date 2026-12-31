export const NEW_TASK_HEADINGS: readonly string[] = [
  'What can I help with?',
  "What's on your mind?",
  'What are you working on?',
  'Where should we start?',
  'What do you want to get done?',
  'What can we figure out?',
  'What should we look at first?',
  'What would you like to do?',
  'What are you curious about?',
  "What's the goal?",
];

export const DEFAULT_NEW_TASK_HEADING = NEW_TASK_HEADINGS[0];

export function pickNewTaskHeading(): string {
  const index = Math.floor(Math.random() * NEW_TASK_HEADINGS.length);
  return NEW_TASK_HEADINGS[index] ?? DEFAULT_NEW_TASK_HEADING;
}
