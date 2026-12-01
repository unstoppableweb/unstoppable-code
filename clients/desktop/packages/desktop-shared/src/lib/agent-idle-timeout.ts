import type { PreferencesData } from '../types';

/**
 * Minutes an idle agent process (a Claude chat's process, a Codex app
 * server) runs before it stops; the chat resumes on the next message. One
 * value for every provider: Settings, Advanced, "Stop idle agent processes
 * after" (2026-11-23). It is stored under `claudeSessionIdleTimeoutMinutes`,
 * which keeps its historical name; `codexAppServerIdleTimeoutMinutes` is no
 * longer read. Normalization already clamps it to 1 to 120.
 */
export function agentProcessIdleTimeoutMinutes(
  preferences: Pick<PreferencesData, 'claudeSessionIdleTimeoutMinutes'>,
): number {
  return preferences.claudeSessionIdleTimeoutMinutes;
}
