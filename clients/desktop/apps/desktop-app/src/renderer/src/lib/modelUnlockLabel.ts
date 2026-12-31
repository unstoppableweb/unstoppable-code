import { getModelDisplayName } from '@canopy/desktop-shared/types';

export function modelUnlockIntentLabel(
  modelId: string | null | undefined,
): string | undefined {
  if (modelId === null || modelId === undefined || modelId === '') {
    return undefined;
  }
  const label = getModelDisplayName(modelId);
  return label === modelId ? undefined : label;
}
