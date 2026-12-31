import {
  AGENT_DEFAULT_BASE_MODEL,
  AGENT_MODEL_PREFIX,
} from '@canopy/protocol/agents';
import {
  AdvisorPickerMetadataSchema,
  type AppAdvisorDiscovery,
  type CoreAgentDefinition,
  type CoreAgentDefinitionsAccessListResult,
  type CoreAppAdvisorSettingsViewResult,
  type CoreProviderAuthSnapshot,
  type CoreWorkspaceContextOrganization,
} from '@canopy/protocol/canopy-core';
import {
  deriveProviderSetupState,
  decideDefaultModelLane,
  isConcreteAgentModel,
  isGuestAllowedModelId,
  repairLaneDefaults,
  type LaneModelRegistry,
} from '@canopy/protocol/models';
import {
  buildAppAdvisorProjectAgentAccessOwnerOptions,
  normalizeAppAdvisorProjectAgentAccess,
  type BillingLane,
  type PreferencesData,
  type PreferencesModelFacts,
} from '@canopy/protocol/preferences';
import type { UsageLimitsSnapshot } from '@canopy/protocol/provider-usage';
import { clampModelThinkingLevel } from '@canopy/protocol/thinking';
import { CanopyOperationError } from '../../runtime/errors';
import type { CatalogSnapshotSources } from '../catalog/host';
import { untilAborted } from '../mcp-oauth/abort';
import {
  decideBotStartModel,
  modelPreferenceFallbacks,
  normalizeDomainPreferences,
  readDefaultBotModel,
} from '../preferences/domain';
import { withPreferencesModelFacts } from '../preferences/domain/normalization-environment';

type View = CoreAppAdvisorSettingsViewResult;
type Model = AppAdvisorDiscovery['models'][number];
type Agent = Pick<
  CoreAgentDefinition,
  'id' | 'name' | 'baseModel' | 'updatedAt'
>;
export interface AdvisorViewInputs {
  discovery: AppAdvisorDiscovery;
  sources: CatalogSnapshotSources;
  preferences: PreferencesData;
  botsEnabled: boolean;
  organizations: readonly CoreWorkspaceContextOrganization[];
  agents: readonly Agent[];
  auth: CoreProviderAuthSnapshot;
  usage: UsageLimitsSnapshot | null;
  installedOllama: readonly string[] | undefined;
}

const AGENT_CHECK_LIMIT_MS = 1_500;
const AGENT_LIST_LIMIT_MS = 2_000;

export async function readAdvisorAgents(
  discovery: AppAdvisorDiscovery,
  listAllowed: (
    signal: AbortSignal,
    checkLimit: AbortSignal,
  ) => Promise<
    Pick<CoreAgentDefinitionsAccessListResult, 'allowed' | 'unchecked'>
  >,
  signal: AbortSignal,
): Promise<Pick<AdvisorViewInputs, 'discovery' | 'agents'>> {
  if (discovery.agents.length === 0) return { discovery, agents: [] };
  const checkLimit = new AbortController();
  const listLimit = new AbortController();
  const timers = [
    setTimeout(() => checkLimit.abort(), AGENT_CHECK_LIMIT_MS),
    setTimeout(() => listLimit.abort(), AGENT_LIST_LIMIT_MS),
  ];
  const ended = AbortSignal.any([signal, listLimit.signal]);
  try {
    const { allowed, unchecked } = await untilAborted(
      listAllowed(ended, checkLimit.signal),
      ended,
    );
    return {
      discovery:
        unchecked.length > 0 ? { ...discovery, agentModels: false } : discovery,
      agents: allowed.map(({ agent }) => agent),
    };
  } catch {
    signal.throwIfAborted();
    return { discovery: { ...discovery, agentModels: false }, agents: [] };
  } finally {
    timers.forEach(clearTimeout);
  }
}

export function advisorViewUnavailable(
  retry: 'same_request' | 'never' = 'never',
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'Settings are temporarily unavailable.',
      retry: { kind: retry },
    },
    cause,
  );
}

function availability({
  discovery,
  auth,
  usage,
}: AdvisorViewInputs): View['providerAvailability'] {
  const result: View['providerAvailability'] = {
    ollama: true,
    antigravity: discovery.antigravity,
  };
  for (const provider of ['claude', 'codex'] as const) {
    const status = auth.providers[provider].cache?.status;
    if (status && !status.probeFailed) result[provider] = status.authenticated;
  }
  const setup: NonNullable<typeof result.setup> = {};
  for (const provider of ['cursor', 'copilot', 'opencode'] as const) {
    const facts = discovery[provider];
    if (facts.available !== undefined) result[provider] = facts.available;
    const needsSignIn =
      provider === 'opencode' &&
      facts.available === false &&
      usage?.accounts.some(
        (account) =>
          account.source === 'opencode' &&
          account.selected &&
          account.needsSignIn,
      );
    const state = deriveProviderSetupState({
      facts,
      available: facts.available,
      signInRequired: needsSignIn,
    });
    if (state) setup[provider] = state;
  }
  if (Object.keys(setup).length) result.setup = setup;
  return result;
}

function registry(
  discovery: AppAdvisorDiscovery,
  agents: readonly Agent[],
  platform: NodeJS.Platform,
): {
  facts: PreferencesModelFacts;
  lookup: (id: string) => Model | undefined;
  label: (id: string) => string;
} {
  const models = new Map(discovery.models.map((model) => [model.id, model]));
  const aliases = new Map(
    discovery.models.flatMap((row) =>
      (row.aliases ?? []).map((alias) => [alias, row.id] as const),
    ),
  );
  const definitions = new Map(agents.map((agent) => [agent.id, agent]));
  const canonical = (id: string): string => aliases.get(id) ?? id;
  const lookup = (id: string): Model | undefined => models.get(canonical(id));
  const local = (id: string): boolean => id.startsWith('ollama-');
  const facts: PreferencesModelFacts = {
    resolveModelAlias: canonical,
    resolveKnownModel: (id) => lookup(id)?.id ?? definitions.get(id)?.id,
    status: (id) =>
      facts.resolveKnownModel(id) && (!local(id) || discovery.ollamaEnabled)
        ? 'available'
        : 'unavailable',
    executionHarness: (id) => lookup(id)?.harness,
    modelSource: (id) => {
      const source = lookup(id)?.source;
      if (!source || source === 'ai-gateway' || source === 'ollama')
        return source;
      return `${source}-managed`;
    },
    provider: (id) => lookup(id)?.provider,
    isOllamaModel: local,
    clampThinkingLevel: (level, id) => {
      const levels = lookup(id)?.supportedThinkingLevels;
      return levels ? clampModelThinkingLevel(level, levels) : level;
    },
    isGatewayRoutable: (id) => lookup(id)?.routable === true,
    isNativePreferenceOption: (id, includeLocal) => {
      const model = lookup(id);
      return (
        !!model &&
        !model.gatewayOnly &&
        (model.registry === 'claude' ||
          model.registry === 'codex' ||
          (includeLocal && local(id)))
      );
    },
    ollamaEnabled: () => discovery.ollamaEnabled,
    shortcutPlatform: () =>
      platform === 'darwin'
        ? 'darwin'
        : platform === 'win32'
          ? 'win32'
          : 'linux',
  };
  return {
    facts,
    lookup,
    label: (id) =>
      definitions.get(id)?.name ??
      lookup(id)?.label ??
      id
        .replace(/^ollama-/, '')
        .replace(/@[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i, ''),
  };
}

async function inheritedDefault(
  inputs: AdvisorViewInputs,
  runtime: ReturnType<typeof normalizeDomainPreferences>,
  configured: string,
  providers: View['providerAvailability'],
  { facts, lookup }: ReturnType<typeof registry>,
): Promise<string | undefined> {
  const { discovery, installedOllama, auth } = inputs;
  const { billing, models } = discovery;
  if (!billing) return undefined;
  const effective = (provider: 'claude' | 'codex'): boolean | undefined =>
    billing[provider].credential ||
    billing[provider].proxy ||
    providers[provider];
  const account =
    billing.codexAccountModels && new Set(billing.codexAccountModels);
  const known = (id: string): boolean => !!lookup(id);
  const allowed = (id: string): boolean => !lookup(id)?.blocked;
  const runnable = (lane: BillingLane, id: string): boolean => {
    const row = lookup(id);
    if (!row) return false;
    switch (lane) {
      case 'claude-native':
        return row.harness === 'claude';
      case 'codex-native':
        return row.harness === 'codex';
      case 'ollama':
        return row.registry === 'ollama' && row.selectable;
      case 'antigravity-native':
        return false;
      case 'ai-credits':
        return !discovery.gatewayCatalog || row.routable;
    }
  };
  const equivalent: LaneModelRegistry['equivalentModel'] = (id, gateway) => {
    if (gateway.models.includes(id)) return id;
    for (const key of ['identity', 'variantIdentity'] as const) {
      const identity = lookup(id)?.[key];
      if (!identity) continue;
      const matches = gateway.models.filter(
        (other) => lookup(other)?.[key] === identity,
      );
      if (matches.length) return matches.length === 1 ? matches[0] : undefined;
    }
    return undefined;
  };
  const personal = billing.personalGateway.filter(allowed);
  const row = lookup(configured);
  const provider = row?.registry;
  return decideBotStartModel(configured, {
    agent: configured.startsWith(AGENT_MODEL_PREFIX),
    builtInProvider: provider,
    nativeAuth:
      provider === 'claude' || provider === 'codex'
        ? providers[provider]
        : undefined,
    organizationRoute: row?.funding === 'org-gateway',
    gatewayOnly: !!row?.gatewayOnly,
    unbillable: () =>
      (provider === 'claude' || provider === 'codex') &&
      effective(provider) === false &&
      (billing.creditsEligible === false ||
        (discovery.gatewayCatalog && !row?.routable)),
    hasPersonalGateway: () => personal.length > 0,
    equivalent,
    allowed,
    runnable,
    resolve: () => {
      const defaults = repairLaneDefaults(runtime.defaultChatModelByProvider, {
        laneCatalog: (lane) =>
          models
            .filter((m) =>
              lane === 'ai-credits'
                ? m.routable && m.funding !== 'org-gateway'
                : !m.gatewayOnly &&
                  lane ===
                    (m.registry === 'ollama'
                      ? 'ollama'
                      : `${m.registry}-native`),
            )
            .map((m) => m.id),
        isPolicyBlocked: (id) => !allowed(id),
        isModelInRegistry: known,
        isLaneCatalogHydrated: (lane) =>
          lane === 'ai-credits'
            ? discovery.gatewayCatalog
            : discovery.modelRegistry,
        isRunnableOnLane: runnable,
        clampThinkingLevel: (level, id) => facts.clampThinkingLevel(level, id),
      });
      const ready = installedOllama
        ?.filter((id) => runnable('ollama', id))
        .sort();
      const pinned = runtime.defaultChatProvider === 'ollama';
      const first = ready?.[0];
      if (!pinned && first && !ready?.includes(defaults.ollama?.model ?? ''))
        defaults.ollama = {
          model: first,
          thinkingLevel: facts.clampThinkingLevel('high', first),
        };
      const claude = auth.providers.claude.cache?.status;
      return decideDefaultModelLane(
        {
          availability: {
            claudeNativeAuth: effective('claude'),
            codexNativeAuth: effective('codex'),
            claudeNativeAuthInconclusive:
              !!claude?.probeFailed && !claude.authenticated,
            creditsEligible: billing.creditsEligible,
          },
          defaults: { ...defaults, antigravity: null },
          preferredProvider: runtime.defaultChatProvider,
          lastResolvedLane:
            runtime.lastResolvedDefaultLaneByScope?.chat ??
            runtime.lastResolvedDefaultLane,
          isModelAllowed: allowed,
          isModelInRegistry: known,
          gatewayRoutesHydrated: discovery.gatewayCatalog,
          ollamaPinned: pinned,
          ollamaReady: ready && ready.length > 0,
          codexAccountModels: account,
          orgGateway: billing.enforcedGateway && {
            enforced: true,
            models: billing.enforcedGateway,
          },
          personalGateway: personal.length ? { models: personal } : undefined,
          guestPrincipal: billing.guest,
          clampThinkingLevel: (level, id) =>
            facts.clampThinkingLevel(level, id),
        },
        {
          executionHarness: (id) => facts.executionHarness(id),
          isAntigravity: () => false,
          isSelectableOllama: (id) => runnable('ollama', id),
          isGatewayRoutable: (id) => facts.isGatewayRoutable(id),
          isGuestAllowed: (id) =>
            isGuestAllowedModelId(id) ||
            isGuestAllowedModelId(lookup(id)?.gatewayId),
          modelForGateway: (id) =>
            models.find((model) => model.gatewayId === id)?.id,
          equivalentModel: equivalent,
        },
      );
    },
  });
}

function catalog(
  discovery: AppAdvisorDiscovery,
  agents: readonly Agent[],
  model: string,
  inherited: string | undefined,
  lookup: ReturnType<typeof registry>['lookup'],
): View['availableModels'] {
  const rows: View['availableModels'] = [];
  for (const item of discovery.models) {
    const { registry, blocked, harnessChoices } = item;
    if (
      blocked ||
      (registry === 'cursor' && discovery.cursor.supported === false) ||
      [registry, item.provider, item.source, item.harness].includes(
        'antigravity',
      )
    )
      continue;
    const choices = harnessChoices?.filter(
      (choice) => choice.harness !== 'antigravity',
    );
    rows.push({
      ...AdvisorPickerMetadataSchema.parse(item),
      kind: 'model',
      available: true,
      ...(choices?.length && { harnessChoices: choices }),
      ...(model === item.id && { isDefault: true as const }),
    });
  }
  const concrete = rows.filter((row) => lookup(row.id)?.selectable);
  for (const agent of agents) {
    const compatible = discovery.agents.find(
      (entry) => entry.id === agent.id,
    )?.harnesses;
    const baseId =
      agent.baseModel === AGENT_DEFAULT_BASE_MODEL
        ? inherited
        : agent.baseModel;
    const base = baseId ? lookup(baseId) : undefined;
    const preferred = base?.id ?? baseId;
    const supportedModels =
      compatible &&
      concrete.flatMap((row) => {
        const harnesses = (
          row.harnessChoices?.map((choice) => choice.harness) ??
          (row.harness ? [row.harness] : [])
        ).filter((h) => compatible.includes(h));
        return harnesses.length ? [{ modelId: row.id, harnesses }] : [];
      });
    const allowed =
      base && rows.some((row) => row.id === base.id && row.kind === 'model');
    if (base && !allowed && supportedModels?.length === 0) continue;
    const available = !!allowed && !!base?.selectable;
    rows.push({
      id: agent.id,
      label: agent.name,
      kind: 'agent',
      aliases: [],
      available,
      provider: base?.provider ?? 'claude',
      harness: base?.harness,
      source: base?.source,
      ...(model === agent.id && { isDefault: true as const }),
      ...(available
        ? {
            description: base?.description,
            supportedThinkingLevels: base?.supportedThinkingLevels,
            thinkingLevels: base?.thinkingLevels,
            contextWindow: base?.contextWindow,
            funding: base?.funding,
            gatewayPresetId: base?.gatewayPresetId,
            aiGatewayId: base?.aiGatewayId,
            defaultAiGateway: base?.defaultAiGateway,
            harnessChoices: base?.harnessChoices?.some(
              (choice) => choice.harness === 'opencode',
            )
              ? base.harnessChoices.filter(
                  (choice) => choice.harness !== 'antigravity',
                )
              : undefined,
            extraChargeOnly: base?.extraChargeOnly,
            extraChargeMessage: base?.extraChargeMessage,
          }
        : { unavailableReason: 'base_model_unavailable' as const }),
      ...(supportedModels && {
        agentSelection: {
          ...(isConcreteAgentModel(preferred) && { preferredModel: preferred }),
          supportedModels,
        },
      }),
    });
  }
  return rows;
}

export async function projectAdvisorSettings(
  inputs: AdvisorViewInputs,
  platform: NodeJS.Platform = 'linux',
): Promise<
  Omit<
    View,
    | 'instructions'
    | 'instructionsRevision'
    | 'archiveRetentionDays'
    | 'autoArchiveDays'
  >
> {
  const { preferences, discovery, sources, botsEnabled } = inputs;
  if (!sources.collections) throw advisorViewUnavailable();
  const agents = discovery.agents.flatMap((entry) =>
    inputs.agents.filter(
      (agent) => agent.id === entry.id && agent.updatedAt === entry.updatedAt,
    ),
  );
  const models = registry(discovery, agents, platform);
  const runtime = withPreferencesModelFacts(models.facts, () =>
    normalizeDomainPreferences(preferences),
  );
  const selection = botsEnabled
    ? readDefaultBotModel(runtime)
    : {
        model: runtime.appAdvisorModel,
        thinkingLevel: runtime.appAdvisorThinkingLevel,
      };
  const replaced =
    !discovery.preferencesUnconfirmed &&
    modelPreferenceFallbacks(preferences, runtime, models.facts, {
      modelRegistry: discovery.modelRegistry,
      gatewayCatalog: discovery.gatewayCatalog,
      agentModels: discovery.agentModels,
      ollama: inputs.installedOllama !== undefined,
    }).find(
      (entry) => entry.row === (botsEnabled ? 'defaultBot' : 'orchestrator'),
    );
  const providers = availability(inputs);
  const inherited = agents.some(
    (agent) => agent.baseModel === AGENT_DEFAULT_BASE_MODEL,
  )
    ? await inheritedDefault(
        inputs,
        runtime,
        selection.model,
        providers,
        models,
      )
    : undefined;
  return {
    ...selection,
    ...(botsEnabled && { modelScope: 'default-bot' as const }),
    ...(replaced && {
      modelFallback: {
        storedModelLabel: models.label(replaced.storedModel),
        inUseModelLabel:
          replaced.inUseModel === null
            ? null
            : models.label(replaced.inUseModel),
        localModel: models.facts.isOllamaModel(replaced.storedModel),
        status: replaced.status,
      },
    }),
    pluginSelections: runtime.appAdvisorPluginSelections,
    projectAgentAccess: normalizeAppAdvisorProjectAgentAccess(
      runtime.appAdvisorProjectAgentAccess,
    ),
    projectAgentAccessOwnerOptions:
      buildAppAdvisorProjectAgentAccessOwnerOptions(inputs.organizations),
    availableModels: catalog(
      discovery,
      agents,
      selection.model,
      inherited,
      models.lookup,
    ),
    providerAvailability: providers,
    pluginCatalog: {
      collections: [...sources.collections],
      skills: [...sources.skills],
      plugins: sources.plugins.map(
        ({
          marketplaceId,
          pluginName,
          name,
          description,
          marketplaceName,
          claudeSupported,
          codexSupported,
          harnessCompatibility,
        }) => ({
          marketplaceId,
          pluginName,
          name,
          description,
          marketplaceName,
          claudeSupported,
          codexSupported,
          harnessCompatibility,
        }),
      ),
      mcpServers: sources.mcpServers.map(
        ({
          serverId,
          configId,
          serverName,
          configName,
          description,
          transport,
          connectionId,
          accountIsDefault,
          connectionKind,
          connectionState,
          connectionEnabled,
        }) => ({
          serverId,
          configId,
          serverName,
          configName,
          description,
          transport,
          connectionId,
          accountIsDefault,
          ...(connectionKind === 'CURATED' && { connectionKind }),
          connectionState:
            connectionState === 'desktop_only' ? undefined : connectionState,
          connectionEnabled,
        }),
      ),
    },
  };
}
