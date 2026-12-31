import type { AgentModelList } from '@canopy/agent-actions';
import type {
  ModelCatalogOption,
  ModelCatalogProvider,
} from '@canopy/protocol/models';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';
import { isCoreThinkingLevel } from '@/lib/cloud/thinking';

const PROVIDER_BY_HARNESS: Readonly<Record<string, ModelCatalogProvider>> = {
  claude: 'claude',
  codex: 'codex',
};

export function projectCloudModelList(
  catalog: Pick<
    CloudModelCatalogResponse,
    | 'models'
    | 'defaultModelId'
    | 'defaultModelBlocked'
    | 'defaultModelFallbackId'
  >,
): AgentModelList {
  const defaultModelId =
    catalog.defaultModelFallbackId ??
    (catalog.defaultModelBlocked ? null : (catalog.defaultModelId ?? null));
  const models = catalog.models.map((model): ModelCatalogOption => {
    const levels = model.thinkingLevels?.filter(isCoreThinkingLevel);
    return {
      id: model.id,
      label: model.label,
      provider:
        (model.harness === undefined
          ? undefined
          : PROVIDER_BY_HARNESS[model.harness]) ?? 'unknown',
      kind: 'model',
      available: true,
      isDefault: model.id === defaultModelId,
      ...(levels === undefined ? {} : { supportedThinkingLevels: levels }),
      ...(model.description === undefined
        ? {}
        : { description: model.description }),
    };
  });
  return { models, defaultModelId };
}
