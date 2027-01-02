import { readModelDefaults } from '@canopy/core-runtime/node/preferences/domain';
import {
  isOllamaModel,
  type ChatModel,
  type PersistedChatTab,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import { NoDispatchableModelError } from './default-model-lane-resolver';
import {
  readPersistedPreferencesFile,
  readPreferencesFile,
} from './preferences-store';

function scopeDefaultModel(
  preferences: PreferencesData,
  scope: 'chat' | 'worktree',
): ChatModel | undefined {
  const { provider, byProvider } = readModelDefaults(preferences, scope);
  return byProvider[provider]?.model;
}

export async function isSavedDefaultModelLocal(
  scope: 'chat' | 'worktree',
): Promise<boolean> {
  return isOllamaModel(
    scopeDefaultModel(await readPersistedPreferencesFile(), scope),
  );
}

export async function requireSavedLocalDefaultKept(
  scope: 'chat' | 'worktree',
  preferences?: PreferencesData,
): Promise<(resolved: ChatModel | undefined) => void> {
  if (!(await isSavedDefaultModelLocal(scope))) return () => undefined;
  const check = (model: ChatModel | undefined): void => {
    if (!isOllamaModel(model))
      throw new NoDispatchableModelError('local-model-unavailable');
  };
  check(scopeDefaultModel(preferences ?? (await readPreferencesFile()), scope));
  return check;
}

export function holdsInheritedHostedModel(
  tab: Pick<
    PersistedChatTab,
    'model' | 'defaultStampModel' | 'modelExplicitlyChosen'
  >,
): boolean {
  if (tab.modelExplicitlyChosen) return false;
  if (tab.model === undefined) return true;
  return tab.model === tab.defaultStampModel && !isOllamaModel(tab.model);
}
