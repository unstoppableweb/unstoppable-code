import {
  CLAUDE_MODELS,
  CODEX_MODELS,
  OLLAMA_MODELS,
  getModelDisplayName,
} from '@canopy/desktop-shared/types';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { SettingsSelectGroup } from '@canopy/ui-shared/components';

export interface ModelGroupsInput {
  readonly includeOllama: boolean;
  readonly cursorModels?: readonly { id: string; label: string }[];
  readonly signedOut?: ReadonlySet<'claude' | 'codex'>;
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

export function groupsOffer(
  groups: readonly SettingsSelectGroup[],
  model: string,
): boolean {
  return groups.some((group) =>
    group.options.some((option) => option.value === model),
  );
}
