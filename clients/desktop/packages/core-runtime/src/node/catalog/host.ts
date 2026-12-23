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

/*
 * The ports a host implements to serve `core.catalog.*` (CAN-4123). The host
 * owns its stores and their writers; the handlers own the contract.
 */

export type CatalogSelectionScope =
  | { kind: 'global' }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'chat'; workspaceId: string; worktreeId: string; chatId: string };

export interface CatalogSelectionRead {
  /** Equality-only tag (global, chat) or the W5 workspace revision (workspace). */
  revision: number;
  /** Global: the defaults. Workspace: its own defaults. Chat: the effective selection. */
  selections: CatalogSelectionRefs;
  /** Workspace: its rejections of global defaults. Chat: its own tombstones. Global: null. */
  tombstones: CatalogSelectionRefs | null;
  /**
   * Chat: items the host loads for this chat that its snapshot does not list
   * (an organization's skill copies the workspace allows), counted as offered.
   */
  offered?: CatalogSelectionRefs;
}

export interface CatalogSnapshotRead {
  /** Every entry the host serves, all availabilities, timestamps included. */
  entries: CatalogEntry[];
  /** The refs of every entry above, for id resolution. */
  refs: CatalogSelectionRefs;
  /**
   * Kinds the host could not read right now. Their entries are left out, so
   * a read that covers one of them fails instead of answering a short list.
   */
  unreadableKinds?: CatalogEntry['kind'][];
}

/** A source as the host lists it; its revision comes from catalogContentRevision. */
export type CatalogSourceRecord = CatalogSource;

export interface CatalogRefreshPlan {
  operationId: string;
  mode: 'scan' | 'update_then_scan';
  /** True when the request named every registered source. */
  all: boolean;
  /** Git sources to update, in request order. */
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

/** Where a published plugin landed in the account's cloud catalog (CAN-6176). */
export interface CatalogPublication {
  publicationId: string;
  remoteEntryId: string;
  revision: string;
}

/** What every publish carries besides its entry (CAN-6176). */
export interface CatalogPublishOptions {
  /**
   * The cloud account the person consented under; the host refuses with
   * `publish-account-mismatch`, before anything uploads, when it publishes
   * for another.
   */
  expectedAccountId?: string;
}

/** The package a person agreed to upload with a skill or local plugin (CAN-6176). */
export interface CatalogPublishPackage {
  analysisId: string;
  selectedOptionalResourceIds: readonly string[];
  keepInStep: boolean;
}

/** What an install did for each requested provider. */
export interface CatalogPluginInstallOutcome {
  installed: ('claude' | 'codex')[];
  failed: ('claude' | 'codex')[];
}

export interface CoreCatalogHost {
  snapshot(): Promise<CatalogSnapshotRead>;
  /** Throws CatalogSelectionNotFoundError or CatalogSelectionUnavailableError. */
  readSelection(scope: CatalogSelectionScope): Promise<CatalogSelectionRead>;
  /** Compare-and-swap inside the host's serialized writer. */
  replaceGlobalSelection(
    expectedRevision: number,
    refs: CatalogSelectionRefs,
  ): Promise<{ outcome: 'replaced' | 'conflict'; read: CatalogSelectionRead }>;
  /** Through core.workspace.plugins.update; throws CatalogHostRefusedError for its refusals. */
  replaceWorkspaceSelection(request: {
    workspaceId: string;
    expectedRevision: number;
    refs: CatalogSelectionRefs;
    idempotencyKey: string;
    caller: CanopyCallerDescriptor;
    /** Main's prepared manifest preimage (CAN-9912), forwarded to the guarded write. */
    pluginDefaultsPreimage?: string | undefined;
  }): Promise<CatalogSelectionRead>;
  listSources(): Promise<CatalogSourceRecord[]>;
  /**
   * `idempotencyKey` is derived from the admitted source.upsert, so a resend
   * of a downstream add whose outcome is unknown joins it (CAN-9911 S1).
   * `reconcile` marks a retry after such an outcome: no fallback may run the
   * add again. A CanopyOperationError retrying the same key means the
   * outcome is still unknown.
   */
  addGitSource(
    repository: string,
    options?: {
      readonly idempotencyKey?: string;
      readonly reconcile?: boolean;
      readonly failClosed?: boolean;
    },
  ): Promise<CatalogSourceRecord>;
  /** `guard` runs inside the host's mutation slot, before any effect. */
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
  /**
   * Adds the plugin's public marketplace to the signed-in account's own
   * cloud marketplaces and confirms its first sync (CAN-6176). Absent on a
   * host with no cloud account, which then answers capability_unavailable.
   */
  publishPlugin?(
    target: CatalogPluginTarget,
    options?: CatalogPublishOptions,
  ): Promise<CatalogPublication>;
  /**
   * Uploads a custom skill and its consented package as the signed-in
   * account's private cloud copy, or updates the copy it is linked to
   * (CAN-6176). Refuses a package analysed over other content.
   */
  publishSkill?(
    entryId: string,
    pkg: CatalogPublishPackage,
    options?: CatalogPublishOptions,
  ): Promise<CatalogPublication>;
  /**
   * Uploads a local or private-marketplace plugin's consented package as the
   * signed-in account's private cloud copy, or replaces it (CAN-6176 D13).
   * Refuses a package analysed over other content.
   */
  publishPluginPackage?(
    target: CatalogPluginTarget,
    pkg: CatalogPublishPackage,
    options?: CatalogPublishOptions,
  ): Promise<CatalogPublication>;
  /**
   * Deletes the account's private cloud copy of a skill and its local link
   * (CAN-6176, D10). `expectedRemoteVersion` is the content hash the caller
   * saw, or null for whatever is there.
   */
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
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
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
  /** A cloud copy's file looks like it holds a secret; the cause's message names it (CAN-7226). */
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

/** A host refusal; `cause` is the host error a local projection may surface (D18). */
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

/** A deterministic non-negative revision for a JSON value: 52 safe bits (the web core's contentRevision, over stableStringify). */
export function catalogContentRevision(value: unknown): number {
  return Number.parseInt(sha256Hex(stableStringify(value)).slice(0, 13), 16);
}

/** "sha256:" plus the hex SHA-256 of stableStringify(value). */
export function catalogSha256(value: unknown): string {
  return `sha256:${sha256Hex(stableStringify(value))}`;
}

/** The fingerprint and id of a materialization (protocol inputs, hashed here). */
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

/*
 * CAN-9057: the plugin cache's marketplaces as `core.catalog.source.list`
 * rows, shared by Electron main's catalog host and the daemon's read-only
 * one so both answer the same rows and revision.
 */

const DISPLAY_NAME_MAX = 256;

const LEGACY_CODEX_CHAT_PLUGIN_MARKETPLACE_NAME = 'canopy-chat-plugins';

/** Compatibility copy of plugin-service.ts's filter until CAN-9167 shares it. */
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

/** The GitHub `owner/repo` a source URL names: each host passes `@canopy/plugin-interop`'s parser. */
export type GitHubRepositoryParser = (sourceUrl: string) => string | null;

/** `text` within `max` UTF-16 units, never splitting a surrogate pair. */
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

/** A marketplace as a catalog source, or null when the contract cannot express its locator (D15). */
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

/**
 * Resolves the live account connection identifiers and flags (never tokens or
 * credentials) used to hash an account-handler MCP server's tools cache.
 */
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

/** Prefixes every {@link computeMcpToolsSourceFingerprint} result. */
export const MCP_TOOLS_SOURCE_FINGERPRINT_PREFIX = 'v2:';

/**
 * The `tools-cache.json` entries a writer republishes. Unprefixed
 * fingerprints hashed secret values and never match again, so every writer,
 * in either host, drops them under the cache lock (CAN-10797). Entries with
 * no fingerprint hold no secret hash and stay.
 */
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

/**
 * Stable hash of the server/config fields that can affect `tools/list`.
 * Shared between Electron main and the core daemon so both hosts compute
 * identical `tools-cache.json` fingerprints, including the `account` object
 * when the resolved auth handler is `'account'`.
 *
 * Secret-valued fields (headers, env vars, the bearer token and the OAuth
 * client secret) contribute only their keys or presence, never their values:
 * a host holding a stripped file and one holding merged vault values agree,
 * and the cache never stores a hash of a secret (CAN-10797). The definition's
 * `updatedAt`, which every save bumps, is what invalidates a value-only edit.
 */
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

/**
 * Stable hash of the account connection fields that
 * {@link computeMcpToolsSourceFingerprint} folds in. An account probe's host
 * reports the revision it probed, so a host filing the tools under its own
 * fingerprint can tell its connection read apart from the probe's
 * (CAN-10372).
 */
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

/*
 * CAN-9911 T05: catalog snapshot/selection helpers and peer-grant marker
 * shared between Electron main and core-daemon's `catalog-read-selection-host`.
 * Kept in `./host` (already in main's bundle) so Electron main never imports
 * the daemon-only host/module factory.
 */

/**
 * The marker only the launching desktop's proven peer holds (CAN-9911 T05):
 * core.catalog.read alone, which every same-user session gets, does not
 * reach these reads on core-daemon.
 */
export const CATALOG_READ_SELECTION_PEER_GRANT =
  'core.catalog.selection.peer' as const;

/** Which kind of workspace a chat's connectors read under (desktop-shared ConnectorScope). */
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

/** A workspace's organization layer and what organization refs it allows. */
export interface CatalogOrganizationLayer {
  readonly layer: ChatTabPluginSelections;
  readonly allowed: CatalogAllowedOrganizationItems;
}

/** The layers a chat's effective selection is computed from. */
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

/** The selection merge rules, injected (desktop-shared today). */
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

/** What a plugin row's installed copy adds to its entry. */
export interface CatalogPluginFacts {
  /** The plugin's description, else its marketplace's. */
  description: string;
  harnesses: CatalogPluginHarnesses;
}

/** Every list a snapshot is built from; collections are null when their index can't be read. */
export interface CatalogSnapshotSources {
  skills: readonly RemoteControlPluginCatalogSkill[];
  plugins: readonly RemoteControlPluginCatalogPlugin[];
  /** Keyed by `pluginEntryId`. */
  pluginFacts: ReadonlyMap<string, CatalogPluginFacts>;
  mcpServers: readonly RemoteControlPluginCatalogMcpServer[];
  collections: readonly RemoteControlPluginCatalogCollection[] | null;
}

/** The preferences fields the global selection reads and writes. */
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

/** The ports the chat layers read; each failure throws the core-runtime selection errors. */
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
    /** The owner binding failed validation and was dropped from `config`. */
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
  /** The organization layer of a workspace of `scope`; undefined when none applies. */
  readOrganizationLayer(
    workspaceId: string,
    scope: CatalogConnectorScope,
  ): Promise<CatalogOrganizationLayer | undefined>;
}

/** `text` within `max` UTF-16 units, never splitting a surrogate pair. */
export function clipCatalogText(text: string, max: number | null): string {
  if (max === null || text.length <= max) return text;
  const head = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

const MEMBERS_MAX = 1024;
const MEMBER_NAME_MAX = 512;
const MEMBER_DESCRIPTION_MAX = 4096;

/** Harness facts within the schema's bounds. */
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

/** The identities a snapshot's sources list; reads no collection config. */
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

/** The strict layers of a chat's selection (D9); throws the core-runtime selection errors. */
export async function readCatalogChatSelectionLayers<
  P extends CatalogSelectionPreferences,
>(
  ports: CatalogChatSelectionPorts<P>,
  scope: { workspaceId: string; worktreeId: string; chatId: string },
  /** The workspace whose project defaults, owner and revision the chat reads. */
  layerId: string,
): Promise<{
  read: CatalogSelectionRead;
  effective: ChatTabPluginSelections;
  preferences: P;
}> {
  const { policy } = ports;
  const { preferences, authority } = await ports.readPreferences();
  if (authority === 'unreadable') throw new CatalogSelectionUnavailableError();
  // App-managed surfaces take no workspace or global layer and have no
  // workspace manifest, so only their chat file is read.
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
  // In an organization's workspace a person's global connectors stay out
  // (CAN-6230), and the organization's shared set is inherited and enforced
  // (CAN-6237, CAN-6240), as the session resolves them. An owner that failed
  // validation is the organization case it cannot rule out, as the session
  // reads it.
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
      // An organization's skill copies are not in the skill inventory the
      // snapshot lists, but the turn loads those the workspace allows.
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
