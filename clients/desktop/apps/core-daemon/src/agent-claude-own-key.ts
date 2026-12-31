import { createHmac, randomBytes } from 'node:crypto';
import { hasUserSuppliedClaudeCredentialInEnv } from '@canopy/core-runtime/node/agent/provider-auth';
import {
  UserEnvironmentNotReadyError,
  type UserEnvironmentInjectorPort,
} from '@canopy/core-runtime/node/vault';

type Variables = Readonly<Record<string, string | undefined>>;

const NO_KEY = { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' };

const PAYER_VARIABLES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_USE_FOUNDRY',
] as const;

export interface DaemonClaudeOwnKeySource {
  read(workspaceId: string): string | null | undefined;
  refresh(): Promise<void>;
}

const unlessNotReady = (error: unknown): undefined => {
  if (error instanceof UserEnvironmentNotReadyError) return undefined;
  throw error;
};

export function createDaemonClaudeOwnKeySource(
  environment: () => Variables,
  injector: Pick<UserEnvironmentInjectorPort, 'prime' | 'inject'>,
): DaemonClaudeOwnKeySource {
  const secret = randomBytes(32);
  const variablesOf = (workspaceId: string): Variables | undefined => {
    try {
      return {
        ...environment(),
        ...injector.inject({ runtime: 'agent', workspaceId }),
      };
    } catch (error) {
      return unlessNotReady(error);
    }
  };
  return {
    read: (workspaceId) => {
      const given = variablesOf(workspaceId);
      if (!given) return undefined;
      const paysByKey =
        hasUserSuppliedClaudeCredentialInEnv(given) &&
        !hasUserSuppliedClaudeCredentialInEnv({ ...given, ...NO_KEY });
      if (!paysByKey) return null;
      return createHmac('sha256', secret)
        .update(
          JSON.stringify(
            PAYER_VARIABLES.map((name) => (given[name] ?? '').trim()),
          ),
        )
        .digest('hex');
    },
    refresh: () => injector.prime().catch(unlessNotReady),
  };
}

let registered: DaemonClaudeOwnKeySource | undefined;

export function registerDaemonClaudeOwnKeySource(
  source: DaemonClaudeOwnKeySource | undefined,
): void {
  registered = source;
}

export const daemonClaudeOwnKey: DaemonClaudeOwnKeySource = {
  read: (workspaceId) => registered?.read(workspaceId),
  refresh: () => registered?.refresh() ?? Promise.resolve(),
};
