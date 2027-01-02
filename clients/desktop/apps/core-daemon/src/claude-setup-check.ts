import type { ClaudeSettingsGate } from '@canopy/core-runtime/node/agent/agent-settings';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { isUnreadablePathError } from '@canopy/core-runtime/node';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import { turnCapabilitiesUnread } from './agent-interface-requests';
import {
  AgentTurnUnpreparedError,
  type ClaudeSetupCapabilities,
} from './agent-turn-capabilities';

export type ClaudeSetupCheck = (
  scope: WorkerAgentTurnScope,
  turn: {
    readonly startsServers: boolean;
    readonly attended: boolean;
    readonly fullAccess: boolean;
    readonly claudeFolder?: string | null | undefined;
    readonly onUnread?: () => void;
  },
) => Promise<boolean>;

export interface ClaudeSetupCheckOptions {
  readonly resolveCwd: (
    scope: WorkerAgentTurnScope,
    cwdRootId: string,
  ) => Promise<string | null>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
  readonly capabilities: ClaudeSetupCapabilities;
  readonly appChecksOwnPlugins: () => boolean;
  readonly agentSettings?: ClaudeSettingsGate;
  readonly onError: (error: unknown) => void;
  readonly limitMs?: number;
}

const leavesPicksUnread = (error: unknown): boolean =>
  !(error instanceof AgentTurnUnpreparedError) ||
  turnCapabilitiesUnread({ unprepared: error.reasons });

export function createClaudeSetupCheck(
  options: ClaudeSetupCheckOptions,
): ClaudeSetupCheck {
  const isProjectAgreedTo = async (cwd: string | null): Promise<boolean> => {
    const { agentSettings } = options;
    if (!cwd || !agentSettings) return true;
    try {
      const settings = await agentSettings.open(cwd);
      settings.close();
      return settings.withheld() === undefined;
    } catch (error) {
      options.onError(error);
      return false;
    }
  };
  return async (
    scope,
    { startsServers, attended, fullAccess, claudeFolder, onUnread },
  ) => {
    const controller = new AbortController();
    const { signal } = controller;
    let leavesOutProject = options.agentSettings !== undefined;
    let hasInputs = false;
    const unread = (): true => {
      onUnread?.();
      return true;
    };
    const stopped = (isUnread: boolean): boolean => {
      if (isUnread) onUnread?.();
      return !leavesOutProject;
    };
    const inspect = async (): Promise<boolean> => {
      const cwd = await options
        .resolveCwd(scope, COWORK_WORKSPACE_FILE_ROOT_ID)
        .catch((error: unknown) => {
          options.onError(error);
          return null;
        });
      leavesOutProject = !(await isProjectAgreedTo(cwd));
      const preferences = await options.readPreferences();
      if (!cwd || !preferences) return unread();
      signal.throwIfAborted();
      const picked = attended
        ? await options.capabilities.trialClaudePicks(
            scope,
            { cwd, attended },
            signal,
          )
        : [];
      if (!picked) return unread();
      signal.throwIfAborted();
      const { claudeSetupNeedsApp } =
        await import('./agent-claude-turn-harness');
      hasInputs = true;
      return claudeSetupNeedsApp(
        cwd,
        options.environment,
        {
          admissions: preferences.claudeModAdmissions,
          modsDisabled: preferences.claudeModsDisabled,
          serverAdmissions: preferences.claudeProjectServerAdmissions,
        },
        {
          attended,
          leavesOutProject,
          startsServers,
          fullAccess,
          claudeFolder,
          picked: picked.map((installPath) => ({ installPath })),
          appKeepsMissingPluginsOff: options.appChecksOwnPlugins(),
          personIsAsked: options.appChecksOwnPlugins(),
        },
        signal,
      );
    };
    const timer = setTimeout(
      () => controller.abort(),
      options.limitMs ?? 10_000,
    );
    try {
      return await Promise.race([
        inspect(),
        new Promise<boolean>((resolve) =>
          signal.addEventListener('abort', () => resolve(stopped(true)), {
            once: true,
          }),
        ),
      ]);
    } catch (error) {
      options.onError(error);
      return stopped(
        hasInputs ? isUnreadablePathError(error) : leavesPicksUnread(error),
      );
    } finally {
      clearTimeout(timer);
    }
  };
}
