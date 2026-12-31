import type {
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { ClaudeSettingsFileRefusedError } from '@canopy/core-runtime/node/claude-settings-file';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { isDaemonScopedRun } from './agent-claude-scoped-runs';
import { AgentTurnNotStartedError } from './agent-turn-not-started';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';

type TurnParams = Pick<WorkerAgentTurnRunParams, 'scope' | 'turnRunId'> &
  Partial<Pick<WorkerAgentTurnRunParams, 'launch'>>;

export type DaemonHomeMcpNames = (
  params: TurnParams,
  ownServersOnly?: boolean,
) => Promise<readonly string[]>;

export function startsHomeMcp({
  scope: { workspaceId },
  turnRunId,
  launch,
}: TurnParams): boolean {
  return (
    launch !== undefined &&
    (launch.capabilities.deferredToolsAllowed === true ||
      isBotProjectId(workspaceId)) &&
    !isDaemonScopedRun(turnRunId) &&
    !isWorkflowAssistantProject(workspaceId)
  );
}

export function createDaemonHomeMcpNames(options: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
  readonly readPreferences: () =>
    | Promise<
        Pick<
          PreferencesData,
          | 'claudeModAdmissions'
          | 'claudeModsDisabled'
          | 'claudeProjectServerAdmissions'
        >
      >
    | undefined;
}): DaemonHomeMcpNames {
  return async (params, ownServersOnly) => {
    if (!params.launch || !startsHomeMcp(params)) return [];
    const { cwdRootId } = params.launch;
    const cwd = await options.resolveCwd(params.scope, cwdRootId);
    if (cwd === null) return [];
    const preferences = await options.readPreferences();
    const { claudeHomeMcpNames } = await import('./agent-host-in-process');
    return claudeHomeMcpNames(
      cwd,
      options.environment,
      preferences && {
        admissions: preferences.claudeModAdmissions,
        modsDisabled: preferences.claudeModsDisabled,
        serverAdmissions: preferences.claudeProjectServerAdmissions,
      },
      ownServersOnly,
    ).catch((error: unknown) => {
      throw error instanceof ClaudeSettingsFileRefusedError
        ? new AgentTurnNotStartedError(error.message, error)
        : error;
    });
  };
}
