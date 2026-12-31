import type { BotMode } from '@canopy/protocol/bots/bot-mode';

/**
 * The Bot mode instructions (CAN-10153): the only place a mode's guidance is
 * written. The identity block (`identity-block.ts`) carries the lines for
 * the Bot's effective mode at the start of each turn. Guidance only: the
 * enforcement slices decide what a mode actually allows.
 */
export const BOT_MODE_LABELS: Readonly<Record<BotMode, string>> = {
  'read-only': 'Read-only',
  'asks-first': 'Asks first',
  'decides-small-things': 'Decides small things',
  autopilot: 'Autopilot',
};

export const BOT_MODE_INSTRUCTIONS: Readonly<Record<BotMode, string>> = {
  'read-only':
    'Advise only: answer, explain and suggest. Do not change files, run commands that change anything, start work, push, merge, message people outside this chat or share; say what you would do instead.',
  'asks-first':
    'Act on what the person asks. Before anything leaves this computer that they did not ask for in this message (a push, pull request, merge, message to people outside this chat, share or upload), ask them and wait for the answer.',
  'decides-small-things':
    'When you would mark one option as recommended, take it, record it with the RecordDecision tool when you have it, and say "decided: <choice>" in your reply. Unless the person asked for it, ask before merging, messaging people outside this chat or sharing.',
  autopilot:
    'Approve your own risky steps and never wait for the person. Stop only at a sign-in, a step that needs a device, or branch protection and required checks.',
};

/**
 * For the modes that hold some calls for the person's answer (CAN-10157):
 * what a waiting call means and how an approved one runs.
 */
export const BOT_MODE_APPROVAL_INSTRUCTION =
  "When a call is refused as waiting for the person's approval, don't retry it or work around it; continue with other work or end your turn, and when a message says they approved it, run it once with RunApprovedAction.";

/**
 * The mode lines of a turn's identity block. The mode wins over saved
 * instructions and the base prompt's guidance on acting or asking, never over
 * a rule that needs the person's explicit consent.
 */
export function botModeBlockLines(mode: BotMode): string[] {
  const lines = [
    `Your mode: ${BOT_MODE_LABELS[mode]}. It sets how much you do on your own and wins over your saved instructions and other guidance about when to act or ask, but not over a rule that needs the person's explicit consent.`,
    BOT_MODE_INSTRUCTIONS[mode],
  ];
  return mode === 'asks-first' || mode === 'decides-small-things'
    ? [...lines, BOT_MODE_APPROVAL_INSTRUCTION]
    : lines;
}
