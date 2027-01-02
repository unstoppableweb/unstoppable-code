import {
  getModelSource,
  getProviderForModel,
  type AgentProviderType,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import { laneSubstitutedProvider } from '@canopy/protocol/models';

export function resolveLaneSubstitutedProviderType(input: {
  explicitModel: ChatModel | undefined;
  requestedProviderType: AgentProviderType | undefined;
  selectedModel: ChatModel | undefined;
}): AgentProviderType | undefined {
  return laneSubstitutedProvider(input, {
    modelSource: getModelSource,
    providerForModel: getProviderForModel,
  });
}
