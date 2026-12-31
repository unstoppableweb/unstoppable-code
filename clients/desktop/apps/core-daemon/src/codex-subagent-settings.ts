import type { WorkerAgentTurnLaunch } from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  normalizeCodexMaxConcurrentSubagents,
  type PreferencesData,
} from '@canopy/protocol/preferences';

export type ReadCodexSubagentPreferences = () =>
  | Promise<
      Pick<
        PreferencesData,
        | 'codexMultiAgentAppAdvisorEnabled'
        | 'codexMultiAgentStandaloneChatsEnabled'
        | 'codexMultiAgentWorktreeChatsEnabled'
        | 'codexMaxConcurrentSubagents'
      >
    >
  | undefined;

export async function codexSubagentSettings(
  turn: Pick<
    WorkerAgentTurnLaunch,
    'executionHarness' | 'surface' | 'delegation'
  > & { readonly workspaceId: string; readonly cowork: boolean },
  read: ReadCodexSubagentPreferences | undefined,
): Promise<WorkerAgentTurnLaunch['codex']> {
  const bot = isBotProjectId(turn.workspaceId);
  if (
    turn.executionHarness !== 'codex' ||
    turn.surface !== (bot ? 'app_advisor' : 'worktree')
  )
    return null;
  const preferences = await Promise.resolve(read?.()).catch(() => undefined);
  if (!preferences) return null;
  const ofProject = turn.cowork
    ? 'codexMultiAgentStandaloneChatsEnabled'
    : 'codexMultiAgentWorktreeChatsEnabled';
  const chosen =
    preferences[bot ? 'codexMultiAgentAppAdvisorEnabled' : ofProject];
  const delegates = turn.delegation !== null && turn.delegation.mode !== 'off';
  return {
    appServerIdleTimeoutMinutes: null,
    multiAgentEnabled: chosen === true && !delegates,
    maxConcurrentSubagents:
      normalizeCodexMaxConcurrentSubagents(
        preferences.codexMaxConcurrentSubagents,
      ) ?? 'none',
  };
}
