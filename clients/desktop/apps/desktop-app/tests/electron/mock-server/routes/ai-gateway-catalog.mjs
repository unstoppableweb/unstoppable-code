import { readFileSync } from 'node:fs';
import { AI_GATEWAY_MODEL_CATALOG_VERSION } from '../../ai-gateway-catalog-versions.mjs';

const packageConfig = JSON.parse(
  readFileSync(
    new URL('../../../../../../package.json', import.meta.url),
    'utf8',
  ),
);

const FAMILY_BY_GATEWAY_PREFIX = {
  anthropic: 'anthropic',
  openai: 'openai',
  deepseek: 'deepseek',
  moonshotai: 'moonshot',
  minimax: 'minimax',
  zai: 'zai',
};
const FAMILY_LABELS = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  moonshot: 'Moonshot AI',
  minimax: 'MiniMax',
  zai: 'Z.ai',
};

function familyForGatewayId(gatewayId) {
  const family = FAMILY_BY_GATEWAY_PREFIX[gatewayId.split('/')[0] ?? ''];
  if (!family) {
    throw new Error(`unmapped gateway prefix in E2E fixture: ${gatewayId}`);
  }
  return family;
}

function gatewayCatalogModels(section, recommendedHarness) {
  return (section?.models ?? []).flatMap((model, index) => {
    if (typeof model.gatewayId !== 'string') return [];
    return [
      {
        id: `e2e-${recommendedHarness}-${index}`,
        gatewayId: model.gatewayId,
        label: model.label,
        family: familyForGatewayId(model.gatewayId),
        familyLabel: FAMILY_LABELS[familyForGatewayId(model.gatewayId)],
        recommendedHarness,
        contextWindow: model.contextWindow ?? 200_000,
        supportsPromptCaching: recommendedHarness === 'claude',
        requiresLocalHarnessSupport: true,
        showMoreOnly: false,
        supportedThinkingLevels: model.supportedThinkingLevels ?? [],
        toolSchemaProfile: 'standard',
      },
    ];
  });
}

export const AI_GATEWAY_MODEL_CATALOG = Object.freeze({
  version: AI_GATEWAY_MODEL_CATALOG_VERSION,
  models: Object.freeze([
    ...gatewayCatalogModels(packageConfig['claude-code'], 'claude'),
    ...gatewayCatalogModels(packageConfig.codex, 'codex'),
  ]),
});
