import {
  getProviderForModel,
  pinInheritingAgentModel,
  type AgentProviderType,
  type ChatModel,
} from '@canopy/desktop-shared/types';

export function pickProvider(
  model: ChatModel,
  defaultModel: ChatModel | undefined,
): AgentProviderType | undefined {
  return getProviderForModel(pinInheritingAgentModel(model, defaultModel));
}
