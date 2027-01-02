import { useState } from 'react';
import {
  newChatModelFallback,
  type ModelFallbackNoticeFacts,
} from '@canopy/app-state';
import { useModelFallbacks } from '@/stores/modelFallbacksStore';

export interface NewChatModelReplacement {
  readonly facts: ModelFallbackNoticeFacts;
  readonly dismiss: () => void;
}

export function useNewChatModelReplacement(
  startingModel: string | undefined,
  row: 'defaultModel' | 'orchestrator' | 'defaultBot' = 'defaultModel',
): NewChatModelReplacement | null {
  const fallbacks = useModelFallbacks();
  const [dismissedModel, setDismissedModel] = useState<string | null>(null);
  const facts = newChatModelFallback(fallbacks, startingModel, row);
  if (facts === null || dismissedModel === facts.storedModel) return null;
  return {
    facts,
    dismiss: (): void => setDismissedModel(facts.storedModel),
  };
}
