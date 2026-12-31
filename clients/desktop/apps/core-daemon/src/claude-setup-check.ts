import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import type { ClaudeSetupCapabilities } from './agent-turn-capabilities';

export type ClaudeSetupCheck = (
  scope: WorkerAgentTurnScope,
  turn: {
    readonly startsServers: boolean;
    readonly attended: boolean;
    readonly fullAccess: boolean;
    readonly claudeFolder?: string | null | undefined;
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
  readonly onError: (error: unknown) => void;
  readonly limitMs?: number;
}

export function createClaudeSetupCheck(
  options: ClaudeSetupCheckOptions,
): ClaudeSetupCheck {
  return async (
    scope,
    { startsServers, attended, fullAccess, claudeFolder },
  ) => {
    const controller = new AbortController();
    const { signal } = controller;
    const inspect = async (): Promise<boolean> => {
      const [cwd, preferences] = await Promise.all([
        options.resolveCwd(scope, COWORK_WORKSPACE_FILE_ROOT_ID),
        options.readPreferences(),
      ]);
      if (!cwd || !preferences) return true;
      signal.throwIfAborted();
      const picked = attended
        ? await options.capabilities.trialClaudePicks(
            scope,
            { cwd, attended },
            signal,
          )
        : [];
      if (!picked) return true;
      signal.throwIfAborted();
      const { claudeSetupNeedsApp } =
        await import('./agent-claude-turn-harness');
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
          signal.addEventListener('abort', () => resolve(true), { once: true }),
        ),
      ]);
    } catch (error) {
      options.onError(error);
      return true;
    } finally {
      clearTimeout(timer);
    }
  };
}
