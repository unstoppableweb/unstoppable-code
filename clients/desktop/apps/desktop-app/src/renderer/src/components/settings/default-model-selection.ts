import {
  type AgentProviderType,
  type ModelDefaultsByProvider,
  type PreferencesData,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import { getModelPreferenceThinkingLevels } from '@canopy/desktop-shared/lib/model-thinking-preference';

/**
 * The default model Settings, Models shows, and which of its rows the page
 * has for the stored preferences. The page and Settings search both ask
 * here, so search offers a row exactly when the page renders it.
 */

export type DefaultProvider = Extract<
  AgentProviderType,
  'claude' | 'codex' | 'antigravity' | 'ollama'
>;

export interface DefaultSelection {
  readonly provider: DefaultProvider;
  readonly selection: ProviderModelSelection;
}

export function selectionIn(
  provider: AgentProviderType,
  byProvider: ModelDefaultsByProvider,
): DefaultSelection {
  if (provider === 'ollama' && byProvider.ollama) {
    return { provider: 'ollama', selection: byProvider.ollama };
  }
  // A stored Antigravity default shows as what it is, whether or not this
  // window offers Antigravity models.
  if (provider === 'antigravity' && byProvider.antigravity) {
    return { provider: 'antigravity', selection: byProvider.antigravity };
  }
  if (provider === 'codex') {
    return { provider: 'codex', selection: byProvider.codex };
  }
  return { provider: 'claude', selection: byProvider.claude };
}

/** The default the page shows: the code (worktree) default. */
export function defaultSelection(prefs: PreferencesData): DefaultSelection {
  return selectionIn(
    prefs.defaultWorktreeProvider,
    prefs.defaultWorktreeModelByProvider,
  );
}

/** The Thinking row shows only for a default model that has thinking levels. */
export function defaultThinkingRowShown(prefs: PreferencesData): boolean {
  return (
    getModelPreferenceThinkingLevels(defaultSelection(prefs).selection.model)
      .length > 0
  );
}

/**
 * The model chats run on credits shows once credits can pay or a model is
 * saved for them.
 */
export function creditsModelRowShown(
  prefs: PreferencesData,
  creditsEligible: boolean,
): boolean {
  return (
    creditsEligible || Boolean(prefs.defaultWorktreeModelByProvider.aiCredits)
  );
}
