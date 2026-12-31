import type {
  UnifiedEntryKind,
  UnifiedEntryOrigin,
  UnifiedEntryRef,
  UnifiedEntryState,
} from '@canopy/protocol/unified-entry';
import type {
  PipelineExecutionScope,
  PipelineTriggerType,
} from '@canopy/protocol/pipelines';
import {
  ITEM_INSTALL_HARNESSES,
  OFFICIAL_CODEX_MARKETPLACE_IDS,
  officialMarketplaceRepository,
  type HarnessCompatibility,
  type HarnessCompatibilityHarness,
  type HarnessInstallItemRef,
  type MarketplaceInfo,
  type PluginStandInCandidate,
} from '@canopy/protocol/plugins';
import type { PipelineSourceBadgeKey } from './pipeline-source-badges';
import type { WorkflowLastRun } from './workflow-last-run';

export type UnifiedEntrySurface = 'cloud' | 'desktop';

export const UNIFIED_ENTRY_SURFACE_LABELS: Record<UnifiedEntrySurface, string> =
  {
    cloud: 'Cloud + desktop',
    desktop: 'Desktop only',
  };

export const UNIFIED_ENTRY_SURFACE_HINTS: Record<UnifiedEntrySurface, string> =
  {
    cloud: 'Works in cloud chats and on your desktop',
    desktop: "It runs on your desktop, so cloud chats can't use it",
  };

export interface UnifiedPipelineFacets {
  source: PipelineSourceBadgeKey;
  scopes: readonly PipelineExecutionScope[];
  triggerTypes: readonly PipelineTriggerType[];
}

export type UnifiedEntryBinding = 'account' | 'device' | 'provider';

export interface UnifiedEntryConnection {
  readonly serverId: string;
  readonly configId?: string;
  readonly name: string;
  readonly binding: UnifiedEntryBinding;
  readonly state: UnifiedEntryState;
  readonly accountConnectionId?: string;
}

export interface UnifiedEntryFoldedPlugin {
  readonly key: string;
  readonly name: string;
  readonly skills: number;
  readonly installed: boolean;
  readonly harnessInstalls?: UnifiedEntryHarnessInstalls;
}

export interface UnifiedEntryFoldedConnector {
  readonly displayName: string;
  readonly connected: boolean;
}

export interface UnifiedEntryIntegration {
  readonly curatedKey: string;
  readonly plugin?: UnifiedEntryFoldedPlugin;
  readonly mcpHarnessInstalls?: UnifiedEntryHarnessInstalls;
  readonly connector?: UnifiedEntryFoldedConnector;
  readonly connections: readonly UnifiedEntryConnection[];
}

export interface UnifiedEntryStandIn extends PluginStandInCandidate {
  readonly harnesses: readonly HarnessCompatibilityHarness[];
}

export function pluginStandInCandidate(
  standIn: UnifiedEntryStandIn,
): PluginStandInCandidate {
  return {
    endpoint: standIn.endpoint,
    name: standIn.name,
    ...(standIn.curatedKey !== undefined
      ? { curatedKey: standIn.curatedKey }
      : {}),
  };
}

export interface UnifiedEntryRequirement {
  readonly key: string;
  readonly name: string;
  readonly entryId: string;
}

export interface UnifiedEntrySharedWith {
  audience: 'team' | 'organization';
  organizationId?: string;
  personal?: boolean;
  name?: string;
}

export interface UnifiedEntryPublicShare {
  readonly since?: string;
  readonly upToDate?: boolean;
}

export interface UnifiedEntryConnectionStatus {
  status: 'connected' | 'auth_required' | 'unreachable' | 'unknown';
  provider?: boolean;
  lastCheckedAt?: string;
  signIn?: 'connect' | 'reconnect';
  requirementUnknown?: boolean;
  disabled?: boolean;
}

export type UnifiedEntryPlacement = 'account' | 'desktop' | 'both';

export interface UnifiedEntryPluginLink {
  readonly entryId: string;
  readonly name: string;
}

export interface UnifiedEntryBundledServerRow {
  readonly serverName: string;
  readonly endpoint: string;
  readonly entryId: string;
  readonly serverId: string;
}

export interface UnifiedEntryBundledServer {
  readonly key: string;
  readonly name: string;
  readonly endpoint?: string;
  readonly entryId?: string;
}

export interface UnifiedEntryHarnessRow {
  readonly id: string;
  readonly name: string;
  readonly installation:
    | 'Installed'
    | 'Not installed'
    | 'Not supported'
    | 'Unknown until added'
    | 'Checking…';
  readonly note?: string;
  readonly failureDetail?: string;
}

export interface UnifiedEntryAlternative {
  readonly entryId: string;
  readonly label: string;
  readonly ref: UnifiedEntryRef;
  readonly marketplaceVariant?: {
    readonly provider: 'Claude' | 'Codex';
    readonly currentVersion?: string;
    readonly version?: string;
  };
  readonly copyName?: string;
  readonly installedHarnesses?: { claude?: boolean; codex?: boolean };
  readonly hasMcpServers?: boolean;
  readonly copyBase?: { readonly name: string; readonly publisher?: string };
  readonly marketplaceSourceName?: string;
  readonly state?: UnifiedEntryState;
  readonly harnessRows?: readonly UnifiedEntryHarnessRow[];
  readonly installedHarnessNames?: readonly string[];
  readonly addedWithItem?: boolean;
  readonly addsWithItem?: readonly HarnessCompatibilityHarness[];
  readonly official?: true;
}

export function entryIsBuiltIn(
  entry: Pick<UnifiedPluginEntry, 'builtIn' | 'origin' | 'kind' | 'authorName'>,
): boolean {
  if (entry.builtIn === true || entry.origin === 'built-in') return true;
  return (
    entry.origin === 'curated' &&
    (entry.kind === 'pipeline' || entry.kind === 'automation') &&
    !entry.authorName?.trim()
  );
}

export const CODEX_OFFICIAL_CATALOG_IDS: ReadonlySet<string> = new Set([
  'openai-curated',
  'openai-api-curated',
]);

export function officialMarketplaceProvider(
  marketplaceId: string,
): 'Claude' | 'Codex' | undefined {
  if (marketplaceId === 'claude-plugins-official') return 'Claude';
  if (OFFICIAL_CODEX_MARKETPLACE_IDS.has(marketplaceId)) return 'Codex';
  return undefined;
}

export function verifiedOfficialMarketplaceProvider(
  marketplace: Pick<MarketplaceInfo, 'id'> &
    Partial<Pick<MarketplaceInfo, 'sourceUrl' | 'sourceType'>>,
): 'Claude' | 'Codex' | undefined {
  const provider = officialMarketplaceProvider(marketplace.id);
  if (
    provider === 'Codex' &&
    officialMarketplaceRepository(marketplace) === undefined
  )
    return undefined;
  return provider;
}

export function marketplacePackageGroup(
  manifestName: string,
  sourceUrl: string | undefined,
): string | undefined {
  let source: string | undefined;
  if (sourceUrl) {
    try {
      const url = new URL(sourceUrl);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        const path =
          url.hostname === 'github.com'
            ? url.pathname.replace(
                /^(\/[^/]+\/[^/]+?)(?:\.git)?(?:\/tree\/[a-f0-9]{40})?(?=\/|$)/i,
                (repository: string, path: string) => path.toLowerCase(),
              )
            : url.pathname;
        source = `${url.origin.toLowerCase()}${path}`
          .replace(/\/+$/, '')
          .replace(/\.git$/, '');
      }
    } catch {}
  }
  return source === undefined
    ? undefined
    : JSON.stringify([manifestName.toLowerCase(), source]);
}

export function describeMarketplaceVariant(
  provider: 'Claude' | 'Codex',
  currentVersion: string | null | undefined,
  version: string | null | undefined,
): NonNullable<UnifiedEntryAlternative['marketplaceVariant']> {
  return {
    provider,
    currentVersion: currentVersion || undefined,
    version: version || undefined,
  };
}

export interface UnifiedEntrySharedSource {
  remoteId: string;
  fromPublicShare?: true;
  installedContentHash?: string;
  latestContentHash?: string;
  sharedBy?: string;
  updatedAt?: string;
  latestItemCounts?: { skills: number; plugins: number };
}

export interface UnifiedWorkflowFacets {
  readonly triggerText?: string;
  readonly triggers?: readonly UnifiedWorkflowTrigger[];
  readonly schedule?: UnifiedWorkflowSchedule;
  readonly summary?: string;
  readonly stepCount?: number;
  readonly sourceText?: string;
  readonly sourceIsPerson?: boolean;
  readonly lastRun?: WorkflowLastRun | null;
  readonly enabled?: boolean;
  readonly runnable?: boolean;
  readonly readonly?: boolean;
  readonly runUnavailableLabel?: string;
}

export type UnifiedWorkflowTriggerKind =
  | 'schedule'
  | 'once'
  | 'manual'
  | 'plan-approved'
  | 'task-ready'
  | 'workflow';

export interface UnifiedWorkflowTrigger {
  readonly kind: UnifiedWorkflowTriggerKind;
  readonly label: string;
  readonly explainer: string;
}

export interface UnifiedWorkflowSchedule {
  readonly label: string;
  readonly tooltip: string;
}

export interface UnifiedEntryInstalledFrom {
  readonly sharedByName?: string;
  readonly ownerName?: string;
  readonly teamName?: string;
}

export interface UnifiedEntryIntegrationCopies {
  readonly memberIds: readonly string[];
  readonly installed?: {
    readonly harness?: HarnessCompatibilityHarness;
    readonly moreCount: number;
  };
  readonly attentionCopyId?: string;
}

export interface UnifiedEntryHarnessInstalls {
  readonly installed: readonly HarnessCompatibilityHarness[];
  readonly failed: readonly UnifiedEntryHarnessInstallFailure[];
  readonly records?: readonly UnifiedEntryHarnessRecord[];
}

export type UnifiedEntryHarnessRecord = {
  readonly harnesses: readonly HarnessCompatibilityHarness[];
} & (
  | {
      readonly serverId: string;
      readonly configId: string;
      readonly item?: undefined;
    }
  | {
      readonly serverId?: undefined;
      readonly configId?: undefined;
      readonly item: HarnessInstallItemRef;
    }
);

export type UnifiedEntryHarnessInstallFailure = {
  readonly harness: HarnessCompatibilityHarness;
  readonly reason: string;
  readonly outsideChange?: 'changed' | 'removed';
} & (
  | {
      readonly serverId: string;
      readonly item?: undefined;
    }
  | {
      readonly serverId?: undefined;
      readonly item: HarnessInstallItemRef;
    }
);

export interface UnifiedPluginEntry {
  id: string;
  kind: UnifiedEntryKind;
  origin: UnifiedEntryOrigin;
  name: string;
  description: string;
  logoUrl?: string;
  bundledLogo?: string;
  brandMark?: boolean;
  categories: string[];
  authorName?: string;
  typeLabel?: string;
  sourceLabel?: string;
  marketplaceSourceName?: string;
  sharedSourceProvider?: 'Claude' | 'Codex';
  ownershipLabel?: string;
  providedBy?: {
    readonly organizationName?: string;
    readonly projects: readonly string[];
    readonly ownInstall: boolean;
  };
  sharedWith?: UnifiedEntrySharedWith;
  availabilityLabel?: string;
  components: {
    skills: number;
    mcpServers: number;
    commands: number;
    agents: number;
    plugins?: number;
  };
  providerSupport: { claude: boolean; codex: boolean };
  harnessCompatibility?: HarnessCompatibility;
  marketplaceGroup?: string;
  marketplaceProvider?: 'Claude' | 'Codex';
  marketplaceProviders?: readonly ('Claude' | 'Codex')[];
  marketplaceListings?: readonly UnifiedPluginEntry[];
  marketplaceVersion?: string;
  browseInstallAvailable?: boolean;
  state: UnifiedEntryState;
  updateAvailable?: boolean;
  version?: string;
  latestVersion?: string;
  sharedSince?: string;
  sharedSource?: UnifiedEntrySharedSource;
  collectionProvenanceUnknown?: boolean;
  collectionRevision?: string;
  publicShare?: UnifiedEntryPublicShare;
  pendingSignIns?: number;
  installedHarnesses?: { claude?: boolean; codex?: boolean };
  harnessInstalls?: UnifiedEntryHarnessInstalls;
  companionLinks?: readonly string[];
  companionOwnerKey?: string;
  harnessRows?: readonly UnifiedEntryHarnessRow[];
  installedHarnessNames?: readonly string[];
  builtIn?: boolean;
  custom?: boolean;
  installedFrom?: UnifiedEntryInstalledFrom;
  copyOfSharedWithViewer?: {
    readonly shareEntryId: string;
    readonly sharedSince: string;
  };
  shareUpdateAvailable?: boolean;
  editedAt?: string;
  ownedByViewer?: boolean;
  isShared?: boolean;
  installedEntryId?: string;
  surface?: UnifiedEntrySurface;
  connection?: UnifiedEntryConnectionStatus;
  aggregateConnection?: UnifiedEntryConnectionStatus;
  placement?: UnifiedEntryPlacement;
  mcpTargetCount?: number;
  accountProxyMcp?: true;
  curatedManagedConnection?: true;
  curatedRecommended?: true;
  recommended: boolean;
  catalogSortOrder?: number;
  pipeline?: UnifiedPipelineFacets;
  workflow?: UnifiedWorkflowFacets;
  integration?: UnifiedEntryIntegration;
  requirements?: readonly UnifiedEntryRequirement[];
  bundledBy?: UnifiedEntryPluginLink;
  installedVia?: UnifiedEntryPluginLink;
  alsoAvailableFrom?: readonly UnifiedEntryAlternative[];
  bundledServerRows?: readonly UnifiedEntryBundledServerRow[];
  bundledServers?: readonly UnifiedEntryBundledServer[];
  bundledSkillNames?: readonly string[];
  pluginServerResult?: true;
  integrationKey?: string;
  publisherDerived?: true;
  derivedPublisher?: string;
  derivedLogoUrl?: string;
  siteUrl?: string;
  logoDerived?: true;
  integrationEndpoint?: string;
  chatGptAppStandIn?: UnifiedEntryStandIn;
  integrationCopies?: UnifiedEntryIntegrationCopies;
  installedAt?: string;
  ref: UnifiedEntryRef;
}

export function parseProviderSourceLabel(
  label: string | undefined,
): { provider: 'Claude' | 'Codex'; rest: string } | undefined {
  const match = /^(claude|codex)(?:\s*·\s*(.+)|\s+official)$/i.exec(
    label?.trim() ?? '',
  );
  if (!match) return undefined;
  return {
    provider: match[1].toLowerCase() === 'claude' ? 'Claude' : 'Codex',
    rest: match[2]?.trim() ?? '',
  };
}

export function sourceLabelProvider(
  label: string | undefined,
): 'Claude' | 'Codex' | undefined {
  return parseProviderSourceLabel(label)?.provider;
}

export function mergeEntryHarnessInstalls(
  results: readonly UnifiedEntryHarnessInstalls[],
): UnifiedEntryHarnessInstalls | undefined {
  if (results.length === 0) return undefined;
  const installed = new Set(results.flatMap((result) => result.installed));
  const failed = new Map<
    HarnessCompatibilityHarness,
    UnifiedEntryHarnessInstallFailure
  >();
  const failures = results.flatMap((result) => result.failed);
  for (const failure of failures)
    if (failure.outsideChange !== undefined && !failed.has(failure.harness))
      failed.set(failure.harness, failure);
  for (const failure of failures)
    if (!installed.has(failure.harness) && !failed.has(failure.harness))
      failed.set(failure.harness, failure);
  const records = results.flatMap((result) => result.records ?? []);
  return {
    installed: ITEM_INSTALL_HARNESSES.filter((harness) =>
      installed.has(harness),
    ),
    failed: ITEM_INSTALL_HARNESSES.flatMap(
      (harness) => failed.get(harness) ?? [],
    ),
    ...(records.length > 0 ? { records } : {}),
  };
}
