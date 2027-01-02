import type {
  ModelCatalogOption,
  ModelCatalogHarnessChoice,
  ModelCatalogProvider,
  ModelCatalogThinkingLevel,
} from '@canopy/protocol/models';
import type { BuildModelCatalogOptionInput } from '../types/model-catalog';
import { getModelFamilyMetadata } from '../model-config';
import { resolveAiGatewayPreset } from '@canopy/protocol/model-gateway/presets';
import { getManagedModelVendor } from './managed-model-vendor';
import {
  getCanonicalPickerModel,
  getAiGatewayModelEntry,
  getChatHarnessOptions,
  getEffectiveSupportedThinkingLevelsForModel,
  getModelBillingMetadata,
  getListedModelContextWindow,
  getModelDescription,
  getModelShowMoreOnly,
  getModelDisplayName,
  getModelAliases,
  getExecutionHarnessForModel,
  getModelSource,
  getProviderForModel,
  getThinkingUiOptionsForProvider,
  pinInheritingAgentModel,
  resolveAgentModelDefinition,
} from '../types';
import {
  isGatewayOnlyModel,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { isOpenCodeGatewayRouteSupported } from './opencode-gateway-models';

const STALE_AGENT_DISPLAY_PROVIDER: Exclude<ModelCatalogProvider, 'unknown'> =
  'claude';

function projectedThinkingLevels(
  id: string,
  provider: Exclude<ModelCatalogProvider, 'unknown'>,
): ModelCatalogThinkingLevel[] {
  return getThinkingUiOptionsForProvider(provider, id).map(
    (option) => option.value,
  );
}

function normalizedModelSource(
  id: string,
): ModelCatalogOption['source'] | undefined {
  const modelSource = getModelSource(id);
  if (modelSource === 'antigravity-managed') return 'antigravity';
  if (modelSource === 'copilot-managed') return 'copilot';
  if (modelSource === 'opencode-managed') return 'opencode';
  return modelSource === 'claude-managed'
    ? 'claude'
    : modelSource === 'cursor-managed'
      ? 'cursor'
      : modelSource === 'codex-managed'
        ? 'codex'
        : modelSource;
}

export function getModelCatalogHarnessChoices(
  id: string,
): ModelCatalogHarnessChoice[] {
  return getChatHarnessOptions(id).flatMap(
    (harness): ModelCatalogHarnessChoice[] => {
      if (harness === 'cursor' && getModelSource(id) !== 'cursor-managed')
        return [];
      if (harness !== 'opencode') return [{ harness, provider: harness }];
      const route = resolveGatewayModelEntry(id);
      if (!route || !isOpenCodeGatewayRouteSupported(route)) return [];
      return [
        {
          harness,
          provider: harness,
          supportedThinkingLevels: [],
          contextWindow: route.contextWindow,
          supportsImages: route.supportsImages === true,
          supportsFastMode: false,
          funding:
            route.origin === 'org-gateway' ? 'org-gateway' : 'ai-credits',
        },
      ];
    },
  );
}

function harnessChoiceFields(
  id: string,
): Pick<ModelCatalogOption, 'harnessChoices'> {
  const choices = getModelCatalogHarnessChoices(id);
  return choices.some((choice) => choice.harness === 'opencode')
    ? { harnessChoices: choices }
    : {};
}

function gatewayFundingField(
  id: string,
): Pick<
  ModelCatalogOption,
  'gatewayPresetId' | 'aiGatewayId' | 'defaultAiGateway'
> & { funding?: 'org-gateway' } {
  const entry = resolveGatewayModelEntry(id);
  if (entry?.origin !== 'org-gateway') return {};
  const presetId = resolveAiGatewayPreset(entry.baseUrl, entry.gatewayKind)?.id;
  return {
    funding: 'org-gateway',
    ...(presetId ? { gatewayPresetId: presetId } : {}),
    ...(entry.aiGatewayId ? { aiGatewayId: entry.aiGatewayId } : {}),
    ...(entry.defaultAiGateway === false ? { defaultAiGateway: false } : {}),
  };
}

function providerModelOption(
  id: string,
  input: BuildModelCatalogOptionInput,
): ModelCatalogOption {
  return {
    ...providerModelMetadata(id, input),
    ...harnessChoiceFields(id),
    kind: 'model',
    available: true,
    ...(id === input.defaultModel ? { isDefault: true } : {}),
  };
}

export function providerModelMetadata(
  id: string,
  input: BuildModelCatalogOptionInput,
): Omit<ModelCatalogOption, 'provider' | 'funding' | 'available' | 'kind'> & {
  provider: Exclude<ModelCatalogProvider, 'unknown'>;
  funding?: 'org-gateway' | 'ai-credits';
} {
  const canonicalModelId = getCanonicalPickerModel(id);
  const billing = getModelBillingMetadata(id);
  const contextWindow = getListedModelContextWindow(id);
  const gatewayCatalogEntry = getAiGatewayModelEntry(canonicalModelId);
  const family =
    getModelFamilyMetadata(canonicalModelId) ??
    (gatewayCatalogEntry?.family &&
    gatewayCatalogEntry.familyLabel &&
    gatewayCatalogEntry.vendor
      ? {
          family: gatewayCatalogEntry.family,
          familyLabel: gatewayCatalogEntry.familyLabel,
          vendor: gatewayCatalogEntry.vendor,
          ...(gatewayCatalogEntry.sortOrder === undefined
            ? {}
            : { sortOrder: gatewayCatalogEntry.sortOrder }),
        }
      : undefined);
  const vendor = family?.vendor ?? getManagedModelVendor(id);
  const description = getModelDescription(id);
  const showMoreOnly = getModelShowMoreOnly(id);
  const effectiveHarness = getExecutionHarnessForModel(id);
  const source = normalizedModelSource(id);
  const resolvedProvider: Exclude<ModelCatalogProvider, 'unknown'> =
    getModelSource(id) === 'ollama'
      ? 'ollama'
      : (effectiveHarness ?? input.provider);
  const extraChargeOnly =
    billing?.extraChargeOnly === true || isGatewayOnlyModel(id);
  return {
    id,
    aliases: Object.entries(getModelAliases()).flatMap(([alias, model]) =>
      model === id ? [alias] : [],
    ),
    ...(canonicalModelId !== id ? { canonicalModelId } : {}),
    label: getModelDisplayName(id),
    ...(description ? { description } : {}),
    ...(showMoreOnly ? { showMoreOnly: true } : {}),
    provider: resolvedProvider,
    source: source ?? input.provider,
    ...(effectiveHarness ? { harness: effectiveHarness } : {}),
    ...gatewayFundingField(id),
    supportedThinkingLevels: getEffectiveSupportedThinkingLevelsForModel(
      id,
      false,
      resolvedProvider,
    ),
    thinkingLevels: projectedThinkingLevels(id, resolvedProvider),
    ...(effectiveHarness === 'antigravity'
      ? { vendor: 'google', supportsImages: false, supportsFastMode: false }
      : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(vendor ? { vendor } : {}),
    ...(family ?? {}),
    ...(extraChargeOnly ? { extraChargeOnly: true } : {}),
    ...(billing?.extraChargeMessage
      ? { extraChargeMessage: billing.extraChargeMessage }
      : {}),
  };
}

function agentModelOption(
  id: string,
  input: BuildModelCatalogOptionInput,
): ModelCatalogOption | undefined {
  const named = resolveAgentModelDefinition(id);
  if (!named) return undefined;
  const routeId = pinInheritingAgentModel(id, input.agentDefaultModel);
  const entry = resolveAgentModelDefinition(routeId) ?? named;
  const provider =
    getProviderForModel(entry.baseModel) ?? STALE_AGENT_DISPLAY_PROVIDER;
  const executionHarness = getExecutionHarnessForModel(routeId);
  const source = normalizedModelSource(routeId);
  const billing = getModelBillingMetadata(routeId);
  const description = getModelDescription(routeId);
  const showMoreOnly = getModelShowMoreOnly(id);
  const contextWindow = getListedModelContextWindow(routeId);
  return {
    id,
    aliases: [],
    label: named.name,
    ...(description ? { description } : {}),
    ...(showMoreOnly ? { showMoreOnly: true } : {}),
    provider,
    ...(source ? { source } : {}),
    ...(executionHarness ? { harness: executionHarness } : {}),
    ...harnessChoiceFields(routeId),
    ...gatewayFundingField(routeId),
    kind: 'agent',
    available: entry.available,
    ...(id === input.defaultModel ? { isDefault: true } : {}),
    ...(entry.available
      ? {
          supportedThinkingLevels: getEffectiveSupportedThinkingLevelsForModel(
            routeId,
            false,
            provider,
          ),
        }
      : {}),
    thinkingLevels: projectedThinkingLevels(routeId, provider),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(entry.available ? {} : { unavailableReason: 'base_model_unavailable' }),
    ...(billing?.extraChargeOnly ? { extraChargeOnly: true } : {}),
    ...(billing?.extraChargeMessage
      ? { extraChargeMessage: billing.extraChargeMessage }
      : {}),
  };
}

export function buildModelCatalogOption(
  id: string,
  input: BuildModelCatalogOptionInput,
): ModelCatalogOption | undefined {
  return resolveAgentModelDefinition(id)
    ? agentModelOption(id, input)
    : providerModelOption(id, input);
}
