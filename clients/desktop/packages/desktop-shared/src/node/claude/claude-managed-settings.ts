import type { Options as ClaudeQueryOptions } from '@anthropic-ai/claude-agent-sdk';

export const CLAUDE_NEVER_MATCHING_DENY_RULE =
  'Bash(canopy-never-matches-7f3a)';

export function claudeManagedSettingsGuard(): NonNullable<
  ClaudeQueryOptions['managedSettings']
> {
  return { permissions: { deny: [CLAUDE_NEVER_MATCHING_DENY_RULE] } };
}
