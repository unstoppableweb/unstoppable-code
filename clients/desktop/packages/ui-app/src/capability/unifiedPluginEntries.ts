import { withoutAutomationOwnedPipelines } from '../workflows/workflow-library-model';
import { installedShareUpdateAvailable } from './installed-share-provenance';
import type { ResourceOwner } from '@canopy/protocol/resource-owner';
import {
  curatedMcpDesktopOnly,
  curatedMcpProviderOnly,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import type { HarnessCompatibilityHarness } from '@canopy/protocol/plugins';
import {
  MCP_INSTALL_HARNESSES,
  mcpFailedHarnessInstalls,
  mcpInstalledHarnesses,
  type McpServerIndexEntry,
  type McpServerStatusEntry,
} from '@canopy/protocol/mcp-servers';
import {
  mcpAuthConnectLabel,
  resolveMcpConnectionBadge,
} from '@canopy/ui-shared/lib/mcp-card-display';
import { mcpAggregateConnection } from '@canopy/ui-shared/lib/mcp-row-health';
import type { CuratedPluginEntry } from '@canopy/protocol/plugin-catalog';
import type { PluginProviderSupport } from '@canopy/protocol/plugins/catalog';
import {
  CURATED_PLUGIN_MARKETPLACE_ID,
  type MarketplaceInfo,
  type PluginDetails,
  type ItemCompanionLinks,
  type PluginInfo,
  type PluginSkillInfo,
  type SharedPluginSummary,
  ITEM_INSTALL_HARNESSES,
  PLUGIN_STAND_IN_NAME_MAX_LENGTH,
  chatGptAppMissingHarnesses,
  companionKeysLinkedElsewhere,
  companionLinkKeys,
  harnessInstallItemKey,
  readCompanionLinkKeys,
  WORKS_WITH_SHOWS_LINKED_COMPANIONS,
  itemFailedHarnessInstalls,
  itemInstalledHarnesses,
  officialMarketplaceRelativePackageUrl,
  parseHarnessCompatibility,
  standInEndpoint,
  standInEndpointHost,
} from '@canopy/protocol/plugins';
import type { SharedAgentSummary } from '@canopy/protocol/agents';
import {
  WORKSPACE_TEMPLATE_SHARE_LABEL,
  type WorkspaceTemplateShareSummary,
} from '@canopy/protocol/workspace-templates';
import type {
  InstalledSkillInfo,
  SharedSkillInstallOrigin,
  SharedSkillSummary,
} from '@canopy/protocol/skills';
import type { PipelineInfo } from '@canopy/protocol/pipelines';
import {
  authorLinkedLocalIndex,
  type AuthorShareLink,
} from '@canopy/protocol/sharing';
import type { SharedAutomationSummary } from '@canopy/protocol/automations';
import type { CuratedAutomationSummary } from '@canopy/protocol/automation-catalog';
import type { CuratedPipelineSummary } from '@canopy/protocol/pipeline-catalog';
import type {
  CollectionIndexEntry,
  SharedCollectionSummary,
} from '@canopy/protocol/collections';
import {
  localAgentEntryId,
  type UnifiedEntryOrigin,
  type UnifiedEntryState,
  type UnifiedLocalAgentInput,
} from '@canopy/protocol/unified-entry';
import {
  marketplaceBrowseNameKey,
  marketplaceTitleCase,
  officialProductLogoKey,
  pluginDisplayAuthor,
  pluginDisplayName,
  type UnifiedEntryConnection,
  type UnifiedEntryConnectionStatus,
  type UnifiedEntryFoldedConnector,
  type UnifiedEntryFoldedPlugin,
  type UnifiedEntryHarnessInstalls,
  type UnifiedEntryHarnessRecord,
  type UnifiedEntryAlternative,
  type UnifiedEntryHarnessRow,
  type UnifiedEntryBundledServer,
  type UnifiedEntryBundledServerRow,
  type UnifiedEntryInstalledFrom,
  type UnifiedEntryPluginLink,
  type UnifiedEntryPublicShare,
  type UnifiedEntryRequirement,
  type UnifiedEntryStandIn,
  type UnifiedPluginEntry,
  type UnifiedWorkflowFacets,
  type WorkflowLastRun,
  ownShareAudienceText,
} from '@canopy/ui-shared';
import { markdownDescriptionToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';
import {
  companionCatalogIndex,
  pluginCompanionPromises,
  type CompanionCatalogIndex,
} from '@canopy/ui-shared/lib/plugin-companions';
import {
  CLAUDE_PLUGIN_MARKETPLACE_ID,
  marketplaceDisplayName,
  marketplacePublisherDisplayName,
} from '@canopy/ui-shared/lib/official-marketplace-products';
import {
  describeMarketplaceVariant,
  marketplacePackageGroup,
  mergeEntryHarnessInstalls,
  officialMarketplaceProvider,
  sourceLabelProvider,
  verifiedOfficialMarketplaceProvider,
} from '@canopy/ui-shared/lib/unified-plugin-entry';
export { marketplaceTitleCase } from '@canopy/ui-shared';
import { MCP_BRAND_LOGOS } from '@canopy/ui-shared/lib/mcp-brand-logos';
import {
  publicCollectionFreshnessKey,
  type PublicCollectionShareFreshness,
} from './publicCollectionShareFreshness';
import { isCuratedCatalogMarketplaceId } from '@canopy/ui-shared/lib/curated-plugin-logos';
import {
  describeRunUnavailable,
  pipelineTriggerKinds,
} from '../workflows/workflow-library-model';
import {
  WORKFLOW_ITEM_LABEL,
  workflowSearchAlias,
} from '@canopy/ui-shared/lib/workflow-labels';
import {
  MODEL_PRESET_LABEL,
  modelPresetSearchAlias,
} from '@canopy/ui-shared/lib/model-preset-labels';

import {
  buildProviderConnectorRows,
  providerConnectorCatalogEntry,
  type ProviderConnectorInput,
} from './providerConnectorRows';
import {
  CLAUDE_CODE_MCP_SOURCE,
  MCP_PROVIDER_CONNECTOR_LABELS,
  mcpProviderRoutesDescription,
} from './mcpConnectionCopy';
import {
  bundledMcpServersOf,
  githubOwner,
  mcpEndpointKey,
  pluginPackageKey,
  marketplacePluginCatalogKeys,
  pluginSourceLabel,
  shareRefCatalogKey,
} from './pluginProvenance';
import { normalizeShareContentHash } from './share-content-hash';
import {
  endpointPublisherName,
  groupCatalogIntegrations,
  type CatalogIntegration,
  type CatalogIntegrationSource,
} from './catalogIntegrationKey';

export type {
  UnifiedEntryKind,
  UnifiedEntryOrigin,
  UnifiedEntryRef,
  UnifiedEntryState,
} from '@canopy/protocol/unified-entry';
export type { UnifiedPluginEntry } from '@canopy/ui-shared';

export interface UnifiedMarketplacePluginInput extends Pick<
  PluginInfo,
  | 'name'
  | 'displayName'
  | 'description'
  | 'version'
  | 'author'
  | 'category'
  | 'builtIn'
  | 'providerSupport'
  | 'logoUrl'
  | 'homepage'
  | 'externalSource'
  | 'globalInstallStatus'
  | 'codexCompatDisabled'
  | 'parked'
  | 'cachedAt'
  | 'harnessCompatibility'
  | 'harnessInstalls'
> {
  marketplaceId: string;
  sourcePath?: string;
  curated?: boolean;
  recommended?: boolean;
  details?: Pick<
    PluginDetails,
    'skills' | 'mcpServers' | 'commands' | 'agents'
  > | null;
  installed?: boolean;
  compactInstallHint?: boolean;
  browseInstallAvailable?: boolean;
  externalSourceUrl?: string;
  marketplacePackageSourceUrl?: string;
  bundledMcpServers?: readonly UnifiedBundledMcpServerInput[];
  bundledSkills?: readonly Pick<PluginSkillInfo, 'name' | 'description'>[];
  harnessRows?: readonly UnifiedEntryHarnessRow[];
  companionKeys?: readonly string[];
}

export interface UnifiedBundledMcpServerInput {
  name: string;
  type: 'command' | 'http';
  url?: string;
}

export interface UnifiedMarketplaceInput
  extends
    Pick<MarketplaceInfo, 'id' | 'name' | 'curated'>,
    Partial<
      Pick<
        MarketplaceInfo,
        'sourceType' | 'sourceUrl' | 'builtIn' | 'installLocation' | 'ownerName'
      >
    > {
  plugins: UnifiedMarketplacePluginInput[];
  systemCatalog?: true;
}

function marketplaceOfficialProvider(
  marketplace: UnifiedMarketplaceInput,
): 'Claude' | 'Codex' | undefined {
  return marketplace.systemCatalog === true
    ? officialMarketplaceProvider(marketplace.id)
    : verifiedOfficialMarketplaceProvider(marketplace);
}

export type UnifiedInstalledSkillInput = Pick<
  InstalledSkillInfo,
  'name' | 'sourceId' | 'description' | 'builtIn'
> &
  Partial<
    Pick<
      InstalledSkillInfo,
      | 'updateAvailable'
      | 'custom'
      | 'updatedAt'
      | 'remote'
      | 'installedFromShare'
      | 'harnessCompatibility'
    >
  > & {
    shareRemoteId?: string;
    sourceContentHash?: string;
  };

export type UnifiedPipelineInput = PipelineInfo & { shareRemoteId?: string };

export type UnifiedCollectionInput = CollectionIndexEntry & {
  shareRemoteId?: string;
};

export interface UnifiedLocalAutomationInput {
  id: string;
  name: string;
  description: string;
  sharedRemoteId?: string;
  installedFrom?: {
    remoteId: string;
    contentHash: string;
    sourceKind?: 'shared' | 'public' | 'curated';
  };
  sourceContentHash?: string;
  readonly workflow?: Pick<
    UnifiedWorkflowFacets,
    'triggerText' | 'summary' | 'lastRun' | 'enabled'
  >;
}

export interface UnifiedMcpStatusInput {
  serverId: string;
  connectionStatus: McpServerStatusEntry['connectionStatus'];
  reachability: McpServerStatusEntry['reachability'];
  handler?: McpServerStatusEntry['handler'];
  lastCheckedAt?: McpServerStatusEntry['lastCheckedAt'];
  configs: ReadonlyArray<
    Pick<
      McpServerStatusEntry['configs'][number],
      'configId' | 'authStatus' | 'canRefresh'
    >
  >;
}

export interface UnifiedEntryInputs {
  viewerId?: string | null;
  personalOrganizationId?: string | null;
  curatedPlugins: CuratedPluginEntry[];
  retainProviderListings?: boolean;
  marketplaces: UnifiedMarketplaceInput[];
  installedSkills: UnifiedInstalledSkillInput[];
  mcpServers: McpServerIndexEntry[];
  mcpStatuses: UnifiedMcpStatusInput[];
  curatedMcpServers: CuratedMcpServerEntry[];
  providerConnectors: ProviderConnectorInput[];
  pipelines?: UnifiedPipelineInput[];
  ownedPipelineIds?: ReadonlySet<string>;
  pipelineLastRuns?: ReadonlyMap<string, WorkflowLastRun | null>;
  pipelineRunUnavailable?: ReadonlyMap<string, string>;
  localCollections?: UnifiedCollectionInput[];
  sharedSkills?: SharedSkillSummary[];
  sharedCollections?: SharedCollectionSummary[];
  publicCollectionShares?: ReadonlyMap<string, PublicCollectionShareFreshness>;
  localAutomations?: UnifiedLocalAutomationInput[];
  sharedAutomations?: SharedAutomationSummary[];
  curatedAutomations?: CuratedAutomationSummary[];
  curatedPipelines?: CuratedPipelineSummary[];
  skipLocalAutomationDedupe?: boolean;
  retainAutomationCatalogEntries?: boolean;
  localAgents?: UnifiedLocalAgentInput[];
  sharedAgents?: SharedAgentSummary[];
  sharedPlugins?: SharedPluginSummary[];
  sharedBlueprints?: WorkspaceTemplateShareSummary[];
  appName?: string;
  foldSingleKeyPlugins?: boolean;
  customizeAllSearch?: boolean;
  curatedPluginSessionInstalls?: ReadonlyMap<string, boolean>;
}

export interface RankedResults {
  installed: UnifiedPluginEntry[];
  curatedPlugins: UnifiedPluginEntry[];
  curatedApps: UnifiedPluginEntry[];
  marketplace: UnifiedPluginEntry[];
  sharedPlugins: UnifiedPluginEntry[];
  skills: UnifiedPluginEntry[];
  pipelines: UnifiedPluginEntry[];
  automations: UnifiedPluginEntry[];
  collections: UnifiedPluginEntry[];
  agents: UnifiedPluginEntry[];
  projectTemplates: UnifiedPluginEntry[];
}

export function curatedCatalogFromMarketplaces(
  marketplaces: UnifiedMarketplaceInput[],
): CuratedPluginEntry[] {
  const curated = marketplaces.find(
    (marketplace) =>
      marketplace.curated === true ||
      marketplace.id === CURATED_PLUGIN_MARKETPLACE_ID,
  );
  if (!curated) return [];
  return curated.plugins.map((plugin, index): CuratedPluginEntry => {
    const details = plugin.details;
    return {
      key: plugin.name,
      name: pluginDisplayName(plugin),
      shortDescription: plugin.description ?? '',
      version: plugin.version,
      authorName: plugin.author,
      logoUrl: plugin.logoUrl,
      categories: plugin.category ? [plugin.category] : [],
      popular: false,
      recommended: plugin.recommended === true,
      sortOrder: index,
      contentHash: '',
      ...(plugin.harnessCompatibility
        ? { harnessCompatibility: plugin.harnessCompatibility }
        : {}),
      mcpServers: (details?.mcpServers ?? []).map((server) => server.name),
      skills: (details?.skills ?? []).map((skill) => ({
        key: skill.name,
        name: skill.name,
        contentHash: '',
        files: [],
      })),
      updatedAt: '',
    };
  });
}

const NEUTRAL_PROVIDER_SUPPORT: { claude: boolean; codex: boolean } = {
  claude: true,
  codex: true,
};

function emptyComponents(): UnifiedPluginEntry['components'] {
  return { skills: 0, mcpServers: 0, commands: 0, agents: 0 };
}

function availabilityLabel(state: UnifiedEntryState): string {
  if (state === 'installed') return 'Installed';
  if (state === 'needs-auth') return 'Needs login';
  return 'Available';
}

function sharedOwnershipLabel(
  owner: ResourceOwner | undefined,
  shareScope: string | undefined,
): string | undefined {
  const ownerLabel =
    owner && owner.type !== 'system'
      ? owner.name?.trim() || undefined
      : undefined;
  const scopeLabel =
    shareScope && shareScope !== 'private'
      ? `${shareScope.charAt(0).toUpperCase()}${shareScope.slice(1)}`
      : undefined;
  return [ownerLabel, scopeLabel].filter(Boolean).join(' · ') || undefined;
}

function authorShareOwnershipLabel(share: {
  owner?: ResourceOwner;
  shareScope?: string;
}): string | undefined {
  return share.shareScope === 'private'
    ? ownShareAudienceText('private')
    : sharedOwnershipLabel(share.owner, share.shareScope);
}

function sharedWithFromOwner(
  owner: ResourceOwner | undefined,
): Pick<UnifiedPluginEntry, 'sharedWith'> {
  if (!owner || (owner.type !== 'team' && owner.type !== 'organization')) {
    return {};
  }
  const name = owner.name?.trim();
  return {
    sharedWith: {
      audience: owner.type,
      ...(owner.type === 'organization' ? { organizationId: owner.id } : {}),
      ...(name ? { name } : {}),
    },
  };
}

function authorLinkedLocals<TShare>(
  shares: readonly TShare[],
  shareKey: (
    share: TShare,
  ) => { id: string; createdBy?: { id: string } | null } | undefined,
  locals: readonly AuthorShareLink[],
  viewerId: string | null | undefined,
): Map<string, number> {
  const linked = new Map<string, number>();
  if (!viewerId || locals.length === 0) return linked;
  for (const share of shares) {
    const key = shareKey(share);
    if (!key) continue;
    const index = authorLinkedLocalIndex(key, locals, viewerId);
    if (index !== undefined) linked.set(key.id, index);
  }
  return linked;
}

export interface CapabilityReach {
  claude: boolean;
  codex: boolean;
}

export function capabilityReach(
  support: PluginProviderSupport,
): CapabilityReach {
  return {
    claude: support.claude === 'native',
    codex: support.codex !== 'none',
  };
}

export function capabilityCovers(
  a: CapabilityReach,
  b: CapabilityReach,
): boolean {
  return (a.claude || !b.claude) && (a.codex || !b.codex);
}

function pluginProviderSupport(
  plugin: UnifiedMarketplacePluginInput,
): CapabilityReach {
  return capabilityReach(plugin.providerSupport);
}

function harnessCompatibilityFact(
  value: unknown,
): Pick<UnifiedPluginEntry, 'harnessCompatibility'> {
  const harnessCompatibility = parseHarnessCompatibility(value);
  return harnessCompatibility ? { harnessCompatibility } : {};
}

function builtInAnyProviderInstalled(
  status: PluginInfo['globalInstallStatus'],
): boolean {
  if (!status) return false;
  return Boolean(status.claude?.installed) || Boolean(status.codex?.installed);
}

function pluginDetailsComponents(
  details:
    | Pick<PluginDetails, 'skills' | 'mcpServers' | 'commands' | 'agents'>
    | null
    | undefined,
): UnifiedPluginEntry['components'] {
  return {
    skills: details?.skills.length ?? 0,
    mcpServers: details?.mcpServers.length ?? 0,
    commands: details?.commands.length ?? 0,
    agents: details?.agents.length ?? 0,
  };
}

function isCuratedMarketplace(marketplace: UnifiedMarketplaceInput): boolean {
  return (
    marketplace.curated === true ||
    marketplace.id === CURATED_PLUGIN_MARKETPLACE_ID
  );
}

function findCuratedMarketplace(
  marketplaces: UnifiedMarketplaceInput[],
): UnifiedMarketplaceInput | undefined {
  return marketplaces.find(isCuratedMarketplace);
}

function pluginCuratedMcpKeys(entry: CuratedPluginEntry): string[] {
  return Array.from(new Set(entry.mcpServers));
}

function curatedPluginInstalled(
  row: UnifiedMarketplacePluginInput | undefined,
  requireInstallEvidence = false,
): boolean {
  if (!row) return false;
  if (requireInstallEvidence)
    return (
      hasCuratedPluginInstallEvidence(row) || row.compactInstallHint === true
    );
  if (row.parked) return true;
  return row.globalInstallStatus
    ? builtInAnyProviderInstalled(row.globalInstallStatus)
    : row.installed === true;
}

export function hasCuratedPluginInstallEvidence(
  row: Pick<
    UnifiedMarketplacePluginInput,
    | 'globalInstallStatus'
    | 'codexCompatDisabled'
    | 'parked'
    | 'harnessInstalls'
    | 'harnessRows'
  >,
): boolean {
  if (row.parked) return true;
  const enabled = (harness: string): boolean =>
    harness !== 'codex' || row.codexCompatDisabled !== true;
  return (
    row.globalInstallStatus?.claude?.installed === true ||
    (enabled('codex') && row.globalInstallStatus?.codex?.installed === true) ||
    itemInstalledHarnesses(row.harnessInstalls).some(enabled) ||
    itemFailedHarnessInstalls(row.harnessInstalls).some(
      ({ harness, outsideChange }) =>
        enabled(harness) && outsideChange === 'changed',
    ) ||
    row.harnessRows?.some(
      ({ id, installation }) => enabled(id) && installation === 'Installed',
    ) === true
  );
}

interface CuratedPluginProjection {
  entries: UnifiedPluginEntry[];
  folded: Map<string, UnifiedEntryFoldedPlugin>;
}

function buildCuratedPluginEntries(
  curatedPlugins: CuratedPluginEntry[],
  marketplaces: UnifiedMarketplaceInput[],
  curatedMcpByKey: ReadonlyMap<string, CuratedMcpServerEntry>,
  {
    foldSingleKeyPlugins,
    customizeAllSearch,
    curatedPluginSessionInstalls,
    appName,
  }: Pick<
    UnifiedEntryInputs,
    | 'foldSingleKeyPlugins'
    | 'customizeAllSearch'
    | 'curatedPluginSessionInstalls'
    | 'appName'
  >,
): CuratedPluginProjection {
  const curatedMarketplace = findCuratedMarketplace(marketplaces);
  const curatedOwner =
    curatedMarketplace?.ownerName?.trim() || appName?.trim() || undefined;
  const rowsByPluginName = new Map<string, UnifiedMarketplacePluginInput>();
  if (curatedMarketplace) {
    for (const plugin of curatedMarketplace.plugins) {
      rowsByPluginName.set(plugin.name, plugin);
    }
  }

  const folded = new Map<string, UnifiedEntryFoldedPlugin>();
  const entries: UnifiedPluginEntry[] = [];
  for (const entry of curatedPlugins) {
    const row = rowsByPluginName.get(entry.key);
    const searchInstalled = customizeAllSearch
      ? (curatedPluginSessionInstalls?.get(entry.key.toLowerCase()) ??
        curatedPluginInstalled(row, true))
      : undefined;
    const installedRow = searchInstalled === false ? undefined : row;
    const name = pluginDisplayName({
      name: entry.name,
      displayName: row?.displayName,
    });
    const keys = pluginCuratedMcpKeys(entry);
    const [onlyKey] = keys;
    const foldable =
      foldSingleKeyPlugins &&
      keys.length === 1 &&
      onlyKey !== undefined &&
      curatedMcpByKey.has(onlyKey);
    if (foldable && !folded.has(onlyKey)) {
      folded.set(onlyKey, {
        key: entry.key,
        name,
        skills: entry.skills.length,
        installed: searchInstalled ?? curatedPluginInstalled(row),
        ...pluginHarnessInstallsFact(installedRow),
      });
      continue;
    }
    const state: UnifiedEntryState =
      searchInstalled === undefined && row
        ? marketplacePluginState(row)
        : searchInstalled === true
          ? 'installed'
          : 'available';
    const providerSupport = row
      ? pluginProviderSupport(row)
      : NEUTRAL_PROVIDER_SUPPORT;
    const installedNames = [
      ...new Set(
        (installedRow?.harnessRows ?? [])
          .filter((harnessRow) => harnessRow.installation === 'Installed')
          .map((harnessRow) => harnessRow.name),
      ),
    ];
    const requirements: UnifiedEntryRequirement[] = keys.map((key) => ({
      key,
      name: curatedMcpByKey.get(key)?.name ?? key,
      entryId: `mcp-catalog:${key}`,
    }));
    entries.push({
      id: `curated:${entry.key}`,
      kind: 'plugin',
      origin: 'curated',
      name,
      description: entry.shortDescription,
      logoUrl: entry.logoUrl ?? marketplaceProductIconUrl(entry.authorUrl),
      categories: [...entry.categories],
      authorName: entry.authorName,
      ...(!entry.authorName?.trim() && curatedOwner !== undefined
        ? { derivedPublisher: curatedOwner }
        : {}),
      ...(entry.authorUrl ? { siteUrl: entry.authorUrl } : {}),
      typeLabel: 'Plugin',
      sourceLabel: 'Curated',
      ownershipLabel: entry.authorName,
      availabilityLabel: availabilityLabel(state),
      components: {
        skills: entry.skills.length,
        mcpServers: entry.mcpServers.length,
        commands: 0,
        agents: 0,
      },
      providerSupport,
      ...harnessCompatibilityFact(entry.harnessCompatibility),
      ...(installedNames.length > 0
        ? { installedHarnessNames: installedNames }
        : {}),
      ...installedPluginFacts(installedRow),
      state,
      recommended: entry.recommended === true,
      catalogSortOrder: entry.sortOrder,
      ...(requirements.length > 1 || foldable ? { requirements } : {}),
      ref: { type: 'curated-plugin', key: entry.key },
    });
  }
  return { entries, folded };
}

function accountConfigId(server: McpServerIndexEntry): string | undefined {
  return (
    server.accountConnection?.configId ??
    (server.scope === 'account' && server.configs.length === 1
      ? server.configs[0]?.id
      : undefined)
  );
}

function findMcpStatus(
  serverId: string,
  statuses: readonly UnifiedMcpStatusInput[],
  configId?: string,
): UnifiedMcpStatusInput | undefined {
  return statuses.find(
    (status) =>
      status.serverId === serverId &&
      (configId === undefined ||
        status.configs.some((config) => config.configId === configId)),
  );
}

function mcpStateFromStatus(
  status: UnifiedMcpStatusInput | undefined,
): UnifiedEntryState {
  return status?.connectionStatus === 'auth_required'
    ? 'needs-auth'
    : 'installed';
}

type McpConfigAuthStatus =
  McpServerStatusEntry['configs'][number]['authStatus'];

function signedOutState(server: McpServerIndexEntry): UnifiedEntryState {
  return server.updatedAt !== '' ||
    (server.accountConnection?.kind === 'CUSTOM' &&
      server.accountConnection.status === 'DISCONNECTED')
    ? 'needs-auth'
    : 'available';
}

function accountLifecycleState(
  server: McpServerIndexEntry,
  ownAuthStatus: McpConfigAuthStatus | undefined,
): UnifiedEntryState | undefined {
  switch (server.accountConnection?.status) {
    case 'PENDING':
    case 'DISCONNECTED':
      return signedOutState(server);
    case 'REAUTH_REQUIRED':
      return 'needs-auth';
    case 'CONNECTED':
      return undefined;
    case undefined:
      return server.scope === 'account' && ownAuthStatus === 'not_connected'
        ? signedOutState(server)
        : undefined;
  }
}

function mcpServerState(
  server: McpServerIndexEntry,
  status: UnifiedMcpStatusInput | undefined,
): UnifiedEntryState {
  return accountLifecycleState(server, undefined) ?? mcpStateFromStatus(status);
}

function mcpEntryConnection(
  server: McpServerIndexEntry,
  status: UnifiedMcpStatusInput | undefined,
): UnifiedEntryConnectionStatus {
  const configId = accountConfigId(server);
  const own =
    status !== undefined &&
    (configId === undefined ||
      status.configs.length === 0 ||
      status.configs.some((config) => config.configId === configId))
      ? status
      : undefined;
  const badge = resolveMcpConnectionBadge(
    own,
    server.accountConnection?.status,
  );
  const lastCheckedAt = own?.lastCheckedAt;
  const ownConfigs =
    own?.configs.filter(
      (config) => configId === undefined || config.configId === configId,
    ) ?? [];
  const labels = ownConfigs.map((config) =>
    mcpAuthConnectLabel(config.authStatus, config.canRefresh),
  );
  const signIn = labels.includes('Reconnect')
    ? 'reconnect'
    : labels.includes('Connect')
      ? 'connect'
      : undefined;
  const requirementUnknown =
    badge.status === 'unknown' &&
    server.type === 'http' &&
    !isAccountServer(server) &&
    !badge.isProvider &&
    (own?.handler ?? server.authHandler ?? 'canopy') === 'canopy' &&
    ownConfigs.length > 0 &&
    ownConfigs.every((config) => config.authStatus === 'not_configured') &&
    server.configs.some(
      (config) =>
        config.enabled && ownConfigs.some((own) => own.configId === config.id),
    );
  return {
    status: badge.status,
    ...(badge.isProvider ? { provider: true } : {}),
    ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}),
    ...(signIn !== undefined ? { signIn } : {}),
    ...(requirementUnknown ? { requirementUnknown } : {}),
    ...(!mcpServerEnabled(server) ? { disabled: true } : {}),
  };
}

function mcpAppComponents(): UnifiedPluginEntry['components'] {
  return { ...emptyComponents(), mcpServers: 1 };
}

export function curatedMcpConnectionState(
  connections: readonly UnifiedEntryConnection[],
  desktopOnly: boolean,
): UnifiedEntryState {
  const eligible = desktopOnly
    ? connections.filter((connection) => connection.binding !== 'account')
    : connections;
  if (eligible.some((connection) => connection.state === 'installed'))
    return 'installed';
  if (eligible.some((connection) => connection.state === 'needs-auth'))
    return 'needs-auth';
  return 'available';
}

function connectionName(server: McpServerIndexEntry): string {
  const account =
    server.scope === 'account' || server.accountConnection !== undefined;
  if (account) {
    return (
      server.configs[0]?.name ??
      server.accountConnection?.displayName ??
      server.name
    );
  }
  return server.name;
}

function connectionState(
  server: McpServerIndexEntry,
  status: UnifiedMcpStatusInput | undefined,
): UnifiedEntryState {
  const configId = accountConfigId(server);
  if (status && configId !== undefined && status.configs.length > 0) {
    const config = status.configs.find(
      (candidate) => candidate.configId === configId,
    );
    return (
      accountLifecycleState(server, config?.authStatus) ??
      (config ? authStatusState(config.authStatus) : 'installed')
    );
  }
  return mcpServerState(server, status);
}

function authStatusState(authStatus: McpConfigAuthStatus): UnifiedEntryState {
  switch (authStatus) {
    case 'not_connected':
    case 'expired':
    case 'error':
      return 'needs-auth';
    default:
      return 'installed';
  }
}

function authStatusAwaitsSignIn(authStatus: McpConfigAuthStatus): boolean {
  switch (authStatus) {
    case 'not_connected':
    case 'expired':
      return true;
    default:
      return false;
  }
}

function serverAwaitsSignIn(
  server: McpServerIndexEntry,
  status: UnifiedMcpStatusInput | undefined,
): boolean {
  const lifecycle = accountLifecycleState(server, undefined);
  if (lifecycle !== undefined) return lifecycle === 'needs-auth';
  return status?.connectionStatus === 'auth_required';
}

function connectionAwaitsSignIn(
  server: McpServerIndexEntry,
  status: UnifiedMcpStatusInput | undefined,
): boolean {
  const configId = accountConfigId(server);
  if (status && configId !== undefined && status.configs.length > 0) {
    const config = status.configs.find(
      (candidate) => candidate.configId === configId,
    );
    const lifecycle = accountLifecycleState(server, config?.authStatus);
    if (lifecycle !== undefined) return lifecycle === 'needs-auth';
    return config ? authStatusAwaitsSignIn(config.authStatus) : false;
  }
  return serverAwaitsSignIn(server, status);
}

function mcpPendingSignIns(
  server: McpServerIndexEntry,
  status: UnifiedMcpStatusInput | undefined,
): number {
  if (
    status &&
    accountConfigId(server) === undefined &&
    status.configs.length > 0
  ) {
    return status.configs.filter((config) =>
      authStatusAwaitsSignIn(config.authStatus),
    ).length;
  }
  return connectionAwaitsSignIn(server, status) ? 1 : 0;
}

function isAccountServer(server: McpServerIndexEntry): boolean {
  return server.scope === 'account' || server.accountConnection !== undefined;
}

function mcpServerEnabled(server: McpServerIndexEntry): boolean {
  return (
    server.accountConnection?.enabled !== false &&
    ((server.configs?.length ?? 0) === 0 ||
      server.configs.some((config) => config.enabled))
  );
}

function serverConnection(
  server: McpServerIndexEntry,
  state: UnifiedEntryState,
): UnifiedEntryConnection {
  const account = isAccountServer(server);
  const configId =
    server.accountConnection?.configId ??
    server.configs.find((config) => config.enabled)?.id ??
    server.configs[0]?.id;
  return {
    serverId: server.id,
    ...(configId !== undefined ? { configId } : {}),
    name: connectionName(server),
    binding: account ? 'account' : 'device',
    state,
    ...(server.accountConnectionId !== undefined
      ? { accountConnectionId: server.accountConnectionId }
      : {}),
  };
}

interface FoldedConnector extends UnifiedEntryFoldedConnector {
  connectedProviders: readonly ('claude' | 'codex')[];
}

const PROVIDER_ACCOUNT_LABELS: Record<'claude' | 'codex', string> = {
  claude: 'Claude account',
  codex: 'Codex account',
};

function buildCuratedMcpEntry(
  entry: CuratedMcpServerEntry,
  servers: readonly McpServerIndexEntry[],
  mcpStatuses: readonly UnifiedMcpStatusInput[],
  plugin: UnifiedEntryFoldedPlugin | undefined,
  connector: FoldedConnector | undefined,
): UnifiedPluginEntry {
  const connections: UnifiedEntryConnection[] = servers.map((server) =>
    serverConnection(
      server,
      connectionState(
        server,
        findMcpStatus(server.id, mcpStatuses, accountConfigId(server)),
      ),
    ),
  );
  for (const provider of connector?.connectedProviders ?? []) {
    connections.push({
      serverId: entry.key,
      name: PROVIDER_ACCOUNT_LABELS[provider],
      binding: 'provider',
      state: 'installed',
    });
  }
  const desktopOnly = curatedMcpDesktopOnly(entry);
  const serverState = curatedMcpConnectionState(connections, desktopOnly);
  const state =
    serverState === 'available' && plugin?.installed
      ? 'needs-auth'
      : serverState;
  const accountBound = connections.some(
    (connection) => connection.binding === 'account',
  );
  const pendingSignIns = servers
    .filter((server) => !desktopOnly || !isAccountServer(server))
    .reduce(
      (count, server) =>
        count +
        mcpPendingSignIns(
          server,
          findMcpStatus(server.id, mcpStatuses, accountConfigId(server)),
        ),
      0,
    );
  const surface = desktopOnly ? 'desktop' : accountBound ? 'cloud' : undefined;
  const logoUrl =
    entry.logoUrl ?? servers.find((server) => server.logoUrl)?.logoUrl;
  const onlyServer = servers.length === 1 ? servers[0] : undefined;
  const connection =
    onlyServer === undefined
      ? undefined
      : mcpEntryConnection(
          onlyServer,
          findMcpStatus(
            onlyServer.id,
            mcpStatuses,
            accountConfigId(onlyServer),
          ),
        );
  const aggregateConnection =
    servers.length > 1
      ? mcpAggregateConnection(
          servers
            .filter((server) => !desktopOnly || !isAccountServer(server))
            .map((server) => ({
              enabled: mcpServerEnabled(server),
              connection: mcpEntryConnection(
                server,
                findMcpStatus(server.id, mcpStatuses, accountConfigId(server)),
              ),
            })),
        )
      : undefined;
  const bindings = new Set(connections.map((connection) => connection.binding));
  const placement =
    bindings.has('account') && bindings.has('device')
      ? 'both'
      : bindings.has('account')
        ? 'account'
        : bindings.has('device')
          ? 'desktop'
          : undefined;
  const mcpHarnessInstalls = harnessInstallsFact(...servers).harnessInstalls;
  return {
    id: `mcp-catalog:${entry.key}`,
    kind: 'app',
    origin: 'curated',
    name: entry.name,
    description: entry.shortDescription,
    logoUrl: logoUrl ?? marketplaceProductIconUrl(entry.authorUrl),
    categories: [...entry.categories],
    authorName: entry.authorName,
    ...mcpDerivedPublisher(entry.authorName, entry.url, entry.name),
    siteUrl: entry.url,
    typeLabel: 'MCP server',
    sourceLabel: 'Curated',
    ownershipLabel: entry.authorName,
    availabilityLabel: availabilityLabel(state),
    components: { ...mcpAppComponents(), skills: plugin?.skills ?? 0 },
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    ...harnessCompatibilityFact(entry.harnessCompatibility),
    ...cardHarnessInstallsFact(mcpHarnessInstalls, plugin?.harnessInstalls),
    state,
    ...(surface ? { surface } : {}),
    ...(connection ? { connection } : {}),
    ...(aggregateConnection ? { aggregateConnection } : {}),
    ...(placement ? { placement } : {}),
    mcpTargetCount:
      servers.reduce(
        (count, server) => count + (server.configs?.length ?? 0),
        0,
      ) + (connector?.connectedProviders.length ?? 0),
    ...(pendingSignIns > 0 ? { pendingSignIns } : {}),
    accountProxyMcp:
      entry.platformOAuth === true && !desktopOnly ? true : undefined,
    curatedManagedConnection: !curatedMcpProviderOnly(entry) ? true : undefined,
    ...(entry.recommended === true ? { curatedRecommended: true } : {}),
    recommended: false,
    catalogSortOrder: entry.sortOrder,
    integration: {
      curatedKey: entry.key,
      ...(plugin ? { plugin } : {}),
      ...(plugin && mcpHarnessInstalls ? { mcpHarnessInstalls } : {}),
      ...(connector
        ? {
            connector: {
              displayName: connector.displayName,
              connected: connector.connected,
            },
          }
        : {}),
      connections,
    },
    ref: { type: 'curated-mcp', key: entry.key },
  };
}

function cardHarnessInstallsFact(
  mcp: UnifiedEntryHarnessInstalls | undefined,
  plugin: UnifiedEntryHarnessInstalls | undefined,
): Pick<UnifiedPluginEntry, 'harnessInstalls'> {
  const merged = mergeEntryHarnessInstalls(
    [mcp, plugin].filter((result) => result !== undefined),
  );
  return merged === undefined ? {} : { harnessInstalls: merged };
}

function harnessInstallsFact(
  ...servers: readonly McpServerIndexEntry[]
): Pick<UnifiedPluginEntry, 'harnessInstalls'> {
  const installed = new Set<HarnessCompatibilityHarness>();
  const failed: UnifiedEntryHarnessInstalls['failed'][number][] = [];
  const records: UnifiedEntryHarnessRecord[] = [];
  for (const server of servers) {
    const record = server.harnessInstalls;
    if (record === undefined || isAccountServer(server)) continue;
    for (const harness of mcpInstalledHarnesses(record)) installed.add(harness);
    for (const failure of mcpFailedHarnessInstalls(record))
      failed.push({ ...failure, serverId: server.id });
    records.push({
      serverId: server.id,
      configId: record.configId,
      harnesses: MCP_INSTALL_HARNESSES.filter(
        (harness) => record.harnesses[harness] !== undefined,
      ),
    });
  }
  if (records.every((record) => record.harnesses.length === 0)) return {};
  return {
    harnessInstalls: {
      installed: MCP_INSTALL_HARNESSES.filter((harness) =>
        installed.has(harness),
      ),
      failed: failed.filter((failure) => !installed.has(failure.harness)),
      records,
    },
  };
}

function mcpDerivedPublisher(
  authorName: string | undefined,
  endpoint: string | undefined,
  name: string | undefined,
): Pick<UnifiedPluginEntry, 'derivedPublisher'> {
  if (authorName?.trim()) return {};
  const derived = endpointPublisherName(endpoint, name);
  return derived ? { derivedPublisher: derived } : {};
}

function buildLocalMcpEntry(
  server: McpServerIndexEntry,
  state: UnifiedEntryState,
  connection: UnifiedEntryConnectionStatus,
  pendingSignIns: number,
): UnifiedPluginEntry {
  const configId = accountConfigId(server);
  return {
    id:
      configId === undefined
        ? `mcp-local:${server.id}`
        : `mcp-local:${server.id}/${configId}`,
    kind: 'app',
    origin: 'installed-standalone',
    name: server.name,
    description: server.description,
    logoUrl: server.logoUrl,
    categories: [],
    authorName: undefined,
    ...mcpDerivedPublisher(undefined, server.urlHost, server.name),
    ...(server.urlHost ? { siteUrl: server.urlHost } : {}),
    typeLabel: 'MCP server',
    sourceLabel: 'Local',
    availabilityLabel: availabilityLabel(state),
    components: mcpAppComponents(),
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    ...harnessCompatibilityFact(server.harnessCompatibility),
    ...harnessInstallsFact(server),
    state,
    surface:
      server.scope === 'account' || server.accountConnection
        ? 'cloud'
        : 'desktop',
    connection,
    mcpTargetCount: server.configs?.length ?? 0,
    ...(connection.provider === true
      ? {}
      : {
          placement:
            server.scope === 'account' || server.accountConnection
              ? ('account' as const)
              : ('desktop' as const),
        }),
    ...(pendingSignIns > 0 ? { pendingSignIns } : {}),
    recommended: false,
    ref: {
      type: 'local-mcp',
      serverId: server.id,
      ...(configId !== undefined ? { configId } : {}),
      ...(server.curatedKey ? { curatedKey: server.curatedKey } : {}),
    },
  };
}

export function mcpServerDetailEntry(server: {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly url?: string;
  readonly logoUrl?: string;
  readonly curatedKey?: string;
  readonly authorName?: string;
  readonly row?: McpServerIndexEntry;
}): UnifiedPluginEntry {
  if (server.row)
    return buildLocalMcpEntry(
      server.row,
      'installed',
      { status: 'unknown' },
      0,
    );
  let urlHost: string | undefined;
  try {
    urlHost = server.url ? new URL(server.url).hostname : undefined;
  } catch {
    urlHost = undefined;
  }
  return {
    id: `mcp-local:${server.id}`,
    kind: 'app',
    origin: 'installed-standalone',
    name: server.name,
    description: server.description,
    ...(server.logoUrl ? { logoUrl: server.logoUrl } : {}),
    categories: [],
    authorName: server.authorName,
    ...mcpDerivedPublisher(server.authorName, urlHost, server.name),
    typeLabel: 'MCP server',
    sourceLabel: 'Local',
    components: mcpAppComponents(),
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    state: 'installed',
    recommended: false,
    ref: {
      type: 'local-mcp',
      serverId: server.id,
      ...(server.curatedKey ? { curatedKey: server.curatedKey } : {}),
    },
  };
}

interface CuratedServerGroups {
  serversByKey: Map<string, McpServerIndexEntry[]>;
  cardOrder: string[];
  uncurated: McpServerIndexEntry[];
}

function groupServersByCuratedKey(
  mcpServers: readonly McpServerIndexEntry[],
  curatedByKey: ReadonlyMap<string, CuratedMcpServerEntry>,
): CuratedServerGroups {
  const groups: CuratedServerGroups = {
    serversByKey: new Map(),
    cardOrder: [],
    uncurated: [],
  };
  const seenDeviceIds = new Set<string>();
  const place = (server: McpServerIndexEntry): void => {
    const curated = server.curatedKey
      ? curatedByKey.get(server.curatedKey)
      : undefined;
    if (!curated) return;
    if (server.scope !== 'account') {
      if (seenDeviceIds.has(server.id)) return;
      seenDeviceIds.add(server.id);
    }
    const group = groups.serversByKey.get(curated.key);
    if (group) group.push(server);
    else {
      groups.serversByKey.set(curated.key, [server]);
      groups.cardOrder.push(curated.key);
    }
  };
  for (const server of mcpServers) {
    const curated = server.curatedKey
      ? curatedByKey.get(server.curatedKey)
      : undefined;
    if (!curated) {
      groups.uncurated.push(server);
      continue;
    }
    place(server);
    for (const copy of server.deviceCopies ?? []) place(copy);
  }
  return groups;
}

function buildMcpAppEntries(
  mcpServers: McpServerIndexEntry[],
  mcpStatuses: readonly UnifiedMcpStatusInput[],
  curatedMcpServers: CuratedMcpServerEntry[],
  curatedByKey: ReadonlyMap<string, CuratedMcpServerEntry>,
  foldedPlugins: ReadonlyMap<string, UnifiedEntryFoldedPlugin>,
  foldedConnectors: ReadonlyMap<string, FoldedConnector>,
): UnifiedPluginEntry[] {
  const { serversByKey, cardOrder, uncurated } = groupServersByCuratedKey(
    mcpServers,
    curatedByKey,
  );
  const entries: UnifiedPluginEntry[] = uncurated.map((server) => {
    const status = findMcpStatus(
      server.id,
      mcpStatuses,
      accountConfigId(server),
    );
    const state = connectionState(server, status);
    return buildLocalMcpEntry(
      server,
      state,
      mcpEntryConnection(server, status),
      mcpPendingSignIns(server, status),
    );
  });

  const cards: UnifiedPluginEntry[] = [];
  for (const key of [
    ...cardOrder,
    ...curatedMcpServers
      .map((entry) => entry.key)
      .filter((key) => !serversByKey.has(key)),
  ]) {
    const curated = curatedByKey.get(key);
    if (!curated) continue;
    cards.push(
      buildCuratedMcpEntry(
        curated,
        serversByKey.get(key) ?? [],
        mcpStatuses,
        foldedPlugins.get(key),
        foldedConnectors.get(key),
      ),
    );
  }
  return [...cards, ...entries];
}

function marketplacePluginState(
  plugin: UnifiedMarketplacePluginInput,
): UnifiedEntryState {
  if (plugin.parked || plugin.installed === true) return 'installed';
  if (
    plugin.installed === false &&
    officialMarketplaceProvider(plugin.marketplaceId)
  )
    return 'available';
  if (!plugin.globalInstallStatus) return 'available';
  return builtInAnyProviderInstalled(plugin.globalInstallStatus)
    ? 'installed'
    : 'available';
}

const GITHUB_AVATAR_SIZE_PX = 128;

export function githubOwnerAvatarUrl(
  repoUrl: string | undefined,
): string | undefined {
  const owner = githubOwner(repoUrl);
  if (owner === undefined) return undefined;
  return `https://github.com/${owner}.png?size=${String(GITHUB_AVATAR_SIZE_PX)}`;
}

function marketplaceProductIconUrl(
  productUrl: string | undefined,
): string | undefined {
  if (productUrl === undefined || productUrl === '') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(productUrl);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return undefined;
  }
  parsed.hash = '';
  return `https://www.google.com/s2/favicons?domain_url=${encodeURIComponent(parsed.toString())}&sz=128`;
}

function bundledPluginLogo(
  marketplaceId: string,
  plugin: MarketplacePluginLogoInput,
): string | undefined {
  const logoKey = officialProductLogoKey(marketplaceId, plugin);
  return logoKey === undefined ? undefined : MCP_BRAND_LOGOS[logoKey];
}

export function pluginOwnerAvatarUrl(
  plugin: Pick<UnifiedMarketplacePluginInput, 'externalSource' | 'homepage'>,
): string | undefined {
  return (
    githubOwnerAvatarUrl(plugin.externalSource?.url) ??
    githubOwnerAvatarUrl(plugin.homepage)
  );
}

export type MarketplacePluginLogoInput = Pick<
  UnifiedMarketplacePluginInput,
  'name' | 'author' | 'logoUrl' | 'homepage' | 'externalSource' | 'builtIn'
>;

export function marketplacePluginLogo(
  marketplaceId: string,
  plugin: MarketplacePluginLogoInput,
): Pick<
  UnifiedPluginEntry,
  'logoUrl' | 'bundledLogo' | 'brandMark' | 'logoDerived'
> {
  if (marketplaceId === CURATED_PLUGIN_MARKETPLACE_ID) {
    return { logoUrl: plugin.logoUrl };
  }
  if (marketplaceId === CLAUDE_PLUGIN_MARKETPLACE_ID) {
    const logoUrl = plugin.logoUrl?.trim();
    return logoUrl
      ? { logoUrl }
      : { bundledLogo: bundledPluginLogo(marketplaceId, plugin) };
  }
  const bundledLogo = bundledPluginLogo(marketplaceId, plugin);
  const logoUrl =
    plugin.logoUrl ??
    pluginOwnerAvatarUrl(plugin) ??
    (bundledLogo === undefined
      ? marketplaceProductIconUrl(plugin.homepage)
      : undefined);
  return {
    logoUrl,
    bundledLogo,
    brandMark: plugin.builtIn === true,
    ...(plugin.logoUrl === undefined && logoUrl !== undefined
      ? { logoDerived: true as const }
      : {}),
  };
}

const OFFICIAL_MARKETPLACE_REPO_OWNERS: Readonly<Record<string, string>> = {
  'claude-plugins-official': 'anthropics',
  'openai-curated': 'openai',
  'openai-api-curated': 'openai',
  'openai-curated-remote': 'openai',
};

function listingGithubAvatar(
  marketplace: UnifiedMarketplaceInput,
  plugin: UnifiedMarketplacePluginInput,
  publisher: string | undefined,
): string | undefined {
  const source = githubOwnerAvatarUrl(
    plugin.externalSourceUrl ?? plugin.externalSource?.url,
  );
  if (source !== undefined) return source;
  const homepageOwner = githubOwner(plugin.homepage);
  const repoOwner = OFFICIAL_MARKETPLACE_REPO_OWNERS[marketplace.id];
  if (homepageOwner !== undefined) {
    const marketplaceRepo =
      repoOwner !== undefined &&
      homepageOwner.toLowerCase() === repoOwner &&
      publisherFromHandle(repoOwner) !== publisher?.trim();
    if (!marketplaceRepo) return githubOwnerAvatarUrl(plugin.homepage);
  }
  return officialMarketplaceProvider(marketplace.id) === undefined
    ? githubOwnerAvatarUrl(marketplace.sourceUrl)
    : undefined;
}

const KNOWN_PUBLISHER_HANDLES: Readonly<Record<string, string>> = {
  anthropics: 'Anthropic',
  openai: 'OpenAI',
};

const FIRST_PARTY_MARKETPLACE_OWNERS: Readonly<Record<string, string>> = {
  'claude-plugins-official': 'Anthropic',
  'openai-curated': 'OpenAI',
  'openai-api-curated': 'OpenAI',
  'openai-curated-remote': 'OpenAI',
  'openai-bundled': 'OpenAI',
  'openai-primary-runtime': 'OpenAI',
};

function publisherFromHandle(handle: string, properName?: string): string {
  const known = KNOWN_PUBLISHER_HANDLES[handle.toLowerCase()];
  if (known !== undefined) return known;
  const proper = properName?.trim();
  if (
    proper &&
    proper.replace(/[\s-]+/g, '').toLowerCase() ===
      handle.replace(/-/g, '').toLowerCase()
  )
    return proper;
  return handle
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function marketplacePluginPublisher(
  marketplace: UnifiedMarketplaceInput,
  plugin: UnifiedMarketplacePluginInput,
): Pick<UnifiedPluginEntry, 'authorName' | 'derivedPublisher'> {
  const declared = pluginDisplayAuthor(marketplace.id, plugin);
  if (declared !== undefined) return { authorName: declared };
  const official = officialMarketplaceProvider(marketplace.id) !== undefined;
  const marketplaceOwner = marketplace.ownerName?.trim() || undefined;
  const handle =
    githubOwner(plugin.externalSourceUrl) ??
    githubOwner(plugin.externalSource?.url) ??
    githubOwner(plugin.marketplacePackageSourceUrl) ??
    githubOwner(plugin.homepage);
  const derived =
    (official ? undefined : marketplaceOwner) ??
    (handle !== undefined
      ? publisherFromHandle(handle, plugin.displayName)
      : undefined) ??
    (official ? marketplaceOwner : undefined) ??
    FIRST_PARTY_MARKETPLACE_OWNERS[marketplace.id];
  return derived ? { derivedPublisher: derived } : {};
}

function pluginHarnessInstallsFact(
  plugin: UnifiedMarketplacePluginInput | undefined,
): Pick<UnifiedPluginEntry, 'harnessInstalls'> {
  const record = plugin?.harnessInstalls;
  if (
    plugin === undefined ||
    record === undefined ||
    marketplacePluginState(plugin) !== 'installed'
  )
    return {};
  const item = {
    kind: 'plugin',
    marketplaceId: plugin.marketplaceId,
    pluginName: plugin.name,
  } as const;
  const runs = (harness: HarnessCompatibilityHarness): boolean =>
    harness !== 'codex' || plugin.codexCompatDisabled !== true;
  const installed = itemInstalledHarnesses(record).filter(runs);
  const failed = itemFailedHarnessInstalls(record)
    .filter((failure) => runs(failure.harness))
    .map((failure) => ({ ...failure, item }));
  const harnesses = ITEM_INSTALL_HARNESSES.filter(
    (harness) => record.harnesses[harness] !== undefined,
  );
  if (harnesses.length === 0) return {};
  return {
    harnessInstalls: { installed, failed, records: [{ item, harnesses }] },
  };
}

function savedCompanionKeys(plugin: UnifiedMarketplacePluginInput): string[] {
  return plugin.harnessInstalls !== undefined
    ? companionLinkKeys(plugin.harnessInstalls.companions)
    : readCompanionLinkKeys(plugin.companionKeys);
}

function pluginCompanionLinksFact(
  plugin: UnifiedMarketplacePluginInput | undefined,
): Pick<UnifiedPluginEntry, 'companionLinks' | 'companionOwnerKey'> {
  if (plugin === undefined || marketplacePluginState(plugin) !== 'installed')
    return {};
  const companionLinks = savedCompanionKeys(plugin);
  if (companionLinks.length === 0) return {};
  return { companionLinks, companionOwnerKey: pluginRecordKey(plugin) };
}

function pluginRecordKey(plugin: UnifiedMarketplacePluginInput): string {
  return harnessInstallItemKey({
    kind: 'plugin',
    marketplaceId: plugin.marketplaceId,
    pluginName: plugin.name,
  });
}

function marketplaceCompanionLinks(
  marketplaces: readonly UnifiedMarketplaceInput[],
): ItemCompanionLinks[] {
  return marketplaces.flatMap((marketplace) =>
    marketplace.plugins.flatMap((plugin): ItemCompanionLinks[] => {
      const keys = savedCompanionKeys(plugin);
      return keys.length > 0 ? [[pluginRecordKey(plugin), keys]] : [];
    }),
  );
}

function installedPluginFacts(
  plugin: UnifiedMarketplacePluginInput | undefined,
): Pick<
  UnifiedPluginEntry,
  | 'version'
  | 'installedHarnesses'
  | 'harnessInstalls'
  | 'companionLinks'
  | 'companionOwnerKey'
> {
  return {
    ...providerInstallFacts(plugin),
    ...pluginHarnessInstallsFact(plugin),
    ...pluginCompanionLinksFact(plugin),
  };
}

function providerInstallFacts(
  plugin: UnifiedMarketplacePluginInput | undefined,
): Pick<UnifiedPluginEntry, 'version' | 'installedHarnesses'> {
  const status = plugin?.globalInstallStatus;
  if (!status) {
    const version = plugin?.version?.trim();
    return plugin && version && marketplacePluginState(plugin) === 'installed'
      ? { version }
      : {};
  }
  const codex = plugin?.codexCompatDisabled === true ? undefined : status.codex;
  const installed = [status.claude, codex].filter(
    (provider) => provider?.installed === true,
  );
  const version = installed[0]?.version;
  return {
    installedHarnesses: {
      claude: status.claude?.installed === true,
      codex: codex?.installed === true,
    },
    ...(version && installed.every((provider) => provider?.version === version)
      ? { version }
      : {}),
  };
}

function marketplacePluginPackageSource(
  marketplace: UnifiedMarketplaceInput,
  plugin: UnifiedMarketplacePluginInput,
): string | undefined {
  return (
    plugin.externalSourceUrl ??
    plugin.externalSource?.url ??
    plugin.marketplacePackageSourceUrl ??
    officialMarketplaceRelativePackageUrl(marketplace, plugin.sourcePath)
  );
}

function buildMarketplacePluginEntries(
  marketplaces: readonly UnifiedMarketplaceInput[],
  appName?: string,
): UnifiedPluginEntry[] {
  const entries: UnifiedPluginEntry[] = [];
  for (const marketplace of marketplaces) {
    if (isCuratedMarketplace(marketplace)) continue;
    const marketplaceProvider = marketplaceOfficialProvider(marketplace);
    for (const plugin of marketplace.plugins) {
      const logo = marketplacePluginLogo(marketplace.id, plugin);
      const publisher = marketplacePluginPublisher(marketplace, plugin);
      if (
        publisher.authorName === undefined &&
        publisher.derivedPublisher === undefined &&
        isCuratedCatalogMarketplaceId(marketplace.id) &&
        appName?.trim()
      )
        publisher.derivedPublisher = appName.trim();
      const author = publisher.authorName;
      entries.push({
        id: `mkt:${marketplace.id}/${plugin.name}`,
        ...(marketplaceProvider
          ? {
              marketplaceGroup: marketplacePackageGroup(
                plugin.name,
                marketplacePluginPackageSource(marketplace, plugin),
              ),
              marketplaceProvider,
            }
          : {}),
        kind: 'plugin',
        origin: 'marketplace',
        name: pluginDisplayName(plugin),
        description: plugin.description ?? '',
        logoUrl: logo.logoUrl,
        bundledLogo: logo.bundledLogo,
        brandMark: logo.brandMark,
        ...(logo.logoDerived ? { logoDerived: true } : {}),
        categories: plugin.category ? [plugin.category] : [],
        authorName: author,
        ...(publisher.derivedPublisher !== undefined
          ? { derivedPublisher: publisher.derivedPublisher }
          : {}),
        ...((): Pick<UnifiedPluginEntry, 'derivedLogoUrl'> => {
          if (logo.logoUrl || logo.bundledLogo !== undefined) return {};
          const avatar = listingGithubAvatar(
            marketplace,
            plugin,
            author ?? publisher.derivedPublisher,
          );
          return avatar !== undefined ? { derivedLogoUrl: avatar } : {};
        })(),
        ...(plugin.homepage ? { siteUrl: plugin.homepage } : {}),
        typeLabel: 'Plugin',
        sourceLabel: pluginSourceLabel(marketplace, plugin),
        marketplaceSourceName: marketplaceDisplayName(marketplace.name),
        ownershipLabel: author,
        availabilityLabel: availabilityLabel(marketplacePluginState(plugin)),
        components: {
          ...pluginDetailsComponents(plugin.details),
          ...(plugin.bundledSkills
            ? { skills: plugin.bundledSkills.length }
            : {}),
          ...(plugin.bundledMcpServers
            ? { mcpServers: plugin.bundledMcpServers.length }
            : {}),
        },
        marketplaceVersion: plugin.version || undefined,
        browseInstallAvailable: plugin.browseInstallAvailable,
        providerSupport: pluginProviderSupport(plugin),
        ...harnessCompatibilityFact(plugin.harnessCompatibility),
        ...(plugin.harnessRows ? { harnessRows: plugin.harnessRows } : {}),
        state: marketplacePluginState(plugin),
        ...installedPluginFacts(plugin),
        ...(plugin.cachedAt && marketplacePluginState(plugin) !== 'available'
          ? { installedAt: plugin.cachedAt }
          : {}),
        recommended: false,
        ref: {
          type: 'marketplace-plugin',
          marketplaceId: marketplace.id,
          pluginName: plugin.name,
        },
      });
    }
  }
  return entries;
}

function bundledSkillsOf(
  plugin: UnifiedMarketplacePluginInput,
): readonly Pick<PluginSkillInfo, 'name' | 'description'>[] {
  const skills = plugin.bundledSkills ?? plugin.details?.skills ?? [];
  const byName = new Map<
    string,
    Pick<PluginSkillInfo, 'name' | 'description'>
  >();
  for (const skill of skills) {
    if (!byName.has(skill.name)) byName.set(skill.name, skill);
  }
  return [...byName.values()];
}

function bundledSkillNamesOf(
  plugin: UnifiedMarketplacePluginInput,
): readonly string[] {
  return [
    ...new Set(
      bundledSkillsOf(plugin).map((skill) => marketplaceTitleCase(skill.name)),
    ),
  ];
}

function withBundledSkillNames(
  entries: readonly UnifiedPluginEntry[],
  marketplaces: readonly UnifiedMarketplaceInput[],
  curatedPlugins: readonly CuratedPluginEntry[],
): UnifiedPluginEntry[] {
  const byEntryId = new Map<string, readonly string[]>();
  const byCuratedKey = new Map<string, readonly string[]>();
  for (const marketplace of marketplaces) {
    const curated = isCuratedMarketplace(marketplace);
    for (const plugin of marketplace.plugins) {
      const names = bundledSkillNamesOf(plugin);
      if (names.length === 0) continue;
      if (curated) {
        if (!byCuratedKey.has(plugin.name))
          byCuratedKey.set(plugin.name, names);
      } else {
        byEntryId.set(`mkt:${marketplace.id}/${plugin.name}`, names);
      }
    }
  }
  for (const plugin of curatedPlugins) {
    if (byCuratedKey.has(plugin.key)) continue;
    const names = [
      ...new Set(
        plugin.skills.map((skill) => marketplaceTitleCase(skill.name)),
      ),
    ];
    if (names.length > 0) byCuratedKey.set(plugin.key, names);
  }
  if (byEntryId.size === 0 && byCuratedKey.size === 0) return [...entries];
  return entries.map((entry) => {
    const folded = entry.integration?.plugin;
    if (entry.kind !== 'plugin' && folded === undefined) return entry;
    const names =
      folded !== undefined
        ? byCuratedKey.get(folded.key)
        : entry.ref.type === 'curated-plugin'
          ? byCuratedKey.get(entry.ref.key)
          : byEntryId.get(entry.id);
    return names ? { ...entry, bundledSkillNames: names } : entry;
  });
}

export function buildPluginSkillEntries(
  marketplaces: readonly UnifiedMarketplaceInput[],
  curatedEntries: readonly UnifiedPluginEntry[] = [],
): UnifiedPluginEntry[] {
  const curatedByKey = new Map<string, UnifiedPluginEntry>();
  for (const entry of curatedEntries) {
    if (entry.ref.type === 'curated-plugin') {
      curatedByKey.set(entry.ref.key, entry);
    }
  }
  const entries: UnifiedPluginEntry[] = [];
  const seen = new Set<string>();
  for (const marketplace of marketplaces) {
    for (const plugin of marketplace.plugins) {
      const curated = isCuratedMarketplace(marketplace);
      const parent = curated ? curatedByKey.get(plugin.name) : undefined;
      if (curated && !parent) continue;
      const state = parent?.state ?? marketplacePluginState(plugin);
      if (state !== 'installed') continue;
      const logo = marketplacePluginLogo(marketplace.id, plugin);
      const bundledBy: UnifiedEntryPluginLink = {
        entryId: parent?.id ?? `mkt:${marketplace.id}/${plugin.name}`,
        name: parent?.name ?? pluginDisplayName(plugin),
      };
      for (const skill of bundledSkillsOf(plugin)) {
        const id = `plugin-skill:${marketplace.id}/${plugin.name}:${skill.name}`;
        if (seen.has(id)) continue;
        seen.add(id);
        entries.push({
          id,
          kind: 'skill',
          origin: 'marketplace',
          name: skill.name,
          description: skill.description,
          logoUrl: logo.logoUrl,
          bundledLogo: logo.bundledLogo,
          brandMark: logo.brandMark,
          categories: [],
          authorName: undefined,
          typeLabel: 'Skill',
          sourceLabel: pluginSourceLabel(marketplace, plugin),
          marketplaceSourceName: marketplaceDisplayName(marketplace.name),
          availabilityLabel: 'Installed',
          components: { ...emptyComponents(), skills: 1 },
          providerSupport: pluginProviderSupport(plugin),
          state: 'installed',
          bundledBy,
          recommended: false,
          ref: {
            type: 'plugin-skill',
            marketplaceId: marketplace.id,
            pluginName: plugin.name,
            skillName: skill.name,
          },
        });
      }
    }
  }
  return entries;
}

export function skillOwnerAvatarUrl(
  skill: UnifiedInstalledSkillInput,
): string | undefined {
  const [kind, owner, repo] = skill.sourceId.split(':');
  if (kind !== 'github' || !owner || !repo) {
    return undefined;
  }
  return githubOwnerAvatarUrl(`https://github.com/${owner}/${repo}`);
}

function installedSkillEntryId(skill: UnifiedInstalledSkillInput): string {
  return `skill:${skill.sourceId}:${skill.name}`;
}

function sharedInstallReceipt(
  skill: UnifiedInstalledSkillInput,
): SharedSkillInstallOrigin | undefined {
  return skill.sourceId === 'custom:app' && skill.builtIn !== true
    ? skill.installedFromShare
    : undefined;
}

function trimmedName(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function receiptAttribution(
  receipt: SharedSkillInstallOrigin,
): UnifiedEntryInstalledFrom {
  const sharedByName = trimmedName(receipt.sharedByName);
  const ownerName = trimmedName(receipt.ownerName);
  const teamName = trimmedName(receipt.teamName);
  return {
    ...(sharedByName ? { sharedByName } : {}),
    ...(ownerName ? { ownerName } : {}),
    ...(teamName ? { teamName } : {}),
  };
}

function projectInstalledSkill(
  skill: UnifiedInstalledSkillInput,
): UnifiedPluginEntry {
  const receipt = sharedInstallReceipt(skill);
  const [source, githubOwner, githubRepo] = skill.sourceId.split(':');
  return {
    id: installedSkillEntryId(skill),
    kind: 'skill',
    origin: 'installed-standalone',
    name: skill.name,
    description: skill.description,
    logoUrl: skillOwnerAvatarUrl(skill),
    brandMark: skill.builtIn === true,
    categories: [],
    authorName: undefined,
    typeLabel: 'Skill',
    sourceLabel: skill.builtIn
      ? 'Built-in'
      : skill.sourceId.startsWith('github:')
        ? 'GitHub'
        : 'Local',
    ownershipLabel:
      source === 'github' && githubOwner && githubRepo
        ? marketplacePublisherDisplayName(githubOwner)
        : undefined,
    availabilityLabel: 'Installed',
    components: { ...emptyComponents(), skills: 1 },
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    ...harnessCompatibilityFact(skill.harnessCompatibility),
    state: 'installed',
    updateAvailable: skill.updateAvailable,
    builtIn: skill.builtIn,
    custom: skill.custom,
    ...(receipt
      ? {
          installedFrom: receiptAttribution(receipt),
          shareUpdateAvailable: installedShareUpdateAvailable(
            receipt,
            skill.sourceContentHash,
          ),
        }
      : {}),
    editedAt:
      skill.custom === true && skill.updatedAt ? skill.updatedAt : undefined,
    recommended: false,
    ref: { type: 'skill', sourceId: skill.sourceId, skillName: skill.name },
  };
}

function buildSkillEntries(
  installedSkills: UnifiedInstalledSkillInput[],
): UnifiedPluginEntry[] {
  return installedSkills.map(projectInstalledSkill);
}

export function buildInstalledSkillEntry(
  skill: UnifiedInstalledSkillInput,
): UnifiedPluginEntry {
  const entry = projectInstalledSkill(skill);
  return { ...entry, name: marketplaceTitleCase(entry.name) };
}

function pipelineSourceLabel(source: PipelineInfo['source']): string {
  switch (source) {
    case 'curated':
      return 'Curated';
    case 'bundled':
      return 'Built-in';
    case 'project':
      return 'Project';
    case 'shared':
      return 'Shared';
    case 'user':
      return 'Local';
  }
}

function pipelineOrigin(source: PipelineInfo['source']): UnifiedEntryOrigin {
  switch (source) {
    case 'curated':
      return 'curated';
    case 'bundled':
      return 'built-in';
    case 'project':
      return 'project';
    case 'shared':
      return 'shared';
    case 'user':
      return 'installed-standalone';
  }
}

function pipelineWorkflowFacets(
  pipeline: PipelineInfo,
  lastRuns: ReadonlyMap<string, WorkflowLastRun | null> | undefined,
  runUnavailable: ReadonlyMap<string, string> | undefined,
): UnifiedWorkflowFacets {
  const kinds = pipelineTriggerKinds(pipeline.triggerTypes ?? []);
  const hostUnavailable = runUnavailable?.get(
    `pipeline:${pipeline.source}:${pipeline.id}`,
  );
  const runnable = kinds.includes('manual') && hostUnavailable === undefined;
  return {
    triggers: kinds.map((kind) => {
      switch (kind) {
        case 'schedule':
          return {
            kind,
            label: 'Schedule',
            explainer: 'Runs on its schedule',
          };
        case 'once':
          return {
            kind,
            label: 'One time',
            explainer: 'Runs once at the scheduled time',
          };
        case 'manual':
          return {
            kind,
            label: 'Manual',
            explainer: 'Runs when you start it',
          };
        case 'plan-approved':
          return {
            kind,
            label: 'Plan approval',
            explainer: 'Runs automatically when a plan is approved',
          };
        case 'task-ready':
          return {
            kind,
            label: 'Task ready',
            explainer: 'Runs when a task is marked ready',
          };
        case 'workflow':
          return {
            kind,
            label: 'Workflow',
            explainer: 'Runs from the Workflows page and its schedules',
          };
      }
    }),
    ...(pipeline.stepCount === undefined
      ? {}
      : { stepCount: pipeline.stepCount }),
    runnable,
    ...(pipeline.readonly ? { readonly: true } : {}),
    ...(runnable
      ? {}
      : {
          runUnavailableLabel: hostUnavailable ?? describeRunUnavailable(kinds),
        }),
    ...(lastRuns ? { lastRun: lastRuns.get(pipeline.id) ?? null } : {}),
  };
}

function buildPipelineEntries(
  pipelines: UnifiedPipelineInput[],
  viewerId: string | null | undefined,
  lastRuns?: ReadonlyMap<string, WorkflowLastRun | null>,
  runUnavailable?: ReadonlyMap<string, string>,
): UnifiedPluginEntry[] {
  const listed = pipelines.filter(
    (
      pipeline,
    ): pipeline is UnifiedPipelineInput & {
      source: Exclude<PipelineInfo['source'], 'curated'>;
    } => pipeline.source !== 'curated',
  );
  const entryId = (pipeline: (typeof listed)[number]): string =>
    `pipeline:${pipeline.source}:${pipeline.id}`;
  const locals = listed.filter((pipeline) => pipeline.source !== 'shared');
  const shares = listed.filter((pipeline) => pipeline.source === 'shared');
  const localIndexByShare = authorLinkedLocals(
    shares,
    (share) =>
      share.remoteId
        ? { id: share.remoteId, createdBy: share.createdBy }
        : undefined,
    locals,
    viewerId,
  );
  const shareByLocalEntryId = new Map<string, (typeof listed)[number]>();
  const localEntryIdByShare = new Map<string, string>();
  for (const share of shares) {
    const index = share.remoteId
      ? localIndexByShare.get(share.remoteId)
      : undefined;
    const local = index === undefined ? undefined : locals[index];
    if (!local) continue;
    shareByLocalEntryId.set(entryId(local), share);
    localEntryIdByShare.set(entryId(share), entryId(local));
  }
  return listed.map((pipeline): UnifiedPluginEntry => {
    const id = entryId(pipeline);
    const installedEntryId = localEntryIdByShare.get(id);
    const state: UnifiedEntryState =
      pipeline.source === 'shared' && !installedEntryId
        ? 'available'
        : 'installed';
    const authorShare = shareByLocalEntryId.get(id);
    const authorScope =
      pipeline.remote?.shareScope ??
      (pipeline.shareRemoteId ? pipeline.shareScope : undefined);
    return {
      id,
      kind: 'pipeline',
      origin: pipelineOrigin(pipeline.source),
      name: pipeline.name,
      description: pipeline.description,
      categories: [],
      authorName: pipeline.owner?.name ?? undefined,
      typeLabel: WORKFLOW_ITEM_LABEL,
      sourceLabel: pipelineSourceLabel(pipeline.source),
      ownershipLabel: authorShare
        ? authorShareOwnershipLabel(authorShare)
        : authorScope
          ? ownShareAudienceText(authorScope)
          : sharedOwnershipLabel(pipeline.owner, pipeline.shareScope),
      ...(pipeline.source === 'shared'
        ? sharedWithFromOwner(pipeline.owner)
        : authorShare
          ? sharedWithFromOwner(authorShare.owner)
          : {}),
      availabilityLabel: availabilityLabel(state),
      components: emptyComponents(),
      providerSupport: NEUTRAL_PROVIDER_SUPPORT,
      state,
      ...(installedEntryId ? { installedEntryId } : {}),
      recommended: false,
      pipeline: {
        source: pipeline.source,
        scopes: pipeline.scopes ?? ['directory'],
        triggerTypes: pipeline.triggerTypes ?? [],
      },
      workflow: pipelineWorkflowFacets(pipeline, lastRuns, runUnavailable),
      ref: {
        type: 'pipeline',
        pipelineId: pipeline.id,
        source: pipeline.source,
        ...(pipeline.filePath ? { filePath: pipeline.filePath } : {}),
        ...(pipeline.remoteId ? { remoteId: pipeline.remoteId } : {}),
      },
    };
  });
}

function sharedSkillInstalls(
  installedSkills: UnifiedInstalledSkillInput[],
): (skill: SharedSkillSummary) => string | undefined {
  const byShareId = new Map<string, string>();
  const byHash = new Map<string, string>();
  for (const installed of installedSkills) {
    const receipt = sharedInstallReceipt(installed);
    if (!receipt) continue;
    const entryId = installedSkillEntryId(installed);
    if (!byShareId.has(receipt.remoteId))
      byShareId.set(receipt.remoteId, entryId);
    const hash = normalizeShareContentHash(receipt.contentHash);
    if (hash && !byHash.has(hash)) byHash.set(hash, entryId);
  }
  return (skill) => {
    const byId = byShareId.get(skill.id);
    if (byId) return byId;
    const hash = normalizeShareContentHash(skill.contentHash);
    return hash ? byHash.get(hash) : undefined;
  };
}

function buildSharedSkillEntries(
  skills: SharedSkillSummary[],
  installedSkills: UnifiedInstalledSkillInput[],
  viewerId: string | null | undefined,
): UnifiedPluginEntry[] {
  const installedEntryIdFor = sharedSkillInstalls(installedSkills);
  function authorInstalledEntryId(
    share: SharedSkillSummary,
  ): string | undefined {
    const index = authorLinkedLocalIndex(share, installedSkills, viewerId);
    const match = index === undefined ? undefined : installedSkills[index];
    return match ? installedSkillEntryId(match) : undefined;
  }
  return skills.map((skill): UnifiedPluginEntry => {
    const installedEntryId =
      installedEntryIdFor(skill) ?? authorInstalledEntryId(skill);
    return {
      id: `skill:shared:${skill.id}`,
      kind: 'skill',
      origin: 'shared',
      name: skill.name,
      description: skill.description,
      categories: [],
      authorName:
        skill.owner.type === 'system'
          ? undefined
          : (skill.owner.name ?? undefined),
      typeLabel: 'Skill',
      sourceLabel: 'Shared',
      ownershipLabel: sharedOwnershipLabel(skill.owner, skill.shareScope),
      ...sharedWithFromOwner(skill.owner),
      sharedSince: skill.createdAt,
      availabilityLabel: installedEntryId ? 'Installed' : 'Available',
      components: { ...emptyComponents(), skills: 1 },
      providerSupport: NEUTRAL_PROVIDER_SUPPORT,
      ...harnessCompatibilityFact(skill.harnessCompatibility),
      state: installedEntryId ? 'installed' : 'available',
      ...(installedEntryId ? { installedEntryId } : {}),
      recommended: false,
      ref: { type: 'shared-skill', skillId: skill.id },
    };
  });
}

function sharedCollectionItemCounts(collection: SharedCollectionSummary): {
  skills: number;
  plugins: number;
} {
  return {
    skills: collection.itemCounts.skills + collection.itemCounts.customSkills,
    plugins: collection.itemCounts.plugins,
  };
}

function buildCollectionEntries(
  localCollections: UnifiedCollectionInput[],
  sharedCollections: SharedCollectionSummary[],
  viewerId: string | null | undefined,
  publicCollectionShares?: ReadonlyMap<string, PublicCollectionShareFreshness>,
): UnifiedPluginEntry[] {
  const sharesById = new Map(
    sharedCollections.map((share) => [share.id, share]),
  );
  const localEntryIdByShare = new Map<string, string>();
  for (const collection of localCollections) {
    const remoteId = collection.sharedSource?.remoteId;
    if (remoteId && !localEntryIdByShare.has(remoteId)) {
      localEntryIdByShare.set(remoteId, localCollectionEntryId(collection.id));
    }
  }
  const authorShareByLocalIndex = new Map<number, SharedCollectionSummary>();
  for (const [shareId, index] of authorLinkedLocals(
    sharedCollections,
    (share) => share,
    localCollections,
    viewerId,
  )) {
    const share = sharesById.get(shareId);
    if (share) authorShareByLocalIndex.set(index, share);
  }
  const authorEntryIdByShare = new Map<string, string>();
  for (const [index, share] of authorShareByLocalIndex) {
    const local = localCollections[index];
    if (local) {
      authorEntryIdByShare.set(share.id, localCollectionEntryId(local.id));
    }
  }

  const local = localCollections.map(
    (collection, index): UnifiedPluginEntry => {
      const authorShare = authorShareByLocalIndex.get(index);
      const base: UnifiedPluginEntry = {
        id: localCollectionEntryId(collection.id),
        kind: 'collection',
        origin: 'installed-standalone',
        name: collection.name,
        description: collection.description,
        categories: [],
        typeLabel: 'Collection',
        sourceLabel: 'Local',
        collectionRevision: collection.revision ?? collection.updatedAt,
        collectionProvenanceUnknown:
          collection.hasSharedSource === true ||
          collection.provenanceUnknown === true,
        ownedByViewer:
          !collection.sharedSource &&
          !collection.hasSharedSource &&
          !collection.provenanceUnknown,
        availabilityLabel: 'Installed',
        components: {
          skills: collection.skillCount,
          mcpServers: collection.mcpServerCount,
          commands: 0,
          agents: 0,
          plugins: collection.pluginCount,
        },
        providerSupport: NEUTRAL_PROVIDER_SUPPORT,
        state: 'installed',
        recommended: false,
        ...(authorShare
          ? {
              ownershipLabel: authorShareOwnershipLabel(authorShare),
              ...sharedWithFromOwner(authorShare.owner),
            }
          : collection.remote
            ? {
                ownershipLabel: ownShareAudienceText(
                  collection.remote.shareScope,
                ),
              }
            : {}),
        ref: { type: 'local-collection', collectionId: collection.id },
      };
      const source = collection.sharedSource;
      if (!source) return base;
      base.ownedByViewer = undefined;
      const installedContentHash = source.contentHash;
      const fromPublicShare = source.fromPublicShare === true;
      const publicLatest =
        fromPublicShare && installedContentHash
          ? publicCollectionShares?.get(
              publicCollectionFreshnessKey(
                source.remoteId,
                installedContentHash,
              ),
            )
          : undefined;
      const share = sharesById.get(source.remoteId);
      if (!share && publicLatest) {
        const updateAvailable =
          installedContentHash !== publicLatest.contentHash;
        const sharedBy = publicLatest.authorUsername;
        return {
          ...base,
          ...(sharedBy ? { authorName: sharedBy } : {}),
          availabilityLabel: updateAvailable ? 'Update available' : 'Installed',
          ...(updateAvailable ? { updateAvailable: true } : {}),
          sharedSource: {
            remoteId: source.remoteId,
            fromPublicShare: true,
            ...(installedContentHash ? { installedContentHash } : {}),
            latestContentHash: publicLatest.contentHash,
            ...(sharedBy ? { sharedBy } : {}),
            ...(publicLatest.updatedAt
              ? { updatedAt: publicLatest.updatedAt }
              : {}),
            ...(publicLatest.itemCounts
              ? { latestItemCounts: publicLatest.itemCounts }
              : {}),
          },
        };
      }
      if (!share) {
        return {
          ...base,
          sharedSource: {
            remoteId: source.remoteId,
            ...(fromPublicShare ? { fromPublicShare: true } : {}),
            ...(installedContentHash ? { installedContentHash } : {}),
          },
        };
      }
      const sharedBy =
        share.createdBy?.name?.trim() || ownerDisplayName(share.owner);
      const latestContentHash = publicLatest?.contentHash ?? share.contentHash;
      const updateAvailable =
        !!installedContentHash &&
        !!latestContentHash &&
        installedContentHash !== latestContentHash;
      return {
        ...base,
        authorName: sharedBy,
        ownershipLabel: sharedOwnershipLabel(share.owner, share.shareScope),
        ...sharedWithFromOwner(share.owner),
        availabilityLabel: updateAvailable ? 'Update available' : 'Installed',
        ...(updateAvailable ? { updateAvailable: true } : {}),
        ...(viewerId != null
          ? { ownedByViewer: share.createdBy?.id === viewerId }
          : {}),
        sharedSource: {
          remoteId: source.remoteId,
          ...(fromPublicShare ? { fromPublicShare: true } : {}),
          ...(installedContentHash ? { installedContentHash } : {}),
          latestContentHash,
          ...(sharedBy ? { sharedBy } : {}),
          ...(publicLatest
            ? {
                ...(publicLatest.updatedAt
                  ? { updatedAt: publicLatest.updatedAt }
                  : {}),
                ...(publicLatest.itemCounts
                  ? { latestItemCounts: publicLatest.itemCounts }
                  : {}),
              }
            : {
                updatedAt: share.updatedAt,
                latestItemCounts: sharedCollectionItemCounts(share),
              }),
        },
      };
    },
  );

  const shared = sharedCollections.map((collection): UnifiedPluginEntry => {
    const installedEntryId =
      localEntryIdByShare.get(collection.id) ??
      authorEntryIdByShare.get(collection.id);
    const counts = sharedCollectionItemCounts(collection);
    return {
      id: `collection:shared:${collection.id}`,
      kind: 'collection',
      origin: 'shared',
      name: collection.name,
      description: collection.description,
      categories: [],
      authorName:
        collection.createdBy?.name ??
        (collection.owner.type === 'system'
          ? undefined
          : (collection.owner.name ?? undefined)),
      typeLabel: 'Collection',
      sourceLabel: 'Shared',
      ownershipLabel: sharedOwnershipLabel(
        collection.owner,
        collection.shareScope,
      ),
      ...sharedWithFromOwner(collection.owner),
      sharedSince: collection.createdAt,
      availabilityLabel: installedEntryId ? 'Installed' : 'Available',
      components: {
        skills: counts.skills,
        mcpServers: 0,
        commands: 0,
        agents: 0,
        plugins: counts.plugins,
      },
      providerSupport: NEUTRAL_PROVIDER_SUPPORT,
      state: installedEntryId ? 'installed' : 'available',
      ...(installedEntryId ? { installedEntryId } : {}),
      recommended: false,
      ref: { type: 'shared-collection', collectionId: collection.id },
    };
  });

  return [...local, ...shared];
}

export function localCollectionEntryId(collectionId: string): string {
  return `collection:local:${collectionId}`;
}

function ownerDisplayName(owner: ResourceOwner): string | undefined {
  return owner.type === 'system' ? undefined : (owner.name ?? undefined);
}

function buildLocalAgentEntries(
  agents: UnifiedLocalAgentInput[],
  othersShares: ReadonlyMap<string, SharedAgentSummary> = new Map(),
): UnifiedPluginEntry[] {
  return agents.map((agent): UnifiedPluginEntry => {
    const share =
      agent.sharedRemoteId === undefined
        ? undefined
        : othersShares.get(agent.sharedRemoteId);
    return {
      ...(share
        ? {
            copyOfSharedWithViewer: {
              shareEntryId: sharedAgentEntryId(share.id),
              sharedSince: share.createdAt,
            },
          }
        : {}),
      id: localAgentEntryId(agent.id),
      kind: 'agent',
      origin: 'installed-standalone',
      name: agent.name,
      description: agent.description,
      categories: [],
      typeLabel: MODEL_PRESET_LABEL,
      sourceLabel: 'Local',
      availabilityLabel: agent.available ? 'Installed' : 'Unavailable',
      components: { ...emptyComponents(), agents: 1 },
      providerSupport: NEUTRAL_PROVIDER_SUPPORT,
      state: 'installed',
      recommended: false,
      ref: { type: 'local-agent', agentId: agent.id },
    };
  });
}

function sharedAgentEntryId(agentId: string): string {
  return `agent:shared:${agentId}`;
}

const LOCAL_AGENT_ENTRY_PREFIX = localAgentEntryId('');

export function localAgentIdFromEntryId(entryId: string): string | null {
  if (!entryId.startsWith(LOCAL_AGENT_ENTRY_PREFIX)) return null;
  const agentId = entryId.slice(LOCAL_AGENT_ENTRY_PREFIX.length);
  return agentId === '' ? null : agentId;
}

export function pendingLocalAgentEntry(
  entryId: string,
): UnifiedPluginEntry | null {
  const agentId = localAgentIdFromEntryId(entryId);
  if (agentId === null) return null;
  return {
    id: entryId,
    kind: 'agent',
    origin: 'installed-standalone',
    name: MODEL_PRESET_LABEL,
    description: '',
    categories: [],
    typeLabel: MODEL_PRESET_LABEL,
    sourceLabel: 'Local',
    availabilityLabel: 'Installed',
    components: { ...emptyComponents(), agents: 1 },
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    state: 'installed',
    recommended: false,
    ref: { type: 'local-agent', agentId },
  };
}

function sharedAgentsWithoutLocalCopies(
  shared: SharedAgentSummary[],
  local: UnifiedLocalAgentInput[],
  viewerId?: string | null,
): SharedAgentSummary[] {
  const localRemoteIds = new Set(
    local.flatMap((agent) =>
      agent.sharedRemoteId ? [agent.sharedRemoteId] : [],
    ),
  );
  if (localRemoteIds.size === 0) return shared;
  return shared.filter(
    (agent) =>
      !localRemoteIds.has(agent.id) ||
      (viewerId != null &&
        agent.createdBy.id === viewerId &&
        agent.shareScope !== 'private'),
  );
}

export function sharedAgentEntry(
  agent: SharedAgentSummary,
): UnifiedPluginEntry | undefined {
  return buildSharedAgentEntries([agent], [], undefined)[0];
}

function buildSharedAgentEntries(
  agents: SharedAgentSummary[],
  local: readonly UnifiedLocalAgentInput[],
  viewerId: string | null | undefined,
): UnifiedPluginEntry[] {
  const localIndexByShare = authorLinkedLocals(
    agents,
    (agent) => agent,
    local.map((agent) => ({ shareRemoteId: agent.sharedRemoteId })),
    viewerId,
  );
  return agents.map((agent): UnifiedPluginEntry => {
    const index = localIndexByShare.get(agent.id);
    const linked = index === undefined ? undefined : local[index];
    const installedEntryId = linked ? localAgentEntryId(linked.id) : undefined;
    return {
      id: sharedAgentEntryId(agent.id),
      kind: 'agent',
      origin: 'shared',
      name: agent.name,
      description: agent.instructionsPreview,
      categories: [],
      authorName: agent.createdBy.name ?? ownerDisplayName(agent.owner),
      typeLabel: MODEL_PRESET_LABEL,
      sourceLabel: 'Shared',
      ownershipLabel: sharedOwnershipLabel(agent.owner, agent.shareScope),
      ...sharedWithFromOwner(agent.owner),
      sharedSince: agent.createdAt,
      availabilityLabel: installedEntryId ? 'Installed' : 'Available',
      components: { ...emptyComponents(), agents: 1 },
      providerSupport: NEUTRAL_PROVIDER_SUPPORT,
      state: installedEntryId ? 'installed' : 'available',
      ...(installedEntryId ? { installedEntryId } : {}),
      recommended: false,
      ref: { type: 'shared-agent', agentId: agent.id },
    };
  });
}

interface SharedPluginListing {
  marketplace: UnifiedMarketplaceInput;
  plugin: UnifiedMarketplacePluginInput;
}

function sharedPluginCatalogFacts(
  plugins: readonly SharedPluginSummary[],
  marketplaces: readonly UnifiedMarketplaceInput[],
): (
  plugin: SharedPluginSummary,
) => Pick<
  UnifiedPluginEntry,
  'logoUrl' | 'bundledLogo' | 'brandMark' | 'sharedSourceProvider'
> & { listing?: SharedPluginListing } {
  const listings = new Map<string, SharedPluginListing>();
  if (plugins.length > 0) {
    for (const marketplace of marketplaces) {
      for (const plugin of marketplace.plugins) {
        for (const key of marketplacePluginCatalogKeys(
          marketplace,
          plugin.name,
        )) {
          if (!listings.has(key)) listings.set(key, { marketplace, plugin });
        }
      }
    }
  }
  return (shared) => {
    const refProvider =
      shared.ref.type === 'codex_plugin'
        ? 'Codex'
        : shared.ref.type === 'claude_plugin'
          ? 'Claude'
          : undefined;
    const key = shareRefCatalogKey(shared.ref);
    const listing = key === undefined ? undefined : listings.get(key);
    const provider =
      refProvider ??
      (listing &&
        sourceLabelProvider(
          pluginSourceLabel(listing.marketplace, listing.plugin),
        ));
    return {
      ...(listing
        ? marketplacePluginLogo(listing.marketplace.id, listing.plugin)
        : {}),
      ...(provider ? { sharedSourceProvider: provider } : {}),
      ...(listing ? { listing } : {}),
    };
  };
}

function buildSharedPluginEntries(
  plugins: SharedPluginSummary[],
  marketplaces: readonly UnifiedMarketplaceInput[],
  viewerId: string | null | undefined,
  installedListingIds: ReadonlySet<string>,
): UnifiedPluginEntry[] {
  const catalogFacts = sharedPluginCatalogFacts(plugins, marketplaces);
  return plugins.map((plugin): UnifiedPluginEntry => {
    const { listing, ...facts } = catalogFacts(plugin);
    const listingId = listing
      ? `mkt:${listing.marketplace.id}/${listing.plugin.name}`
      : undefined;
    const skillNames = listing ? bundledSkillNamesOf(listing.plugin) : [];
    const installedEntryId =
      viewerId &&
      plugin.createdBy.id === viewerId &&
      listingId &&
      installedListingIds.has(listingId)
        ? listingId
        : undefined;
    return {
      id: `plugin:shared:${plugin.externalId}`,
      ...facts,
      kind: 'plugin',
      origin: 'shared',
      name: plugin.name,
      description: plugin.description ?? '',
      categories: [],
      authorName: plugin.createdBy.name ?? ownerDisplayName(plugin.owner),
      typeLabel: 'Plugin',
      sourceLabel: 'Shared',
      ownershipLabel: sharedOwnershipLabel(plugin.owner, plugin.shareScope),
      ...sharedWithFromOwner(plugin.owner),
      sharedSince: plugin.createdAt,
      availabilityLabel: installedEntryId ? 'Installed' : 'Available',
      components: emptyComponents(),
      providerSupport: NEUTRAL_PROVIDER_SUPPORT,
      state: installedEntryId ? 'installed' : 'available',
      ...(installedEntryId ? { installedEntryId } : {}),
      ...(skillNames.length > 0 ? { bundledSkillNames: skillNames } : {}),
      recommended: false,
      ref: { type: 'shared-plugin', pluginId: plugin.externalId },
    };
  });
}

function buildCuratedPipelineEntries(
  pipelines: readonly CuratedPipelineSummary[],
): UnifiedPluginEntry[] {
  return pipelines.map((pipeline): UnifiedPluginEntry => ({
    id: `pipeline:curated:${pipeline.key}`,
    kind: 'pipeline',
    origin: 'curated',
    name: pipeline.name,
    description: pipeline.shortDescription,
    categories: pipeline.categories,
    authorName: pipeline.authorName ?? undefined,
    typeLabel: WORKFLOW_ITEM_LABEL,
    sourceLabel: 'Curated',
    availabilityLabel: 'Available',
    components: emptyComponents(),
    providerSupport: { claude: false, codex: false },
    state: 'available',
    recommended: pipeline.popular,
    catalogSortOrder: pipeline.sortOrder,
    pipeline: {
      source: 'curated',
      scopes: pipeline.scopes,
      triggerTypes: pipeline.triggerTypes,
    },
    ref: { type: 'curated-pipeline', key: pipeline.key },
  }));
}

function buildSharedBlueprintEntries(
  blueprints: WorkspaceTemplateShareSummary[],
): UnifiedPluginEntry[] {
  return blueprints.map((blueprint): UnifiedPluginEntry => ({
    id: `blueprint:shared:${blueprint.externalId}`,
    kind: 'blueprint',
    origin: 'shared',
    name: blueprint.name,
    description: blueprint.description,
    categories: [],
    authorName: blueprint.createdBy.name ?? ownerDisplayName(blueprint.owner),
    typeLabel: WORKSPACE_TEMPLATE_SHARE_LABEL,
    sourceLabel: 'Shared',
    ownershipLabel: sharedOwnershipLabel(
      blueprint.owner,
      blueprint.audience === 'PUBLIC'
        ? undefined
        : blueprint.audience.toLowerCase(),
    ),
    ...sharedWithFromOwner(blueprint.owner),
    sharedSince: blueprint.createdAt,
    availabilityLabel: 'Available',
    components: emptyComponents(),
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    state: 'available',
    recommended: false,
    ref: { type: 'shared-blueprint', blueprintId: blueprint.externalId },
  }));
}

type AutomationInstallSourceKind = 'shared' | 'curated';

function automationInstallSourceKind(
  automation: UnifiedLocalAutomationInput,
): AutomationInstallSourceKind | null {
  if (!automation.installedFrom) return null;
  const sourceKind = automation.installedFrom.sourceKind ?? 'shared';
  return sourceKind === 'public' ? null : sourceKind;
}

interface AutomationEntryOptions {
  readonly skipLocalDedupe?: boolean;
  readonly retainCatalogEntries?: boolean;
}

const SHARED_AUTOMATION_ENTRY_PREFIX = 'automation:shared:';

export function sharedAutomationEntry(
  summary: SharedAutomationSummary,
): UnifiedPluginEntry {
  return {
    id: `${SHARED_AUTOMATION_ENTRY_PREFIX}${summary.id}`,
    kind: 'automation',
    origin: 'shared',
    name: summary.name,
    description: markdownDescriptionToPlainText(summary.description) ?? '',
    categories: [],
    authorName:
      summary.owner.type === 'system'
        ? undefined
        : (summary.owner.name ?? undefined),
    typeLabel: WORKFLOW_ITEM_LABEL,
    sourceLabel: 'Shared',
    ownershipLabel: sharedOwnershipLabel(summary.owner, summary.shareScope),
    ...sharedWithFromOwner(summary.owner),
    sharedSince: summary.createdAt,
    availabilityLabel: 'Available',
    components: emptyComponents(),
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    state: 'available',
    recommended: false,
    ref: { type: 'shared-automation', automationId: summary.id },
  };
}

export function curatedAutomationEntry(
  summary: CuratedAutomationSummary,
): UnifiedPluginEntry {
  return {
    id: `automation:curated:${summary.key}`,
    kind: 'automation',
    origin: 'curated',
    name: summary.name,
    description: summary.shortDescription,
    categories: [...summary.categories],
    authorName: summary.authorName ?? undefined,
    typeLabel: WORKFLOW_ITEM_LABEL,
    sourceLabel: 'Curated',
    ownershipLabel: summary.authorName ?? undefined,
    availabilityLabel: 'Available',
    components: emptyComponents(),
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    state: 'available',
    recommended: summary.popular,
    catalogSortOrder: summary.sortOrder,
    ref: { type: 'curated-automation', key: summary.key },
  };
}

export function pendingSharedAutomationEntry(
  entryId: string,
): UnifiedPluginEntry | null {
  if (!entryId.startsWith(SHARED_AUTOMATION_ENTRY_PREFIX)) return null;
  const automationId = entryId.slice(SHARED_AUTOMATION_ENTRY_PREFIX.length);
  if (automationId === '') return null;
  return {
    id: entryId,
    kind: 'automation',
    origin: 'shared',
    name: 'Shared workflow',
    description: '',
    categories: [],
    typeLabel: WORKFLOW_ITEM_LABEL,
    sourceLabel: 'Shared',
    availabilityLabel: 'Available',
    components: emptyComponents(),
    providerSupport: NEUTRAL_PROVIDER_SUPPORT,
    state: 'available',
    recommended: false,
    ref: { type: 'shared-automation', automationId },
  };
}

export function isPendingSharedAutomationEntry(
  entry: UnifiedPluginEntry,
): boolean {
  return (
    entry.ref.type === 'shared-automation' &&
    entry.origin === 'shared' &&
    entry.sharedSince === undefined
  );
}

function buildAutomationEntries(
  localAutomations: UnifiedLocalAutomationInput[],
  sharedAutomations: SharedAutomationSummary[],
  curatedAutomations: CuratedAutomationSummary[],
  {
    skipLocalDedupe = false,
    retainCatalogEntries = false,
  }: AutomationEntryOptions = {},
  viewerId?: string | null,
): UnifiedPluginEntry[] {
  const sharedHashes = new Map<string, string>();
  const sharedOwners = new Map<string, { name: string; isPerson: boolean }>();
  for (const summary of sharedAutomations) {
    sharedHashes.set(summary.id, summary.contentHash);
    const { owner } = summary;
    if (owner.type !== 'system' && owner.name) {
      sharedOwners.set(summary.id, {
        name: owner.name,
        isPerson: owner.type === 'user',
      });
    }
  }
  const curatedHashes = new Map<string, string>();
  for (const summary of curatedAutomations) {
    curatedHashes.set(summary.key, summary.contentHash);
  }

  const localSharedIds = new Map<string, string>();
  const localCuratedKeys = new Map<string, string>();
  const entries: UnifiedPluginEntry[] = [];

  for (const automation of localAutomations) {
    if (automation.sharedRemoteId !== undefined) {
      localSharedIds.set(
        automation.sharedRemoteId,
        `automation:local:${automation.id}`,
      );
    }
    const sourceKind = automationInstallSourceKind(automation);
    const installedFrom = automation.installedFrom;
    let sourceHash: string | undefined;
    if (installedFrom && sourceKind === 'shared') {
      localSharedIds.set(
        installedFrom.remoteId,
        `automation:local:${automation.id}`,
      );
      sourceHash =
        automation.sourceContentHash ??
        sharedHashes.get(installedFrom.remoteId);
    } else if (installedFrom && sourceKind === 'curated') {
      localCuratedKeys.set(
        installedFrom.remoteId,
        `automation:local:${automation.id}`,
      );
      sourceHash =
        automation.sourceContentHash ??
        curatedHashes.get(installedFrom.remoteId);
    }
    const updateAvailable =
      installedFrom !== undefined &&
      sourceHash !== undefined &&
      sourceHash !== installedFrom.contentHash;
    const sharedOwner =
      installedFrom && sourceKind === 'shared'
        ? sharedOwners.get(installedFrom.remoteId)
        : undefined;
    entries.push({
      id: `automation:local:${automation.id}`,
      kind: 'automation',
      origin: 'installed-standalone',
      name: automation.name,
      description: automation.description,
      categories: [],
      typeLabel: WORKFLOW_ITEM_LABEL,
      sourceLabel: 'Local',
      availabilityLabel: updateAvailable ? 'Update available' : 'Installed',
      components: emptyComponents(),
      providerSupport: NEUTRAL_PROVIDER_SUPPORT,
      state: 'installed',
      ...(updateAvailable ? { updateAvailable: true } : {}),
      recommended: false,
      ...(automation.workflow
        ? {
            workflow: {
              ...automation.workflow,
              ...(sharedOwner
                ? {
                    sourceText: `Shared by ${sharedOwner.name}`,
                    ...(sharedOwner.isPerson ? { sourceIsPerson: true } : {}),
                  }
                : {}),
            },
          }
        : {}),
      ref: { type: 'automation', activityId: automation.id },
    });
  }

  const authorIndexByShare = authorLinkedLocals(
    sharedAutomations,
    (summary) => summary,
    localAutomations.map((automation) => ({
      shareRemoteId: automation.sharedRemoteId,
    })),
    viewerId,
  );
  for (const summary of sharedAutomations) {
    const authorIndex = authorIndexByShare.get(summary.id);
    const authorLocal =
      authorIndex === undefined ? undefined : localAutomations[authorIndex];
    const authorLinked = authorLocal !== undefined;
    const installedEntryId = authorLocal
      ? `automation:local:${authorLocal.id}`
      : localSharedIds.get(summary.id);
    const ownShare = viewerId != null && summary.createdBy?.id === viewerId;
    if (
      !retainCatalogEntries &&
      !skipLocalDedupe &&
      installedEntryId !== undefined &&
      !ownShare
    )
      continue;
    entries.push({
      ...sharedAutomationEntry(summary),
      ...((retainCatalogEntries || authorLinked) && installedEntryId
        ? {
            state: 'installed',
            availabilityLabel: 'Installed',
            installedEntryId,
          }
        : {}),
    });
  }

  for (const summary of curatedAutomations) {
    if (!retainCatalogEntries && localCuratedKeys.has(summary.key)) continue;
    const installedEntryId = localCuratedKeys.get(summary.key);
    entries.push({
      ...curatedAutomationEntry(summary),
      ...(retainCatalogEntries && installedEntryId
        ? {
            state: 'installed',
            availabilityLabel: 'Installed',
            installedEntryId,
          }
        : {}),
    });
  }

  return entries;
}

export const OVERLAPPING_MARKETPLACE_IDS: ReadonlySet<string> = new Set([
  'openai-curated-remote',
  'openai-curated',
  'openai-api-curated',
  'claude-plugins-official',
]);

export function advertisesProviderConnector(
  entry: CuratedMcpServerEntry,
): boolean {
  return (entry.providerConnector?.providers.length ?? 0) > 0;
}

export interface ConnectorOwnership {
  names: ReadonlySet<string>;
  keys: ReadonlySet<string>;
}

export function supersededByConnector(
  candidate: { name: string; curatedKey?: string },
  ownership: ConnectorOwnership,
): boolean {
  if (candidate.curatedKey !== undefined) {
    return ownership.keys.has(candidate.curatedKey);
  }
  return ownership.names.has(candidate.name.toLowerCase());
}

export function collapseByCoverage<T>(
  items: readonly T[],
  options: {
    groupKey: (item: T) => string | null;
    reach: (item: T) => CapabilityReach;
    pinned?: (item: T) => boolean;
  },
): T[] {
  const { groupKey, reach, pinned } = options;
  const groups = new Map<string, T[]>();
  const order: Array<{ key: string | null; item: T }> = [];
  for (const item of items) {
    const key = groupKey(item);
    if (key === null) {
      order.push({ key: null, item });
      continue;
    }
    const group = groups.get(key);
    if (group) {
      group.push(item);
      continue;
    }
    groups.set(key, [item]);
    order.push({ key, item });
  }

  const covers = (a: T, b: T): boolean => capabilityCovers(reach(a), reach(b));

  const survivorsOf = (items: readonly T[]): T[] =>
    items.filter(
      (candidate, index) =>
        !items.some(
          (other, otherIndex) =>
            otherIndex !== index &&
            covers(other, candidate) &&
            (!covers(candidate, other) || otherIndex < index),
        ),
    );

  const chosen = new Map<string, T[]>();
  for (const [key, group] of Array.from(groups.entries())) {
    const keep = pinned ? group.filter((item) => pinned(item)) : [];
    if (keep.length > 0) {
      const uncovered = group.filter(
        (candidate) =>
          !(pinned?.(candidate) ?? false) &&
          !keep.some((survivor) => covers(survivor, candidate)),
      );
      chosen.set(key, [...keep, ...survivorsOf(uncovered)]);
      continue;
    }
    const survivors = survivorsOf(group);
    chosen.set(
      key,
      survivors.length > 0
        ? survivors
        : [group[0]].flatMap((item) => (item ? [item] : [])),
    );
  }

  return order.flatMap(({ key, item }) =>
    key === null ? [item] : (chosen.get(key) ?? [item]),
  );
}

function collapseDuplicateCapabilities(
  entries: UnifiedPluginEntry[],
  packageKeys: ReadonlyMap<string, string | undefined>,
  retainProviderListings = false,
): UnifiedPluginEntry[] {
  return collapseByCoverage(entries, {
    groupKey: (entry) =>
      entry.ref.type === 'marketplace-plugin' &&
      OVERLAPPING_MARKETPLACE_IDS.has(entry.ref.marketplaceId)
        ? JSON.stringify([
            retainProviderListings ? entry.marketplaceProvider : null,
            entry.name.toLowerCase(),
            packageKeys.get(entry.id) ?? null,
          ])
        : null,
    reach: (entry) => entry.providerSupport,
    pinned: (entry) => entry.state !== 'available',
  });
}

function marketplaceBundledServers(
  marketplaces: readonly UnifiedMarketplaceInput[],
): Map<string, readonly UnifiedBundledMcpServerInput[]> {
  const servers = new Map<string, readonly UnifiedBundledMcpServerInput[]>();
  for (const marketplace of marketplaces) {
    for (const plugin of marketplace.plugins) {
      servers.set(
        `mkt:${marketplace.id}/${plugin.name}`,
        bundledMcpServersOf(plugin),
      );
    }
  }
  return servers;
}

function marketplacePluginsById(
  marketplaces: readonly UnifiedMarketplaceInput[],
): Map<string, UnifiedMarketplacePluginInput> {
  const plugins = new Map<string, UnifiedMarketplacePluginInput>();
  for (const marketplace of marketplaces) {
    for (const plugin of marketplace.plugins) {
      plugins.set(`mkt:${marketplace.id}/${plugin.name}`, plugin);
    }
  }
  return plugins;
}

function marketplacePackageKeys(
  marketplaces: readonly UnifiedMarketplaceInput[],
): Map<string, string | undefined> {
  const keys = new Map<string, string | undefined>();
  for (const marketplace of marketplaces) {
    for (const plugin of marketplace.plugins) {
      keys.set(
        `mkt:${marketplace.id}/${plugin.name}`,
        pluginPackageKey(plugin),
      );
    }
  }
  return keys;
}

function alternativeLabel(entry: UnifiedPluginEntry): string {
  if (entry.origin === 'curated') return 'the curated catalog';
  return entry.sourceLabel ?? entry.name;
}

function addedWithItem(
  entry: UnifiedPluginEntry,
  other: UnifiedPluginEntry,
  linkedElsewhere: ReadonlySet<string> | undefined,
): boolean {
  const ref = other.ref;
  if (
    !WORKS_WITH_SHOWS_LINKED_COMPANIONS ||
    ref.type !== 'marketplace-plugin' ||
    linkedElsewhere === undefined
  )
    return false;
  const key = harnessInstallItemKey({
    kind: 'plugin',
    marketplaceId: ref.marketplaceId,
    pluginName: ref.pluginName,
  });
  return (
    !linkedElsewhere.has(key) && (entry.companionLinks ?? []).includes(key)
  );
}

function isOfficialListing(entry: UnifiedPluginEntry): boolean {
  return (
    entry.ref.type === 'marketplace-plugin' &&
    entry.marketplaceProvider !== undefined
  );
}

function alternativeCopyBase(entry: UnifiedPluginEntry): {
  name: string;
  publisher?: string;
} {
  const publisher = (entry.authorName ?? entry.derivedPublisher)?.trim();
  return publisher &&
    publisher.toLowerCase() !== entry.name.trim().toLowerCase()
    ? { name: entry.name, publisher }
    : { name: entry.name };
}

function alternativeCopyName(entry: UnifiedPluginEntry): string {
  const publisher = (entry.authorName ?? entry.derivedPublisher)?.trim();
  return publisher &&
    publisher.toLowerCase() !== entry.name.trim().toLowerCase()
    ? `${entry.name} (${publisher})`
    : entry.name;
}

function marketplaceVariant(
  entry: UnifiedPluginEntry,
  other: UnifiedPluginEntry,
): UnifiedEntryAlternative['marketplaceVariant'] {
  if (
    !entry.marketplaceGroup ||
    entry.marketplaceGroup !== other.marketplaceGroup ||
    !other.marketplaceProvider ||
    entry.marketplaceProvider === other.marketplaceProvider
  )
    return undefined;
  return describeMarketplaceVariant(
    other.marketplaceProvider,
    entry.marketplaceVersion,
    other.marketplaceVersion,
  );
}

function linkSameAppPlugins(
  entries: readonly UnifiedPluginEntry[],
  companionLinks: readonly ItemCompanionLinks[],
  marketplaces: readonly UnifiedMarketplaceInput[],
): UnifiedPluginEntry[] {
  let index: CompanionCatalogIndex | undefined;
  let linkedCopies: ReadonlySet<string> | undefined;
  const promised = (
    entry: UnifiedPluginEntry,
  ): ReadonlyMap<string, readonly HarnessCompatibilityHarness[]> => {
    if (entry.ref.type !== 'marketplace-plugin') return new Map();
    index ??= companionCatalogIndex(marketplaces);
    linkedCopies ??= companionKeysLinkedElsewhere(undefined, companionLinks);
    return new Map(
      pluginCompanionPromises(
        marketplaces,
        entry.ref,
        ITEM_INSTALL_HARNESSES,
        linkedCopies,
        index,
      ).map((companion) => [
        harnessInstallItemKey(companion.item),
        companion.harnesses,
      ]),
    );
  };
  const linkable = (entry: UnifiedPluginEntry): boolean =>
    entry.kind === 'plugin' &&
    (entry.origin === 'marketplace' || entry.origin === 'curated');
  const byName = new Map<string, UnifiedPluginEntry[]>();
  const byPackage = new Map<string, UnifiedPluginEntry[]>();
  for (const entry of entries) {
    if (!linkable(entry)) continue;
    const key = marketplaceBrowseNameKey(entry.name);
    const group = byName.get(key);
    if (group) group.push(entry);
    else byName.set(key, [entry]);
    if (entry.marketplaceGroup) {
      const copies = byPackage.get(entry.marketplaceGroup);
      if (copies) copies.push(entry);
      else byPackage.set(entry.marketplaceGroup, [entry]);
    }
  }
  return entries.map((entry) => {
    if (!linkable(entry)) return entry;
    const linkedElsewhere =
      entry.companionLinks === undefined
        ? undefined
        : companionKeysLinkedElsewhere(entry.companionOwnerKey, companionLinks);
    const candidates = new Set([
      ...(byName.get(marketplaceBrowseNameKey(entry.name)) ?? []),
      ...(entry.marketplaceGroup
        ? (byPackage.get(entry.marketplaceGroup) ?? [])
        : []),
    ]);
    const copies = [...candidates].filter((other) => other.id !== entry.id);
    const promise: ReadonlyMap<string, readonly HarnessCompatibilityHarness[]> =
      copies.length > 0 ? promised(entry) : new Map();
    const others = copies.map((other): UnifiedEntryAlternative => {
      const variant = marketplaceVariant(entry, other);
      const adds =
        other.ref.type === 'marketplace-plugin'
          ? promise.get(
              harnessInstallItemKey({
                kind: 'plugin',
                marketplaceId: other.ref.marketplaceId,
                pluginName: other.ref.pluginName,
              }),
            )
          : undefined;
      return {
        entryId: other.id,
        label: alternativeLabel(other),
        ref: other.ref,
        ...(variant ? { marketplaceVariant: variant } : {}),
        copyName: alternativeCopyName(other),
        copyBase: alternativeCopyBase(other),
        ...(other.marketplaceSourceName
          ? { marketplaceSourceName: other.marketplaceSourceName }
          : {}),
        state: other.state,
        ...(addedWithItem(entry, other, linkedElsewhere)
          ? { addedWithItem: true }
          : {}),
        ...(adds !== undefined ? { addsWithItem: adds } : {}),
        ...(isOfficialListing(other) ? { official: true } : {}),
        ...(other.harnessRows ? { harnessRows: other.harnessRows } : {}),
        ...(other.installedHarnessNames
          ? { installedHarnessNames: other.installedHarnessNames }
          : {}),
        ...(other.installedHarnesses
          ? { installedHarnesses: other.installedHarnesses }
          : {}),
        ...(other.components.mcpServers > 0 ||
        (other.bundledServers?.length ?? 0) > 0
          ? { hasMcpServers: true }
          : {}),
      };
    });
    return others.length > 0 ? { ...entry, alsoAvailableFrom: others } : entry;
  });
}

interface ProvenanceFacts {
  bundledServers: ReadonlyMap<string, readonly UnifiedBundledMcpServerInput[]>;
  curatedPlugins: ReadonlyMap<string, CuratedPluginEntry>;
  curatedMcp: ReadonlyMap<string, CuratedMcpServerEntry>;
  mcpServers: ReadonlyMap<string, McpServerIndexEntry>;
}

function endpointClaimKey(endpoint: string, name: string): string {
  return `${endpoint}|${marketplaceBrowseNameKey(name)}`;
}

function provenanceEndpoint(
  server: Parameters<typeof mcpEndpointKey>[0],
  requireVerifiedEndpoint: boolean,
): string | null {
  if (!requireVerifiedEndpoint) return mcpEndpointKey(server);
  return server.type === 'http' && server.url ? server.url : null;
}

export function bundledServerStandsBehindPlugin(
  entry: UnifiedPluginEntry,
): boolean {
  return (
    entry.state !== 'needs-auth' && entry.connection?.status !== 'unreachable'
  );
}

function withBundledServers(
  entries: readonly UnifiedPluginEntry[],
  facts: ProvenanceFacts,
  requireVerifiedEndpoint: boolean,
): UnifiedPluginEntry[] {
  const representing = new Map<string, string>();
  const represent = (
    endpoint: string | null,
    name: string,
    id: string,
  ): void => {
    if (endpoint === null) return;
    const key = endpointClaimKey(endpoint, name);
    if (!representing.has(key)) representing.set(key, id);
  };
  const cards = new Set<string>();
  for (const entry of entries) {
    if (entry.ref.type === 'curated-mcp') {
      cards.add(entry.id);
      const catalog = facts.curatedMcp.get(entry.ref.key);
      if (catalog)
        represent(
          provenanceEndpoint(
            { type: 'http', url: catalog.url },
            requireVerifiedEndpoint,
          ),
          catalog.name,
          entry.id,
        );
    } else if (entry.ref.type === 'local-mcp') {
      const server = facts.mcpServers.get(entry.ref.serverId);
      if (!requireVerifiedEndpoint && server && server.type !== 'command')
        represent(mcpEndpointKey(server), server.name, entry.id);
    }
  }
  const bundledServersOf = (
    entry: UnifiedPluginEntry,
  ): UnifiedEntryBundledServer[] => {
    if (entry.ref.type === 'marketplace-plugin') {
      return (facts.bundledServers.get(entry.id) ?? []).map((server) => {
        const endpoint = mcpEndpointKey(server);
        const verified = provenanceEndpoint(server, requireVerifiedEndpoint);
        const entryId =
          verified === null || server.type === 'command'
            ? undefined
            : representing.get(endpointClaimKey(verified, server.name));
        return {
          key: server.name,
          name: server.name,
          ...(endpoint !== null ? { endpoint } : {}),
          ...(entryId !== undefined ? { entryId } : {}),
        };
      });
    }
    if (entry.ref.type !== 'curated-plugin') return [];
    return (facts.curatedPlugins.get(entry.ref.key)?.mcpServers ?? []).map(
      (key) => {
        const catalog = facts.curatedMcp.get(key);
        const endpoint = catalog
          ? mcpEndpointKey({ type: 'http', url: catalog.url })
          : null;
        const entryId = `mcp-catalog:${key}`;
        return {
          key,
          name: catalog?.name ?? key,
          ...(endpoint !== null ? { endpoint } : {}),
          ...(cards.has(entryId) ? { entryId } : {}),
        };
      },
    );
  };
  return entries.map((entry) => {
    if (entry.kind !== 'plugin') return entry;
    const bundledServers = bundledServersOf(entry);
    return bundledServers.length > 0 ? { ...entry, bundledServers } : entry;
  });
}

function attachPluginProvenance(
  entries: readonly UnifiedPluginEntry[],
  facts: ProvenanceFacts,
  requireVerifiedEndpoint = false,
): UnifiedPluginEntry[] {
  const claims = new Map<string, UnifiedEntryPluginLink>();
  const claimedServers = new Map<string, { name: string; endpoint: string }>();
  const claim = (
    key: string,
    link: UnifiedEntryPluginLink,
    server?: { name: string; endpoint: string },
  ): void => {
    if (claims.has(key)) return;
    claims.set(key, link);
    if (server !== undefined) claimedServers.set(key, server);
  };
  for (const entry of entries) {
    if (entry.kind !== 'plugin' || entry.state === 'available') continue;
    const link: UnifiedEntryPluginLink = {
      entryId: entry.id,
      name: entry.name,
    };
    if (entry.ref.type === 'marketplace-plugin') {
      for (const server of facts.bundledServers.get(entry.id) ?? []) {
        const endpoint = provenanceEndpoint(server, requireVerifiedEndpoint);
        if (endpoint !== null) {
          claim(endpointClaimKey(endpoint, server.name), link, {
            name: server.name,
            endpoint,
          });
        }
      }
    } else if (entry.ref.type === 'curated-plugin') {
      for (const key of facts.curatedPlugins.get(entry.ref.key)?.mcpServers ??
        []) {
        claim(`curated:${key}`, link);
      }
    }
  }
  if (claims.size === 0)
    return withBundledServers(entries, facts, requireVerifiedEndpoint);

  const claimOf = (
    key: string,
  ): { key: string; owner: UnifiedEntryPluginLink } | null => {
    const owner = claims.get(key);
    return owner === undefined ? null : { key, owner };
  };
  const ownerOf = (
    entry: UnifiedPluginEntry,
  ): { key: string; owner: UnifiedEntryPluginLink } | null => {
    if (entry.kind !== 'app') return null;
    if (entry.ref.type === 'local-mcp') {
      if (requireVerifiedEndpoint || entry.ref.curatedKey !== undefined)
        return null;
      const server = facts.mcpServers.get(entry.ref.serverId);
      if (
        !server ||
        server.type === 'command' ||
        server.scope === 'account' ||
        server.accountConnection !== undefined
      ) {
        return null;
      }
      const endpoint = mcpEndpointKey(server);
      return endpoint === null
        ? null
        : claimOf(endpointClaimKey(endpoint, server.name));
    }
    if (entry.ref.type === 'curated-mcp') {
      const catalog = facts.curatedMcp.get(entry.ref.key);
      if (
        !catalog ||
        entry.state !== 'available' ||
        entry.integration?.plugin !== undefined ||
        entry.integration?.connector !== undefined ||
        catalog.providerConnector !== undefined
      ) {
        return null;
      }
      const viaKey = claimOf(`curated:${catalog.key}`);
      if (viaKey) return viaKey;
      const endpoint = provenanceEndpoint(
        { type: 'http', url: catalog.url },
        requireVerifiedEndpoint,
      );
      return endpoint === null
        ? null
        : claimOf(endpointClaimKey(endpoint, catalog.name));
    }
    return null;
  };

  const claimedEntries = entries.map((entry) => ({
    entry,
    claimed: ownerOf(entry),
  }));
  const localRowsPerClaim = new Map<string, number>();
  for (const { entry, claimed } of claimedEntries) {
    if (claimed === null || entry.ref.type !== 'local-mcp') continue;
    localRowsPerClaim.set(
      claimed.key,
      (localRowsPerClaim.get(claimed.key) ?? 0) + 1,
    );
  }
  const hiddenRows = new Map<string, UnifiedEntryBundledServerRow[]>();
  const pendingSignIns = new Map<string, number>();
  const tagged = claimedEntries.map(({ entry, claimed }) => {
    if (claimed === null) return entry;
    if (entry.ref.type !== 'local-mcp') {
      return { ...entry, installedVia: claimed.owner };
    }
    if ((localRowsPerClaim.get(claimed.key) ?? 0) > 1) return entry;
    const server = claimedServers.get(claimed.key);
    if (server === undefined) return entry;
    const rows = hiddenRows.get(claimed.owner.entryId) ?? [];
    rows.push({
      serverName: server.name,
      endpoint: server.endpoint,
      entryId: entry.id,
      serverId: entry.ref.serverId,
    });
    hiddenRows.set(claimed.owner.entryId, rows);
    const waiting = bundledServerStandsBehindPlugin(entry)
      ? (entry.pendingSignIns ?? 0)
      : 0;
    if (waiting > 0) {
      pendingSignIns.set(
        claimed.owner.entryId,
        (pendingSignIns.get(claimed.owner.entryId) ?? 0) + waiting,
      );
    }
    return { ...entry, bundledBy: claimed.owner };
  });
  return withBundledServers(
    tagged.map((entry) => {
      const rows = hiddenRows.get(entry.id);
      if (!rows) return entry;
      const pending = pendingSignIns.get(entry.id) ?? 0;
      return {
        ...entry,
        bundledServerRows: rows,
        ...(pending > 0 ? { pendingSignIns: pending } : {}),
      };
    }),
    facts,
    requireVerifiedEndpoint,
  );
}

interface IntegrationFacts extends ProvenanceFacts {
  marketplacePlugins: ReadonlyMap<string, UnifiedMarketplacePluginInput>;
  claudeCodeHosts: ReadonlyMap<string, string | undefined>;
}

function definedStrings(values: readonly (string | undefined)[]): string[] {
  return values.filter(
    (value): value is string => value !== undefined && value !== '',
  );
}

function integrationSource(
  entry: UnifiedPluginEntry,
  facts: IntegrationFacts,
): CatalogIntegrationSource | undefined {
  const catalogUrl = (key: string | undefined): string[] => {
    const url = key === undefined ? undefined : facts.curatedMcp.get(key)?.url;
    return url === undefined ? [] : [url];
  };
  switch (entry.ref.type) {
    case 'marketplace-plugin': {
      const listings = entry.marketplaceListings?.length
        ? entry.marketplaceListings
        : [entry];
      const plugins = listings.flatMap((listing) => {
        const plugin = facts.marketplacePlugins.get(listing.id);
        return plugin === undefined ? [] : [{ id: listing.id, plugin }];
      });
      return {
        id: entry.id,
        kind: 'marketplace-plugin',
        names: definedStrings([
          entry.name,
          ...plugins.flatMap(({ plugin }) => [plugin.name, plugin.displayName]),
        ]),
        publisherUrls: definedStrings(
          plugins.map(({ plugin }) => plugin.homepage),
        ),
        mcpEndpoints: definedStrings(
          plugins.flatMap(({ id }) =>
            (facts.bundledServers.get(id) ?? []).map((server) => server.url),
          ),
        ),
      };
    }
    case 'curated-plugin': {
      const plugin = facts.curatedPlugins.get(entry.ref.key);
      return {
        id: entry.id,
        kind: 'curated-plugin',
        names: definedStrings([entry.name, plugin?.name]),
        publisherUrls: definedStrings([plugin?.authorUrl, plugin?.docsUrl]),
        mcpEndpoints: (plugin?.mcpServers ?? []).flatMap(catalogUrl),
      };
    }
    case 'curated-mcp': {
      const catalog = facts.curatedMcp.get(entry.ref.key);
      return {
        id: entry.id,
        kind: 'mcp-catalog',
        names: definedStrings([entry.name, catalog?.name]),
        publisherUrls: definedStrings([catalog?.authorUrl, catalog?.docsUrl]),
        mcpEndpoints: catalogUrl(entry.ref.key),
      };
    }
    case 'provider-connector':
      return {
        id: entry.id,
        kind: 'connector',
        names: definedStrings([entry.name, entry.ref.displayName]),
        publisherUrls: [],
        mcpEndpoints: catalogUrl(entry.ref.curatedKey),
      };
    case 'claude-code-mcp':
      return {
        id: entry.id,
        kind: 'installed',
        names: definedStrings([entry.name, entry.ref.serverName]),
        publisherUrls: [],
        mcpEndpoints: [
          ...definedStrings([facts.claudeCodeHosts.get(entry.ref.serverName)]),
          ...catalogUrl(entry.ref.curatedKey),
        ],
      };
    case 'local-mcp': {
      const server = facts.mcpServers.get(entry.ref.serverId);
      return {
        id: entry.id,
        kind: 'installed',
        names: definedStrings([entry.name, server?.name]),
        publisherUrls: [],
        mcpEndpoints: [
          ...definedStrings([server?.urlHost]),
          ...catalogUrl(entry.ref.curatedKey),
        ],
      };
    }
    default:
      return undefined;
  }
}

function chatGptAppStandIn(
  entry: UnifiedPluginEntry,
  integration: CatalogIntegration,
  curatedKeyById: ReadonlyMap<string, string>,
  facts: IntegrationFacts,
): UnifiedEntryStandIn | undefined {
  if (entry.ref.type !== 'marketplace-plugin') return undefined;
  const endpoint = standInEndpoint(integration.preferredEndpoint);
  if (endpoint === undefined) return undefined;
  const host = standInEndpointHost(endpoint);
  if (host === undefined) return undefined;
  const onHost = (url: string | undefined): boolean =>
    url !== undefined && standInEndpointHost(url) === host;
  const listings = [entry, ...(entry.marketplaceListings ?? [])];
  if (
    !listings.some(
      (listing) =>
        chatGptAppMissingHarnesses(listing.harnessCompatibility).length > 0,
    )
  )
    return undefined;
  const installed = listings.filter(
    (listing) =>
      listing.state === 'installed' || listing.state === 'needs-auth',
  );
  const harnesses =
    installed.length > 0
      ? installed.flatMap((listing) => {
          const record = facts.marketplacePlugins.get(
            listing.id,
          )?.harnessInstalls;
          return ITEM_INSTALL_HARNESSES.filter(
            (harness) => record?.standIns?.[harness] !== undefined,
          );
        })
      : listings.flatMap((listing) => {
          const bundles = (facts.bundledServers.get(listing.id) ?? []).some(
            (server) => onHost(server.url),
          );
          if (!bundles) return [];
          return chatGptAppMissingHarnesses(
            listing.harnessCompatibility,
          ).filter((harness) => {
            const result = listing.harnessCompatibility?.harnesses[harness];
            return (
              result?.level === 'partial' &&
              !result.missing.includes('mcpServers')
            );
          });
        });
  const curated = integration.memberIds.flatMap((id) => {
    const key = curatedKeyById.get(id);
    const catalog = key === undefined ? undefined : facts.curatedMcp.get(key);
    return key !== undefined && catalog !== undefined && onHost(catalog.url)
      ? [{ key, name: catalog.name }]
      : [];
  })[0];
  const name = (curated?.name ?? entry.name)
    .trim()
    .slice(0, PLUGIN_STAND_IN_NAME_MAX_LENGTH);
  if (name === '') return undefined;
  return {
    endpoint,
    name,
    ...(curated !== undefined ? { curatedKey: curated.key } : {}),
    harnesses: ITEM_INSTALL_HARNESSES.filter((harness) =>
      harnesses.includes(harness),
    ),
  };
}

function withIntegrationKeys(
  entries: readonly UnifiedPluginEntry[],
  facts: IntegrationFacts,
): UnifiedPluginEntry[] {
  const sources = entries.flatMap((entry) => {
    const source = integrationSource(entry, facts);
    return source === undefined ? [] : [source];
  });
  const byId = new Map<string, CatalogIntegration>();
  for (const integration of groupCatalogIntegrations(sources)) {
    for (const id of integration.memberIds) byId.set(id, integration);
  }
  const curatedKeyById = new Map<string, string>();
  for (const entry of entries)
    if (entry.ref.type === 'curated-mcp')
      curatedKeyById.set(entry.id, entry.ref.key);
  const stamp = (
    entry: UnifiedPluginEntry,
    integration: CatalogIntegration,
  ): UnifiedPluginEntry => {
    const standIn = chatGptAppStandIn(
      entry,
      integration,
      curatedKeyById,
      facts,
    );
    return {
      ...entry,
      integrationKey: integration.key,
      ...(integration.preferredEndpoint !== undefined
        ? { integrationEndpoint: integration.preferredEndpoint }
        : {}),
      ...(standIn !== undefined ? { chatGptAppStandIn: standIn } : {}),
    };
  };
  return entries.map((entry) => {
    const integration = byId.get(entry.id);
    if (integration === undefined) return entry;
    const stamped = stamp(entry, integration);
    return entry.marketplaceListings
      ? {
          ...stamped,
          marketplaceListings: entry.marketplaceListings.map((listing) =>
            stamp(listing, integration),
          ),
        }
      : stamped;
  });
}

export function marketplacePluginListingWithCopies(
  marketplaces: readonly UnifiedMarketplaceInput[],
  ref: { marketplaceId: string; pluginName: string },
):
  | { listing: UnifiedPluginEntry; copies: readonly UnifiedPluginEntry[] }
  | undefined {
  const linked = linkSameAppPlugins(
    collapseDuplicateCapabilities(
      buildMarketplacePluginEntries(marketplaces),
      marketplacePackageKeys(marketplaces),
      true,
    ),
    marketplaceCompanionLinks(marketplaces),
    marketplaces,
  );
  const id = `mkt:${ref.marketplaceId}/${ref.pluginName}`;
  const listing = linked.find((entry) => entry.id === id);
  if (listing === undefined) return undefined;
  const copies = linked.filter(
    (entry) =>
      entry !== listing &&
      ((listing.marketplaceGroup !== undefined &&
        entry.marketplaceGroup === listing.marketplaceGroup) ||
        (listing.integrationKey !== undefined &&
          entry.integrationKey === listing.integrationKey)),
  );
  return { listing, copies };
}

export function buildUnifiedPluginEntries(
  inputs: UnifiedEntryInputs,
): UnifiedPluginEntry[] {
  const curatedMcpByKey = new Map<string, CuratedMcpServerEntry>();
  for (const entry of inputs.curatedMcpServers) {
    curatedMcpByKey.set(entry.key, entry);
  }
  const connectors = buildProviderConnectorEntries(
    inputs.providerConnectors,
    inputs.curatedMcpServers,
    curatedMcpByKey,
    inputs.appName,
  );
  const providerEntries = connectors.entries;
  const ownedNames = new Set(
    [
      ...providerEntries.map((entry) => entry.name),
      ...Array.from(connectors.folded.values()).map(
        (connector) => connector.displayName,
      ),
    ].map((name) => name.toLowerCase()),
  );
  const ownership: ConnectorOwnership = {
    names: ownedNames,
    keys: new Set<string>(),
  };
  const notOwned = (entry: UnifiedPluginEntry): boolean => {
    if (entry.state !== 'available') return true;
    if (inputs.customizeAllSearch && entry.kind === 'plugin') return true;
    if (entry.ref.type === 'curated-plugin') return true;
    return !supersededByConnector(
      {
        name: entry.name,
        curatedKey:
          entry.ref.type === 'curated-mcp' ? entry.ref.key : undefined,
      },
      ownership,
    );
  };

  const curatedPlugins = buildCuratedPluginEntries(
    inputs.curatedPlugins,
    inputs.marketplaces,
    curatedMcpByKey,
    inputs,
  );
  const marketplacePlugins = collapseDuplicateCapabilities(
    buildMarketplacePluginEntries(inputs.marketplaces, inputs.appName).filter(
      notOwned,
    ),
    marketplacePackageKeys(inputs.marketplaces),
    inputs.retainProviderListings,
  );
  const assembled = [
    ...providerEntries,
    ...curatedPlugins.entries.filter(notOwned),
    ...buildMcpAppEntries(
      inputs.mcpServers,
      inputs.mcpStatuses,
      inputs.curatedMcpServers,
      curatedMcpByKey,
      curatedPlugins.folded,
      connectors.folded,
    ).filter(notOwned),
    ...buildClaudeCodeMcpEntries(
      inputs.providerConnectors,
      inputs.curatedMcpServers,
    ),
    ...buildSkillEntries(inputs.installedSkills),
    ...buildSharedSkillEntries(
      inputs.sharedSkills ?? [],
      inputs.installedSkills,
      inputs.viewerId,
    ),
    ...buildPipelineEntries(
      withoutAutomationOwnedPipelines(
        inputs.pipelines ?? [],
        inputs.ownedPipelineIds ?? new Set(),
      ),
      inputs.viewerId,
      inputs.pipelineLastRuns,
      inputs.pipelineRunUnavailable,
    ),
    ...buildAutomationEntries(
      inputs.localAutomations ?? [],
      [
        ...new Map(
          (inputs.sharedAutomations ?? []).map((share) => [share.id, share]),
        ).values(),
      ],
      inputs.curatedAutomations ?? [],
      {
        skipLocalDedupe: inputs.skipLocalAutomationDedupe === true,
        retainCatalogEntries: inputs.retainAutomationCatalogEntries === true,
      },
      inputs.viewerId,
    ),
    ...buildCollectionEntries(
      inputs.localCollections ?? [],
      inputs.sharedCollections ?? [],
      inputs.viewerId,
      inputs.publicCollectionShares,
    ),
    ...buildLocalAgentEntries(
      inputs.localAgents ?? [],
      new Map(
        (inputs.sharedAgents ?? []).flatMap((agent) =>
          inputs.viewerId != null && agent.createdBy.id === inputs.viewerId
            ? []
            : [[agent.id, agent] as const],
        ),
      ),
    ),
    ...buildSharedAgentEntries(
      sharedAgentsWithoutLocalCopies(
        inputs.sharedAgents ?? [],
        inputs.localAgents ?? [],
        inputs.viewerId,
      ),
      inputs.localAgents ?? [],
      inputs.viewerId,
    ),
    ...buildSharedBlueprintEntries(inputs.sharedBlueprints ?? []),
    ...marketplacePlugins,
    ...buildPluginSkillEntries(inputs.marketplaces, curatedPlugins.entries),
    ...buildSharedPluginEntries(
      inputs.sharedPlugins ?? [],
      inputs.marketplaces,
      inputs.viewerId,
      new Set(
        marketplacePlugins
          .filter((entry) => entry.state === 'installed')
          .map((entry) => entry.id),
      ),
    ),
    ...buildCuratedPipelineEntries(inputs.curatedPipelines ?? []),
  ];
  const provenanceFacts: ProvenanceFacts = {
    bundledServers: marketplaceBundledServers(inputs.marketplaces),
    curatedPlugins: new Map(
      inputs.curatedPlugins.map((plugin) => [plugin.key, plugin]),
    ),
    curatedMcp: curatedMcpByKey,
    mcpServers: new Map(inputs.mcpServers.map((server) => [server.id, server])),
  };
  const entries = withBundledSkillNames(
    withIntegrationKeys(
      attachPluginProvenance(
        linkSameAppPlugins(
          assembled,
          marketplaceCompanionLinks(inputs.marketplaces),
          inputs.marketplaces,
        ),
        provenanceFacts,
        inputs.customizeAllSearch,
      ),
      {
        ...provenanceFacts,
        marketplacePlugins: marketplacePluginsById(inputs.marketplaces),
        claudeCodeHosts: new Map(
          inputs.providerConnectors
            .flatMap((result) => result.claudeCodeServers ?? [])
            .map((server) => [server.name, server.host]),
        ),
      },
    ),
    inputs.marketplaces,
    inputs.curatedPlugins,
  );
  const creators = new Map<string, string>();
  const publications = new Map<string, boolean>();
  const publicShares = new Map<string, UnifiedEntryPublicShare>();
  const publicOnlyShares = new Set<string>();
  function recordShare(
    id: string,
    share: {
      createdBy: { id: string };
      shareScope: string;
      publicShare?: { createdAt?: string; upToDate?: boolean } | null;
    },
  ): void {
    creators.set(id, share.createdBy?.id);
    publications.set(
      id,
      share.shareScope === 'team' ||
        share.shareScope === 'organization' ||
        !!share.publicShare,
    );
    if (share.publicShare) {
      if (share.shareScope !== 'team' && share.shareScope !== 'organization')
        publicOnlyShares.add(id);
      const { createdAt, upToDate } = share.publicShare;
      publicShares.set(id, {
        ...(createdAt !== undefined ? { since: createdAt } : {}),
        ...(upToDate !== undefined ? { upToDate } : {}),
      });
    }
  }
  for (const share of inputs.sharedSkills ?? [])
    recordShare(`skill:shared:${share.id}`, share);
  for (const share of inputs.sharedAutomations ?? [])
    recordShare(`${SHARED_AUTOMATION_ENTRY_PREFIX}${share.id}`, share);
  for (const share of inputs.sharedCollections ?? [])
    recordShare(`collection:shared:${share.id}`, share);
  for (const share of inputs.sharedAgents ?? [])
    recordShare(`agent:shared:${share.id}`, share);
  for (const share of inputs.sharedPlugins ?? [])
    recordShare(`plugin:shared:${share.externalId}`, share);
  for (const share of inputs.sharedBlueprints ?? []) {
    creators.set(`blueprint:shared:${share.externalId}`, share.createdBy?.id);
    publications.set(`blueprint:shared:${share.externalId}`, true);
  }
  for (const pipeline of inputs.pipelines ?? []) {
    if (pipeline.source === 'shared' && pipeline.createdBy) {
      creators.set(`pipeline:shared:${pipeline.id}`, pipeline.createdBy.id);
    }
  }
  return entries.map((entry) => ({
    ...entry,
    ...(publications.has(entry.id)
      ? { isShared: publications.get(entry.id) }
      : {}),
    ...(entry.origin === 'shared' && publicShares.has(entry.id)
      ? { publicShare: publicShares.get(entry.id) }
      : {}),
    ...(inputs.viewerId && entry.origin === 'shared'
      ? {
          ownedByViewer: creators.get(entry.id) === inputs.viewerId,
        }
      : {}),
    ...(entry.sharedWith?.audience === 'organization' &&
    inputs.personalOrganizationId &&
    entry.sharedWith.organizationId === inputs.personalOrganizationId
      ? {
          sharedWith: { ...entry.sharedWith, personal: true, name: 'Personal' },
        }
      : {}),
    ...(entry.origin === 'shared' && publicOnlyShares.has(entry.id)
      ? { sharedWith: undefined, sharedSince: undefined }
      : {}),
    name:
      entry.kind === 'plugin' ||
      entry.kind === 'agent' ||
      entry.kind === 'blueprint' ||
      entry.ref.type === 'curated-pipeline'
        ? entry.name
        : marketplaceTitleCase(entry.name),
  }));
}

function sameServiceLogo(
  entry: CuratedMcpServerEntry,
): Pick<UnifiedPluginEntry, 'logoUrl' | 'bundledLogo'> {
  const bundled = Object.prototype.hasOwnProperty.call(
    MCP_BRAND_LOGOS,
    entry.key,
  )
    ? MCP_BRAND_LOGOS[entry.key]
    : undefined;
  return {
    ...(bundled !== undefined ? { bundledLogo: bundled } : {}),
    ...(entry.logoUrl ? { logoUrl: entry.logoUrl } : {}),
  };
}

function buildClaudeCodeMcpEntries(
  results: readonly ProviderConnectorInput[],
  curated: readonly CuratedMcpServerEntry[],
): UnifiedPluginEntry[] {
  return results
    .flatMap((result) => result.claudeCodeServers ?? [])
    .map((server): UnifiedPluginEntry => {
      const sameHost =
        server.host === undefined
          ? []
          : curated.filter(
              (entry) =>
                URL.canParse(entry.url) &&
                new URL(entry.url).host === server.host,
            );
      const catalogEntry = sameHost.length === 1 ? sameHost[0] : undefined;
      return {
        id: `mcp-claude-code:${server.name}`,
        kind: 'app',
        origin: 'installed-standalone',
        name: catalogEntry?.name ?? server.name,
        description: catalogEntry?.shortDescription ?? CLAUDE_CODE_MCP_SOURCE,
        ...(catalogEntry ? sameServiceLogo(catalogEntry) : {}),
        categories: catalogEntry ? [...catalogEntry.categories] : [],
        authorName: undefined,
        typeLabel: 'MCP server',
        sourceLabel: CLAUDE_CODE_MCP_SOURCE,
        components: mcpAppComponents(),
        providerSupport: { claude: true, codex: false },
        state: server.status === 'needs_login' ? 'needs-auth' : 'installed',
        connection: {
          status:
            server.status === 'connected'
              ? 'connected'
              : server.status === 'needs_login'
                ? 'auth_required'
                : 'unreachable',
        },
        recommended: false,
        ref: {
          type: 'claude-code-mcp',
          serverName: server.name,
          ...(catalogEntry ? { curatedKey: catalogEntry.key } : {}),
        },
      };
    });
}

interface ProviderConnectorProjection {
  entries: UnifiedPluginEntry[];
  folded: Map<string, FoldedConnector>;
}

function buildProviderConnectorEntries(
  results: ProviderConnectorInput[],
  curated: CuratedMcpServerEntry[],
  curatedByKey: ReadonlyMap<string, CuratedMcpServerEntry>,
  appName: string | undefined,
): ProviderConnectorProjection {
  const rows = buildProviderConnectorRows(results, curated);
  const folded = new Map<string, FoldedConnector>();
  const entries: UnifiedPluginEntry[] = [];
  for (const row of rows) {
    const connected = row.providers.some((provider) => provider.connected);
    const catalogEntry = row.curatedKey
      ? curatedByKey.get(row.curatedKey)
      : undefined;
    if (catalogEntry) {
      folded.set(catalogEntry.key, {
        displayName: row.displayName,
        connected,
        connectedProviders: row.providers
          .filter((provider) => provider.connected)
          .map((provider) => provider.provider),
      });
      continue;
    }
    const accounts = row.providers.map((provider) => provider.provider);
    const accountLabels = accounts.map(
      (provider) => MCP_PROVIDER_CONNECTOR_LABELS[provider],
    );
    const sameService = providerConnectorCatalogEntry(row, curated);
    const routes = mcpProviderRoutesDescription(
      appName ?? 'The app',
      accountLabels,
    );
    entries.push({
      id: `provider-connector:${row.displayName}`,
      kind: 'app',
      origin: 'curated',
      name: row.displayName,
      description: sameService
        ? `${sameService.shortDescription} ${routes}`
        : routes,
      ...(sameService ? sameServiceLogo(sameService) : {}),
      categories: sameService ? [...sameService.categories] : [],
      authorName: undefined,
      typeLabel: 'MCP server',
      ...(accountLabels.length > 0
        ? {
            sourceLabel: `${accountLabels.join(' and ')} account${accountLabels.length > 1 ? 's' : ''}`,
          }
        : {}),
      components: mcpAppComponents(),
      providerSupport: {
        claude: accounts.includes('claude'),
        codex: accounts.includes('codex'),
      },
      state: connected ? 'installed' : 'available',
      recommended: false,
      ref: {
        type: 'provider-connector',
        displayName: row.displayName,
        ...(row.curatedKey ? { curatedKey: row.curatedKey } : {}),
      },
    });
  }
  return { entries, folded };
}

interface ScoredEntry {
  entry: UnifiedPluginEntry;
  score: number;
}

function matchScore(
  entry: UnifiedPluginEntry,
  normalizedQuery: string,
): number {
  let score = 0;
  const readableQuery = normalizedQuery.replace(/[-_]+/g, ' ');
  if (entry.name.toLowerCase().includes(readableQuery)) score += 3;
  if (entry.description.toLowerCase().includes(normalizedQuery)) score += 2;
  if (
    entry.categories.some((category) =>
      category.toLowerCase().includes(normalizedQuery),
    )
  ) {
    score += 1;
  }
  if (
    [
      entry.typeLabel,
      workflowSearchAlias(entry.kind),
      modelPresetSearchAlias(entry.kind),
      entry.sourceLabel,
      entry.ownershipLabel,
      entry.sharedWith?.name,
      entry.availabilityLabel,
      entry.authorName,
      entry.marketplaceProvider,
      entry.bundledBy?.name,
      entry.installedVia?.name,
      entry.integration?.plugin?.name,
      ...(entry.bundledServers?.map((server) => server.name) ?? []),
      entry.ref.type === 'marketplace-plugin'
        ? entry.ref.marketplaceId
        : undefined,
    ].some((value) => value?.toLowerCase().includes(normalizedQuery))
  ) {
    score += 1;
  }
  return score;
}

function groupedMatchScore(entry: UnifiedPluginEntry, query: string): number {
  const score = matchScore(entry, query);
  return entry.marketplaceListings
    ? Math.max(
        score,
        ...entry.marketplaceListings.map((listing) =>
          matchScore(listing, query),
        ),
      )
    : score;
}

type RankedResultsKey = keyof RankedResults;

const BAND_ORDER: RankedResultsKey[] = [
  'installed',
  'curatedPlugins',
  'curatedApps',
  'marketplace',
  'sharedPlugins',
  'skills',
  'pipelines',
  'automations',
  'collections',
  'agents',
  'projectTemplates',
];

function bandFor(entry: UnifiedPluginEntry): RankedResultsKey {
  if (entry.kind === 'pipeline') return 'pipelines';
  if (entry.kind === 'automation') return 'automations';
  if (entry.kind === 'collection') return 'collections';
  if (entry.kind === 'agent') return 'agents';
  if (entry.kind === 'blueprint') return 'projectTemplates';
  if (entry.kind === 'skill' && entry.origin === 'shared') return 'skills';
  if (entry.kind === 'plugin' && entry.origin === 'shared') {
    return 'sharedPlugins';
  }
  if (entry.state !== 'available') return 'installed';
  if (entry.origin === 'curated' && entry.kind === 'plugin') {
    return 'curatedPlugins';
  }
  if (entry.origin === 'curated' && entry.kind === 'app') {
    return 'curatedApps';
  }
  return 'marketplace';
}

function isCuratedBand(band: RankedResultsKey): boolean {
  return band === 'curatedPlugins' || band === 'curatedApps';
}

function compareByScoreThenName(a: ScoredEntry, b: ScoredEntry): number {
  if (a.score !== b.score) return b.score - a.score;
  return a.entry.name.localeCompare(b.entry.name);
}

function compareCuratedBand(a: ScoredEntry, b: ScoredEntry): number {
  if (a.entry.recommended !== b.entry.recommended) {
    return a.entry.recommended ? -1 : 1;
  }
  return compareByScoreThenName(a, b);
}

function compareAgentBand(a: ScoredEntry, b: ScoredEntry): number {
  const aLocal = a.entry.ref.type === 'local-agent';
  const bLocal = b.entry.ref.type === 'local-agent';
  if (aLocal !== bLocal) return aLocal ? -1 : 1;
  return compareByScoreThenName(a, b) || a.entry.id.localeCompare(b.entry.id);
}

function bandComparator(
  band: RankedResultsKey,
): (a: ScoredEntry, b: ScoredEntry) => number {
  if (isCuratedBand(band)) return compareCuratedBand;
  if (band === 'agents') return compareAgentBand;
  return compareByScoreThenName;
}

function emptyRankedResults(): RankedResults {
  return {
    installed: [],
    curatedPlugins: [],
    curatedApps: [],
    marketplace: [],
    sharedPlugins: [],
    skills: [],
    pipelines: [],
    automations: [],
    collections: [],
    agents: [],
    projectTemplates: [],
  };
}

export function searchUnifiedEntries(
  entries: UnifiedPluginEntry[],
  query: string,
  category: string | null,
): RankedResults {
  const normalizedCategory = category === null ? null : category.toLowerCase();
  const normalizedQuery = query.trim().toLowerCase();

  const banded: Record<RankedResultsKey, ScoredEntry[]> = {
    installed: [],
    curatedPlugins: [],
    curatedApps: [],
    marketplace: [],
    sharedPlugins: [],
    skills: [],
    pipelines: [],
    automations: [],
    collections: [],
    agents: [],
    projectTemplates: [],
  };

  for (const entry of entries) {
    if (
      normalizedCategory !== null &&
      !entry.categories.some(
        (category_) => category_.toLowerCase() === normalizedCategory,
      )
    ) {
      continue;
    }
    const score =
      normalizedQuery === '' ? 0 : groupedMatchScore(entry, normalizedQuery);
    if (normalizedQuery !== '' && score === 0) continue;
    banded[bandFor(entry)].push({ entry, score });
  }

  const results = emptyRankedResults();
  for (const band of BAND_ORDER) {
    results[band] = [...banded[band]]
      .sort(bandComparator(band))
      .map((scored) => scored.entry);
  }
  return results;
}

export function collectEntryCategories(
  entries: UnifiedPluginEntry[],
): string[] {
  const categories = new Map<string, string>();
  for (const entry of entries) {
    for (const category of entry.categories) {
      const key = category.toLowerCase();
      if (!categories.has(key)) {
        categories.set(key, category);
      }
    }
  }
  return Array.from(categories.values()).sort((a, b) => a.localeCompare(b));
}
