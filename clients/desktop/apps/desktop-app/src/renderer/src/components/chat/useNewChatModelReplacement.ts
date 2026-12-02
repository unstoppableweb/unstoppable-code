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

/**
 * Whether a new chat starts on a replacement for the saved default
 * (CAN-8111), or null. `startingModel` is undefined where the warning does
 * not apply: a chat with messages, a model someone picked, a cloud chat. An
 * Orchestrator chat starts on its own default, a Bot chat with Labs › Bots
 * on on the Default Bot model. Closing the warning hides it
 * until another saved model is replaced.
 */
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
