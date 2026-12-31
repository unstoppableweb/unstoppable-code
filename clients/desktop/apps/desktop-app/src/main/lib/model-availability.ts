import {
  isOllamaModel,
  resolveKnownModel,
  type ChatModel,
} from '@canopy/desktop-shared/types';

export function resolveAvailableModel(model: unknown): ChatModel | null {
  if (typeof model !== 'string') return null;
  const resolved = resolveKnownModel(model);
  if (!resolved) return null;
  if (isOllamaModel(resolved) && !__CANOPY_OLLAMA_ENABLED__) return null;
  return resolved;
}

export function isUnavailableLocalModel(model: ChatModel): boolean {
  return isOllamaModel(model) && resolveAvailableModel(model) === null;
}
