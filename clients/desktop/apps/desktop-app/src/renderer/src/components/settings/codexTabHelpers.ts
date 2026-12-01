import type { PreferencesData } from '@canopy/desktop-shared/types';

/**
 * The four stored switches behind Codex "Subagents" (worktree chats,
 * standalone chats, Orchestrator chats, workflows). Settings shows one
 * switch for them, on only while all four are on, and writes all four
 * together; main still reads each one where it applies.
 */
export const SUBAGENT_FIELDS = [
  'codexMultiAgentWorktreeChatsEnabled',
  'codexMultiAgentStandaloneChatsEnabled',
  'codexMultiAgentAppAdvisorEnabled',
  'codexMultiAgentPipelinesEnabled',
] as const satisfies readonly (keyof PreferencesData)[];

/** Whether Codex may delegate to subagents everywhere it runs. */
export function subagentsEnabled(
  preferences: Pick<PreferencesData, (typeof SUBAGENT_FIELDS)[number]>,
): boolean {
  return SUBAGENT_FIELDS.every((field) => preferences[field] === true);
}

/** One save that turns subagents on or off for every Codex surface. */
export function buildSubagentsPatch(
  enabled: boolean,
): Partial<PreferencesData> {
  return {
    codexMultiAgentWorktreeChatsEnabled: enabled,
    codexMultiAgentStandaloneChatsEnabled: enabled,
    codexMultiAgentAppAdvisorEnabled: enabled,
    codexMultiAgentPipelinesEnabled: enabled,
  };
}
