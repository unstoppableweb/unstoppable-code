import type { PreferencesData } from '@canopy/desktop-shared/types';

export const SUBAGENT_FIELDS = [
  'codexMultiAgentWorktreeChatsEnabled',
  'codexMultiAgentStandaloneChatsEnabled',
  'codexMultiAgentAppAdvisorEnabled',
  'codexMultiAgentPipelinesEnabled',
] as const satisfies readonly (keyof PreferencesData)[];

export function subagentsEnabled(
  preferences: Pick<PreferencesData, (typeof SUBAGENT_FIELDS)[number]>,
): boolean {
  return SUBAGENT_FIELDS.every((field) => preferences[field] === true);
}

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
