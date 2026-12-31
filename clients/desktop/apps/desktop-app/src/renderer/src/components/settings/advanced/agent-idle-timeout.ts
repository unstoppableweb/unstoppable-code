import type { PreferencesData } from '@canopy/desktop-shared/types';

export const AGENT_IDLE_TIMEOUT_MIN_MINUTES = 1;
export const AGENT_IDLE_TIMEOUT_MAX_MINUTES = 120;

export function readAgentIdleTimeoutMinutes(
  preferences: Pick<PreferencesData, 'claudeSessionIdleTimeoutMinutes'>,
): number {
  return preferences.claudeSessionIdleTimeoutMinutes;
}

export function agentIdleTimeoutPatch(
  minutes: number,
): Pick<
  PreferencesData,
  'claudeSessionIdleTimeoutMinutes' | 'codexAppServerIdleTimeoutMinutes'
> {
  return {
    claudeSessionIdleTimeoutMinutes: minutes,
    codexAppServerIdleTimeoutMinutes: minutes,
  };
}
