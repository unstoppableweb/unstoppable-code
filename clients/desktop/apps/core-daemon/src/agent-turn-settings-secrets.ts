import { createSettingsSecrets } from '@canopy/core-runtime/node/agent/secrets';
import type {
  LegacySecretState,
  UserEnvironmentInjectorPort,
} from '@canopy/core-runtime/node/vault';
import type { DaemonTurnEnvironmentReader } from './agent-turn-environment';
import type { ChatSessionRuleTarget } from './chat-session-rules';

export type DaemonTurnSettingsValues = (
  chat: ChatSessionRuleTarget,
  signal: AbortSignal,
) => Promise<ReadonlyArray<Record<string, string>>>;

export interface DaemonTurnSettingsSecrets {
  variablesGiven(workspaceId: string): void;
  tokenGiven(token: string): void;
  values(): Array<Record<string, string>>;
}

export function createDaemonTurnSettingsSecrets(
  injector: Pick<UserEnvironmentInjectorPort, 'resolve'>,
): DaemonTurnSettingsSecrets {
  const { keep, values } = createSettingsSecrets();
  return {
    variablesGiven: (workspaceId) =>
      keep(injector.resolve({ runtime: 'agent', workspaceId }).secretApplied),
    tokenGiven: (token) => keep({ GH_TOKEN: token }),
    values,
  };
}

export function createDaemonTurnSettingsValues(
  read: DaemonTurnEnvironmentReader,
  secrets: Pick<DaemonTurnSettingsSecrets, 'values'>,
  githubTokenInApp: () => Promise<LegacySecretState>,
): DaemonTurnSettingsValues {
  return async ({ projectId: workspaceId, worktreeId, chatId }, signal) => {
    const { unread = [] } = await read(
      {
        scope: { workspaceId, worktreeId, chatId },
        turnRunId: `approval-request:${chatId}`,
      },
      signal,
    );
    if (unread.length > 0) {
      const appHasNoTokenFile = (await githubTokenInApp()) === 'none';
      if (!appHasNoTokenFile)
        throw new Error('The saved GitHub token could not be read.');
    }
    return secrets.values();
  };
}
