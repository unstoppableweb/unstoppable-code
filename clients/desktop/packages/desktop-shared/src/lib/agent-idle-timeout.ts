import type { PreferencesData } from '../types';

export function agentProcessIdleTimeoutMinutes(
  preferences: Pick<PreferencesData, 'claudeSessionIdleTimeoutMinutes'>,
): number {
  return preferences.claudeSessionIdleTimeoutMinutes;
}
