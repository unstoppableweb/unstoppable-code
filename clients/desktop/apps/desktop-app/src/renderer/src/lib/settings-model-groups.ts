import {
  CLAUDE_MODELS,
  CODEX_MODELS,
  OLLAMA_MODELS,
  getModelDisplayName,
} from '@canopy/desktop-shared/types';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { SettingsSelectGroup } from '@canopy/ui-shared/components';

/**
 * The models Settings' model rows offer, by provider: the Models tab's rows
 * and the Voice tab's voice agent model (CAN-8635), so both offer the same
 * models. The lists hold only models this computer can pick now: hidden
 * models are left out, and Ollama lists the models it has installed.
 */
export interface ModelGroupsInput {
  readonly includeOllama: boolean;
  /** Cursor models, for Orchestrator only: its runs execute on Cursor. */
  readonly cursorModels?: readonly { id: string; label: string }[];
  /** Names a provider group the person is not signed in to. */
  readonly signedOut?: ReadonlySet<'claude' | 'codex'>;
  /** For the default model only: no task runs on an Antigravity model. */
  readonly antigravity?: SettingsSelectGroup;
}

export function modelGroup(
  label: string,
  models: readonly string[],
): SettingsSelectGroup {
  return {
    label,
    options: models.map((model) => ({
      value: model,
      label: getModelDisplayName(model),
    })),
  };
}

/** The models a row offers, grouped by provider. */
export function modelGroups({
  includeOllama,
  cursorModels = [],
  signedOut,
  antigravity,
}: ModelGroupsInput): SettingsSelectGroup[] {
  const groups = [
    modelGroup(
      signedOut?.has('claude') ? 'Claude (not signed in)' : 'Claude',
      CLAUDE_MODELS,
    ),
    modelGroup(
      signedOut?.has('codex') ? 'Codex (not signed in)' : 'Codex',
      CODEX_MODELS,
    ),
  ];
  if (antigravity) groups.push(antigravity);
  if (includeOllama && isOllamaSupportedOnPlatform() && OLLAMA_MODELS.length) {
    groups.push(modelGroup('Ollama', OLLAMA_MODELS));
  }
  if (cursorModels.length > 0) {
    groups.push({
      label: 'Cursor',
      options: cursorModels.map((entry) => ({
        value: entry.id,
        label: entry.label,
      })),
    });
  }
  return groups;
}

/** Whether a group offers `model`. */
export function groupsOffer(
  groups: readonly SettingsSelectGroup[],
  model: string,
): boolean {
  return groups.some((group) =>
    group.options.some((option) => option.value === model),
  );
}
