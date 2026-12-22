import type { AppAdvisorDiscovery } from '@canopy/protocol/canopy-core';
import {
  AGENT_MODELS,
  AI_GATEWAY_MODELS,
  APP_ADVISOR_PROJECT_ID,
  CLAUDE_MODELS,
  CODEX_MODELS,
  CODEX_ACCOUNT_MODELS,
  CURSOR_MODELS,
  OPENCODE_MODELS,
  COPILOT_MODELS,
  OLLAMA_MODELS,
  getGatewayModelEntries,
  getAntigravityModelEntries,
  getEffectiveSupportedThinkingLevelsForModel,
  isInheritingAgentModel,
  resolveAgentModelDefinition,
  isSelectableOllamaModel,
} from '@canopy/desktop-shared/types';
import {
  getModelCatalogHarnessChoices,
  providerModelMetadata,
} from '@canopy/desktop-shared/lib/model-catalog-projection';
import {
  isGatewayOnlyModel,
  isGatewayRoutableModel,
  resolveGatewayModelEntry,
} from '@canopy/execution-engine/lib/gateway-model-availability';
import { isSelectableAgentOverrideModel } from '@canopy/execution-engine/model-catalog';
import { modelIdentityKey } from '@canopy/desktop-shared/lib/model-identity';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  listPersonalGatewayDefaultModels,
  listOrgGatewayModelsForOrganization,
  soleEnforcingOrganizationId,
} from '@canopy/desktop-shared/lib/org-model-gateway';
import { peekCodexAccountModelIds } from '../model-routing/codex-account-models';
import { previewAccountProxySessionRoute } from '../account-proxy/routing';
import {
  getAiCreditsRoutingContextWithStatus,
  hasUserSuppliedProviderCredential,
} from '../agents/ai-credits-routing';
import {
  modelLibraryAccountKey,
  readRetainedModelLibraryAccess,
} from '../canopy-cloud/model-library-access';
import { loadCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import {
  getCurrentModelGatewayIndex,
  getCurrentModelGatewayRequirementForOwner,
  isModelExcludedByCurrentGatewayRequirement,
} from '../lib/model-gateway-state';
import { isModelBlockedByCurrentPolicy } from '../lib/model-policy-state';
import {
  readModelSourceHydration,
  arePreferencesUnconfirmed,
} from '../lib/preferences-store';
import {
  agentCatalogHarnesses,
  prepareAgentCatalogCompatibility,
} from '../remote-projection/agent-catalog-compatibility';
import { agentResourceContextEnabled } from '../agents/resource-lanes';
import {
  agentModelRegistryContextCurrent,
  listAgentModels,
} from '../agents/agent-model-store';
import { peekProviderSetupFacts } from '../remote-projection/provider-setup-status';
import { peekCursorRuntimeAvailability } from '../cursor/runtime-availability';
import { peekCopilotRuntimeAvailability } from '../copilot/runtime-availability';
import { peekOpenCodeRuntimeAvailability } from '../opencode/runtime-availability';

const owner = { kind: 'personal' } as const;
type Model = AppAdvisorDiscovery['models'][number];

// Only host observations. No default, Agent route, preference value or
// sign-in verdict is selected here. The daemon owns those decisions.
async function billingFacts(): Promise<AppAdvisorDiscovery['billing']> {
  const native = async (
    harness: 'claude' | 'codex',
  ): Promise<{ credential: boolean; proxy: boolean }> => ({
    credential: hasUserSuppliedProviderCredential(
      harness,
      APP_ADVISOR_PROJECT_ID,
    ),
    proxy: await previewAccountProxySessionRoute(
      {
        harness,
        model: undefined,
        resolveWorkOwner: () => Promise.resolve(owner),
      },
      false,
      { allowRepair: false },
    ),
  });
  const [claude, codex, credits, account] = await Promise.all([
    native('claude'),
    native('codex'),
    getAiCreditsRoutingContextWithStatus({ owner }),
    loadCanopyCloudAccount().catch(() => null),
  ]);
  const enforced = soleEnforcingOrganizationId(
    getCurrentModelGatewayRequirementForOwner(owner),
  );
  const models = peekCodexAccountModelIds();
  return {
    claude,
    codex,
    creditsEligible:
      credits.context === null
        ? credits.degraded
          ? undefined
          : false
        : credits.context.creditsEligibilityKnown
          ? credits.context.creditsEligible
          : undefined,
    guest:
      isGuestAccount(account) ||
      readRetainedModelLibraryAccess(
        modelLibraryAccountKey(account),
        undefined,
      ) === 'needs_purchase',
    codexAccountModels: models ? [...models] : undefined,
    personalGateway: [
      ...listPersonalGatewayDefaultModels(
        getCurrentModelGatewayIndex(),
        AI_GATEWAY_MODELS,
      ),
    ],
    enforcedGateway: enforced
      ? [...listOrgGatewayModelsForOrganization(AI_GATEWAY_MODELS, enforced)]
      : undefined,
  };
}

function discoverModels(): Model[] {
  const models = new Map<string, Model>();
  const add = (id: string, registry: Model['registry']): void => {
    if (models.has(id)) return;
    const metadata = providerModelMetadata(id, { provider: registry });
    const choices = getModelCatalogHarnessChoices(id).map((choice) => ({
      ...choice,
      provider: registry === 'ollama' ? registry : choice.harness,
      supportedThinkingLevels: [
        ...(choice.supportedThinkingLevels ??
          getEffectiveSupportedThinkingLevelsForModel(
            id,
            false,
            choice.harness,
            choice.harness,
          )),
      ],
    }));
    models.set(id, {
      ...metadata,
      aliases: [...(metadata.aliases ?? [])],
      supportedThinkingLevels: metadata.supportedThinkingLevels && [
        ...metadata.supportedThinkingLevels,
      ],
      harnessChoices: choices.length ? choices : undefined,
      registry,
      gatewayOnly: isGatewayOnlyModel(id),
      gatewayId: resolveGatewayModelEntry(id)?.gatewayId,
      routable: isGatewayRoutableModel(id),
      identity: modelIdentityKey(id),
      variantIdentity: modelIdentityKey(id, { stripVariant: true }),
      blocked:
        isModelExcludedByCurrentGatewayRequirement(id, owner) ||
        isModelBlockedByCurrentPolicy(id, owner),
      selectable:
        registry === 'ollama'
          ? isSelectableOllamaModel(id)
          : isSelectableAgentOverrideModel(id),
    });
  };
  for (const id of CLAUDE_MODELS) add(id, 'claude');
  for (const id of CODEX_MODELS) add(id, 'codex');
  for (const id of CODEX_ACCOUNT_MODELS) add(id, 'codex');
  for (const id of OLLAMA_MODELS) add(id, 'ollama');
  for (const id of CURSOR_MODELS) add(id, 'cursor');
  for (const id of COPILOT_MODELS) add(id, 'copilot');
  for (const id of OPENCODE_MODELS) add(id, 'opencode');
  for (const route of getGatewayModelEntries())
    if (route.gatewayOnly) add(route.modelId, route.recommendedHarness);
  return [...models.values()];
}

export async function readAdvisorDiscovery(): Promise<AppAdvisorDiscovery> {
  const [, billing] = await Promise.all([
    prepareAgentCatalogCompatibility(APP_ADVISOR_PROJECT_ID),
    AGENT_MODELS.some(isInheritingAgentModel)
      ? billingFacts().catch(() => undefined)
      : undefined,
  ]);
  const { modelRegistry, gatewayCatalog, agentModels } =
    readModelSourceHydration();
  const current = agentModelRegistryContextCurrent();
  return {
    models: discoverModels(),
    agents:
      current || AGENT_MODELS.length === 0
        ? AGENT_MODELS.flatMap((id) => {
            const harnesses = agentCatalogHarnesses(APP_ADVISOR_PROJECT_ID, id);
            const agent = resolveAgentModelDefinition(id);
            return agent
              ? [
                  {
                    id,
                    updatedAt: agent.updatedAt,
                    ...(harnesses && { harnesses: [...harnesses] }),
                  },
                ]
              : [];
          })
        : // Re-authorize in the new context. Neither the old registry's
          // membership nor its compatibility scan is valid across accounts.
          (await listAgentModels()).map(({ id, updatedAt }) => ({
            id,
            updatedAt,
          })),
    resourceContextEnabled: agentResourceContextEnabled(),
    modelRegistry,
    gatewayCatalog,
    agentModels: agentModels && current,
    ollamaEnabled: __CANOPY_OLLAMA_ENABLED__,
    preferencesUnconfirmed: arePreferencesUnconfirmed(),
    cursor: {
      ...peekProviderSetupFacts('cursor'),
      available: peekCursorRuntimeAvailability(),
    },
    copilot: {
      ...peekProviderSetupFacts('copilot'),
      available: peekCopilotRuntimeAvailability(),
    },
    opencode: {
      ...peekProviderSetupFacts('opencode'),
      available: peekOpenCodeRuntimeAvailability(),
    },
    antigravity: getAntigravityModelEntries().length > 0,
    billing,
  };
}
