import {
  isOllamaModel,
  resolveKnownModel,
  type ChatModel,
} from '@canopy/desktop-shared/types';

/**
 * The canonical id of a model this install can run right now: registered in
 * the current model catalog, and not an Ollama model in a build without
 * Ollama. Null for anything else, including a model whose provider is not
 * running yet.
 */
export function resolveAvailableModel(model: unknown): ChatModel | null {
  if (typeof model !== 'string') return null;
  const resolved = resolveKnownModel(model);
  if (!resolved) return null;
  if (isOllamaModel(resolved) && !__CANOPY_OLLAMA_ENABLED__) return null;
  return resolved;
}

/**
 * Whether `model` is a local (Ollama) model this install cannot run right
 * now. Runtime preferences keep such a task model as chosen instead of
 * swapping in a hosted one, so a background task that reads it skips.
 */
export function isUnavailableLocalModel(model: ChatModel): boolean {
  return isOllamaModel(model) && resolveAvailableModel(model) === null;
}
