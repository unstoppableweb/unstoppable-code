import {
  supportsCodexPersistentEffort,
  type CodexSpeedRouteFacts,
} from '@canopy/execution-engine/lib/codex-speed-availability';
import { getCodexSpeedCatalogSnapshot } from '../model-routing/codex-account-models';
import { agentCatalogHarnesses } from './agent-catalog-compatibility';
import { agentModelRegistryContextCurrent } from '../lib/agent-models';
import { isSelectableAgentOverrideModel } from '@canopy/execution-engine/model-catalog';
import { isConcreteAgentModel } from '@canopy/protocol/models';

import type {
  ModelCatalog,
  ModelCatalogHarnessChoice,
  ModelCatalogOption,
} from '@canopy/protocol/models';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  buildModelCatalogOption,
  getModelCatalogHarnessChoices,
} from '@canopy/desktop-shared/lib/model-catalog-projection';
import {
  ANTIGRAVITY_MODELS,
  AGENT_MODELS,
  CLAUDE_MODELS,
  CODEX_ACCOUNT_MODELS,
  CODEX_MODELS,
  CURSOR_MODELS,
  COPILOT_MODELS,
  OPENCODE_MODELS,
  OLLAMA_MODELS,
  getEffectiveSupportedThinkingLevelsForModel,
  getGatewayModelEntries,
  pinInheritingAgentModel,
  resolveAgentModelDefinition,
  resolveModelAlias,
} from '@canopy/desktop-shared/types';
import { peekProviderSetupFacts } from './provider-setup-status';
import { isModelBlockedByCurrentPolicy } from '../lib/model-policy-state';
import { getLastProjectedDefaultModel } from '../lib/default-model-lane-resolver';
import { isModelExcludedByCurrentGatewayRequirement } from '../lib/model-gateway-state';

export function buildProjectedModelCatalog(
  defaultModel: string | undefined,
  options: {
    antigravity?: boolean;
    cursor?: boolean;
    copilot?: boolean;
    opencode?: boolean;
    owner?: WorkOwner;
    projectId?: string;
    persistentRoute?: CodexSpeedRouteFacts;
    agentDefaultModel: string | undefined;
  } = { agentDefaultModel: undefined },
): ModelCatalog {
  defaultModel ??= getLastProjectedDefaultModel();
  const catalog: ModelCatalogOption[] = [];
  const openCodeEnabled = options.opencode === true;
  const antigravityEnabled = options.antigravity === true;
  const route = options.persistentRoute;
  const persistentModel =
    route &&
    supportsCodexPersistentEffort(
      getCodexSpeedCatalogSnapshot(),
      route,
      Date.now(),
    )
      ? route.runtimeModel
      : null;
  const projectChoice = (option: ModelCatalogOption): void => {
    const preferredSurfaceSupported =
      (antigravityEnabled ||
        ![option.provider, option.harness, option.source].includes(
          'antigravity',
        )) &&
      (openCodeEnabled ||
        ![option.provider, option.harness, option.source].includes('opencode'));
    if (
      !preferredSurfaceSupported &&
      (option.kind !== 'agent' ||
        (option.agentSelection !== undefined &&
          !option.agentSelection.supportedModels.length))
    )
      return;
    const projected = preferredSurfaceSupported
      ? option
      : { ...option, available: false };
    if (openCodeEnabled && antigravityEnabled) {
      catalog.push(projected);
      return;
    }
    const { harnessChoices, ...legacy } = projected;
    const choices = harnessChoices?.filter(
      (choice) =>
        (openCodeEnabled || choice.harness !== 'opencode') &&
        (antigravityEnabled || choice.harness !== 'antigravity'),
    );
    catalog.push(
      choices?.length ? { ...legacy, harnessChoices: choices } : legacy,
    );
  };
  const push = (
    id: string,
    provider:
      | 'claude'
      | 'codex'
      | 'ollama'
      | 'cursor'
      | 'copilot'
      | 'antigravity'
      | 'opencode',
  ): void => {
    const option = buildModelCatalogOption(id, { provider, defaultModel });
    if (!option) return;
    if (persistentModel && provider === 'codex' && persistentModel === id)
      option.codexPersistentAvailable = true;
    const choices = getModelCatalogHarnessChoices(id).map(
      (choice): ModelCatalogHarnessChoice => ({
        ...choice,
        provider: provider === 'ollama' ? provider : choice.provider,
        supportedThinkingLevels:
          choice.supportedThinkingLevels ??
          getEffectiveSupportedThinkingLevelsForModel(
            id,
            false,
            choice.harness,
            choice.harness,
          ),
      }),
    );
    projectChoice(
      choices.length ? { ...option, harnessChoices: choices } : option,
    );
  };
  const excluded = (id: string): boolean =>
    isModelExcludedByCurrentGatewayRequirement(id, options.owner) ||
    isModelBlockedByCurrentPolicy(id, options.owner);
  for (const id of CLAUDE_MODELS) {
    if (!excluded(id)) push(id, 'claude');
  }
  for (const id of CODEX_MODELS) {
    if (!excluded(id)) push(id, 'codex');
  }
  for (const id of CODEX_ACCOUNT_MODELS) {
    if (!excluded(id)) push(id, 'codex');
  }
  for (const id of OLLAMA_MODELS) {
    if (!excluded(id)) push(id, 'ollama');
  }
  if (antigravityEnabled) {
    for (const id of ANTIGRAVITY_MODELS)
      if (!excluded(id)) push(id, 'antigravity');
  }
  if (
    options.cursor === true &&
    peekProviderSetupFacts('cursor')?.supported !== false
  ) {
    for (const id of CURSOR_MODELS) {
      if (!excluded(id)) push(id, 'cursor');
    }
  }
  if (options.copilot === true) {
    for (const id of COPILOT_MODELS) if (!excluded(id)) push(id, 'copilot');
  }
  if (openCodeEnabled)
    for (const id of OPENCODE_MODELS) if (!excluded(id)) push(id, 'opencode');
  const projectedIds = new Set(catalog.map((option) => option.id));
  for (const route of getGatewayModelEntries()) {
    if (
      !route.gatewayOnly ||
      projectedIds.has(route.modelId) ||
      excluded(route.modelId)
    ) {
      continue;
    }
    push(route.modelId, route.recommendedHarness);
    projectedIds.add(route.modelId);
  }
  const concreteModels = [...catalog].filter(
    (row) => row.kind === 'model' && isSelectableAgentOverrideModel(row.id),
  );
  const agentIds = agentModelRegistryContextCurrent() ? AGENT_MODELS : [];
  for (const id of agentIds) {
    const compatible = agentCatalogHarnesses(options.projectId, id);
    const supportedModels = concreteModels.flatMap((row) => {
      const harnesses = (
        row.harnessChoices?.map((choice) => choice.harness) ??
        (row.harness ? [row.harness] : [])
      ).filter((harness) => compatible?.has(harness));
      return harnesses.length ? [{ modelId: row.id, harnesses }] : [];
    });
    const routeId = pinInheritingAgentModel(id, options.agentDefaultModel);
    const baseModel = resolveAgentModelDefinition(routeId)?.baseModel;
    const preferredModel = baseModel ? resolveModelAlias(baseModel) : undefined;
    const preferredExcluded = excluded(routeId);
    if (preferredExcluded && compatible && !supportedModels.length) continue;
    const option = buildModelCatalogOption(id, {
      provider: 'claude',
      defaultModel,
      agentDefaultModel: options.agentDefaultModel,
    });
    if (option)
      projectChoice({
        ...option,
        available: option.available && !preferredExcluded,
        ...(compatible
          ? {
              agentSelection: {
                ...(isConcreteAgentModel(preferredModel)
                  ? { preferredModel }
                  : {}),
                supportedModels,
              },
            }
          : {}),
      });
  }
  return catalog;
}
