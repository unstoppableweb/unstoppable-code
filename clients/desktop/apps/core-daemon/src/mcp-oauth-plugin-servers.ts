import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-handlers';
import type { CoreCatalogPluginWriteHost } from '@canopy/core-runtime/node/catalog/plugin-write-host';
import { isManagedPluginMarketplaceId } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import {
  McpOAuthPluginServerRefusedError,
  type McpOAuthPluginServers,
  type McpOAuthPluginSubject,
  type McpOAuthTokenAuthority,
} from '@canopy/core-runtime/node/mcp-oauth';
import {
  pluginMcpAliasesNeedAdoption,
  pluginMcpHeaderEnvironmentNames,
  pluginMcpOAuthProbeInputs,
  readPluginMcpConfigObjects,
  resolvePluginMcpAuthEntry,
} from '@canopy/core-runtime/node/mcp-oauth/plugin-server';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  CatalogPluginsCacheSchema,
  type CatalogPluginsCache,
} from '@canopy/protocol/canopy-core';
import { resolveSignInPluginRoot } from './catalog-materialization';

type Marketplace = CatalogPluginsCache['marketplaces'][number];
type Provider = 'claude' | 'codex';

export interface DaemonMcpOAuthPluginHost {
  scanManagedMarketplace?(marketplaceId: string): Promise<unknown>;
  readonly installExternalPlugin?: CoreCatalogPluginWriteHost['installExternalPlugin'];
}

export type McpOAuthPluginLogReason =
  | 'installer_missing'
  | 'install_refused'
  | 'install_origin_rejected'
  | 'install_declined'
  | 'install_unattached'
  | 'install_error'
  | 'alias_store_unavailable'
  | 'alias_error';

function warn(reason: McpOAuthPluginLogReason): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message: 'MCP plugin sign-in step failed', reason })}\n`,
  );
}

function installFailureReason(error: unknown): McpOAuthPluginLogReason {
  if (!(error instanceof CanopyOperationError)) return 'install_error';
  switch (error.payload.code) {
    case CORE_CATALOG_PLUGIN_WRITE_CODES.originRejected:
      return 'install_origin_rejected';
    case CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined:
      return 'install_declined';
    case CORE_CATALOG_PLUGIN_WRITE_CODES.hostUnattached:
      return 'install_unattached';
    default:
      return 'install_error';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readServer(
  root: string,
  provider: Provider,
  serverName: string,
): Record<string, unknown> | undefined {
  const manifest = (folder: string): Record<string, unknown> | null => {
    const value = readJson(join(root, folder, 'plugin.json'));
    return isRecord(value) ? value : null;
  };
  const claude = provider === 'claude' ? manifest('.claude-plugin') : null;
  const servers = readPluginMcpConfigObjects(
    root,
    claude ?? manifest('.codex-plugin'),
    readJson,
  );
  return new Map(Object.entries(servers)).get(serverName);
}

function notFound(message: string): never {
  throw new McpOAuthPluginServerRefusedError('not_found', message);
}

export function createDaemonMcpOAuthPluginServers(options: {
  readonly dataRoot: string;
  readonly host: () => DaemonMcpOAuthPluginHost;
  readonly adoptPluginAlias: McpOAuthTokenAuthority['adoptPluginAlias'];
  readonly log?: (reason: McpOAuthPluginLogReason) => void;
}): McpOAuthPluginServers {
  const log = options.log ?? warn;
  async function marketplaceOf(
    marketplaceId: string,
  ): Promise<Marketplace | undefined> {
    if (isManagedPluginMarketplaceId(marketplaceId)) {
      const scanned = await options
        .host()
        .scanManagedMarketplace?.(marketplaceId)
        .catch(() => null);
      const candidate: unknown = JSON.parse(
        JSON.stringify({
          version: 2,
          lastRefreshed: '',
          marketplaces: scanned ? [scanned] : [],
        }),
      );
      const parsed = CatalogPluginsCacheSchema.safeParse(candidate);
      const fresh = parsed.success ? parsed.data.marketplaces[0] : undefined;
      if (fresh) return fresh;
    }
    const read = await readDaemonPluginsCache(options.dataRoot);
    return read.state === 'valid'
      ? read.cache.marketplaces.find((entry) => entry.id === marketplaceId)
      : undefined;
  }

  async function locate(subject: McpOAuthPluginSubject): Promise<{
    readonly target: ReturnType<typeof resolveSignInPluginRoot>;
    readonly primary: ReturnType<typeof resolveSignInPluginRoot> | undefined;
  }> {
    const { marketplaceId, pluginName, provider } = subject;
    const marketplace = await marketplaceOf(marketplaceId);
    if (!marketplace)
      return notFound(`Marketplace "${marketplaceId}" not found.`);
    const plugin = marketplace.plugins.find(
      (entry) => entry.name === pluginName,
    );
    if (!plugin)
      return notFound(
        `Plugin "${pluginName}" not found in marketplace "${marketplaceId}".`,
      );
    const target = resolveSignInPluginRoot(plugin, marketplace, provider);
    if (!target.facet)
      return notFound(
        provider
          ? `Plugin "${pluginName}" has no native ${provider} facet.`
          : 'Plugin is not available locally.',
      );
    return {
      target,
      primary:
        provider === 'codex' && target.hasClaudeFacet
          ? resolveSignInPluginRoot(plugin, marketplace, 'claude')
          : undefined,
    };
  }

  async function install(
    subject: McpOAuthPluginSubject,
    sourceUrl: string,
    restricted: boolean,
    context: CanopyHandlerContext,
  ): Promise<string> {
    const { marketplaceId, pluginName } = subject;
    const failed = (error: string): never =>
      notFound(`Failed to install external plugin "${pluginName}": ${error}`);
    const host = options.host();
    if (!host.installExternalPlugin) {
      log('installer_missing');
      return failed('Install it from the plugin catalog, then connect again.');
    }
    const { principalId, clientInstanceId, authorityId } = context.caller;
    const installing = host.installExternalPlugin({
      marketplaceId,
      pluginName,
      sourceUrl,
      remote: restricted,
      ...(restricted && { disableRedirects: true }),
      automatic: true,
      origin: {
        kind: 'main',
        strict: restricted,
        principalId,
        clientInstanceId,
        authorityId,
      },
    });
    const result = await installing.catch((error: unknown) => {
      log(installFailureReason(error));
      return null;
    });
    if (!result)
      return failed('Install it from the plugin catalog, then connect again.');
    if (!result.success) {
      log('install_refused');
      return failed(result.error ?? 'no cache path');
    }
    return result.data?.name ?? pluginName;
  }

  return {
    async resolve(subject, context) {
      const { marketplaceId, pluginName, serverName } = subject;
      let located = await locate(subject);
      let root = await located.target.root();
      const sourceUrl = located.target.facet?.externalSourceUrl;
      if (!root && sourceUrl) {
        context.signal.throwIfAborted();
        const installedName = await install(
          subject,
          sourceUrl,
          located.target.remoteSourceRestricted,
          context,
        );
        located = await locate({ ...subject, pluginName: installedName });
        root = await located.target.root();
      }
      if (!root) return notFound('Plugin is not available locally.');
      const provider = subject.provider ?? 'claude';
      const rawValue = readServer(root, provider, serverName);
      if (!rawValue)
        return notFound(
          `MCP server "${serverName}" not found in plugin "${pluginName}".`,
        );
      const primaryRoot = await located.primary?.root();
      const primary = primaryRoot
        ? readServer(primaryRoot, 'claude', serverName)
        : undefined;
      const names = [
        ...new Set([
          ...pluginMcpHeaderEnvironmentNames(rawValue),
          ...(primary ? pluginMcpHeaderEnvironmentNames(primary) : []),
        ]),
      ];
      const { environment } = subject;
      if (names.length > 0 && !environment)
        return { kind: 'needs_environment', names };
      const { identity, server, aliasSources } = resolvePluginMcpAuthEntry({
        marketplaceId,
        pluginName,
        serverName,
        provider,
        rawValue,
        ...(primary && { primary }),
        comparesPrimary: located.primary !== undefined,
        environment: environment ?? {},
      });
      if (!server)
        throw new McpOAuthPluginServerRefusedError(
          'unsupported_transport',
          'OAuth is only supported for HTTP MCP servers.',
        );
      const { definition, config } = server;
      if (pluginMcpAliasesNeedAdoption(server, aliasSources))
        await options.adoptPluginAlias(definition, config, aliasSources).then(
          ({ storeUnavailable }) => {
            if (storeUnavailable) log('alias_store_unavailable');
          },
          () => log('alias_error'),
        );
      const preCheck = pluginMcpOAuthProbeInputs(
        identity,
        rawValue,
        environment ?? {},
      );
      return {
        kind: 'server',
        definition,
        config,
        ...(preCheck && { preCheck }),
      };
    },
  };
}
