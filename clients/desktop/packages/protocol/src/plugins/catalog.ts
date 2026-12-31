import type { ResourceOwner } from '../resource-owner';
import type { HarnessCompatibility } from './harness-compatibility';
import type { ItemHarnessInstalls } from './harness-installs';

export const BUILTIN_PLUGIN_MARKETPLACE_ID = 'builtin/app';

export const BUILTIN_PLUGIN_MARKETPLACE_SOURCE_URL = 'builtin:app';

export function isBuiltInPluginMarketplaceId(id: string): boolean {
  return id === BUILTIN_PLUGIN_MARKETPLACE_ID;
}

export const CURATED_PLUGIN_MARKETPLACE_ID = 'curated/cloud';

const SYSTEM_CATALOG_GITHUB_REPOS: ReadonlyMap<string, string> = new Map([
  ['claude-plugins-official', 'anthropics/claude-plugins-official'],
  ['anthropic-skills', 'anthropics/skills'],
  ['openai-curated', 'openai/plugins'],
]);

export function systemCatalogGithubRepo(catalogId: string): string | undefined {
  return SYSTEM_CATALOG_GITHUB_REPOS.get(catalogId);
}

export const CURATED_PLUGIN_MARKETPLACE_SOURCE_URL = 'curated:cloud';

export function isCuratedPluginMarketplaceId(id: string): boolean {
  return id === CURATED_PLUGIN_MARKETPLACE_ID;
}

export interface PluginSkillInfo {
  name: string;
  description: string;
  path: string;
  userInvocable?: boolean;
}

export interface PluginAgentInfo {
  name: string;
  description: string;
  filePath: string;
}

export interface PluginCommandInfo {
  name: string;
  description: string;
  filePath: string;
}

export interface PluginAppInfo {
  name: string;
  description: string;
  filePath: string;
}

export interface PluginComponentContent {
  frontmatter: Record<string, unknown>;
  body: string;
}

export interface PluginHookInfo {
  event: string;
  matcher?: string;
  hookType: string;
  async?: boolean;
  command?: string;
}

export interface PluginModInfo {
  module: string;
  hooksFile: string;
}

export interface PluginMcpServerInfo {
  name: string;
  type: 'command' | 'http';
  command?: string;
  args?: string[];
  url?: string;
}

export interface PluginLspServerInfo {
  name: string;
  command: string;
  args?: string[];
  languages?: string[];
}

export interface PluginDetails {
  skills: PluginSkillInfo[];
  agents: PluginAgentInfo[];
  commands: PluginCommandInfo[];
  apps?: PluginAppInfo[];
  hooks: PluginHookInfo[];
  mods?: PluginModInfo[];
  mcpServers: PluginMcpServerInfo[];
  lspServers: PluginLspServerInfo[];
  hasReadme: boolean;
  rootApp?: boolean;
  scanGaps?: true;
}

export type PluginProvider = 'claude' | 'codex';

export type PluginProviderState = 'valid' | 'invalid';

export type CodexPluginSupportMode = 'native' | 'compat' | 'none';

export interface MarketplaceProviderStatus {
  provider: PluginProvider;
  state: PluginProviderState;
  accepted: boolean;
  pluginCount: number;
  lastCheckedAt: string;
  error?: string;
  marketplaceName?: string;
  marketplacePath?: string;
  installLocation?: string;
  structurallyInvalidAtRevision?: string;
}

export interface PluginProviderSupport {
  claude: 'native' | 'none';
  codex: CodexPluginSupportMode;
}

export interface MarketplacePluginExternalSource {
  source?: string;
  url?: string;
  sha?: string;
}

export interface PluginCopyProvenance {
  sourceUrl: string;
  sourceIdentityComplete?: boolean;
  commit?: string;
  manifestRequired?: boolean;
  installedAt: string;
  marketplaceEntryName?: string;
  installedName?: string;
  reinstalled?: boolean;
  remoteSourceRestricted?: boolean;
}

export interface PluginProviderFacet {
  provider: PluginProvider;
  mode: 'native' | 'compat';
  name: string;
  displayName?: string;
  description?: string;
  version?: string;
  author?: string;
  category?: string;
  homepage?: string;
  logoUrl?: string;
  installLocation: string;
  sourcePath: string;
  marketplacePath?: string;
  externalSource?: MarketplacePluginExternalSource;
  cachePath?: string;
  cachedAt?: string;
  provenance?: PluginCopyProvenance;
  sourceChanged?: boolean;
  details?: PluginDetails | null;
}

export interface BuiltInProviderInstallStatus {
  available: boolean;
  installed: boolean;
  enabled?: boolean;
  version?: string;
  installPath?: string;
  error?: string;
  installError?: string;
}

export interface BuiltInPluginInstallStatus {
  claude?: BuiltInProviderInstallStatus;
  codex?: BuiltInProviderInstallStatus;
  checkedAt: string;
}

export interface PluginInfo {
  harnessCompatibility?: HarnessCompatibility;
  harnessInstalls?: ItemHarnessInstalls;
  parked?: boolean;
  tryNowPrompt?: string;
  owner?: ResourceOwner;
  name: string;
  displayName?: string;
  description?: string;
  version?: string;
  author?: string;
  category?: string;
  homepage?: string;
  logoUrl?: string;
  sourcePath: string;
  marketplaceId: string;
  details?: PluginDetails | null;
  builtIn?: boolean;
  curated?: boolean;
  recommended?: boolean;
  globalInstallStatus?: BuiltInPluginInstallStatus;
  externalSource?: MarketplacePluginExternalSource;
  cachePath?: string;
  cachedAt?: string;
  provenance?: PluginCopyProvenance;
  sourceChanged?: boolean;

  providerSupport: PluginProviderSupport;

  facets: {
    claude?: PluginProviderFacet;
    codex?: PluginProviderFacet;
    codexCompatibility?: PluginProviderFacet;
  };
  codexCompatDisabled?: boolean;
}

export type MarketplaceSourceType =
  | 'github'
  | 'builtin'
  | 'curated'
  | (string & {});

export const CODEX_PINNED_MARKETPLACE_REMOVE_REASON =
  "This marketplace is pinned for items installed from a share, so it can't be removed.";

export interface MarketplaceInfo {
  owner?: ResourceOwner;
  id: string;
  name: string;
  description?: string;
  ownerName?: string;
  sourceType: MarketplaceSourceType;
  sourceUrl: string;
  builtIn?: boolean;
  curated?: boolean;
  removable?: boolean;
  codexPinned?: true;
  installLocation: string;
  lastUpdated?: string;
  pluginCount: number;
  plugins: PluginInfo[];

  providerStatus: {
    claude: MarketplaceProviderStatus;
    codex: MarketplaceProviderStatus;
  };
  validProviders: PluginProvider[];
}
