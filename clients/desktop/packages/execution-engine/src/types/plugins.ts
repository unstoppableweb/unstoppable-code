import type {
  InstallItemForHarnessesRequest,
  ItemHarnessInstalls,
  RetryItemHarnessInstallRequest,
  ListSharedPluginsRequest,
  ListSharedPluginsResponse,
  MarketplaceInfo,
  MarketplaceProviderStatus,
  PluginComponentContent,
  PluginDetails,
  PluginInfo,
  PluginProvider,
  SharedPluginCreateRequest,
  SharedPluginDeleteRequest,
  SharedPluginDetail,
  SharedPluginGetRequest,
  SharedPluginPublicShareInfo,
  SharedPluginUpdateRequest,
} from '@canopy/protocol/plugins';
import type { IPCResult, IPCResultWithAppError } from './pipeline';
import type {
  PluginManifestPreviewResult,
  ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { ChatTabPluginSelections } from '../execution-types';
import type { InvocableInventoryEnableRef } from './invocable-inventory';
import type { PipelinePackageAnalysisSummary } from './pipeline';

export interface AnalyzeSharedPluginReferenceRequest {
  ref: ShareablePluginRef;
}

export interface ResolvePortablePluginRefsRequest {
  refs: ShareablePluginRef[];
  providerType?:
    | 'claude'
    | 'codex'
    | 'ollama'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
}

export interface ResolvePortablePluginRefsResponse {
  selections: ChatTabPluginSelections;
  unresolved: Array<{
    ref: ShareablePluginRef;
    displayName: string;
    displaySource: string;
  }>;
}

export interface ResolvePortableEnableRefRequest {
  enableRef: InvocableInventoryEnableRef;
  providerType?:
    | 'claude'
    | 'codex'
    | 'ollama'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode';
}

export type {
  BuiltInPluginInstallStatus,
  BuiltInProviderInstallStatus,
  CodexPluginSupportMode,
  MarketplaceInfo,
  MarketplacePluginExternalSource,
  MarketplaceProviderStatus,
  MarketplaceSourceType,
  PluginAgentInfo,
  PluginAppInfo,
  PluginCommandInfo,
  PluginComponentContent,
  PluginDetails,
  PluginHookInfo,
  PluginInfo,
  PluginLspServerInfo,
  PluginMcpServerInfo,
  PluginProvider,
  PluginProviderFacet,
  PluginProviderState,
  PluginProviderSupport,
  PluginSkillInfo,
  ListSharedPluginsRequest,
  ListSharedPluginsResponse,
  SharedPluginCreateRequest,
  SharedPluginDeleteRequest,
  SharedPluginDetail,
  SharedPluginGetRequest,
  SharedPluginPublicShareInfo,
  SharedPluginUpdateRequest,
  SharedPluginSummary,
} from '@canopy/protocol/plugins';

export {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  BUILTIN_PLUGIN_MARKETPLACE_SOURCE_URL,
  CURATED_PLUGIN_MARKETPLACE_ID,
  CURATED_PLUGIN_MARKETPLACE_SOURCE_URL,
  isBuiltInPluginMarketplaceId,
  isCuratedPluginMarketplaceId,
} from '@canopy/protocol/plugins';

export type ManagedMcpServerKind = 'dynamic' | 'proxy' | 'plugin';

export interface KnownMarketplaceEntry {
  source: {
    source: string;
    repo?: string;
    url?: string;
  };
  installLocation: string;
  lastUpdated: string;
  autoUpdate?: boolean;
}

export type KnownMarketplacesFile = Record<string, KnownMarketplaceEntry>;

export interface MarketplaceManifest {
  name?: string;
  description?: string;
  owner?: { name?: string };
  plugins: MarketplacePluginEntry[];
}

export interface MarketplacePluginEntry {
  tryNowPrompt?: string;
  name: string;
  displayName?: string;
  description?: string;
  version?: string;
  source: string | { source?: string; url?: string; sha?: string };
  category?: string;
  author?: { name: string; email?: string };
  homepage?: string;
  recommended?: boolean;
}

export interface PluginManifest {
  name?: string;
  version?: string;
  author?: { name: string; email?: string };
  description?: string;
  homepage?: string;
  skills?: string | string[];
  agents?: string | string[];
  commands?: string | string[];
  apps?: string | string[];
  hooks?: string | string[] | Record<string, unknown>;
  mcpServers?: string | string[] | Record<string, unknown>;
  lspServers?: string | string[] | Record<string, unknown>;
}

export interface PluginsCache {
  version: 2;
  lastRefreshed: string;
  lastProviderRefreshAt?: string;
  marketplaces: MarketplaceInfo[];
}

export interface PluginInfoV1 {
  name: string;
  description: string;
  version: string;
  author: string;
  category: string;
  homepage: string;
  sourcePath: string;
  marketplaceId: string;
  details: PluginDetails | null;
  externalSource: { url?: string; sha?: string } | null;
  cachePath: string | null;
  cachedAt: string | null;
}

export interface MarketplaceInfoV1 {
  id: string;
  name: string;
  description: string;
  sourceType: string;
  sourceUrl: string;
  installLocation: string;
  lastUpdated: string;
  pluginCount: number;
  plugins: PluginInfoV1[];
}

export interface PluginsCacheV1 {
  version: 1;
  lastRefreshed: string;
  marketplaces: MarketplaceInfoV1[];
}

export type AnyPluginsCache = PluginsCache | PluginsCacheV1;

export interface MarketplaceRegistrationResult {
  marketplace: MarketplaceInfo;
  providerOutcomes: {
    claude: MarketplaceProviderStatus;
    codex: MarketplaceProviderStatus;
  };
  warnings?: string[];
}

export interface MarketplaceRemovalResult {
  marketplace: MarketplaceInfo | null;
  removedProviders: PluginProvider[];
  providerOutcomes: {
    claude: { removed: boolean; alreadyAbsent: boolean; error?: string };
    codex: { removed: boolean; alreadyAbsent: boolean; error?: string };
  };
  selectionsIncomplete?: true;
}

export interface RemoveMarketplaceOptions {
  providers?: PluginProvider[];
}

export type MarketplaceOperationKind =
  | 'load'
  | 'refresh'
  | 'add'
  | 'update'
  | 'remove'
  | 'install-built-in-plugin';

export interface SelectedOfficialCodexListing {
  marketplacePath: string;
  marketplaceName: string;
  pluginName: string;
}

export interface InstallBuiltInPluginRequest {
  marketplaceId: string;
  pluginName: string;
  providers: PluginProvider[];
  selectedOfficialCodexListing?: SelectedOfficialCodexListing;
}

export interface InstallBuiltInPluginResult {
  plugin: PluginInfo;
  providerOutcomes: {
    claude?: { installed: boolean; error?: string };
    codex?: { installed: boolean; error?: string };
  };
}

export type MarketplaceOperationStatus = 'running' | 'complete' | 'error';

export interface MarketplaceOperationProgress {
  operation: MarketplaceOperationKind;
  status: MarketplaceOperationStatus;
  message: string;
  currentStep?: number;
  totalSteps?: number;
  marketplaceId?: string;
  repo?: string;
}

export interface PluginsAPI {
  analyzeSharedReference(
    request: AnalyzeSharedPluginReferenceRequest,
  ): Promise<IPCResult<PipelinePackageAnalysisSummary>>;
  resolvePortableRefs(
    request: ResolvePortablePluginRefsRequest,
  ): Promise<IPCResult<ResolvePortablePluginRefsResponse>>;
  resolvePortableEnableRef(
    request: ResolvePortableEnableRefRequest,
  ): Promise<IPCResult<ShareablePluginRef | null>>;
  loadMarketplaces(): Promise<IPCResult<PluginsCache>>;
  loadMarketplacesCacheOnly(): Promise<IPCResult<PluginsCache>>;
  refreshMarketplaces(
    providerUpdates?: 'always' | 'if-stale',
  ): Promise<IPCResult<PluginsCache>>;
  addMarketplace(
    repo: string,
    fromShare?: ShareablePluginRef,
  ): Promise<IPCResultWithAppError<MarketplaceRegistrationResult>>;
  updateMarketplace(
    id: string,
  ): Promise<IPCResultWithAppError<MarketplaceInfo>>;
  removeMarketplace(
    id: string,
    options?: RemoveMarketplaceOptions,
  ): Promise<IPCResultWithAppError<MarketplaceRemovalResult>>;
  readComponentContent(
    installLocation: string,
    pluginSourcePath: string,
    componentFile: string,
    mode?: 'catalog-checkout',
  ): Promise<IPCResult<PluginComponentContent & { truncated?: true }>>;
  previewManifest(
    marketplaceId: string,
    pluginName: string,
    options?: { readonly retry?: boolean; readonly revision?: string },
  ): Promise<IPCResult<PluginManifestPreviewResult>>;
  installPlugin(
    marketplaceId: string,
    pluginName: string,
    sourceUrl: string,
    fromShare?: ShareablePluginRef,
  ): Promise<IPCResultWithAppError<PluginInfo>>;
  prepareCodexCompatibilityPlugin(
    marketplaceId: string,
    pluginName: string,
  ): Promise<IPCResult<PluginInfo>>;
  setCodexCompatDisabled(
    marketplaceId: string,
    pluginName: string,
    disabled: boolean,
  ): Promise<IPCResult<PluginInfo>>;
  installBuiltInPlugin(
    request: InstallBuiltInPluginRequest,
  ): Promise<IPCResultWithAppError<InstallBuiltInPluginResult>>;
  installForHarnesses?(
    request: InstallItemForHarnessesRequest,
  ): Promise<ItemHarnessInstalls | null>;
  retryHarnessInstall?(
    request: RetryItemHarnessInstallRequest,
  ): Promise<ItemHarnessInstalls>;
  listShared(
    request: ListSharedPluginsRequest,
  ): Promise<IPCResult<ListSharedPluginsResponse>>;
  getShared(
    request: SharedPluginGetRequest,
  ): Promise<IPCResult<SharedPluginDetail>>;
  createShared(
    request: SharedPluginCreateRequest,
  ): Promise<IPCResult<SharedPluginDetail>>;
  updateShared(
    request: SharedPluginUpdateRequest,
  ): Promise<IPCResult<SharedPluginDetail>>;
  deleteShared(request: SharedPluginDeleteRequest): Promise<IPCResult>;
  publishPublicShare(
    remoteId: string,
  ): Promise<IPCResult<SharedPluginPublicShareInfo>>;
  revokePublicShare(remoteId: string): Promise<IPCResult>;
  onMarketplaceOperationProgress(
    callback: (progress: MarketplaceOperationProgress) => void,
  ): () => void;
}
