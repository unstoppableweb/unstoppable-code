import type {
  McpHttpAuthHandler,
  McpServerConfigData,
  McpServerDefinitionData,
} from '@canopy/protocol/mcp-servers';
import type {
  MarketplaceInfo,
  MarketplaceProviderStatus,
} from '@canopy/protocol/plugins';
import { createHash } from 'node:crypto';
import {
  CATALOG_MATERIALIZATION_ID_PREFIX,
  catalogMaterializationFingerprintInput,
  catalogMaterializationIdInput,
  catalogSelectionRefsOf,
  type CanopyWorkspaceScope,
  type CatalogMaterializationItemDescriptor,
  type CatalogPluginHarness,
  type CatalogPluginHarnesses,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type {
  ChatTabPluginSelections,
  PluginSelectionTombstones,
} from '@canopy/protocol/plugins/selections';
import type {
  RemoteControlPluginCatalogCollection,
  RemoteControlPluginCatalogMcpServer,
  RemoteControlPluginCatalogPlugin,
  RemoteControlPluginCatalogSkill,
} from '@canopy/protocol/remote-control/shell';
import { normalizePluginSelectionTombstones } from '../workspace/plugin-selection-tombstones';

import type {
  CanopyCallerDescriptor,
  CatalogEntry,
  CatalogSelectionRefs,
  CatalogSource,
} from '@canopy/protocol/canopy-core';

export type CatalogSelectionScope =
  | { kind: 'global' }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'chat'; workspaceId: string; worktreeId: string; chatId: string };

export interface CatalogSelectionRead {
  revision: number;
  selections: CatalogSelectionRefs;
  tombstones: CatalogSelectionRefs | null;
  offered?: CatalogSelectionRefs;
}

export interface CatalogSnapshotRead {
  entries: CatalogEntry[];
  refs: CatalogSelectionRefs;
  unreadableKinds?: CatalogEntry['kind'][];
}

export type CatalogSourceRecord = CatalogSource;

export interface CatalogRefreshPlan {
  operationId: string;
  mode: 'scan' | 'update_then_scan';
  all: boolean;
  updateSourceIds: readonly string[];
  scanOnlySourceIds: readonly string[];
  failClosed?: boolean;
}

export interface CatalogRefreshOutcome {
  refreshed: string[];
  failed: string[];
}

export interface CatalogPluginTarget {
  entryId: string;
  marketplaceId: string;
  pluginName: string;
  install: 'managed' | 'external' | 'none';
}

export interface CatalogPublication {
  publicationId: string;
  remoteEntryId: string;
  revision: string;
}

export interface CatalogPublishOptions {
  expectedAccountId?: string;
}

export interface CatalogPublishPackage {
  analysisId: string;
  selectedOptionalResourceIds: readonly string[];
  keepInStep: boolean;
}

export interface CatalogPluginInstallOutcome {
  installed: ('claude' | 'codex')[];
  failed: ('claude' | 'codex')[];
}

export interface CoreCatalogHost {
  snapshot(): Promise<CatalogSnapshotRead>;
  readSelection(scope: CatalogSelectionScope): Promise<CatalogSelectionRead>;
  replaceGlobalSelection(
    expectedRevision: number,
    refs: CatalogSelectionRefs,
  ): Promise<{ outcome: 'replaced' | 'conflict'; read: CatalogSelectionRead }>;
  replaceWorkspaceSelection(request: {
    workspaceId: string;
    expectedRevision: number;
    refs: CatalogSelectionRefs;
    idempotencyKey: string;
    caller: CanopyCallerDescriptor;
    pluginDefaultsPreimage?: string | undefined;
  }): Promise<CatalogSelectionRead>;
  listSources(): Promise<CatalogSourceRecord[]>;
  addGitSource(
    repository: string,
    options?: {
      readonly idempotencyKey?: string;
      readonly reconcile?: boolean;
      readonly failClosed?: boolean;
    },
  ): Promise<CatalogSourceRecord>;
  deleteSource(request: {
    sourceId: string;
    providers: readonly ('claude' | 'codex')[];
    failClosed?: boolean;
    guard: (
      current: CatalogSourceRecord | null,
    ) => 'proceed' | 'conflict' | 'absent' | 'builtin';
  }): Promise<{
    removedProviders: ('claude' | 'codex')[];
    alreadyAbsent: boolean;
  }>;
  refreshSources(plan: CatalogRefreshPlan): Promise<CatalogRefreshOutcome>;
  findPlugin(entryId: string): Promise<CatalogPluginTarget | null>;
  installPlugin(
    target: CatalogPluginTarget,
    providers: readonly ('claude' | 'codex')[],
  ): Promise<CatalogPluginInstallOutcome>;
  publishPlugin?(
    target: CatalogPluginTarget,
    options?: CatalogPublishOptions,
  ): Promise<CatalogPublication>;
  publishSkill?(
    entryId: string,
    pkg: CatalogPublishPackage,
    options?: CatalogPublishOptions,
  ): Promise<CatalogPublication>;
  publishPluginPackage?(
    target: CatalogPluginTarget,
    pkg: CatalogPublishPackage,
    options?: CatalogPublishOptions,
  ): Promise<CatalogPublication>;
  unpublishSkill?(
    publicationId: string,
    expectedRemoteVersion: string | null,
  ): Promise<void>;
}

function defineCause(error: Error, cause: unknown): void {
  if (cause !== undefined)
    Object.defineProperty(error, 'cause', {
      value: cause,
      writable: true,
      configurable: true,
    });
}

export class CatalogSelectionNotFoundError extends Error {
  readonly code = 'CATALOG_SELECTION_NOT_FOUND';
  constructor() {
    super('The selection was not found.');
    this.name = 'CatalogSelectionNotFoundError';
  }
}

export class CatalogSelectionUnavailableError extends Error {
  readonly code = 'CATALOG_SELECTION_UNAVAILABLE';
  declare readonly cause?: unknown;
  constructor(cause?: unknown) {
    super('This selection cannot be read right now.');
    this.name = 'CatalogSelectionUnavailableError';
    defineCause(this, cause);
  }
}

export type CatalogHostRefusal =
  | 'source-invalid'
  | 'source-provider-rejected'
  | 'source-not-found'
  | 'source-provider-failed'
  | 'source-builtin'
  | 'source-conflict'
  | 'plugin-not-found'
  | 'plugin-not-installable'
  | 'plugin-source-rejected'
  | 'plugin-uninstall-pending'
  | 'plugin-install-failed'
  | 'publish-source-unsupported'
  | 'publish-remote-unavailable'
  | 'publish-revision-moved'
  | 'publish-entry-not-found'
  | 'publish-package-stale'
  | 'publish-package-blocked'
  | 'publish-secret-detected'
  | 'publish-audience-wider'
  | 'publish-name-taken'
  | 'publish-account-mismatch'
  | 'unpublish-not-found'
  | 'unpublish-shared'
  | 'unpublish-version-moved'
  | 'workspace-revision-conflict'
  | 'workspace-not-found'
  | 'workspace-unavailable'
  | 'workspace-key-reused'
  | 'workspace-in-progress'
  | 'workspace-recovery-required'
  | 'workspace-outcome-expired';

export class CatalogHostRefusedError extends Error {
  declare readonly cause?: unknown;
  constructor(
    readonly refusal: CatalogHostRefusal,
    cause?: unknown,
  ) {
    super('The catalog host refused this change.');
    this.name = 'CatalogHostRefusedError';
    defineCause(this, cause);
  }
}

const sha256Hex = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

export function catalogContentRevision(value: unknown): number {
  return Number.parseInt(sha256Hex(stableStringify(value)).slice(0, 13), 16);
}

export function catalogSha256(value: unknown): string {
  return `sha256:${sha256Hex(stableStringify(value))}`;
}

export function catalogMaterializationIdentity(
  items: readonly CatalogMaterializationItemDescriptor[],
  scope: CanopyWorkspaceScope,
): { fingerprint: string; materializationId: string } {
  const fingerprint = `sha256:${sha256Hex(catalogMaterializationFingerprintInput(items))}`;
  return {
    fingerprint,
    materializationId: `${CATALOG_MATERIALIZATION_ID_PREFIX}${sha256Hex(catalogMaterializationIdInput(fingerprint, scope))}`,
  };
}

const DISPLAY_NAME_MAX = 256;

const LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME = 'canopy-chat-plugins';

export function isLegacyCodexChatPluginMarketplace(marketplace: {
  id?: string;
  name?: string;
  sourceUrl?: string;
  providerStatus?: { codex?: { marketplaceName?: string } };
}): boolean {
  return (
    marketplace.id === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.name === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.sourceUrl === LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME ||
    marketplace.providerStatus?.codex?.marketplaceName ===
      LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME
  );
}

export type GitHubRepositoryParser = (sourceUrl: string) => string | null;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

function latestCheck(marketplace: MarketplaceInfo): string | null {
  const stamps = [
    marketplace.providerStatus.claude.lastCheckedAt,
    marketplace.providerStatus.codex.lastCheckedAt,
  ].filter((stamp): stamp is string => Boolean(stamp));
  return stamps.length === 0 ? null : (stamps.sort().reverse()[0] ?? null);
}

const pickStatus = ({
  state,
  accepted,
  pluginCount,
  lastCheckedAt,
}: MarketplaceProviderStatus): Pick<
  MarketplaceProviderStatus,
  'state' | 'accepted' | 'pluginCount' | 'lastCheckedAt'
> => ({ state, accepted, pluginCount, lastCheckedAt });

export function marketplaceCatalogSource(
  marketplace: MarketplaceInfo,
  running: string | null,
  parseGitHubRepo: GitHubRepositoryParser,
): CatalogSourceRecord | null {
  const repository =
    marketplace.sourceType === 'github'
      ? parseGitHubRepo(marketplace.sourceUrl)
      : null;
  const locator: CatalogSourceRecord['locator'] | null =
    marketplace.builtIn === true
      ? { kind: 'builtin', builtinId: marketplace.id }
      : marketplace.curated === true
        ? { kind: 'curated', catalogId: marketplace.id }
        : repository
          ? { kind: 'git', repository, ref: null }
          : null;
  if (!locator) return null;
  const accepted = (['claude', 'codex'] as const).filter(
    (provider) => marketplace.providerStatus[provider].accepted,
  );
  const enabled = marketplace.validProviders.length > 0;
  const checked = latestCheck(marketplace);
  const lastRefresh: CatalogSourceRecord['lastRefresh'] =
    running !== null
      ? {
          state: 'running',
          operationId: running,
          completedAt: null,
          errorCode: null,
        }
      : checked === null
        ? { state: 'never' }
        : {
            state: enabled ? 'succeeded' : 'failed',
            operationId: null,
            completedAt: checked,
            errorCode: enabled ? null : 'core.catalog.sourceProviderRejected',
          };
  return {
    sourceId: marketplace.id,
    displayName: clip(marketplace.name || marketplace.id, DISPLAY_NAME_MAX),
    locator,
    providers: accepted.length > 0 ? accepted : ['claude', 'codex'],
    enabled,
    revision: catalogContentRevision({
      id: marketplace.id,
      sourceType: marketplace.sourceType,
      sourceUrl: marketplace.sourceUrl,
      builtIn: marketplace.builtIn === true,
      curated: marketplace.curated === true,
      lastUpdated: marketplace.lastUpdated ?? null,
      providers: {
        claude: pickStatus(marketplace.providerStatus.claude),
        codex: pickStatus(marketplace.providerStatus.codex),
      },
      plugins: marketplace.plugins
        .map((plugin) => [plugin.name, plugin.version ?? null])
        .sort(),
    }),
    lastRefresh,
  };
}

export interface McpToolsSourceFingerprintAccountConnection {
  readonly id?: string;
  readonly routeId?: string;
  readonly enabledTools?: readonly string[] | null;
  readonly enabled?: boolean;
}

export interface McpAccountConnectionLookupTarget {
  readonly curatedKey?: string;
  readonly accountConnectionId?: string;
  readonly configId?: string;
}

export type FindMcpAccountConnection = (
  target: McpAccountConnectionLookupTarget,
  signal?: AbortSignal,
) => Promise<McpToolsSourceFingerprintAccountConnection | undefined>;

export interface ComputeMcpToolsSourceFingerprintInput {
  readonly definition: Pick<
    McpServerDefinitionData,
    | 'type'
    | 'command'
    | 'args'
    | 'url'
    | 'headers'
    | 'oauth'
    | 'httpAuthHandler'
    | 'curated'
    | 'updatedAt'
  >;
  readonly config: Pick<
    McpServerConfigData,
    'id' | 'enabled' | 'envVars' | 'extraArgs' | 'extraHeaders' | 'authToken'
  >;
  readonly oauthRevision: string;
  readonly handler: McpHttpAuthHandler;
  readonly accountConnectionId?: string;
  readonly connection?: McpToolsSourceFingerprintAccountConnection;
}

export const MCP_TOOLS_SOURCE_FINGERPRINT_PREFIX = 'v2:';

export function withoutLegacyMcpToolsCacheEntries<
  T extends { readonly sourceFingerprint?: string },
>(entries: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(entries).filter(
      ([, entry]) =>
        entry.sourceFingerprint === undefined ||
        entry.sourceFingerprint.startsWith(MCP_TOOLS_SOURCE_FINGERPRINT_PREFIX),
    ),
  );
}

function sortedKeys(
  record: Readonly<Record<string, unknown>> | undefined,
): string[] | undefined {
  return record === undefined ? undefined : Object.keys(record).sort();
}

export function computeMcpToolsSourceFingerprint(
  input: ComputeMcpToolsSourceFingerprintInput,
): string {
  const {
    definition,
    config,
    oauthRevision,
    handler,
    accountConnectionId,
    connection,
  } = input;
  const oauth = definition.oauth;
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        definition: {
          type: definition.type,
          command: definition.command,
          args: definition.args,
          url: definition.url,
          headerKeys: sortedKeys(definition.headers),
          oauth:
            oauth === undefined
              ? undefined
              : {
                  clientId: oauth.clientId,
                  clientSecret: oauth.clientSecret !== undefined,
                  callbackPort: oauth.callbackPort,
                  vendorRegisteredRedirect: oauth.vendorRegisteredRedirect,
                  authorizationUrl: oauth.authorizationUrl,
                  tokenUrl: oauth.tokenUrl,
                  scopes: oauth.scopes,
                  audience: oauth.audience,
                  usePkce: oauth.usePkce,
                },
          httpAuthHandler: definition.httpAuthHandler,
          updatedAt: definition.updatedAt,
        },
        config: {
          enabled: config.enabled,
          envVarKeys: sortedKeys(config.envVars),
          extraArgs: config.extraArgs,
          extraHeaderKeys: sortedKeys(config.extraHeaders),
          authToken: config.authToken !== undefined,
        },
        oauthRevision,
        handler,
        ...(handler === 'account'
          ? {
              account: {
                accountConnectionId,
                curatedKey: definition.curated?.key,
                configId: config.id,
                connectionId: connection?.id,
                routeId: connection?.routeId,
                enabledTools: connection?.enabledTools,
                enabled: connection?.enabled,
              },
            }
          : {}),
      }),
    )
    .digest('hex');
  return `${MCP_TOOLS_SOURCE_FINGERPRINT_PREFIX}${digest}`;
}

export function computeMcpAccountConnectionRevision(
  connection: McpToolsSourceFingerprintAccountConnection,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        connectionId: connection.id,
        routeId: connection.routeId,
        enabledTools: connection.enabledTools,
        enabled: connection.enabled,
      }),
    )
    .digest('hex');
}

export const CATALOG_READ_SELECTION_PEER_GRANT =
  'core.catalog.selection.peer' as const;

export type CatalogConnectorScope =
  | {
      readonly kind: 'org-project';
      readonly organizationId: string;
      readonly orgProjectId: string;
    }
  | { readonly kind: 'org-workspace'; readonly organizationId?: string }
  | { readonly kind: 'personal' };

export type CatalogConnectorScopeOwnership =
  | {
      readonly authority: 'ok';
      readonly owner?: {
        readonly type: 'organization';
        readonly organizationId: string;
        readonly projectId?: string;
      };
    }
  | { readonly authority: 'absent' | 'unreadable' };

export interface CatalogAllowedOrganizationItems {
  readonly organizationId: string;
  readonly selections: ChatTabPluginSelections;
}

export interface CatalogOrganizationLayer {
  readonly layer: ChatTabPluginSelections;
  readonly allowed: CatalogAllowedOrganizationItems;
}

export interface CatalogChatSelectionLayers {
  local: ChatTabPluginSelections | undefined;
  projectDefaults?: ChatTabPluginSelections;
  global?: ChatTabPluginSelections;
  projectTombstones?: PluginSelectionTombstones;
  chatTombstones?: PluginSelectionTombstones;
  connectorScope?: CatalogConnectorScope;
  organization?: ChatTabPluginSelections;
  allowedOrganizationItems?: CatalogAllowedOrganizationItems;
}

export interface CatalogSelectionPolicy {
  normalizePluginSelections(value: unknown): ChatTabPluginSelections;
  chatSurfaceUsesGlobalPluginDefaults(workspaceId: string): boolean;
  chatInheritsProjectDefaults(
    tab: { inheritedPluginDefaultsVersion?: number } | undefined,
  ): boolean;
  connectorScopeForOwnership(
    read: CatalogConnectorScopeOwnership,
  ): CatalogConnectorScope;
  effectiveChatPluginSelections(
    input: CatalogChatSelectionLayers,
  ): ChatTabPluginSelections;
  withOnlyAllowedOrganizationRefs(
    selections: ChatTabPluginSelections,
    allowed: CatalogAllowedOrganizationItems | undefined,
  ): { selections: ChatTabPluginSelections };
  isOrganizationSkillSourceId(sourceId: string): boolean;
  pluginSelectionsEqual(
    a: ChatTabPluginSelections | undefined,
    b: ChatTabPluginSelections | undefined,
  ): boolean;
}

export interface CatalogPluginFacts {
  description: string;
  harnesses: CatalogPluginHarnesses;
}

export interface CatalogSnapshotSources {
  skills: readonly RemoteControlPluginCatalogSkill[];
  plugins: readonly RemoteControlPluginCatalogPlugin[];
  pluginFacts: ReadonlyMap<string, CatalogPluginFacts>;
  mcpServers: readonly RemoteControlPluginCatalogMcpServer[];
  collections: readonly RemoteControlPluginCatalogCollection[] | null;
}

export interface CatalogSelectionPreferences {
  globalPluginSelections?: ChatTabPluginSelections;
}

export interface CatalogSelectionWorkspaceConfig {
  defaultPluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  owner?: {
    readonly type: 'organization';
    readonly organizationId: string;
    readonly projectId?: string;
  };
}

export interface CatalogSelectionChatTab {
  id: string;
  pluginSelections?: ChatTabPluginSelections;
  disabledGlobalPluginSelections?: PluginSelectionTombstones;
  inheritedPluginDefaultsVersion?: number;
}

export interface CatalogChatSelectionPorts<
  P extends CatalogSelectionPreferences = CatalogSelectionPreferences,
> {
  readonly policy: CatalogSelectionPolicy;
  readPreferences(): Promise<{
    preferences: P;
    authority: 'ok' | 'absent' | 'unreadable';
  }>;
  readWorkspaceConfig(workspaceId: string): Promise<{
    config: CatalogSelectionWorkspaceConfig;
    authority: 'ok' | 'absent' | 'unreadable';
    ownerMalformed?: boolean;
  }>;
  readWorkspaceRevision(workspaceId: string): Promise<number>;
  readChatTabs(
    workspaceId: string,
    worktreeId: string,
  ): Promise<{ tabs: readonly CatalogSelectionChatTab[] }>;
  normalizeAccountSelections(
    value: ChatTabPluginSelections,
  ): Promise<ChatTabPluginSelections>;
  normalizeAccountTombstones(
    value: PluginSelectionTombstones | undefined,
  ): Promise<PluginSelectionTombstones | undefined>;
  readOrganizationLayer(
    workspaceId: string,
    scope: CatalogConnectorScope,
  ): Promise<CatalogOrganizationLayer | undefined>;
}

export function clipCatalogText(text: string, max: number | null): string {
  if (max === null || text.length <= max) return text;
  const head = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

const MEMBERS_MAX = 1024;
const MEMBER_NAME_MAX = 512;
const MEMBER_DESCRIPTION_MAX = 4096;

export function boundedCatalogPluginHarnesses(
  harnesses: CatalogPluginHarnesses,
): CatalogPluginHarnesses {
  const bound = (harness: CatalogPluginHarness): CatalogPluginHarness => ({
    ...harness,
    members: harness.members.slice(0, MEMBERS_MAX).map((member) => ({
      kind: member.kind,
      name: clipCatalogText(member.name, MEMBER_NAME_MAX),
      description: clipCatalogText(member.description, MEMBER_DESCRIPTION_MAX),
    })),
  });
  return {
    claude: bound(harnesses.claude),
    codex: bound(harnesses.codex),
    ollama: bound(harnesses.ollama),
    copilot: bound(harnesses.copilot),
    opencode: bound(harnesses.opencode),
    ...(harnesses.antigravity
      ? { antigravity: bound(harnesses.antigravity) }
      : {}),
  };
}

export function installedCatalogRefs(
  sources: Pick<
    CatalogSnapshotSources,
    'collections' | 'skills' | 'plugins' | 'mcpServers'
  >,
): CatalogSelectionRefs {
  return {
    collectionIds: (sources.collections ?? []).map(
      (collection) => collection.id,
    ),
    skillRefs: sources.skills.map((skill) => ({
      sourceId: skill.sourceId,
      skillName: skill.skillName,
    })),
    pluginRefs: sources.plugins.map((plugin) => ({
      marketplaceId: plugin.marketplaceId,
      pluginName: plugin.pluginName,
    })),
    mcpServerRefs: sources.mcpServers.map((server) => ({
      serverId: server.serverId,
      configId: server.configId,
    })),
  };
}

export async function readCatalogChatSelectionLayers<
  P extends CatalogSelectionPreferences,
>(
  ports: CatalogChatSelectionPorts<P>,
  scope: { workspaceId: string; worktreeId: string; chatId: string },
  layerId: string,
): Promise<{
  read: CatalogSelectionRead;
  effective: ChatTabPluginSelections;
  preferences: P;
}> {
  const { policy } = ports;
  const { preferences, authority } = await ports.readPreferences();
  if (authority === 'unreadable') throw new CatalogSelectionUnavailableError();
  const uses = policy.chatSurfaceUsesGlobalPluginDefaults(scope.workspaceId);
  let wsRevision = 0;
  let config: CatalogSelectionWorkspaceConfig | null = null;
  let ownerMalformed = false;
  if (uses) {
    try {
      wsRevision = await ports.readWorkspaceRevision(layerId);
    } catch (error) {
      throw new CatalogSelectionUnavailableError(error);
    }
    const workspace = await ports.readWorkspaceConfig(layerId);
    if (workspace.authority === 'unreadable')
      throw new CatalogSelectionUnavailableError();
    if (workspace.authority === 'absent')
      throw new CatalogSelectionNotFoundError();
    config = workspace.config;
    ownerMalformed = workspace.ownerMalformed === true;
  }
  let tabs: { tabs: readonly CatalogSelectionChatTab[] };
  try {
    tabs = await ports.readChatTabs(scope.workspaceId, scope.worktreeId);
  } catch (error) {
    throw new CatalogSelectionUnavailableError(error);
  }
  const tab = tabs.tabs.find((candidate) => candidate.id === scope.chatId);
  if (!tab) throw new CatalogSelectionNotFoundError();
  const local = policy.normalizePluginSelections(tab.pluginSelections);
  const chatTombstones = normalizePluginSelectionTombstones(
    tab.disabledGlobalPluginSelections,
  );
  const inherits = policy.chatInheritsProjectDefaults(tab);
  const connectorScope = config
    ? policy.connectorScopeForOwnership(
        ownerMalformed
          ? { authority: 'unreadable' }
          : {
              authority: 'ok',
              ...(config.owner ? { owner: config.owner } : {}),
            },
      )
    : undefined;
  const organization = connectorScope
    ? await ports.readOrganizationLayer(layerId, connectorScope)
    : undefined;
  const effective = config
    ? policy.effectiveChatPluginSelections({
        local: await ports.normalizeAccountSelections(local),
        projectDefaults: inherits
          ? await ports.normalizeAccountSelections(
              policy.normalizePluginSelections(config.defaultPluginSelections),
            )
          : undefined,
        global: await ports.normalizeAccountSelections(
          policy.normalizePluginSelections(preferences.globalPluginSelections),
        ),
        projectTombstones: await ports.normalizeAccountTombstones(
          config.disabledGlobalPluginSelections,
        ),
        chatTombstones: await ports.normalizeAccountTombstones(chatTombstones),
        ...(connectorScope ? { connectorScope } : {}),
        ...(organization && inherits
          ? { organization: organization.layer }
          : {}),
        ...(organization
          ? { allowedOrganizationItems: organization.allowed }
          : {}),
      })
    : policy.withOnlyAllowedOrganizationRefs(
        await ports.normalizeAccountSelections(local),
        undefined,
      ).selections;
  const tombstones = catalogSelectionRefsOf(chatTombstones ?? {});
  const globalTag = catalogContentRevision(
    catalogSelectionRefsOf(
      policy.normalizePluginSelections(preferences.globalPluginSelections),
    ),
  );
  return {
    read: {
      revision: catalogContentRevision({
        global: globalTag,
        workspace: wsRevision,
        local: catalogSelectionRefsOf(local),
        tombstones,
        inherits,
        uses,
        organization: organization
          ? catalogSelectionRefsOf(organization.layer)
          : null,
      }),
      selections: catalogSelectionRefsOf(effective),
      tombstones,
      ...(organization
        ? {
            offered: catalogSelectionRefsOf({
              skillRefs: organization.allowed.selections.skillRefs.filter(
                (ref) => policy.isOrganizationSkillSourceId(ref.sourceId),
              ),
            }),
          }
        : {}),
    },
    effective,
    preferences,
  };
}
