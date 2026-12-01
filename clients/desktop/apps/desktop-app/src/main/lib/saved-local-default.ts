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

/** The model new chats of `scope` start on, as `preferences` hold it. */
function scopeDefaultModel(
  preferences: PreferencesData,
  scope: 'chat' | 'worktree',
): ChatModel | undefined {
  return (
    scope === 'chat'
      ? preferences.defaultChatModelByProvider[preferences.defaultChatProvider]
      : preferences.defaultWorktreeModelByProvider[
          preferences.defaultWorktreeProvider
        ]
  )?.model;
}

/**
 * Whether the default model for new chats, as saved, is a local (Ollama) one.
 *
 * The preferences main code is usually given cannot say: they replace a saved
 * local default that cannot run right now (Ollama stopped, the model removed)
 * with the hosted default, and the default lane resolves past a local default
 * it cannot dispatch.
 */
export async function isSavedDefaultModelLocal(
  scope: 'chat' | 'worktree',
): Promise<boolean> {
  return isOllamaModel(
    scopeDefaultModel(await readPersistedPreferencesFile(), scope),
  );
}

/**
 * The check a send nobody sees makes on the default model it takes because
 * it names none: a scheduled prompt, a chat an agent or a workflow starts, a
 * skill suggestion scan. A new chat shows its model in the composer before
 * anything is sent; these show nobody, so they never move from a saved local
 * (Ollama) default to a hosted model. They refuse to run instead, as a
 * billing dead end does, with `local-model-unavailable`.
 *
 * Call it before resolving the default, then give the returned check the
 * model the resolution chose. It throws at once, before any lane is resolved,
 * when the preferences in use already replaced the saved local default. A
 * hosted saved default, and a local one that resolves to a local model, pass.
 */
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

/**
 * Whether an unstarted tab runs its first message on a hosted model nobody
 * picked: the default it was created or re-stamped with, or, with no model
 * stored, the default its first send resolves. While the saved default is
 * local, that is the hosted model the default fell back to. A model a person
 * picked in the tab's composer, and one the tab was created with (it carries
 * no default stamp), are their choice and never count.
 */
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
