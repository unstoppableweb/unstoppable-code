import type { ModelCatalog } from '@canopy/protocol/models';

/** Keep ordinary picker choices when their chat-specific proof no longer applies. */
export function withoutPersistent(models: ModelCatalog): ModelCatalog {
  if (!models.some((model) => model.codexPersistentAvailable)) return models;
  return models.map((model) => {
    if (!model.codexPersistentAvailable) return model;
    const ordinary = { ...model };
    delete ordinary.codexPersistentAvailable;
    return ordinary;
  });
}
