import rootPackage from '@repo/package.json';
import { mergeAiGatewayModelCatalog } from '@canopy/desktop-shared/ai-gateway-model-catalog';
import {
  parseModelPackageConfig,
  replaceModelFamilyMetadata,
} from '@canopy/desktop-shared/model-config';
import {
  initAiGatewayModels,
  initClaudeModels,
  initCodexModels,
  initModelAliases,
  initModelHarnessAssignments,
} from '@canopy/desktop-shared/types';
import { parseAiGatewayModelCatalogResponse } from '@canopy/protocol/ai-gateway-models';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import gatewayCatalogFixture from 'composer-lab/gateway-catalog';

export function seedComposerLabModels(): void {
  const packageConfig = parseModelPackageConfig(rootPackage);
  const merged = mergeAiGatewayModelCatalog({
    packageConfig,
    catalog: parseAiGatewayModelCatalogResponse(gatewayCatalogFixture),
  });
  replaceModelFamilyMetadata([...merged.claudeModels, ...merged.codexModels]);
  initClaudeModels(merged.claudeModels);
  initCodexModels(merged.codexModels);
  initAiGatewayModels(merged.aiGatewayModels, merged.gatewayRoutes);
  initModelAliases(merged.modelAliases);
  initModelHarnessAssignments({ revision: 0, assignments: [] });
  useModelCatalogStore.setState({
    snapshot: {
      claude: merged.claudeModels,
      codex: merged.codexModels,
      ollama: [],
      aliases: merged.modelAliases,
      aiGatewayModels: merged.aiGatewayModels,
      gatewayRoutes: merged.gatewayRoutes,
    },
    aiGatewayCatalogStatus: null,
    policy: new Set<string>(),
    modelGatewayEnforced: false,
  });
}
