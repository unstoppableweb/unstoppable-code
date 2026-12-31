import { readFile } from 'node:fs/promises';
import { CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED } from '@canopy/core-runtime/node/cloud-account/activation';
import { BRAND } from '@canopy/brand/current';
import {
  isValidSharedAgentModelId,
  parseAgentRouteModelId,
} from '@canopy/protocol/agents';
import { PIPELINE_PACKAGE_VERSION_HEADER } from '@canopy/protocol/pipelines';
import type { BackgroundCapabilities } from '@canopy/desktop-shared/node/background-execution-context';
import {
  normalizeResourceContextSubjectName,
  type ResourceContextDecision,
  type ResourceContextInput,
  type ResourceContextSubject,
} from '@canopy/execution-engine/lib/resource-context-policy';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  isOrganizationSkillSourceId,
  organizationIdOfSkillSource,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import type { AgentModelDefinition } from '@canopy/execution-engine/types/agent-models';
import {
  normalizeMcpServerFile,
  type AccountMcpConnectionSummary,
  type McpServerRef,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  accountMcpConnectionForRef,
  accountMcpPinnedServerKey,
  accountPickedOver,
  isCustomAccountMcpServerKey,
  legacyAccountMcpConnectionId,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { getPipelinePluginDefaultKey } from '@canopy/execution-engine/pipelines/plugin-collections';
import type { ShareablePluginCatalog } from '../plugins/shareable-plugin-resolution';
import { getMcpServerFilePath } from '../lib/paths';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { accountMcpConnectionUnusableReason } from '../canopy-cloud/mcp-connection-usable';
import { createResourceInstallReceiptsStore } from '../lib/resource-install-receipts';

type Resource = ResourceContextInput['resource'];
type Refusal = Extract<ResourceContextDecision, { allow: false }>;
const local: Resource = { owner: { shareScope: 'private' } };
const missing: ResourceContextDecision = {
  allow: false,
  reason: 'missing-dependency',
};
function missingSelection(
  subject: ResourceContextSubject,
): ResourceContextDecision {
  return { allow: false, reason: 'missing-dependency', subject };
}
const unknown: ResourceContextDecision = {
  allow: false,
  reason: 'unknown-provenance',
};
const unavailable: Refusal = {
  allow: false,
  reason: 'unknown-provenance',
  transient: true,
};
class InventoryRefusal extends Error {
  constructor(readonly decision: Refusal) {
    super('Capability inventory unavailable');
    this.name = 'InventoryRefusal';
  }
}

const RECEIPT_LOOKUP_PARTITION = 'background-capability-lookup';
const LOCAL_PROVIDER_MARKETPLACE_SOURCE_TYPES = new Set([
  'github',
  'local',
  'directory',
  'codex',
  'curated',
]);

type ConfiguredAgent = Pick<
  AgentModelDefinition,
  'remoteId' | 'importedFromRemoteId' | 'pluginSelections'
>;

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

async function readConfiguredAgent(
  id: string,
): Promise<ConfiguredAgent | undefined> {
  if (!isValidSharedAgentModelId(id)) return undefined;
  let agent: AgentModelDefinition | null;
  try {
    const { getDaemonAgentDefinitionsRoute } =
      await import('../canopy-runtime/daemon-agent-definitions-route');
    ({ agent } = await getDaemonAgentDefinitionsRoute().get({
      id,
      resourceContextEnabled: false,
    }));
  } catch {
    throw new InventoryRefusal(unavailable);
  }
  if (!agent) return undefined;
  const remoteId = optionalString(agent.remoteId);
  const importedFromRemoteId = optionalString(agent.importedFromRemoteId);
  return {
    ...(remoteId ? { remoteId } : {}),
    ...(importedFromRemoteId ? { importedFromRemoteId } : {}),
    pluginSelections: normalizePluginSelections(agent.pluginSelections),
  };
}

export function createBackgroundCapabilityResolver(
  decide: (resource: Resource) => Promise<ResourceContextDecision>,
): (capabilities: BackgroundCapabilities) => Promise<ResourceContextDecision> {
  let skillsPromise: Promise<ShareablePluginCatalog['skills']> | undefined;
  let catalogPromise: Promise<ShareablePluginCatalog> | undefined;
  function skills(): Promise<ShareablePluginCatalog['skills']> {
    return (skillsPromise ??= (async (): Promise<
      ShareablePluginCatalog['skills']
    > => {
      const { loadSkills } = await import('../skills/skill-service');
      const result = loadSkills();
      if (!result.success || !result.data)
        throw new InventoryRefusal(unavailable);
      return result.data;
    })());
  }
  function catalog(): Promise<ShareablePluginCatalog> {
    return (catalogPromise ??= (async (): Promise<ShareablePluginCatalog> => {
      const { loadMarketplaces } = await import('../plugins/plugin-service');
      const marketplaces = await loadMarketplaces();
      if (!marketplaces.success || !marketplaces.data)
        throw new InventoryRefusal(unavailable);
      return {
        skills: await skills(),
        marketplaces: marketplaces.data.marketplaces,
      };
    })());
  }

  let accountConnectionsPromise:
    | Promise<AccountMcpConnectionSummary[] | ResourceContextDecision>
    | undefined;
  function accountConnections(): Promise<
    AccountMcpConnectionSummary[] | ResourceContextDecision
  > {
    return (accountConnectionsPromise ??= (async (): Promise<
      AccountMcpConnectionSummary[] | ResourceContextDecision
    > => {
      const { accountMcpConnectionsAvailable } =
        await import('../mcp/account-catalog');
      if (!accountMcpConnectionsAvailable()) return missing;
      const { listAccountMcpConnectionsOnMain, isAccountMcpListUnavailable } =
        await import('../mcp/account-mcp-main-route');
      try {
        return await listAccountMcpConnectionsOnMain();
      } catch (error) {
        if (isAccountMcpListUnavailable(error)) return unavailable;
        throw error;
      }
    })());
  }

  async function mcpServerName(
    ref: McpServerRef,
  ): Promise<string | ResourceContextDecision> {
    const accountOnly =
      legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
      isCustomAccountMcpServerKey(ref.serverId);
    if (!accountOnly) {
      let file: ReturnType<typeof normalizeMcpServerFile> | undefined;
      try {
        file = normalizeMcpServerFile(
          JSON.parse(
            await readFile(getMcpServerFilePath(ref.serverId), 'utf8'),
          ),
          ref.serverId,
        );
      } catch {
        file = undefined;
      }
      if (file)
        return file.server.configs.some(
          (row) => row.id === ref.configId && row.enabled,
        )
          ? file.server.definition.name
          : missing;
    }
    const connections = await accountConnections();
    if (!Array.isArray(connections)) return connections;
    const connection = accountMcpConnectionForRef(ref, connections);
    return connection && accountMcpConnectionUnusableReason(connection) === null
      ? connection.displayName
      : missing;
  }

  async function authorize(
    resource: Resource,
  ): Promise<ResourceContextDecision> {
    const result = await decide(resource);
    if (
      result.allow ||
      result.reason !== 'unknown-provenance' ||
      result.subject ||
      !resource.subject
    )
      return result;
    const subjectName = normalizeResourceContextSubjectName(
      resource.subject.name,
    );
    return subjectName
      ? { ...result, subject: { ...resource.subject, name: subjectName } }
      : result;
  }

  async function installed(
    family: 'skills' | 'collections' | 'agents' | 'automations',
    id: string,
    remoteId?: string,
    {
      requireReceipt = false,
      fromPublicShare = false,
      subject,
    }: {
      requireReceipt?: boolean;
      fromPublicShare?: boolean;
      subject?: ResourceContextSubject;
    } = {},
  ): Promise<ResourceContextDecision> {
    const binding = await createResourceInstallReceiptsStore(
      RECEIPT_LOOKUP_PARTITION,
    ).findLocal(family, id);
    if (!binding && requireReceipt) return unavailable;
    if (!binding && !remoteId)
      return authorize({ ...local, ...(subject ? { subject } : {}) });
    const account = await readCanopyCloudAccountWithStatus();
    if (account.status !== 'ok') return unavailable;
    const accountId = account.entry?.account?.id;
    const publicCollection =
      family === 'collections' &&
      (binding
        ? binding.receipt.sourceKind === 'public-share'
        : fromPublicShare);
    if (
      binding &&
      !publicCollection &&
      (!accountId || binding.accountId !== accountId)
    )
      return { allow: false, reason: 'access-removed' };
    const origin = binding?.receipt.remoteId ?? remoteId;
    if (!origin) return decide(local);
    if (!accountId && !publicCollection)
      return { allow: false, reason: 'access-removed' };
    const { requestCanopyCloudJson, isTransientCanopyCloudFailure } =
      await import('../canopy-cloud/client');
    const { withPackageVersionNegotiation } =
      await import('../canopy-cloud/package-version-negotiation');
    let detail: { owner?: unknown };
    try {
      if (publicCollection) {
        const { getPublicCollectionShareSnapshot } =
          await import('../canopy-cloud/public-share-client');
        await getPublicCollectionShareSnapshot(origin);
        detail = { owner: { shareScope: 'private' } };
      } else {
        detail = await withPackageVersionNegotiation((version) =>
          requestCanopyCloudJson<{ owner?: unknown }>(
            `/api/v1/${BRAND.web.apiNamespace}/${family}/${encodeURIComponent(origin)}`,
            { headers: { [PIPELINE_PACKAGE_VERSION_HEADER]: String(version) } },
          ),
        );
      }
    } catch (error) {
      if (isTransientCanopyCloudFailure(error)) return unavailable;
      throw error;
    }
    const after = await readCanopyCloudAccountWithStatus();
    if (after.status !== 'ok') return unavailable;
    if (after.entry?.account?.id !== accountId)
      return { allow: false, reason: 'access-removed' };
    return authorize({
      owner: detail.owner,
      ...(binding ? { provenance: binding.receipt } : {}),
      ...(subject ? { subject } : {}),
    });
  }

  async function sharedPipeline(
    remoteId: string,
  ): Promise<ResourceContextDecision> {
    const before = await readCanopyCloudAccountWithStatus();
    if (before.status !== 'ok') return unavailable;
    const accountId = before.entry?.account?.id;
    if (!accountId) return { allow: false, reason: 'access-removed' };
    const {
      CanopyCloudClientError,
      isTransientCanopyCloudFailure,
      requestCanopyCloudJson,
    } = await import('../canopy-cloud/client');
    const { withPackageVersionNegotiation } =
      await import('../canopy-cloud/package-version-negotiation');
    let detail: { owner?: unknown };
    try {
      detail = CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED
        ? await (
            await import('../pipelines/daemon-shared-route')
          ).sharedPipelineDaemon.get(remoteId)
        : await withPackageVersionNegotiation((version) =>
            requestCanopyCloudJson<{ owner?: unknown }>(
              `/api/v1/${BRAND.web.apiNamespace}/pipelines/${encodeURIComponent(remoteId)}`,
              {
                headers: {
                  [PIPELINE_PACKAGE_VERSION_HEADER]: String(version),
                },
              },
            ),
          );
    } catch (error) {
      if (isTransientCanopyCloudFailure(error)) return unavailable;
      if (
        error instanceof CanopyCloudClientError &&
        ((error.isValidatedServerError &&
          (error.status === 403 || error.status === 404)) ||
          error.message === 'Workflow unavailable (access-removed)')
      )
        return { allow: false, reason: 'access-removed' };
      throw error;
    }
    const after = await readCanopyCloudAccountWithStatus();
    if (after.status !== 'ok') return unavailable;
    if (
      after.entry?.account?.id !== accountId ||
      (!CLOUD_ACCOUNT_AUTHORITY_COMPOSITION_SELECTED &&
        after.entry?.apiKey !== before.entry?.apiKey)
    )
      return { allow: false, reason: 'access-removed' };
    return authorize({ owner: detail.owner });
  }

  async function withoutPickedOver(
    refs: readonly McpServerRef[],
    picks: readonly McpServerRef[],
  ): Promise<McpServerRef[]> {
    const pinnedKeys = new Set(
      picks.flatMap((ref) => {
        const key = ref.owner
          ? undefined
          : accountMcpPinnedServerKey(ref.serverId);
        return key ? [key] : [];
      }),
    );
    if (pinnedKeys.size === 0 && picks.length === 0) return [...refs];
    const kept: McpServerRef[] = [];
    for (const ref of refs) {
      let key: string | undefined = accountMcpPinnedServerKey(ref.serverId);
      if (
        key === undefined &&
        legacyAccountMcpConnectionId(ref.serverId) !== undefined
      ) {
        const connections = await accountConnections();
        key = Array.isArray(connections)
          ? accountMcpConnectionForRef(ref, connections)?.serverKey
          : undefined;
      }
      key ??= ref.serverId;
      if ((!ref.owner && pinnedKeys.has(key)) || accountPickedOver(ref, picks))
        continue;
      kept.push(ref);
    }
    return kept;
  }

  async function selections(
    value: ChatTabPluginSelections | undefined,
    visited = new Set<string>(),
    picks: readonly McpServerRef[] = value?.mcpServerRefs ?? [],
  ): Promise<ResourceContextDecision> {
    if (!value) return { allow: true };
    for (const id of Array.from(
      new Set([...(value.collectionIds ?? []), ...(value.bundleIds ?? [])]),
    )) {
      if (!/^[a-f0-9-]+$/.test(id) || visited.has(id) || visited.size >= 16)
        return unknown;
      const { readCollectionConfigForBackgroundAuthorization } =
        await import('../collections/collection-store');
      const file = await readCollectionConfigForBackgroundAuthorization(id);
      if (!file || file.version !== 2 || file.collection?.id !== id)
        return missing;
      const result = await installed(
        'collections',
        id,
        file.collection.sharedSource?.remoteId,
        { fromPublicShare: file.collection.sharedSource?.fromPublicShare },
      );
      if (!result.allow) return result;
      const members = await selections(
        {
          collectionIds: [],
          skillRefs: file.collection.skills,
          pluginRefs: file.collection.plugins,
          mcpServerRefs: await withoutPickedOver(
            file.collection.mcpServers ?? [],
            picks,
          ),
        },
        new Set([...Array.from(visited), id]),
        picks,
      );
      if (!members.allow) return members;
    }
    for (const ref of value.skillRefs ?? []) {
      if (isOrganizationSkillSourceId(ref.sourceId)) {
        const organizationId = organizationIdOfSkillSource(ref.sourceId);
        if (organizationId === undefined) return missing;
        const result = await authorize({
          owner: { type: 'organization', id: organizationId, name: null },
          subject: { kind: 'skill', name: ref.skillName },
        });
        if (!result.allow) return result;
        continue;
      }
      const skill = (await skills()).find(
        (row) => row.sourceId === ref.sourceId && row.name === ref.skillName,
      );
      if (!skill)
        return missingSelection({
          kind: 'skill',
          name: 'A selected skill',
        });
      const result = await installed(
        'skills',
        `${ref.sourceId}/${ref.skillName}`,
        undefined,
        { subject: { kind: 'skill', name: skill.name } },
      );
      if (!result.allow) return result;
    }
    for (const ref of value.pluginRefs ?? []) {
      const inventory = await catalog();
      const marketplace = inventory.marketplaces.find(
        (row) => row.id === ref.marketplaceId,
      );
      const plugin = marketplace?.plugins.find(
        (row) => row.name === ref.pluginName,
      );
      if (!plugin)
        return missingSelection({
          kind: 'plugin',
          name: 'A selected plugin',
        });
      const result = await authorize({
        owner:
          marketplace?.builtIn === true
            ? { type: 'system' }
            : (plugin.owner ??
              marketplace?.owner ??
              (marketplace &&
              LOCAL_PROVIDER_MARKETPLACE_SOURCE_TYPES.has(
                marketplace.sourceType,
              )
                ? local.owner
                : undefined)),
        subject: {
          kind: 'plugin',
          name: plugin.displayName?.trim() || plugin.name,
        },
      });
      if (!result.allow) return result;
    }
    for (const ref of value.mcpServerRefs ?? []) {
      if (ref.owner?.type === 'organization') {
        const result = await authorize({
          owner: {
            type: 'organization',
            id: ref.owner.organizationId,
            name: null,
          },
          subject: { kind: 'mcp', name: 'A shared connection' },
        });
        if (!result.allow) return result;
        continue;
      }
      const subjectName = await mcpServerName(ref);
      if (typeof subjectName !== 'string')
        return !subjectName.allow && subjectName.reason === 'missing-dependency'
          ? missingSelection({
              kind: 'mcp',
              name: 'A selected MCP server',
            })
          : subjectName;
      const result = await authorize({
        ...local,
        subject: { kind: 'mcp', name: subjectName },
      });
      if (!result.allow) return result;
    }
    return { allow: true };
  }

  async function model(
    id: string | undefined,
  ): Promise<ResourceContextDecision> {
    if (!id?.startsWith('agent_model_')) return { allow: true };
    const agentId = parseAgentRouteModelId(id)?.agentId ?? id;
    const agent = await readConfiguredAgent(agentId);
    if (!agent) return missing;
    const result = await installed(
      'agents',
      agentId,
      agent.importedFromRemoteId ?? agent.remoteId,
    );
    return result.allow ? selections(agent.pluginSelections) : result;
  }

  async function portable(
    refs: NonNullable<BackgroundCapabilities['plugins']>,
  ): Promise<ResourceContextDecision> {
    if (!refs.length) return { allow: true };
    const { matchShareablePluginRef } =
      await import('../plugins/shareable-plugin-resolution');
    const inventory = await catalog();
    for (const ref of refs) {
      const match = matchShareablePluginRef(ref, inventory);
      if (match.matchState !== 'matched') return missing;
      const selected = match.selection;
      const result = await selections({
        collectionIds: [],
        skillRefs:
          selected.kind === 'skill'
            ? [{ sourceId: selected.sourceId, skillName: selected.skillName }]
            : [],
        pluginRefs:
          selected.kind === 'plugin'
            ? [
                {
                  marketplaceId: selected.marketplaceId,
                  pluginName: selected.pluginName,
                },
              ]
            : [],
      });
      if (!result.allow) return result;
    }
    return { allow: true };
  }

  return async (capabilities): Promise<ResourceContextDecision> => {
    try {
      return await resolve(capabilities);
    } catch (error) {
      if (error instanceof InventoryRefusal) return error.decision;
      throw error;
    }
  };

  async function resolve(
    capabilities: BackgroundCapabilities,
  ): Promise<ResourceContextDecision> {
    if (capabilities.sharedPipeline) {
      const origin = await sharedPipeline(capabilities.sharedPipeline.remoteId);
      if (!origin.allow) return origin;
    }
    if (capabilities.installedAutomation) {
      const origin = await installed(
        'automations',
        capabilities.installedAutomation.id,
        undefined,
        { requireReceipt: true },
      );
      if (!origin.allow) return origin;
    }
    const selected = await selections(capabilities.selections, undefined, [
      ...(capabilities.selections?.mcpServerRefs ?? []),
      ...(capabilities.selectionPicks ?? []),
    ]);
    if (!selected.allow) return selected;
    const referenced = await portable(capabilities.plugins ?? []);
    if (!referenced.allow) return referenced;
    const configuredModel = await model(capabilities.model);
    if (!configuredModel.allow) return configuredModel;
    const pipeline = capabilities.pipeline;
    if (!pipeline) return { allow: true };
    const location = capabilities.location;
    const {
      loadPipelinePluginCollectionPreferences,
      loadPipelineModelAliasPreferences,
      normalizePipelinePluginCollectionPreferences,
      normalizePipelineModelAliasPreferences,
    } =
      await import('@canopy/execution-engine/node/pipelines/plugin-collection-store');
    const locator = location?.preferencesResolved
      ? undefined
      : location?.pipelinePreferenceLocator;
    const preferences = {
      ...(locator ? loadPipelinePluginCollectionPreferences(locator) : {}),
      ...normalizePipelinePluginCollectionPreferences(
        location?.pluginCollectionPreferences,
      ),
    };
    if (location?.resolvedPluginCollections) {
      for (const [collectionId, snapshot] of Object.entries(
        location.resolvedPluginCollections,
      )) {
        const originals = await selections({
          collectionIds:
            snapshot.sourceCollectionIds ??
            preferences[collectionId]?.extraSelections.collectionIds ??
            [],
          skillRefs: [],
          pluginRefs: [],
        });
        if (!originals.allow) return originals;
        const result = await selections(snapshot.selections);
        if (!result.allow) return result;
      }
    } else {
      for (const collection of pipeline.plugin_collections ?? []) {
        const preference = preferences[collection.id];
        for (const ref of collection.defaults) {
          if (
            !ref.required &&
            preference?.disabledDefaultKeys.includes(
              getPipelinePluginDefaultKey(ref),
            )
          )
            continue;
          const result = await portable([ref]);
          if (
            !result.allow &&
            (ref.required || result.reason !== 'missing-dependency')
          )
            return result;
        }
        const result = await selections(preference?.extraSelections);
        if (!result.allow) return result;
      }
    }
    for (const dependency of pipeline.dependencies ?? []) {
      if (dependency.kind === 'skill' || dependency.kind === 'plugin') {
        const result = await portable([dependency.ref]);
        if (
          !result.allow &&
          (dependency.required || result.reason !== 'missing-dependency')
        )
          return result;
      }
    }
    const aliases = {
      ...(locator ? loadPipelineModelAliasPreferences(locator) : {}),
      ...normalizePipelineModelAliasPreferences(
        location?.modelAliasPreferences,
      ),
    };
    for (const alias of pipeline.model_aliases ?? []) {
      const rawPreference = location?.modelAliasPreferences?.[alias.id];
      const preference =
        rawPreference &&
        typeof rawPreference === 'object' &&
        'mode' in rawPreference &&
        rawPreference.mode === 'reset'
          ? { mode: 'reset' as const }
          : aliases[alias.id];
      const defaults =
        preference?.mode === 'reset'
          ? alias.defaults
          : (preference ?? alias.defaults);
      const result = await model(
        defaults && 'agent_id' in defaults ? defaults.agent_id : undefined,
      );
      if (!result.allow) return result;
    }
    return { allow: true };
  }
}
