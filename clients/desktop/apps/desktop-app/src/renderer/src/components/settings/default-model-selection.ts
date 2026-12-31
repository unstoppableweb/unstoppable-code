import {
  type AgentProviderType,
  type ModelDefaultsByProvider,
  type PreferencesData,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import { getModelPreferenceThinkingLevels } from '@canopy/desktop-shared/lib/model-thinking-preference';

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
  if (provider === 'antigravity' && byProvider.antigravity) {
    return { provider: 'antigravity', selection: byProvider.antigravity };
  }
  if (provider === 'codex') {
    return { provider: 'codex', selection: byProvider.codex };
  }
  return { provider: 'claude', selection: byProvider.claude };
}

export function defaultSelection(prefs: PreferencesData): DefaultSelection {
  return selectionIn(
    prefs.defaultWorktreeProvider,
    prefs.defaultWorktreeModelByProvider,
  );
}

export function defaultThinkingRowShown(prefs: PreferencesData): boolean {
  return (
    getModelPreferenceThinkingLevels(defaultSelection(prefs).selection.model)
      .length > 0
  );
}

export function creditsModelRowShown(
  prefs: PreferencesData,
  creditsEligible: boolean,
): boolean {
  return (
    creditsEligible || Boolean(prefs.defaultWorktreeModelByProvider.aiCredits)
  );
}
