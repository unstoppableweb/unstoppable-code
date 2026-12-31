export const MODEL_PRESET_LABEL = 'Model preset';
export const MODEL_PRESET_LABEL_PLURAL = 'Model presets';

export function modelPresetSearchAlias(kind: string): string | undefined {
  return kind === 'agent' ? 'agent' : undefined;
}
