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
  type CanopyWorkspaceScope,
  type CatalogMaterializationItemDescriptor,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';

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
    },
  ): Promise<CatalogSourceRecord>;
  /** `guard` runs inside the host's mutation slot, before any effect. */
  deleteSource(request: {
    sourceId: string;
    providers: readonly ('claude' | 'codex')[];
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

/**
 * Stable hash of every server/config field that can affect `tools/list`.
 * Shared between Electron main and the core daemon so both hosts compute
 * identical `tools-cache.json` fingerprints, including the `account` object
 * when the resolved auth handler is `'account'`.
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
  return createHash('sha256')
    .update(
      JSON.stringify({
        definition: {
          type: definition.type,
          command: definition.command,
          args: definition.args,
          url: definition.url,
          headers: definition.headers,
          oauth: definition.oauth,
          httpAuthHandler: definition.httpAuthHandler,
        },
        config: {
          enabled: config.enabled,
          envVars: config.envVars,
          extraArgs: config.extraArgs,
          extraHeaders: config.extraHeaders,
          authToken: config.authToken,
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
}
