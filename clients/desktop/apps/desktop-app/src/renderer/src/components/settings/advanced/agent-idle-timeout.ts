import type { PreferencesData } from '@canopy/desktop-shared/types';

/**
 * Settings › Advanced › "Stop idle agent processes after": one idle timeout
 * for every provider (decided 2026-11-21).
 *
 * The one stored value is `claudeSessionIdleTimeoutMinutes` (it keeps its
 * historical name). Main reads it for Claude chats and for the Codex app
 * server through `agentProcessIdleTimeoutMinutes`
 * (`@canopy/desktop-shared/lib/agent-idle-timeout`), so
 * `codexAppServerIdleTimeoutMinutes` is no longer read here. A save still
 * writes both keys with the one value: a paired computer on an older release
 * stops idle Codex processes by the Codex key, and would otherwise keep its
 * old timeout while Settings shows the new one.
 */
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
