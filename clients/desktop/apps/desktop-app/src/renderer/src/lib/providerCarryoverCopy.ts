import type { ProviderCarryoverSummary } from '@canopy/desktop-shared/types';

const READY_SENTENCE: Record<ProviderCarryoverSummary['provider'], string> = {
  claude:
    'Skills, commands, and plugins you add to Claude Code are ready in your Claude chats.',
  codex: 'Skills and plugins you add to Codex are ready in your Codex chats.',
  cursor:
    'Skills and commands in the folders your Cursor chats read are ready in your Cursor chats.',
};

export function providerCarryoverLine(
  summary: ProviderCarryoverSummary,
): string {
  return READY_SENTENCE[summary.provider];
}

export function providerCarryoverAttention(
  summary: ProviderCarryoverSummary,
): string | null {
  if (summary.attention.length === 0) return null;
  return `Couldn't load ${summary.attention.join(', ')}.`;
}
