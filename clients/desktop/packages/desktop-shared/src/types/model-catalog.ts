import type { ModelCatalogProvider } from '@canopy/protocol/models';

export interface BuildModelCatalogOptionInput {
  readonly provider: Exclude<ModelCatalogProvider, 'unknown'>;
  readonly defaultModel?: string;
  readonly agentDefaultModel?: string;
}
