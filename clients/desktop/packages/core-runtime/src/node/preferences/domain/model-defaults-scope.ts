import type { AgentProviderType } from '@canopy/protocol/agent-providers';
import type {
  ModelDefaultsByProvider,
  PreferencesData,
} from '@canopy/protocol/preferences';

export type ModelDefaultsScope = 'chat' | 'worktree';

export interface ModelDefaultsTarget {
  readonly runsIn?: 'shared_folder' | 'worktree';
  readonly coworkProject: boolean;
}

export function modelDefaultsScope({
  runsIn,
  coworkProject,
}: ModelDefaultsTarget): ModelDefaultsScope {
  const place = runsIn ?? (coworkProject ? 'shared_folder' : 'worktree');
  return place === 'shared_folder' ? 'chat' : 'worktree';
}

export function readModelDefaults(
  preferences: Pick<
    PreferencesData,
    | 'defaultChatProvider'
    | 'defaultChatModelByProvider'
    | 'defaultWorktreeProvider'
    | 'defaultWorktreeModelByProvider'
  >,
  scope: ModelDefaultsScope,
): { provider: AgentProviderType; byProvider: ModelDefaultsByProvider } {
  return scope === 'chat'
    ? {
        provider: preferences.defaultChatProvider,
        byProvider: preferences.defaultChatModelByProvider,
      }
    : {
        provider: preferences.defaultWorktreeProvider,
        byProvider: preferences.defaultWorktreeModelByProvider,
      };
}
