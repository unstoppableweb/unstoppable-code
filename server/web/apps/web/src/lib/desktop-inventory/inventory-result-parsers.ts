/**
 * Structural guards for the synced desktop inventory's documents (CAN-2830).
 * Each document holds a desktop's `portal.{plugins,skills,mcp,collections,
 * pipeline}.*` list result, so a stored document is held to exactly the shape
 * that command answers: a malformed one reads as missing (null), never as an
 * empty inventory.
 */
import type {
  RemoteControlCollectionRow,
  RemoteControlCollectionsListResult,
  RemoteControlMarketplacePluginMcpServer,
  RemoteControlMarketplacePluginRow,
  RemoteControlMarketplacePluginSkill,
  RemoteControlMarketplaceProviderStatusRow,
  RemoteControlMarketplaceRow,
  RemoteControlMcpListServersResult,
  RemoteControlMcpServerRow,
  RemoteControlPipelineListResult,
  RemoteControlPipelineSummary,
  RemoteControlPluginsListMarketplacesResult,
  RemoteControlSkillRow,
  RemoteControlSkillsListResult,
} from '@canopy/protocol/remote-control/shell';
import { projectRemoteControlMcpStatus } from '@canopy/protocol/remote-control/shell';
import { parseCollectionIndexSharedSource } from '@canopy/protocol/collections';
import type {
  MarketplaceEntryShareResolution,
  MarketplaceEntryShareTarget,
} from '@canopy/protocol/sharing';
import type { PluginProviderSupport } from '@canopy/protocol/plugins';
import {
  SKILL_SHARE_SCOPES,
  type SharedSkillInstallOrigin,
} from '@canopy/protocol/skills';
import { isWorkspaceContext } from '@canopy/protocol/workspace-context';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number';
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isShareTarget(value: unknown): value is MarketplaceEntryShareTarget {
  if (!isRecord(value)) return false;
  if (value.kind === 'plugin')
    return (
      isString(value.marketplaceId) &&
      isString(value.pluginName) &&
      isString(value.displayName) &&
      isString(value.sourceLabel) &&
      isOptionalString(value.refKey)
    );
  return (
    value.kind === 'skill' &&
    isString(value.sourceId) &&
    isString(value.skillName)
  );
}

function isShareResolution(
  value: unknown,
): value is MarketplaceEntryShareResolution {
  if (!isRecord(value)) return false;
  if (value.status === 'shareable') return isShareTarget(value.target);
  return value.status === 'blocked' && isString(value.reason);
}

/** The additive CAN-3704 `sharing` projection; absent on older desktops. */
function isOptionalShareResolution(
  value: unknown,
): value is MarketplaceEntryShareResolution | undefined {
  return value === undefined || isShareResolution(value);
}

function isOptionalFoldedMcp(
  value: unknown,
): value is RemoteControlMarketplacePluginRow['foldedMcp'] {
  return (
    value === undefined ||
    (isRecord(value) && isString(value.key) && isShareResolution(value.sharing))
  );
}

function isPluginMcpServer(
  value: unknown,
): value is RemoteControlMarketplacePluginMcpServer {
  return (
    isRecord(value) &&
    isString(value.name) &&
    (value.type === 'command' || value.type === 'http') &&
    isOptionalString(value.url)
  );
}

function isPluginSkill(
  value: unknown,
): value is RemoteControlMarketplacePluginSkill {
  return isRecord(value) && isString(value.name) && isString(value.description);
}

function isPipelineSummary(
  value: unknown,
): value is RemoteControlPipelineSummary {
  return (
    isRecord(value) &&
    isString(value.workspaceLocalId) &&
    isString(value.worktreeLocalId) &&
    isString(value.pipelineId) &&
    isString(value.name) &&
    isOptionalString(value.description) &&
    isOptionalString(value.source) &&
    (value.triggerTypes === undefined || isStringArray(value.triggerTypes)) &&
    (value.scopes === undefined || isStringArray(value.scopes))
  );
}

/** Structural guard for a `portal.pipeline.list` result (see marketplaces). */
export function parsePipelinesListResult(
  value: unknown,
): RemoteControlPipelineListResult | null {
  if (
    !isRecord(value) ||
    !isArray(value.pipelines, isPipelineSummary) ||
    !isOptionalBoolean(value.truncated)
  ) {
    return null;
  }
  return {
    pipelines: value.pipelines,
    ...(value.truncated === true ? { truncated: true } : {}),
  };
}

function isArray<T>(
  value: unknown,
  guard: (item: unknown) => item is T,
): value is T[] {
  return Array.isArray(value) && value.every(guard);
}

function isProviderSupport(value: unknown): value is PluginProviderSupport {
  return (
    isRecord(value) &&
    (value.claude === 'native' || value.claude === 'none') &&
    (value.codex === 'native' ||
      value.codex === 'compat' ||
      value.codex === 'none')
  );
}

function isMarketplacePluginRow(
  value: unknown,
): value is RemoteControlMarketplacePluginRow {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isString(value.marketplaceId) &&
    isProviderSupport(value.providerSupport) &&
    isBoolean(value.installed) &&
    isOptionalBoolean(value.parked) &&
    isOptionalString(value.displayName) &&
    isOptionalString(value.description) &&
    isOptionalString(value.version) &&
    isOptionalString(value.author) &&
    isOptionalString(value.category) &&
    isOptionalString(value.logoUrl) &&
    isOptionalBoolean(value.builtIn) &&
    isOptionalBoolean(value.shareable) &&
    isOptionalString(value.shareSourceLabel) &&
    isOptionalShareResolution(value.sharing) &&
    isOptionalFoldedMcp(value.foldedMcp) &&
    isOptionalBoolean(value.curated) &&
    isOptionalBoolean(value.recommended) &&
    isOptionalString(value.externalSourceUrl) &&
    isOptionalString(value.marketplacePackageSourceUrl) &&
    (value.mcpServers === undefined ||
      (Array.isArray(value.mcpServers) &&
        value.mcpServers.every(isPluginMcpServer))) &&
    (value.skills === undefined || isArray(value.skills, isPluginSkill))
  );
}

function isProviderStatusRow(
  value: unknown,
): value is RemoteControlMarketplaceProviderStatusRow {
  return (
    isRecord(value) &&
    (value.provider === 'claude' || value.provider === 'codex') &&
    (value.state === 'valid' || value.state === 'invalid') &&
    isBoolean(value.accepted) &&
    isNumber(value.pluginCount) &&
    isString(value.lastCheckedAt) &&
    isOptionalString(value.error)
  );
}

function isMarketplaceRow(
  value: unknown,
): value is RemoteControlMarketplaceRow {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isString(value.sourceType) &&
    isString(value.sourceUrl) &&
    isNumber(value.pluginCount) &&
    isRecord(value.providerStatus) &&
    isProviderStatusRow(value.providerStatus.claude) &&
    isProviderStatusRow(value.providerStatus.codex) &&
    isStringArray(value.validProviders) &&
    isArray(value.plugins, isMarketplacePluginRow) &&
    isOptionalString(value.description) &&
    isOptionalBoolean(value.builtIn) &&
    isOptionalBoolean(value.curated) &&
    isOptionalBoolean(value.removable) &&
    isOptionalString(value.lastUpdated)
  );
}

/**
 * Structural guard for a stored `portal.plugins.list_marketplaces` result
 * (CAN-2830), held to exactly the shape the desktop's command answers.
 */
export function parseMarketplacesListResult(
  value: unknown,
): RemoteControlPluginsListMarketplacesResult | null {
  if (!isRecord(value) || !isArray(value.marketplaces, isMarketplaceRow)) {
    return null;
  }
  const truncated = value.truncated === true;
  return {
    // A truncated list may have left out the marketplaces whose plugins link
    // a copy too, so none of its companion links is read (CAN-9832): each
    // copy then lists as its own entry. The keys themselves are read at use
    // (`readCompanionLinkKeys`).
    marketplaces: truncated
      ? value.marketplaces.map(withoutCompanionKeys)
      : value.marketplaces,
    lastRefreshed: isString(value.lastRefreshed) ? value.lastRefreshed : '',
    ...(truncated ? { truncated: true } : {}),
  };
}

function withoutCompanionKeys(
  row: RemoteControlMarketplaceRow,
): RemoteControlMarketplaceRow {
  return {
    ...row,
    plugins: row.plugins.map((plugin) => ({
      ...plugin,
      companionKeys: undefined,
    })),
  };
}

/**
 * The paired desktop's receipt origin (CAN-5018). Only `remoteId` is required:
 * older desktops send no other field.
 */
function isOptionalInstalledShareOrigin(
  value: unknown,
): value is SharedSkillInstallOrigin | undefined {
  return (
    value === undefined ||
    (isRecord(value) &&
      isString(value.remoteId) &&
      isOptionalString(value.packageDigest) &&
      (value.shareScope === undefined ||
        SKILL_SHARE_SCOPES.some((scope) => scope === value.shareScope)) &&
      (value.ownerContext === undefined ||
        isWorkspaceContext(value.ownerContext)) &&
      isOptionalString(value.contentHash) &&
      isOptionalString(value.authorizedAt) &&
      isOptionalString(value.sharedByName) &&
      isOptionalString(value.ownerName) &&
      isOptionalString(value.teamName))
  );
}

function isSkillRow(value: unknown): value is RemoteControlSkillRow {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isString(value.sourceId) &&
    isString(value.description) &&
    isString(value.source) &&
    isString(value.installedAt) &&
    isString(value.updatedAt) &&
    isBoolean(value.updateAvailable) &&
    isOptionalBoolean(value.builtIn) &&
    isOptionalBoolean(value.custom) &&
    isOptionalString(value.shareRemoteId) &&
    isOptionalShareResolution(value.sharing) &&
    isOptionalInstalledShareOrigin(value.installedFromShare)
  );
}

/** Structural guard for a `portal.skills.list` result (see marketplaces). */
export function parseSkillsListResult(
  value: unknown,
): RemoteControlSkillsListResult | null {
  if (!isRecord(value) || !isArray(value.skills, isSkillRow)) return null;
  return {
    skills: value.skills,
    ...(value.truncated === true ? { truncated: true } : {}),
  };
}

function isMcpConfigSummary(
  value: unknown,
): value is RemoteControlMcpServerRow['configs'][number] {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isBoolean(value.enabled)
  );
}

function isOptionalMcpStatus(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      isString(value.connectionStatus) &&
      isString(value.reachability) &&
      isOptionalString(value.handler) &&
      isArray(
        value.configs,
        (config): config is { configId: string; authStatus: string } =>
          isRecord(config) &&
          isString(config.configId) &&
          isString(config.authStatus),
      ))
  );
}

function isMcpServerRow(value: unknown): value is RemoteControlMcpServerRow {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isString(value.description) &&
    (value.type === 'command' || value.type === 'http') &&
    isArray(value.configs, isMcpConfigSummary) &&
    isString(value.updatedAt) &&
    isOptionalString(value.logoUrl) &&
    isOptionalString(value.curatedKey) &&
    isOptionalString(value.urlHost) &&
    isOptionalString(value.urlScheme) &&
    (value.scope === undefined ||
      value.scope === 'device' ||
      value.scope === 'account') &&
    (value.authHandler === undefined ||
      value.authHandler === 'canopy' ||
      value.authHandler === 'provider' ||
      value.authHandler === 'account') &&
    isOptionalString(value.accountConnectionId) &&
    isOptionalMcpStatus(value.status) &&
    isOptionalShareResolution(value.sharing)
  );
}

function isProviderConnectorResult(
  value: unknown,
): value is NonNullable<
  RemoteControlMcpListServersResult['providerConnectors']
>[number] {
  return (
    isRecord(value) &&
    (value.provider === 'claude' || value.provider === 'codex') &&
    isArray(
      value.connectors,
      (connector): connector is { displayName: string; connected: boolean } =>
        isRecord(connector) &&
        isString(connector.displayName) &&
        isBoolean(connector.connected),
    )
  );
}

/** Structural guard for a `portal.mcp.list_servers` result (see marketplaces). */
export function parseMcpServersListResult(
  value: unknown,
): RemoteControlMcpListServersResult | null {
  if (!isRecord(value) || !isArray(value.servers, isMcpServerRow)) return null;
  return {
    ...(isArray(value.providerConnectors, isProviderConnectorResult)
      ? {
          providerConnectors: value.providerConnectors.map(
            ({ provider, connectors }) => ({
              provider,
              connectors: connectors.map(({ displayName, connected }) => ({
                displayName,
                connected,
              })),
            }),
          ),
        }
      : {}),
    servers: value.servers.map((server) => ({
      ...server,
      ...(server.status === undefined
        ? {}
        : { status: projectRemoteControlMcpStatus(server.status) }),
    })),
    ...(value.truncated === true ? { truncated: true } : {}),
  };
}

function isCollectionRow(value: unknown): value is RemoteControlCollectionRow {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isString(value.description) &&
    isString(value.updatedAt) &&
    (value.revision === undefined ||
      (typeof value.revision === 'string' &&
        value.revision.trim().length > 0 &&
        value.revision.length <= 256)) &&
    isNumber(value.skillCount) &&
    isNumber(value.pluginCount) &&
    isNumber(value.mcpServerCount)
  );
}

/** Invalid provenance must not turn an imported row into created ownership. */
function withValidSharedSource(
  row: RemoteControlCollectionRow,
): RemoteControlCollectionRow {
  const { sharedSource: raw, ...rest } = row;
  const sharedSource = parseCollectionIndexSharedSource(raw);
  return {
    ...rest,
    ...(raw !== undefined || row.hasSharedSource
      ? { hasSharedSource: true }
      : {}),
    ...(sharedSource ? { sharedSource } : {}),
  };
}

/** Structural guard for a `portal.collections.list` result (see marketplaces). */
export function parseCollectionsListResult(
  value: unknown,
): RemoteControlCollectionsListResult | null {
  if (!isRecord(value) || !isArray(value.collections, isCollectionRow)) {
    return null;
  }
  return {
    collections: value.collections.map(withValidSharedSource),
    ...(value.truncated === true ? { truncated: true } : {}),
  };
}
